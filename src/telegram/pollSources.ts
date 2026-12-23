import { isPrivateDialogId } from './utils/privateDialog.js';
/**
 * منبع‌هایی که بات در آن‌ها عضو/ادمین نیست.
 *
 * Bot API اجازه‌ی خواندن کانال بدون عضویت نمی‌دهد (بات‌ها نمی‌توانند عضو شوند و
 * تاریخچه فقط در MTProto است). پس این مسیر از **پیش‌نمایش عمومی وب تلگرام**
 * (`t.me/s/<username>`) می‌خواند و همان صف انتشار معمول را پر می‌کند؛ از آن به بعد
 * همه‌چیز (تأخیر، ویرایش، لغو، ضدپست‌تکراری) مثل حالت ادمین کار می‌کند.
 *
 * محدودیت‌هایی که باید در UI گفته شود:
 *   - فقط کانال عمومی (دارای @username)
 *   - فقط آخرین ~۲۰ پست هر بار خواندن
 *   - عکس/ویدیوی کوچک و متن بله؛ فایل، ویس، استیکر و نظرسنجی خیر
 */

import { MAX_PUBLISH_PER_TICK, retryDelaySeconds } from '../core/schedule/timing.js';
import { DEFAULT_NETWORK_CONCURRENCY, mapLimit } from '../core/util/concurrency.js';
import type { PostItem } from '../core/schedule/types.js';
import { MAX_FEED_MEDIA, type FeedPost } from '../core/schedule/publicFeed.js';
import { markMessageSeen, recordPollResult } from './db/postQueue.js';
import { queueExternalPost } from './queueExternalPost.js';
import { fetchPublicFeed } from './publicFeed.js';
import { spoolMedia } from './mediaSpool.js';
import type { SchedulerApi } from './publishQueue.js';
import type { PollSourceRow } from './db/postQueue.js';
import type { SourceRule } from '../core/schedule/types.js';

/** حداکثر تعداد پست تازه‌ای که در یک اجرا از هر منبع برداشته می‌شود */
export const MAX_POSTS_PER_POLL = 2;

/** بعد از این تعداد خطای پشت‌سرهم، منبع موقتاً کنار گذاشته می‌شود */
export const MAX_POLL_FAILURES = 3;

/** منبع با خطا را تا این مدت دوباره امتحان نکنیم */
export const POLL_BACKOFF_SECONDS = 15 * 60;

export type PollDeps = {
	db: D1Database;
	api: SchedulerApi;
	now: number;
	/** تزریق‌پذیر برای تست */
	fetchImpl?: typeof fetch;
};

export type PollOutcome = {
	ruleId: number;
	username: string;
	/** چند پست تازه در صف نشست */
	queued: number;
	/** چند پست پشتیبانی نشد (نظرسنجی/فایل/…) */
	skipped: number;
	error: string | null;
};

/** آیا این منبع در این تیک باید خوانده شود؟ (backoff پلکانی برای خطاها) */
export function shouldPoll(row: PollSourceRow, now: number): boolean {
	if (row.failures < MAX_POLL_FAILURES) return true;
	if (row.lastPolledAt === null) return true;
	return now - row.lastPolledAt >= POLL_BACKOFF_SECONDS;
}

/**
 * برداشتن پست‌های تازه‌ی یک منبع عمومی و ریختنشان در صف.
 */
export async function pollOneSource(deps: PollDeps, row: PollSourceRow & { rule: SourceRule }): Promise<PollOutcome> {
	const { db, api, now } = deps;
	const outcome: PollOutcome = { ruleId: row.ruleId, username: row.username, queued: 0, skipped: 0, error: null };

	const feed = await fetchPublicFeed(row.username, { fetchImpl: deps.fetchImpl });
	if (feed.ok === false) {
		await recordPollResult(db, { ruleId: row.ruleId, now, error: feed.error });
		return { ...outcome, error: feed.error };
	}

	const posts = /** @type {FeedPost[]} */ feed.posts.filter((post) => post.messageId > row.cursorMessageId);
	const highestSeen = feed.posts.reduce((max, post) => Math.max(max, post.messageId), row.cursorMessageId);

	if (posts.length === 0) {
		await recordPollResult(db, { ruleId: row.ruleId, now, cursorMessageId: highestSeen });
		return outcome;
	}

	// اولین بار: فقط کِرسر را تنظیم می‌کنیم تا آرشیو کانال یک‌جا سرازیر نشود
	if (row.cursorMessageId === 0) {
		await recordPollResult(db, { ruleId: row.ruleId, now, cursorMessageId: highestSeen });
		return outcome;
	}

	let cursor = row.cursorMessageId;
	const batch = posts.slice(0, MAX_POSTS_PER_POLL);

	for (const post of batch) {
		cursor = Math.max(cursor, post.messageId);

		if (post.incompleteAlbum || post.media.length > MAX_FEED_MEDIA) {
			outcome.skipped++;
			const recipient = row.rule.notifyChatId ?? row.rule.addedBy;
			if (!isPrivateDialogId(recipient)) continue;
			try {
				await api.sendMessage(
					recipient,
					`⚠️ آلبوم پست ${post.messageId} در @${row.username} در پیش‌نمایش عمومی کامل یا قابل ارسال نبود؛ هیچ بخشی از آن در کانال مقصد منتشر نشد.`,
					{ link_preview_options: { is_disabled: true } },
				);
			} catch {
				console.warn(`[pollSources] could not notify admin that album ${post.messageId} was skipped`);
			}
			continue;
		}
		if (post.unsupported) {
			outcome.skipped++;
			continue;
		}

		const result = await captureFeedPost(deps, row, post);
		if (result === 'queued') outcome.queued++;
		else if (result === 'skipped') outcome.skipped++;
	}

	await recordPollResult(db, { ruleId: row.ruleId, now, cursorMessageId: cursor });
	return outcome;
}

/**
 * کلید یکتای هر رسانه در یک پست وب.
 *
 * در تلگرام هر آیتم آلبوم `message_id` جدا دارد؛ در پیش‌نمایش وب همه‌ی رسانه‌های
 * یک پست یک شناسه دارند. برای اینکه کلید اصلی `post_queue_items` تکراری نشود،
 * شماره‌ی رسانه را در انتهای شناسه می‌گذاریم (ترتیب هم حفظ می‌شود).
 */
export function feedItemKey(messageId: number, index: number): number {
	return messageId * 1000 + index;
}

/** برگشت از کلید آیتم به شناسه‌ی پیام اصلی (برای ساخت لینک t.me) */
export function feedMessageIdFromKey(key: number): number {
	return Math.floor(Math.abs(key) / 1000);
}

/** لینک عمومی پست در کانال وب (برای «پیش‌نمایش اصل پست») */
export function feedPostLink(username: string, itemKey: number): string {
	return `https://t.me/${username.replace(/^@/, '')}/${feedMessageIdFromKey(itemKey)}`;
}

/** تبدیل یک پست وب به آیتم‌های صف (با گرفتن file_id از تلگرام اگر ممکن باشد) */
async function captureFeedPost(
	deps: PollDeps,
	row: PollSourceRow & { rule: SourceRule },
	post: FeedPost,
): Promise<'queued' | 'skipped' | 'duplicate'> {
	const { db, api, now } = deps;
	const sourceChannelId = row.rule.sourceChannelId;

	// همان محافظ حالت ادمین: هر پیام مبدأ فقط یک بار
	if (!(await markMessageSeen(db, sourceChannelId, post.messageId, now))) return 'duplicate';

	const media = post.media;
	const items: PostItem[] = [];
	const extraPatches: Array<Record<string, unknown> | null> = [];

	if (media.length === 0) {
		if (!post.text.trim()) return 'skipped';
		items.push({
			sourceMessageId: post.messageId,
			kind: 'text',
			fileId: null,
			text: post.text,
			entities: post.entities,
			extra: null,
		});
		extraPatches.push(null);
	} else {
		// Do not upload web images as Telegram photos. An album with a web photo
		// uses documents for all members, so keep all of its source URLs.
		const asFiles = media.some((asset) => asset.kind === 'photo');
		for (const [index, asset] of media.entries()) {
			const spooled = asFiles ? null : await spoolMedia(api, row.rule.notifyChatId, asset.url);
			items.push({
				// هر رسانه‌ی یک پست وب باید کلید یکتا داشته باشد (کلید اصلی جدول آیتم‌هاست)
				sourceMessageId: feedItemKey(post.messageId, index),
				kind: asset.kind,
				fileId: spooled?.fileId ?? null,
				text: null,
				entities: null,
				// اگر file_id نگرفتیم، زمان انتشار خود URL را می‌فرستیم
				extra: { sourceUrl: asset.url, telegramMessageId: asset.telegramMessageId ?? (media.length === 1 ? post.messageId : undefined) },
			});
			extraPatches.push({ sourceUrl: asset.url, width: spooled?.width, height: spooled?.height });
		}

		// متن/کپشن روی آیتم اول می‌نشیند (مثل پست اصلی تلگرام)
		if (post.text.trim()) {
			const first = items[0]!;
			first.text = post.text;
			first.entities = post.entities;
		}
	}

	return queueExternalPost(
		db,
		api,
		{
			sourceChannelId,
			sourceTitle: row.rule.sourceTitle,
			sourceUsername: row.rule.sourceUsername ?? row.username,
			targetChannelId: row.rule.targetChannelId,
			createdBy: row.rule.notifyChatId ?? row.rule.addedBy,
			delayMinutes: row.rule.delayMinutes,
		},
		items.map((item, index) => ({ item, patch: extraPatches[index] })),
		now,
	);
}

/**
 * خواندن همه‌ی منابع عمومی فعال (از کرون دقیقه‌ای صدا زده می‌شود).
 */
export async function pollDueSources(
	env: { my_database: D1Database },
	options: { api: SchedulerApi; now: number; fetchImpl?: typeof fetch; sources: Array<PollSourceRow & { rule: SourceRule }> },
): Promise<{ polled: number; queued: number; skipped: number; failed: number }> {
	let polled = 0;
	let queued = 0;
	let skipped = 0;
	let failed = 0;

	// فقط منابعی که نوبتشان است؛ بقیه در شمارش نمی‌آیند (مثل قبل).
	const due = options.sources.slice(0, MAX_PUBLISH_PER_TICK).filter((source) => shouldPoll(source, options.now));

	// حداکثر ۳ منبع هم‌زمان: مجموع انتظار شبکه کم می‌شود، ولی زیر سقف ۶ اتصال
	// بازِ هم‌زمانِ Workers می‌مانیم. خروجی به ترتیب ورودی برمی‌گردد.
	const outcomes = await mapLimit(due, DEFAULT_NETWORK_CONCURRENCY, async (source) => {
		try {
			const outcome = await pollOneSource(
				{ db: env.my_database, api: options.api, now: options.now, fetchImpl: options.fetchImpl },
				source,
			);
			return { outcome, error: null };
		} catch (err) {
			// یک منبع خراب نباید بقیه را متوقف کند
			console.error(`[pollSources] source ${source.username} crashed:`, err);
			await recordPollResult(env.my_database, {
				ruleId: source.ruleId,
				now: options.now,
				error: (err as Error)?.message ?? 'خطای نامشخص',
			}).catch(() => undefined);
			return { outcome: null, error: err };
		}
	});

	for (const { outcome, error } of outcomes) {
		if (error || !outcome) {
			failed++;
			continue;
		}
		polled++;
		queued += outcome.queued;
		skipped += outcome.skipped;
		if (outcome.error) failed++;
	}

	if (queued || failed) {
		console.log(`[pollSources] polled=${polled} queued=${queued} skipped=${skipped} failed=${failed}`);
	}

	return { polled, queued, skipped, failed };
}

/** بازه‌ی تلاش مجدد برای نمایش در UI */
export function pollBackoffLabel(): string {
	return `${Math.round(retryDelaySeconds(1) / 60)} دقیقه`;
}
