import type { GroupInputRef } from './db/groupInputs.js';
/**
 * گرفتن پست‌های کانال مبدأ و ریختن آن‌ها در صف انتشار.
 *
 * دو نکته‌ی مهم که این فایل را از یک «کپی ساده» جدا می‌کند:
 *
 * ۱. **آلبوم‌ها**: تلگرام هر آیتم یک آلبوم را در یک update جدا می‌فرستد.
 *    همه‌ی آیتم‌ها با `media_group_id` یکی می‌شوند و تا `ALBUM_GRACE_SECONDS`
 *    بعد «جمع‌آوری» می‌مانند؛ کرون بعد از آن پست را نهایی می‌کند.
 *
 * ۲. **تکرار (retry)**: تلگرام اگر پاسخ ما دیر شود همان update را دوباره می‌فرستد.
 *    جدول `post_seen` جلوی ساخت پست تکراری را می‌گیرد.
 */

import { ALBUM_GRACE_SECONDS, computePublishAt } from '../core/schedule/timing.js';
import type { ItemKind, PostItem, SourceRule } from '../core/schedule/types.js';
import {
	appendItem,
	createQueuedPost,
	finalizePost,
	appendSourceAlbumItem,
	appendManualAlbumItem,
	type CaptureSession,
	findItemBySourceMessage,
	markMessageSeen,
	updateItemContent,
	getSourceRule,
} from './db/postQueue.js';

/** حداقل شکل پیامی که از تلگرام می‌آید (فقط چیزی که استفاده می‌کنیم) */
export interface TelegramPostMessage {
	message_id: number;
	chat: { id: number; type?: string; title?: string; username?: string };
	media_group_id?: string;
	text?: string;
	entities?: unknown[];
	caption?: string;
	caption_entities?: unknown[];
	photo?: Array<{ file_id: string; width: number; height: number; file_size?: number }>;
	video?: { file_id: string; width?: number; height?: number; duration?: number };
	document?: { file_id: string; file_name?: string };
	audio?: { file_id: string; duration?: number; title?: string };
	voice?: { file_id: string; duration?: number };
	animation?: { file_id: string; width?: number; height?: number; duration?: number };
	sticker?: { file_id: string };
	poll?: unknown;
	location?: unknown;
	contact?: unknown;
	dice?: unknown;
	venue?: unknown;
	game?: unknown;
}

/** نوع پست‌هایی که در نسخه‌ی اول پشتیبانی نمی‌شوند */
export function unsupportedReason(message: TelegramPostMessage): string | null {
	if (message.poll) return 'نظرسنجی (poll)';
	if (message.location || message.venue) return 'موقعیت مکانی';
	if (message.contact) return 'مخاطب (contact)';
	if (message.dice) return 'تاس/انیمیشن تعاملی';
	if (message.game) return 'بازی تلگرامی';
	return null;
}

/**
 * تبدیل یک پیام تلگرام به آیتم قابل ذخیره.
 * برای رسانه‌ها بزرگ‌ترین نسخه‌ی عکس انتخاب می‌شود (تلگرام نسخه‌های متعدد می‌دهد).
 */
export function extractPostItem(message: TelegramPostMessage): PostItem | null {
	const base = { sourceMessageId: Number(message.message_id) };

	if (message.text && message.text.trim()) {
		return {
			...base,
			kind: 'text',
			fileId: null,
			text: message.text,
			entities: message.entities ?? null,
			extra: null,
		};
	}

	if (message.photo && message.photo.length > 0) {
		// The Bot API exposes the available sizes, but does not promise their order.
		// Reuse the source file ID instead of downloading and re-uploading a rendition.
		const best = message.photo.reduceRight((best, candidate) => {
			const pixels = candidate.width * candidate.height - best.width * best.height;
			return pixels > 0 || (pixels === 0 && (candidate.file_size ?? 0) > (best.file_size ?? 0)) ? candidate : best;
		});
		return {
			...base,
			kind: 'photo',
			fileId: best.file_id,
			text: message.caption ?? null,
			entities: message.caption_entities ?? null,
			extra: { width: best.width, height: best.height },
		};
	}

	if (message.video?.file_id) {
		return {
			...base,
			kind: 'video',
			fileId: message.video.file_id,
			text: message.caption ?? null,
			entities: message.caption_entities ?? null,
			extra: {
				width: message.video.width ?? null,
				height: message.video.height ?? null,
				duration: message.video.duration ?? null,
			},
		};
	}

	if (message.animation?.file_id) {
		return {
			...base,
			kind: 'animation',
			fileId: message.animation.file_id,
			text: message.caption ?? null,
			entities: message.caption_entities ?? null,
			extra: {
				width: message.animation.width ?? null,
				height: message.animation.height ?? null,
				duration: message.animation.duration ?? null,
			},
		};
	}

	if (message.document?.file_id) {
		return {
			...base,
			kind: 'document',
			fileId: message.document.file_id,
			text: message.caption ?? null,
			entities: message.caption_entities ?? null,
			extra: { file_name: message.document.file_name ?? null },
		};
	}

	if (message.audio?.file_id) {
		return {
			...base,
			kind: 'audio',
			fileId: message.audio.file_id,
			text: message.caption ?? null,
			entities: message.caption_entities ?? null,
			extra: { duration: message.audio.duration ?? null, title: message.audio.title ?? null },
		};
	}

	if (message.voice?.file_id) {
		return {
			...base,
			kind: 'voice',
			fileId: message.voice.file_id,
			text: message.caption ?? null,
			entities: message.caption_entities ?? null,
			extra: { duration: message.voice.duration ?? null },
		};
	}

	if (message.sticker?.file_id) {
		return {
			...base,
			kind: 'sticker',
			fileId: message.sticker.file_id,
			text: null,
			entities: null,
			extra: null,
		};
	}

	return null;
}

/** وجود آیتم ناشناخته در آلبوم ثبت می‌شود تا بقیه اشتباهی به‌تنهایی ارسال نشوند. */
function albumItem(message: TelegramPostMessage, item: PostItem | null): PostItem {
	return (
		item ?? { sourceMessageId: Number(message.message_id), kind: 'unsupported', fileId: null, text: null, entities: null, extra: null }
	);
}

export function captureManualAlbum(
	db: D1Database,
	message: TelegramPostMessage,
	mediaGroupId: string,
	userId: number,
	session: CaptureSession | null,
	now: number,
	prompt?: GroupInputRef,
) {
	const item = unsupportedReason(message) ? null : extractPostItem(message);
	return appendManualAlbumItem(db, userId, mediaGroupId, albumItem(message, item), now, now + ALBUM_GRACE_SECONDS, session, prompt);
}

export type CaptureOutcome =
	| { action: 'no-rule' }
	| { action: 'duplicate' }
	| { action: 'late-album-item'; postId: number }
	| { action: 'unsupported'; reason: string }
	| { action: 'collecting'; postId: number; rule: SourceRule }
	| { action: 'queued'; postId: number; publishAt: number; rule: SourceRule; isNew: boolean };

/**
 * پردازش یک پست تازه‌ی کانال مبدأ.
 * @param db
 * @param message پیام کانال (channel_post)
 * @param now ثانیه‌ی یونیکس
 */
export async function captureSourcePost(db: D1Database, message: TelegramPostMessage, now: number): Promise<CaptureOutcome> {
	const sourceChannelId = Number(message.chat?.id);
	if (!sourceChannelId) return { action: 'no-rule' };

	const rule = await getSourceRule(db, sourceChannelId);
	if (!rule || !rule.enabled) return { action: 'no-rule' };

	const unsupported = unsupportedReason(message);
	const item = unsupported ? null : extractPostItem(message);
	const mediaGroupId = message.media_group_id;
	if (mediaGroupId) {
		const result = await appendSourceAlbumItem(db, rule, mediaGroupId, albumItem(message, item), now, now + ALBUM_GRACE_SECONDS);
		if (result.action === 'duplicate') return { action: 'duplicate' };
		if (result.action === 'late-album-item') return { action: result.action, postId: result.postId };
		return { action: 'collecting', postId: result.postId, rule };
	}
	if (!item) return { action: 'unsupported', reason: unsupported ?? 'نوع ناشناخته' };

	// تکرار وبهوک برای پست تک‌آیتمی
	if (!(await markMessageSeen(db, sourceChannelId, Number(message.message_id), now))) return { action: 'duplicate' };

	const postId = await createQueuedPost(db, {
		sourceChannelId,
		sourceTitle: rule.sourceTitle,
		sourceUsername: rule.sourceUsername,
		targetChannelId: rule.targetChannelId,
		mediaGroupId: null,
		createdBy: rule.notifyChatId ?? rule.addedBy,
		now,
	});
	if (!(await appendItem(db, postId, item, now))) return { action: 'duplicate' };

	const publishAt = computePublishAt(now, rule.delayMinutes);
	const finalized = await finalizePost(db, postId, publishAt, now);
	if (!finalized) return { action: 'duplicate' };

	return { action: 'queued', postId, publishAt, rule, isNew: true };
}

export type EditOutcome =
	| { action: 'ignored' }
	| { action: 'updated'; postId: number; published: boolean; text: string | null }
	| { action: 'unsupported'; reason: string };

/**
 * وقتی پست مبدأ ویرایش می‌شود:
 *  - اگر هنوز منتشر نشده: متن/کپشن صف به‌روز می‌شود (ادمین چیزی را از دست نمی‌دهد).
 *  - اگر منتشر شده: فقط گزارش می‌دهیم؛ ویرایش پست منتشرشده تصمیم جداگانه‌ی ادمین است.
 */
export async function applySourceEdit(db: D1Database, message: TelegramPostMessage, now: number): Promise<EditOutcome> {
	const sourceChannelId = Number(message.chat?.id);
	if (!sourceChannelId) return { action: 'ignored' };

	const found = await findItemBySourceMessage(db, sourceChannelId, Number(message.message_id));
	if (!found) return { action: 'ignored' };

	const { post, item } = found;
	const isTextPost = item.kind === 'text';
	const text = isTextPost ? (message.text ?? null) : (message.caption ?? null);
	const entities = isTextPost ? (message.entities ?? null) : (message.caption_entities ?? null);

	if (text === null) return { action: 'ignored' };

	await updateItemContent(db, post.id, item.sourceMessageId, { text, entities }, now);

	return {
		action: 'updated',
		postId: post.id,
		published: post.status === 'published',
		text,
	};
}

/**
 * ثبت یک پست دستی (فوروارد ادمین به بات) در صف.
 * کانال مبدأ ۰ ذخیره می‌شود چون پستی وجود ندارد که بخواهیم دنبالش کنیم.
 */
export async function queueManualPost(
	db: D1Database,
	items: PostItem[],
	options: { targetChannelId: number; delayMinutes: number; createdBy: number; now: number },
): Promise<{ postId: number; publishAt: number } | null> {
	if (items.length === 0) return null;

	const postId = await createQueuedPost(db, {
		sourceChannelId: 0,
		sourceTitle: null,
		sourceUsername: null,
		targetChannelId: options.targetChannelId,
		mediaGroupId: null,
		createdBy: options.createdBy,
		now: options.now,
	});

	for (const item of items) {
		await appendItem(db, postId, item, options.now);
	}

	const publishAt = computePublishAt(options.now, options.delayMinutes);
	const finalized = await finalizePost(db, postId, publishAt, options.now);
	return finalized ? { postId, publishAt } : null;
}

/** آیتم «خالی» (مثلاً پیامی که فقط استیکر دارد و...) را رد می‌کند */
export function isSendableKind(kind: ItemKind): boolean {
	return kind !== 'unsupported';
}
