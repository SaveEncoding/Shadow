import {
	replyInContext,
	isGroup,
	groupInputData,
	sendGroupInput,
	takeGroupInput,
	groupReplyOptions,
	groupAlbumId,
	groupInputRef,
} from '../services/groupInteractions.js';
import { isPrivateDialogId } from '../utils/privateDialog.js';
/**
 * فیچر «کپی و زمان‌بندی پست».
 *
 * جریان کاری:
 *   کانال مبدأ (بات ادمین) ──پست جدید──▶ صف ──تأخیر (پنجره‌ی ویرایش)──▶ کانال مقصد
 *
 * چرا تأخیر؟ چون Bot API تلگرام «پیام زمان‌بندی‌شده» ندارد؛ پس خودمان پست را
 * نگه می‌داریم و در زمان مقرر می‌فرستیم. در این فاصله ادمین می‌تواند متن/کپشن
 * را ویرایش کند، زمان را جابه‌جا کند یا پست را لغو کند.
 *
 * الگوی callback_data (سقف تلگرام ۶۴ بایت است؛ همه‌ی این‌ها زیر ۳۰ بایت‌اند):
 *   ps:h                        خانه
 *   ps:c:<channelId>            صفحه‌ی کانال مقصد
 *   ps:src:<channelId>          افزودن منبع (منتظر فوروارد)
 *   ps:man:<channelId>          کپی دستی (منتظر فوروارد)
 *   ps:pubsrc:<channelId>       افزودن کانال عمومی (منتظر @یوزرنیم)
 *   ps:xsrc:<channelId>         افزودن حساب X (منتظر handle)
 *   ps:usepub:<channelId>:<user>  پیشنهاد حالت عمومی وقتی بات ادمین نیست
 *   ps:sd:<channelId>:<min>     تأخیر پیش‌فرض برای همان منبع
 *   ps:dc:<scope>               ورود تأخیر سفارشی (r/p یا s<targetChannelId>)
 *   ps:dp:<scope>               انتخاب تأخیر/زمان  (scope = r<sourceId> یا p<postId>)
 *   ps:ds:<scope>:<min>         اعمال مقدار
 *   ps:tog:<sourceId>           روشن/خاموش کردن قانون
 *   ps:rdel:<sourceId>          حذف قانون
 *   ps:q:<channelId>            صف
 *   ps:p:<postId>               جزئیات پست
 *   ps:pub:<postId>             انتشار فوری
 *   ps:txt:<postId>             ویرایش متن/کپشن
 *   ps:txtcancel:<postId>       انصراف از ویرایش
 *   ps:del:<postId>             لغو پست
 *   ps:view:<postId>            پیش‌نمایش اصل پست در چت
 *   ps:help                     راهنما
 */

import { InlineKeyboard, type Bot, type Context } from 'grammy';
import {
	captureManualAlbum,
	captureSourcePost,
	applySourceEdit,
	extractPostItem,
	queueManualPost,
	unsupportedReason,
} from '../capturePost.js';
import {
	computePublishAt,
	DEFAULT_DELAY_MINUTES,
	formatDelay,
	isValidDelayMinutes,
	parseDelayInput,
	SECONDS_PER_MINUTE,
	toPersianDigits,
} from '../../core/schedule/timing.js';
import { latestMessageId, isValidChannelUsername, normalizeUsername, publicSourceChannelId } from '../../core/schedule/publicFeed.js';
import { fetchPublicFeed } from '../publicFeed.js';
import { isValidXHandle, normalizeXHandle, xSourceChannelId } from '../../core/sources/x.js';
import { fetchXTimeline, isXSourcesEnabled, resolveXProvider, X_NOT_CONFIGURED_MESSAGE, X_SUSPENDED_MESSAGE } from '../xSource.js';
import { upsertXSource } from '../db/postQueue.js';
import { consumeSetting, getSetting, setSetting } from '../db/settings.js';
import { getChannelByTelegramId, getChannels, isUserChannelAdmin } from '../db/channels.js';
import {
	clearCaptureSession,
	clearEditSession,
	countPendingPosts,
	cancelPost,
	deleteSourceRule,
	findUserSessions,
	findCaptureSession,
	findManualAlbum,
	getLastPublished,
	getPost,
	getSourceRule,
	listPendingPosts,
	listRulesForTarget,
	recordPollResult,
	recordXPollResult,
	reschedulePost,
	saveSourceRule,
	setRuleDelay,
	setRuleEnabled,
	startCaptureSession,
	startEditSession,
	type CaptureSession,
	updateItemContent,
} from '../db/postQueue.js';
import { notifyQueued, publishOne, type SchedulerApi } from '../publishQueue.js';
import { executionCtxStorage } from '../bot.js';
import { nativePublicUsername, type NativePublicEnv } from '../services/nativePublicMedia.js';
import { replyTransient } from '../services/transientReplies.js';
import { feedPostLink } from '../pollSources.js';
import { sectionKeyboard } from '../ui/buttonSections.js';
import { renderScreen, toast, toastAlert } from '../ui/render.js';
import {
	addSourceText,
	addSourceKeyboard,
	awaitingEditKeyboard,
	awaitingEditText,
	channelScheduleKeyboard,
	channelScheduleText,
	CUSTOM_DELAY_HEADING,
	CUSTOM_DELAY_INSTRUCTIONS,
	customDelayPromptText,
	delayPickerKeyboard,
	delayPickerText,
	helpText,
	manualCaptureKeyboard,
	manualCaptureText,
	postDetailKeyboard,
	postDetailText,
	publicSourceAddedText,
	publicSourceKeyboard,
	publicSourceText,
	xSourceAddedText,
	xSourceKeyboard,
	xSourceText,
	queueKeyboard,
	queueText,
	schedulerHomeKeyboard,
	schedulerHomeText,
} from '../ui/schedulerScreens.js';
import { getForwardedChannel, getGroupChannelReference } from './channels.js';

/** عمر جلسه‌های «منتظر فوروارد» و «منتظر متن» */
const SESSION_TTL_SECONDS = 15 * SECONDS_PER_MINUTE;

const delayPromptKey = (userId: number) => `schedule_delay_prompt:${userId}`;
const DELAY_SCOPE = /^[rps]-?\d+$/;

type DelayPrompt = { scope: string; messageId: number; expiresAt: number };
type DelayTarget = { kind: 'r' | 'p' | 's'; id: number; targetChannelId: number; name: string };

function readDelayPrompt(raw: string | null): DelayPrompt | null {
	try {
		const prompt = JSON.parse(raw ?? 'null');
		if (
			typeof prompt?.scope === 'string' &&
			DELAY_SCOPE.test(prompt.scope) &&
			Number.isSafeInteger(prompt.messageId) &&
			Number.isSafeInteger(prompt.expiresAt)
		) {
			return prompt;
		}
	} catch {
		// An unreadable stored prompt cannot authorize a change.
	}
	return null;
}

function nowSeconds(): number {
	return Math.floor(Date.now() / 1000);
}

/**
 * کلاینت تلگرام همان درخواست جاری.
 * عمداً `new Api(token)` نمی‌سازیم: کلاینت تازه، تنظیمات/میان‌افزارهای بات
 * (و در تست، شبکه‌ی قلابی) را دور می‌زند و درخواست واقعی می‌فرستد.
 */
function schedulerApi(ctx: Context): SchedulerApi {
	return ctx.api as unknown as SchedulerApi;
}

/** آیا کاربر ادمین این کانال مقصد است؟ */
async function canManage(db: D1Database, channelId: number, userId: number | undefined): Promise<boolean> {
	if (!userId) return false;
	return isUserChannelAdmin(db, channelId, userId);
}

/**
 * ثبت فیچر روی بات.
 * باید **قبل** از `channelSuffixFeature` در `main-tel.ts` ثبت شود، چون آن فیچر
 * برای `channel_post` زنجیره‌ی middleware را متوقف می‌کند.
 */
export function postSchedulerFeature(
	bot: Bot,
	env: { my_database: D1Database; TELEGRAM_TOKEN?: string; X_BEARER_TOKEN?: string; X_RSS_TEMPLATE?: string } & NativePublicEnv,
): void {
	const db = env.my_database;

	const openHub = async (ctx: Context) => {
		const userId = ctx.from?.id;
		if (!userId) return;

		const rows = await getChannels(db, userId);
		const channels = [];
		for (const row of rows) {
			channels.push({
				id: Number(row.channel_id),
				title: row.title,
				pending: await countPendingPosts(db, Number(row.channel_id)),
			});
		}

		await renderScreen(
			ctx,
			schedulerHomeText(channels.map((c) => ({ title: c.title, pending: c.pending }))),
			schedulerHomeKeyboard(channels),
		);
	};

	bot.command('schedule', openHub);
	bot.command('post', openHub);
	bot.callbackQuery('ps:h', openHub);
	bot.callbackQuery('ps:help', async (ctx) => {
		await renderScreen(
			ctx,
			helpText(isXSourcesEnabled(env)),
			sectionKeyboard('schedhelp').text('🔙 بازگشت', 'ps:h').danger().text('🏠 منو', 'm:h').danger(),
		);
	});

	/** صفحه‌ی یک کانال مقصد */
	const openChannel = async (ctx: Context, channelId: number) => {
		if (!(await canManage(db, channelId, ctx.from?.id))) {
			return toast(ctx, 'دسترسی به این کانال ندارید.');
		}
		const channel = await getChannelByTelegramId(db, channelId);
		if (!channel) return toast(ctx, 'کانال پیدا نشد.');

		const now = nowSeconds();
		const [rules, pending, last] = await Promise.all([
			listRulesForTarget(db, channelId),
			countPendingPosts(db, channelId),
			getLastPublished(db, channelId),
		]);

		const model = {
			channelId,
			title: channel.title,
			rules,
			pending,
			lastPublishedAt: last?.publishedAt ?? null,
			now,
			xSources: isXSourcesEnabled(env),
		};

		return renderScreen(ctx, channelScheduleText(model), channelScheduleKeyboard(model));
	};

	bot.callbackQuery(/^ps:c:(-?\d+)$/, async (ctx) => {
		await openChannel(ctx, Number(ctx.match[1]));
	});

	const capturePrompt = (ctx: Context, session: CaptureSession, text: string) =>
		sendGroupInput(
			ctx,
			'capture',
			session,
			`${text}\n\nبه همین پیام پاسخ دهید. اطلاعات محرمانه نفرستید. برای لغو، در پاسخ /cancel بزنید.`,
			SESSION_TTL_SECONDS * 1000,
		);
	const queueRecipient = (ctx: Context) => (isGroup(ctx) ? ctx.from!.id : (ctx.chat?.id ?? ctx.from!.id));

	// ── افزودن منبع ──
	bot.callbackQuery(/^ps:src:(-?\d+)$/, async (ctx) => {
		const channelId = Number(ctx.match[1]);
		if (!(await canManage(db, channelId, ctx.from?.id))) return toast(ctx, 'دسترسی ندارید.');

		const channel = await getChannelByTelegramId(db, channelId);
		if (!channel) return toast(ctx, 'کانال پیدا نشد.');

		const now = nowSeconds();
		const session: CaptureSession = {
			targetChannelId: channelId,
			mode: 'source',
			delayMinutes: DEFAULT_DELAY_MINUTES,
			expiresAt: now + SESSION_TTL_SECONDS,
		};

		if (isGroup(ctx)) {
			await renderScreen(ctx, addSourceText(channel.title), addSourceKeyboard(channelId));
			return capturePrompt(ctx, session, 'یک پست از کانال مبدأ، نام کاربری عمومی یا شناسهٔ عددی آن را بفرستید.');
		}
		await startCaptureSession(db, { ...session, userId: ctx.from.id });
		return renderScreen(ctx, addSourceText(channel.title), addSourceKeyboard(channelId));
	});

	/** انتخاب تأخیر پیش‌فرض قبل از فوروارد کردن پست */
	bot.callbackQuery(/^ps:sd:(-?\d+):(\d+)$/, async (ctx) => {
		const scope = `s${ctx.match[1]}`;
		await applyPreset(ctx, scope, Number(ctx.match[2]));
	});

	// ── کپی دستی ──
	bot.callbackQuery(/^ps:man:(-?\d+)$/, async (ctx) => {
		const channelId = Number(ctx.match[1]);
		if (!(await canManage(db, channelId, ctx.from?.id))) return toast(ctx, 'دسترسی ندارید.');

		const channel = await getChannelByTelegramId(db, channelId);
		const now = nowSeconds();
		const rules = await listRulesForTarget(db, channelId);
		const delay = rules[0]?.delayMinutes ?? DEFAULT_DELAY_MINUTES;

		const session: CaptureSession = {
			targetChannelId: channelId,
			mode: 'manual',
			delayMinutes: delay,
			expiresAt: now + SESSION_TTL_SECONDS,
		};

		if (isGroup(ctx)) {
			await renderScreen(ctx, manualCaptureText(channel?.title ?? String(channelId), delay), manualCaptureKeyboard(channelId));
			return capturePrompt(ctx, session, 'متن، رسانه یا پستی که می‌خواهید زمان‌بندی شود را بفرستید.');
		}
		await startCaptureSession(db, { ...session, userId: ctx.from.id });
		return renderScreen(ctx, manualCaptureText(channel?.title ?? String(channelId), delay), manualCaptureKeyboard(channelId));
	});

	// ── حساب X (توییتر) ──
	bot.callbackQuery(/^ps:xsrc:(-?\d+)$/, async (ctx) => {
		// فیچر تعلیق است: دکمه در صفحه‌های تازه پنهان می‌شود، ولی ممکن است
		// کاربر روی دکمه‌ی یک پیام قدیمی بزند — همان‌جا صادقانه توضیح می‌دهیم.
		if (!isXSourcesEnabled(env)) return toastAlert(ctx, '⏸ منابع X فعلاً تعلیق شده‌اند. راهنما در /schedule است.');

		const channelId = Number(ctx.match[1]);
		if (!(await canManage(db, channelId, ctx.from?.id))) return toast(ctx, 'دسترسی ندارید.');

		const channel = await getChannelByTelegramId(db, channelId);
		if (!channel) return toast(ctx, 'کانال پیدا نشد.');

		const session: CaptureSession = {
			targetChannelId: channelId,
			mode: 'x',
			delayMinutes: DEFAULT_DELAY_MINUTES,
			expiresAt: nowSeconds() + SESSION_TTL_SECONDS,
		};

		if (isGroup(ctx)) {
			await renderScreen(ctx, xSourceText(channel.title), xSourceKeyboard(channelId));
			return capturePrompt(ctx, session, 'نام کاربری حساب X را بفرستید.');
		}
		await startCaptureSession(db, { ...session, userId: ctx.from.id });
		return renderScreen(ctx, xSourceText(channel.title), xSourceKeyboard(channelId));
	});

	/**
	 * ثبت یک حساب X.
	 * خروجی موفق/ناموفق است تا هم مسیر «دکمه» و هم مسیر «تایپ handle» از آن استفاده کنند.
	 */
	const registerXSource = async (
		userId: number,
		channelId: number,
		chatId: number,
		rawHandle: string,
		delayMinutes: number,
		claim?: () => Promise<boolean>,
	): Promise<{ ok: true; handle: string } | { ok: false; message: string; invalidInput?: true }> => {
		if (!isXSourcesEnabled(env)) return { ok: false, message: X_SUSPENDED_MESSAGE };

		const handle = normalizeXHandle(rawHandle);
		if (!isValidXHandle(handle)) {
			return { ok: false, invalidInput: true, message: '❌ آدرس حساب X درست نیست. نمونه‌ی درست: <code>@openai</code>' };
		}

		// بدون کلید/پل، هیچ خواندنی ممکن نیست؛ همان اول صادقانه می‌گوییم
		const provider = resolveXProvider(env);
		if (provider.kind === 'none') {
			return { ok: false, message: X_NOT_CONFIGURED_MESSAGE };
		}

		const existing = await listRulesForTarget(db, channelId);
		if (existing.some((rule) => rule.xHandle === handle)) {
			return { ok: false, message: 'این حساب X از قبل به این مقصد وصل شده است.' };
		}

		// پیش از ثبت، یک بار می‌خوانیم: هم حساب را بررسی می‌کنیم هم کِرسر را
		// روی آخرین پست می‌گذاریم تا آرشیو حساب یک‌جا سرازیر نشود.
		const feed = await fetchXTimeline({ handle, provider });
		if (feed.ok !== true) return { ok: false, message: `❌ ${feed.error ?? 'خواندن X ممکن نشد.'}` };

		const now = nowSeconds();
		if (claim && !(await claim())) return { ok: false, message: 'این درخواست دیگر فعال نیست.' };
		const sourceChannelId = xSourceChannelId(handle);
		const ruleId = await saveSourceRule(db, {
			sourceChannelId,
			sourceTitle: `@${handle}`,
			sourceUsername: handle,
			targetChannelId: channelId,
			delayMinutes,
			addedBy: userId,
			notifyChatId: chatId,
			xHandle: handle,
			now,
		});

		if (ruleId) {
			// کِرسر و شناسه‌ی کاربر (برای صرفه‌جویی در هزینه‌ی lookup بعدی)
			await upsertXSource(db, { ruleId, handle, now, cursorId: feed.cursor ?? null });
			await recordXPollResult(db, { ruleId, now, cursorId: feed.cursor ?? null, userId: feed.userId ?? null });
		}

		return { ok: true, handle };
	};

	// ── کانال عمومی (بدون عضویت بات) ──
	bot.callbackQuery(/^ps:pubsrc:(-?\d+)$/, async (ctx) => {
		const channelId = Number(ctx.match[1]);
		if (!(await canManage(db, channelId, ctx.from?.id))) return toast(ctx, 'دسترسی ندارید.');

		const channel = await getChannelByTelegramId(db, channelId);
		if (!channel) return toast(ctx, 'کانال پیدا نشد.');

		const session: CaptureSession = {
			targetChannelId: channelId,
			mode: 'public',
			delayMinutes: DEFAULT_DELAY_MINUTES,
			expiresAt: nowSeconds() + SESSION_TTL_SECONDS,
		};

		if (isGroup(ctx)) {
			await renderScreen(ctx, publicSourceText(channel.title), publicSourceKeyboard(channelId));
			return capturePrompt(ctx, session, 'نام کاربری عمومی کانال مبدأ را بفرستید.');
		}
		await startCaptureSession(db, { ...session, userId: ctx.from.id });
		return renderScreen(ctx, publicSourceText(channel.title), publicSourceKeyboard(channelId));
	});

	/**
	 * ثبت یک منبع عمومی. مشترک بین «افزودن با یوزرنیم» و «پیشنهاد حالت عمومی».
	 * خروجی: پیام نتیجه برای فرستادن به کاربر.
	 */
	const registerPublicSource = async (
		userId: number,
		channelId: number,
		chatId: number,
		rawUsername: string,
		delayMinutes: number,
		claim?: () => Promise<boolean>,
	): Promise<{ ok: true } | { ok: false; message: string; invalidInput?: true }> => {
		if (!isValidChannelUsername(rawUsername)) {
			return { ok: false, invalidInput: true, message: '❌ آدرس کانال درست نیست. نمونه‌ی درست: <code>@my_channel</code>' };
		}
		const username = normalizeUsername(rawUsername);

		const existing = await listRulesForTarget(db, channelId);
		if (existing.some((rule) => rule.pollUsername === username || rule.sourceUsername === username)) {
			return { ok: false, message: 'این کانال از قبل به این مقصد وصل شده است.' };
		}

		// پیش از ثبت، یک بار واقعاً می‌خوانیم تا مطمئن شویم پیش‌نمایش عمومی دارد
		const feed = await fetchPublicFeed(username);
		if (feed.ok === false) return { ok: false, message: `❌ ${feed.error}` };

		const now = nowSeconds();
		if (claim && !(await claim())) return { ok: false, message: 'این درخواست دیگر فعال نیست.' };
		const ruleId = await saveSourceRule(db, {
			sourceChannelId: publicSourceChannelId(username),
			sourceTitle: `@${username}`,
			sourceUsername: username,
			targetChannelId: channelId,
			delayMinutes,
			addedBy: userId,
			notifyChatId: chatId,
			pollUsername: username,
			now,
		});

		// کِرسر روی آخرین پست فعلی: آرشیو کانال یک‌جا سرازیر نمی‌شود
		if (ruleId) {
			await recordPollResult(db, { ruleId, now, cursorMessageId: latestMessageId(feed.posts) });
		}

		return { ok: true };
	};

	// پیشنهاد حالت عمومی، وقتی بات در کانال مبدأ ادمین نیست
	bot.callbackQuery(/^ps:usepub:(-?\d+):(@?[A-Za-z0-9_]+)$/, async (ctx) => {
		const channelId = Number(ctx.match[1]);
		const username = ctx.match[2]!;
		const userId = ctx.from?.id;
		if (userId === undefined || !(await canManage(db, channelId, userId))) return toast(ctx, 'دسترسی ندارید.');

		const channel = await getChannelByTelegramId(db, channelId);
		const result = await registerPublicSource(userId, channelId, queueRecipient(ctx), username, DEFAULT_DELAY_MINUTES);

		if (result.ok === false) {
			await toast(ctx, 'انجام نشد.');
			return replyInContext(ctx, result.message);
		}
		await toast(ctx, 'اضافه شد.');

		await replyInContext(
			ctx,
			publicSourceAddedText(`@${normalizeUsername(username)}`, channel?.title ?? String(channelId), DEFAULT_DELAY_MINUTES),
		);
		return openChannel(ctx, channelId);
	});

	// ── انتخاب تأخیر / زمان ──
	bot.callbackQuery(/^ps:dp:([rp]-?\d+)$/, async (ctx) => {
		const scope = ctx.match[1]!;
		const isRule = scope.startsWith('r');

		if (isRule) {
			const rule = await getSourceRule(db, Number(scope.slice(1)));
			if (!rule) return toast(ctx, 'این منبع پیدا نشد.');
			if (!(await canManage(db, rule.targetChannelId, ctx.from?.id))) return toast(ctx, 'دسترسی ندارید.');
			return renderScreen(ctx, delayPickerText('rule', rule.delayMinutes, nowSeconds()), delayPickerKeyboard(scope, 'rule'));
		}

		const post = await getPost(db, Number(scope.slice(1)));
		if (!post) return toast(ctx, 'پست پیدا نشد.');
		if (!(await canManage(db, post.targetChannelId, ctx.from?.id))) return toast(ctx, 'دسترسی ندارید.');
		return renderScreen(ctx, delayPickerText('post', null, nowSeconds()), delayPickerKeyboard(scope, 'post'));
	});

	async function delayTarget(ctx: Context, scope: string, requireCapture = false): Promise<DelayTarget | string> {
		const id = Number(scope.slice(1));
		if (!Number.isSafeInteger(id)) return 'شناسه نامعتبر است.';
		const kind = scope[0];
		if (kind !== 'r' && kind !== 'p' && kind !== 's') return 'شناسه نامعتبر است.';
		let targetChannelId = id;
		let name = String(id);
		if (kind === 'r') {
			const rule = await getSourceRule(db, id);
			if (!rule) return 'این منبع پیدا نشد.';
			targetChannelId = rule.targetChannelId;
			name = rule.sourceTitle ?? rule.sourceUsername ?? name;
		} else if (kind === 'p') {
			const post = await getPost(db, id);
			if (!post) return 'پست پیدا نشد.';
			targetChannelId = post.targetChannelId;
		}
		if (!(await canManage(db, targetChannelId, ctx.from?.id))) return 'دسترسی ندارید.';
		if (kind === 's' && requireCapture && !isGroup(ctx)) {
			const capture = await findCaptureSession(db, ctx.from!.id, nowSeconds());
			if (capture?.mode !== 'source' || capture.targetChannelId !== id) return 'دوباره «افزودن منبع» را باز کن.';
		}
		return { kind, id, targetChannelId, name };
	}

	async function applyDelay(ctx: Context, target: DelayTarget, minutes: number, now: number) {
		const notify = (message: string, alert = false) =>
			ctx.callbackQuery ? (alert ? toastAlert(ctx, message) : toast(ctx, message)) : replyInContext(ctx, message);
		if (target.kind === 's') {
			if (isGroup(ctx)) {
				await notify(`تأخیر ${formatDelay(minutes)} ثبت شد.`);
				return capturePrompt(
					ctx,
					{ targetChannelId: target.id, mode: 'source', delayMinutes: minutes, expiresAt: now + SESSION_TTL_SECONDS },
					'یک پست از کانال مبدأ، نام کاربری عمومی یا شناسهٔ عددی آن را بفرستید.',
				);
			}
			await startCaptureSession(db, {
				userId: ctx.from!.id,
				targetChannelId: target.id,
				mode: 'source',
				delayMinutes: minutes,
				expiresAt: now + SESSION_TTL_SECONDS,
			});
			const instruction = `تأخیر ${formatDelay(minutes)} ثبت شد؛ حالا یک پست از کانال مبدأ فوروارد کن.`;
			return ctx.callbackQuery ? toast(ctx, instruction) : replyTransient(ctx, db, instruction);
		}
		if (target.kind === 'r') {
			await setRuleDelay(db, target.id, minutes, now);
			await notify(`تأخیر روی ${formatDelay(minutes)} تنظیم شد.`);
			return openChannel(ctx, target.targetChannelId);
		}
		if (!(await reschedulePost(db, target.id, computePublishAt(now, minutes), now))) {
			return notify('این پست در وضعیت قابل زمان‌بندی نیست. اگر نتیجهٔ انتشار نامعلوم است، کانال را بررسی کن.', true);
		}
		await notify(`برای ${formatDelay(minutes)} دیگر زمان‌بندی شد.`);
		return openPost(ctx, target.id);
	}

	async function applyPreset(ctx: Context, scope: string, minutes: number) {
		const target = await delayTarget(ctx, scope);
		if (typeof target === 'string') return toast(ctx, target);
		const now = nowSeconds();
		if (!isValidDelayMinutes(minutes, now)) return toastAlert(ctx, 'این مدت قابل زمان‌بندی نیست.');
		if (!isGroup(ctx)) {
			const key = delayPromptKey(ctx.from!.id);
			const raw = await getSetting(db, key);
			if (raw && readDelayPrompt(raw)?.scope === scope) await consumeSetting(db, key, raw);
		}
		return applyDelay(ctx, target, minutes, now);
	}

	bot.callbackQuery(/^ps:ds:([rp]-?\d+):(\d+)$/, (ctx) => applyPreset(ctx, ctx.match[1]!, Number(ctx.match[2])));

	bot.callbackQuery(/^ps:dc:([rps]-?\d+)$/, async (ctx) => {
		if (!isGroup(ctx) && ctx.chat?.type !== 'private') return;
		const scope = ctx.match[1]!;
		const target = await delayTarget(ctx, scope, true);
		if (typeof target === 'string') return toastAlert(ctx, target);
		await toast(ctx, 'مدت را در پاسخ به پیام بعدی بنویس.');
		const label =
			target.kind === 'p'
				? `برای پست شمارهٔ ${toPersianDigits(target.id)}، از همین لحظه`
				: target.kind === 'r'
					? `برای پست‌های بعدیِ «${target.name}»`
					: `برای منبع جدید کانال «${(await getChannelByTelegramId(db, target.id))?.title ?? target.name}»`;
		if (isGroup(ctx)) return sendGroupInput(ctx, 'delay', { scope }, customDelayPromptText(label), SESSION_TTL_SECONDS * 1000);
		const prompt = await replyTransient(ctx, db, customDelayPromptText(label), { reply_markup: { force_reply: true } });
		await setSetting(
			db,
			delayPromptKey(ctx.from.id),
			JSON.stringify({
				scope,
				messageId: prompt.message_id,
				expiresAt: nowSeconds() + SESSION_TTL_SECONDS,
			} satisfies DelayPrompt),
		);
	});

	// ── مدیریت قانون‌ها ──
	bot.callbackQuery(/^ps:tog:(-?\d+)$/, async (ctx) => {
		const sourceId = Number(ctx.match[1]);
		const rule = await getSourceRule(db, sourceId);
		if (!rule) return toast(ctx, 'این منبع پیدا نشد.');
		if (!(await canManage(db, rule.targetChannelId, ctx.from?.id))) return toast(ctx, 'دسترسی ندارید.');

		await setRuleEnabled(db, sourceId, !rule.enabled, nowSeconds());
		await toast(ctx, rule.enabled ? 'منبع خاموش شد.' : 'منبع روشن شد.');
		return openChannel(ctx, rule.targetChannelId);
	});

	bot.callbackQuery(/^ps:rdel:(-?\d+)$/, async (ctx) => {
		const sourceId = Number(ctx.match[1]);
		const rule = await getSourceRule(db, sourceId);
		if (!rule) return toast(ctx, 'این منبع پیدا نشد.');
		if (!(await canManage(db, rule.targetChannelId, ctx.from?.id))) return toast(ctx, 'دسترسی ندارید.');

		await deleteSourceRule(db, sourceId);
		await toast(ctx, 'منبع حذف شد.');
		return openChannel(ctx, rule.targetChannelId);
	});

	// ── صف ──
	const openQueue = async (ctx: Context, channelId: number) => {
		const channel = channelId ? await getChannelByTelegramId(db, channelId) : null;
		if (!channel) return openHub(ctx);
		if (!(await canManage(db, channelId, ctx.from?.id))) return toast(ctx, 'دسترسی ندارید.');

		const now = nowSeconds();
		const posts = await listPendingPosts(db, channelId, 10);
		return renderScreen(ctx, queueText(posts, channel.title, now), queueKeyboard(posts, channelId));
	};

	bot.callbackQuery(/^ps:q:(-?\d+)$/, async (ctx) => {
		await openQueue(ctx, Number(ctx.match[1]));
	});

	/** صفحه‌ی جزئیات یک پست */
	const openPost = async (ctx: Context, postId: number) => {
		const post = await getPost(db, postId);
		if (!post) return toast(ctx, 'پست پیدا نشد.');
		if (!(await canManage(db, post.targetChannelId, ctx.from?.id))) return toast(ctx, 'دسترسی ندارید.');

		const channel = await getChannelByTelegramId(db, post.targetChannelId);
		const now = nowSeconds();
		return renderScreen(
			ctx,
			postDetailText(post, channel?.title ?? String(post.targetChannelId), now, !isGroup(ctx)),
			postDetailKeyboard(post, now),
		);
	};

	bot.callbackQuery(/^ps:p:(\d+)$/, async (ctx) => {
		await openPost(ctx, Number(ctx.match[1]));
	});

	// ── انتشار فوری ──
	bot.callbackQuery(/^ps:pub:(\d+)$/, async (ctx) => {
		const postId = Number(ctx.match[1]);
		const post = await getPost(db, postId);
		if (!post) return toast(ctx, 'پست پیدا نشد.');
		if (!(await canManage(db, post.targetChannelId, ctx.from?.id))) return toastAlert(ctx, 'دسترسی ندارید.');

		// همان مسیر کرون؛ پس هیچ مسیر دومی برای «ارسال به کانال» وجود ندارد
		const options = { nativeEnv: env };
		const execution = executionCtxStorage.getStore();
		if (execution && nativePublicUsername(env, post)) {
			await toast(
				ctx,
				isPrivateDialogId(post.previewChatId ?? post.createdBy)
					? 'درخواست انتشار ثبت شد؛ نتیجه در پیام پیش‌نمایش می‌آید.'
					: 'درخواست انتشار ثبت شد؛ وضعیت را در صف خصوصی بررسی کنید.',
			);
			execution.waitUntil(
				publishOne(schedulerApi(ctx), db, postId, nowSeconds(), options).catch(() =>
					console.warn('[publishQueue] manual publication failed'),
				),
			);
			return;
		}
		const result = await publishOne(schedulerApi(ctx), db, postId, nowSeconds(), options);

		if (result.status === 'published') {
			await toast(ctx, '✅ منتشر شد.');
			return openQueue(ctx, post.targetChannelId);
		}
		if (result.status === 'failed') {
			return toastAlert(ctx, 'انتشار ناموفق بود؛ جزئیات در صفحه‌ی پست است.');
		}
		if (result.status === 'missing') {
			return toastAlert(ctx, 'پست پیدا نشد.');
		}
		// `skipped` یعنی قفل گرفته نشد: پست یا همین حالا دارد می‌رود، یا قبلاً
		// منتشر/لغو شده و دیگر در صف نیست.
		return toast(ctx, 'این پست در وضعیت قابل‌انتشار نیست (در حال ارسال، یا منتشر/لغو شده).');
	});

	// ── ویرایش متن/کپشن ──
	bot.callbackQuery(/^ps:txt:(\d+)$/, async (ctx) => {
		const postId = Number(ctx.match[1]);
		const post = await getPost(db, postId);
		if (!post) return toast(ctx, 'پست پیدا نشد.');
		if (!(await canManage(db, post.targetChannelId, ctx.from?.id))) return toast(ctx, 'دسترسی ندارید.');

		const item = post.items.find((i) => (i.text ?? '').length > 0) ?? post.items[0];
		if (!item) return toast(ctx, 'این پست محتوایی برای ویرایش ندارد.');

		const field = item.kind === 'text' ? 'text' : 'caption';
		const now = nowSeconds();

		const editChatId = ctx.chat?.id ?? post.previewChatId ?? post.createdBy;
		if (editChatId === null) return toast(ctx, 'چت مقصد این پست پیدا نشد.');

		if (isGroup(ctx)) {
			await toast(ctx, 'متن تازه را در پاسخ به پیام بعدی بنویسید.');
			return sendGroupInput(
				ctx,
				'draft',
				{ postId, targetMessageId: item.sourceMessageId },
				awaitingEditText(field, item.text) + '\nبه همین پیام پاسخ دهید؛ اطلاعات محرمانه نفرستید.',
				SESSION_TTL_SECONDS * 1000,
				{ parse_mode: 'HTML' },
			);
		}
		await startEditSession(db, {
			postId,
			userId: ctx.from.id,
			chatId: editChatId,
			messageId: ctx.callbackQuery?.message?.message_id ?? 0,
			field,
			targetMessageId: item.sourceMessageId,
			expiresAt: now + SESSION_TTL_SECONDS,
		});

		return renderScreen(ctx, awaitingEditText(field, item.text), awaitingEditKeyboard(postId));
	});

	bot.callbackQuery(/^ps:txtcancel:(\d+)$/, async (ctx) => {
		const userId = ctx.from?.id;
		if (userId === undefined) return toast(ctx, 'شناسه‌ی کاربر پیدا نشد.');
		if (!isGroup(ctx)) await clearEditSession(db, userId);
		await openPost(ctx, Number(ctx.match[1]));
	});

	// ── لغو پست ──
	bot.callbackQuery(/^ps:del:(\d+)$/, async (ctx) => {
		const postId = Number(ctx.match[1]);
		const post = await getPost(db, postId);
		if (!post) return toast(ctx, 'پست پیدا نشد.');
		if (!(await canManage(db, post.targetChannelId, ctx.from?.id))) return toast(ctx, 'دسترسی ندارید.');

		await cancelPost(db, postId, nowSeconds());
		await toast(ctx, 'پست لغو شد.');
		return openQueue(ctx, post.targetChannelId);
	});

	// ── پیش‌نمایش اصل پست (کپی در چت ادمین) ──
	bot.callbackQuery(/^ps:view:(\d+)$/, async (ctx) => {
		const post = await getPost(db, Number(ctx.match[1]));
		if (!post) return toast(ctx, 'پست پیدا نشد.');
		if (!(await canManage(db, post.targetChannelId, ctx.from?.id))) return toast(ctx, 'دسترسی ندارید.');
		if (!post.sourceChannelId) return toast(ctx, 'این پست دستی است و نسخه‌ی اصلی در کانال ندارد.');

		const chatId = ctx.chat?.id;
		if (!chatId) return toast(ctx, 'چت پیدا نشد.');

		// منبع عمومی (بدون عضویت): بات نمی‌تواند کپی کند، پس لینک خود پست را می‌فرستیم
		if (post.sourceChannelId < -1_000_000 && post.sourceUsername) {
			const item = post.items[0];
			if (!item) return toast(ctx, 'این پست محتوایی ندارد.');
			await replyInContext(ctx, feedPostLink(post.sourceUsername, item.sourceMessageId), {
				link_preview_options: { is_disabled: false },
			});
			return toast(ctx, 'پیش‌نمایش ارسال شد.');
		}

		const first = post.items[0];
		if (!first) return toast(ctx, 'این پست محتوایی ندارد.');

		try {
			await ctx.api.copyMessage(chatId, post.sourceChannelId, first.sourceMessageId, isGroup(ctx) ? groupReplyOptions(ctx) : undefined);
			await toast(ctx, 'پیش‌نمایش ارسال شد.');
		} catch {
			await toastAlert(ctx, 'نسخه‌ی اصلی در کانال مبدأ پیدا نشد (شاید حذف شده باشد).');
		}
	});

	/**
	 * جلسه‌های «منتظر ورودی» همین پیام.
	 *
	 * هر پیام خصوصی از دو هندلر رد می‌شود (ویرایش متن، سپس فوروارد). قبلاً هر
	 * هندلر جدا سراغ جدول خودش می‌رفت. حالا یک کوئری زده می‌شود و نتیجه فقط تا
	 * پایان همین update در `WeakMap` می‌ماند — نه کش سراسری، نه نشت بین کاربران.
	 */
	const sessionCache = new WeakMap<Context, ReturnType<typeof findUserSessions>>();
	const loadSessions = (ctx: Context, userId: number, now: number) => {
		let pending = sessionCache.get(ctx);
		if (!pending) {
			pending = findUserSessions(db, userId, now);
			sessionCache.set(ctx, pending);
		}
		return pending;
	};

	// The custom delay prompt never captures an ordinary message or a different feature's input.
	bot.on('message:text', async (ctx, next) => {
		const reply = ctx.message.reply_to_message;
		if (isGroup(ctx)) {
			const prompt = groupInputData<Pick<DelayPrompt, 'scope'>>(ctx, 'delay');
			if (!prompt) return next();
			const text = ctx.message.text.trim();
			if (/^\/cancel(?:@\w+)?$/i.test(text)) {
				if (await takeGroupInput(ctx, 'delay')) await replyInContext(ctx, 'تأخیر سفارشی لغو شد؛ چیزی تغییر نکرد.');
				return;
			}
			const target = await delayTarget(ctx, prompt.scope, true);
			if (typeof target === 'string') return replyInContext(ctx, target);
			const now = nowSeconds();
			const minutes = parseDelayInput(text, now);
			if (minutes === null) return replyInContext(ctx, `این مدت پذیرفته نشد. ${CUSTOM_DELAY_INSTRUCTIONS}`);
			if (await takeGroupInput(ctx, 'delay')) return applyDelay(ctx, target, minutes, now);
			return;
		}
		if (ctx.chat.type !== 'private' || reply?.from?.id !== ctx.me.id || !reply.text?.startsWith(`${CUSTOM_DELAY_HEADING}\n`)) {
			return next();
		}
		const text = ctx.message.text.trim();
		const cancel = /^\/cancel(?:@\w+)?$/i.test(text);
		if (text.startsWith('/') && !cancel) return next();
		const key = delayPromptKey(ctx.from.id);
		const raw = await getSetting(db, key);
		const prompt = readDelayPrompt(raw);
		const now = nowSeconds();
		const staleMessage = 'این درخواست دیگر فعال نیست؛ دوباره «تأخیر سفارشی» را بزن.';
		if (!raw || !prompt || prompt.messageId !== reply.message_id) return replyTransient(ctx, db, staleMessage);
		if (prompt.expiresAt <= now) {
			await consumeSetting(db, key, raw);
			return replyTransient(ctx, db, staleMessage);
		}
		if (cancel) {
			return (await consumeSetting(db, key, raw))
				? replyInContext(ctx, 'تأخیر سفارشی لغو شد؛ چیزی تغییر نکرد.')
				: replyTransient(ctx, db, staleMessage);
		}
		const target = await delayTarget(ctx, prompt.scope, true);
		if (typeof target === 'string') {
			await consumeSetting(db, key, raw);
			return replyInContext(ctx, target);
		}
		const minutes = parseDelayInput(text, now);
		if (minutes === null) return replyTransient(ctx, db, `این مدت پذیرفته نشد. حداقل ۱ دقیقه وارد کن. ${CUSTOM_DELAY_INSTRUCTIONS}`);
		if (!(await consumeSetting(db, key, raw))) return replyTransient(ctx, db, staleMessage);
		return applyDelay(ctx, target, minutes, now);
	});

	// ── دریافت متن ویرایش‌شده ──
	// بعد از handler مربوط به pendingInput در menu ثبت می‌شود، پس فقط وقتی
	// menu آن را مصرف نکند به اینجا می‌رسیم.
	bot.on('message:text', async (ctx: Context, next: () => Promise<void>) => {
		const userId = ctx.from?.id;
		const group = isGroup(ctx);
		if (!userId || (!group && ctx.chat?.type !== 'private')) return next();
		const session = group
			? groupInputData<{ postId: number; targetMessageId: number }>(ctx, 'draft')
			: (await loadSessions(ctx, userId, nowSeconds())).edit;
		const close = async () => (group ? takeGroupInput(ctx, 'draft') : (await clearEditSession(db, userId), true));
		if (!session) return next();

		const text = ctx.message?.text ?? '';
		if (text.startsWith('/cancel')) {
			if (await close()) await openPost(ctx, session.postId);
			return;
		}
		if (text.startsWith('/')) {
			await close();
			return next();
		}

		const post = await getPost(db, session.postId);
		if (!post) {
			await close();
			return toast(ctx, 'این پست دیگر وجود ندارد.');
		}
		if (!(await canManage(db, post.targetChannelId, userId))) {
			await close();
			return toast(ctx, 'دسترسی به این کانال را از دست داده‌اید.');
		}

		// قالب‌بندی کاربر (بولد/لینک/اسپویلر) حفظ می‌شود: خودِ entities را ذخیره می‌کنیم
		// و در زمان ارسال با پارامتر entities می‌فرستیم — نه HTML دست‌ساز.
		const entities = ctx.message?.entities ?? null;
		if (group && !(await close())) return;
		await updateItemContent(db, session.postId, session.targetMessageId, { text, entities }, nowSeconds());
		if (!group) await close();

		const hasPrivatePreview = isPrivateDialogId(post.previewChatId ?? post.createdBy);
		await replyInContext(
			ctx,
			hasPrivatePreview
				? '✅ ذخیره شد. پیش‌نمایش به‌روز شد؛ همین متن در کانال منتشر می‌شود.'
				: '✅ ذخیره شد. متن تازه را می‌توانید در صف خصوصی ببینید.',
		);
		await notifyQueued(schedulerApi(ctx), db, session.postId, nowSeconds());
		if (group) await openPost(ctx, session.postId);
		return;
	});

	// ── فوروارد برای «افزودن منبع» یا «کپی دستی» ──
	bot.on('message', async (ctx: Context, next: () => Promise<void>) => {
		const userId = ctx.from?.id;
		const group = isGroup(ctx);
		if (!userId || (!group && ctx.chat?.type !== 'private')) return next();

		const now = nowSeconds();
		const message = ctx.message;
		const groupId = message?.media_group_id && groupAlbumId(ctx, message.media_group_id);
		if (message && groupId) {
			const existing = await findManualAlbum(db, userId, groupId);
			if (existing) {
				if (!(await canManage(db, existing.targetChannelId, userId))) {
					await cancelPost(db, existing.id, now);
					return;
				}
				const result = await captureManualAlbum(db, message, groupId, userId, null, now);
				if (result.action === 'late-album-item') {
					console.warn(`[postScheduler] forwarded album item arrived after queue item ${result.postId} stopped accepting media`);
				}
				return;
			}
		}
		const session = group ? groupInputData<CaptureSession>(ctx, 'capture') : (await loadSessions(ctx, userId, now)).capture;
		const close = async () => (group ? takeGroupInput(ctx, 'capture') : (await clearCaptureSession(db, userId), true));
		if (!session) return next();

		// دستورها جلسه را نمی‌شکنند: `/cancel` جلسه را می‌بندد و بقیه‌ی دستورها
		// به فیچرهای خودشان می‌رسند (وگرنه «/cancel را بزن» در متن بی‌اثر بود).
		const incoming = ctx.message?.text ?? '';
		if (incoming.startsWith('/')) {
			if (/^\/cancel(?:@\w+)?(?:\s|$)/i.test(incoming)) {
				if (!(await close())) return;
				return replyInContext(ctx, 'لغو شد. هر وقت خواستی از /schedule دوباره شروع کن.');
			}
			return next();
		}

		if (!(await canManage(db, session.targetChannelId, userId))) {
			await close();
			return replyInContext(ctx, '⛔️ دسترسی به کانال مقصد را از دست داده‌اید.');
		}

		const channel = await getChannelByTelegramId(db, session.targetChannelId);
		const targetTitle = channel?.title ?? String(session.targetChannelId);

		// حالت X: کاربر باید handle حساب را بفرستد
		if (session.mode === 'x') {
			if (!isXSourcesEnabled(env)) {
				await close();
				return replyInContext(ctx, X_SUSPENDED_MESSAGE, { parse_mode: 'HTML' });
			}

			const result = await registerXSource(
				userId,
				session.targetChannelId,
				queueRecipient(ctx),
				ctx.message?.text ?? '',
				session.delayMinutes,
			);

			if (result.ok === false) {
				// اگر فقط آدرس اشتباه بود، جلسه باز می‌ماند؛ اگر پیکربندی سرور
				// ناقص است، جلسه را می‌بندیم تا کاربر سردرگم نشود.
				if (result.message.includes('X_BEARER_TOKEN')) {
					await close();
					return replyInContext(ctx, result.message, { parse_mode: 'HTML' });
				}
				return result.invalidInput
					? replyTransient(ctx, db, result.message, { parse_mode: 'HTML' })
					: replyInContext(ctx, result.message, { parse_mode: 'HTML' });
			}

			await close();
			await replyInContext(ctx, xSourceAddedText(result.handle, targetTitle, session.delayMinutes), {
				parse_mode: 'HTML',
			});
			return openChannel(ctx, session.targetChannelId);
		}

		// حالت ۰: منبع عمومی — کاربر باید @یوزرنیم بفرستد
		if (session.mode === 'public') {
			const text = (ctx.message?.text ?? '').trim();
			const result = await registerPublicSource(
				userId,
				session.targetChannelId,
				queueRecipient(ctx),
				text,
				session.delayMinutes,
				group ? close : undefined,
			);
			if (result.ok === false) {
				// جلسه باز می‌ماند تا کاربر آدرس درست را بفرستد (یا /cancel بزند)
				return result.invalidInput ? replyTransient(ctx, db, result.message) : replyInContext(ctx, result.message);
			}

			await close();
			await replyInContext(ctx, publicSourceAddedText(`@${normalizeUsername(text)}`, targetTitle, session.delayMinutes));
			return openChannel(ctx, session.targetChannelId);
		}

		// حالت ۱: ثبت منبع — از فوروارد می‌فهمیم کانال مبدأ کدام است
		if (session.mode === 'source') {
			const source = group ? await getGroupChannelReference(ctx) : getForwardedChannel(ctx.message);
			if (!source) {
				if (group)
					return replyInContext(ctx, 'کانال پیدا نشد. در پاسخ به درخواست اصلی، پست، نام کاربری عمومی یا شناسهٔ عددی کانال را بفرستید.');
				return replyTransient(ctx, db, '❌ این پیام از یک کانال فوروارد نشده است.\nیک پست از کانال مبدأ را فوروارد کن، یا /cancel را بزن.');
			}

			// شرط سخت: بات باید ادمین کانال مبدأ باشد تا پست‌ها را ببیند
			try {
				const me = ctx.me ?? (await ctx.api.getMe());
				const botMember = await ctx.api.getChatMember(source.id, me.id);
				if (botMember.status !== 'administrator' && botMember.status !== 'creator') {
					// اگر کانال عمومی است، راه دوم را پیشنهاد می‌دهیم (پیش‌نمایش وب)
					if (source.username && isValidChannelUsername(source.username)) {
						const kb = new InlineKeyboard()
							.text('🌐 افزودن بدون عضویت', `ps:usepub:${session.targetChannelId}:${source.username}`)
							.success()
							.row()
							.text('🔙 بازگشت', `ps:c:${session.targetChannelId}`)
							.danger();
						return replyInContext(
							ctx,
							`بات در کانال «${source.title}» ادمین نیست.\n\n` +
								'دو راه داری:\n' +
								'۱. بات را در آن کانال ادمین کن (کامل‌ترین حالت: هر نوع محتوایی کپی می‌شود).\n' +
								`۲. همین کانال را «بدون عضویت» وصل کن؛ چون عمومی است (@${source.username})، پست‌هایش از پیش‌نمایش وب خوانده می‌شود (فقط متن/عکس/ویدیوی کوچک).`,
							{ reply_markup: kb },
						);
					}
					return replyInContext(ctx, `❌ بات در کانال «${source.title}» ادمین نیست.\nاول بات را ادمین کن، بعد دوباره فوروارد کن.`);
				}
			} catch (err) {
				console.error('[postScheduler] getChatMember failed:', err);
				return replyInContext(ctx, '❌ نتوانستم وضعیت بات در کانال مبدأ را بررسی کنم. مطمئن شو بات ادمین آن کانال است.');
			}

			const now = nowSeconds();
			if (group && !(await close())) return;
			await saveSourceRule(db, {
				sourceChannelId: source.id,
				sourceTitle: source.title ?? null,
				sourceUsername: source.username ?? null,
				targetChannelId: session.targetChannelId,
				delayMinutes: session.delayMinutes,
				addedBy: userId,
				notifyChatId: queueRecipient(ctx),
				now,
			});
			await close();

			await replyInContext(
				ctx,
				`✅ کانال مبدأ «${source.title}» ثبت شد.\nتأخیر: ${formatDelay(session.delayMinutes)}\n\n` +
					'از این به بعد هر پست تازه‌ای در آن کانال، پیش از انتشار برایت فرستاده می‌شود.',
			);
			return openChannel(ctx, session.targetChannelId);
		}

		// حالت ۲: فوروارد یک آلبوم، چند update جدا از هم دارد. پیش‌نمایش را کرون پس از پایان جمع‌آوری می‌فرستد.
		if (!message) {
			await close();
			return replyInContext(ctx, '⛔️ پیامی برای کپی پیدا نشد.');
		}
		if (groupId) {
			const result = await captureManualAlbum(
				db,
				message,
				groupId,
				userId,
				session,
				now,
				group ? groupInputRef(ctx, 'capture') : undefined,
			);
			if (result.action === 'collecting' && result.isNew) {
				await replyTransient(ctx, db, '⏳ آلبوم در حال جمع‌آوری است. پیش‌نمایش بعد از جمع‌آوری می‌رسد.');
			}
			return;
		}

		const reason = unsupportedReason(message);
		if (reason) {
			await close();
			return replyInContext(ctx, `⛔️ این نوع پست (${reason}) پشتیبانی نمی‌شود.`);
		}

		const item = extractPostItem(message);
		if (!item) {
			await close();
			return replyInContext(ctx, '⛔️ از این پیام محتوایی برای کپی پیدا نشد.');
		}

		if (group && !(await close())) return;
		const queued = await queueManualPost(db, [item], {
			targetChannelId: session.targetChannelId,
			delayMinutes: session.delayMinutes,
			createdBy: userId,
			now,
		});
		await close();

		if (!queued) return replyInContext(ctx, '⚠️ ثبت نشد؛ دوباره تلاش کن.');

		await notifyQueued(schedulerApi(ctx), db, queued.postId, now);
		if (group) {
			await replyInContext(ctx, `✅ ثبت شد برای «${targetTitle}». تأخیر: ${formatDelay(session.delayMinutes)}`);
			return openPost(ctx, queued.postId);
		}
		return replyInContext(ctx, `✅ ثبت شد برای «${targetTitle}». تأخیر: ${formatDelay(session.delayMinutes)}`);
	});

	// ── پست‌های تازه‌ی کانال مبدأ ──
	// نکته: عمداً `next()` صدا زده می‌شود تا فیچر پسوند (که بعد از این ثبت می‌شود)
	// همچنان کار کند. کپی از متنِ پیش از پسوند انجام می‌شود، که مطلوب است.
	bot.on(['channel_post', 'edited_channel_post'], async (ctx: Context, next: () => Promise<void>) => {
		try {
			const message = ctx.channelPost ?? ctx.editedChannelPost;
			const now = nowSeconds();

			if (message && ctx.editedChannelPost) {
				const outcome = await applySourceEdit(db, message, now);
				if (outcome.action === 'updated' && !outcome.published) {
					await notifyQueued(schedulerApi(ctx), db, outcome.postId, now);
				}
			} else if (message) {
				const outcome = await captureSourcePost(db, message, now);
				if (outcome.action === 'unsupported') {
					console.log(`[postScheduler] unsupported post from ${message.chat?.id}: ${outcome.reason}`);
				} else if (outcome.action === 'late-album-item') {
					console.warn(`[postScheduler] album item arrived after queue item ${outcome.postId} stopped accepting media`);
				} else if (outcome.action === 'queued') {
					// پیش‌نمایش برای سازنده‌ی قانون (چت خصوصی خودش)
					await notifyQueued(schedulerApi(ctx), db, outcome.postId, now);
				}
			}
		} catch (err) {
			// خطا را لاگ می‌کنیم ولی نمی‌بلعیم: `bot.catch` آن را گزارش می‌کند و
			// به کاربر پیام می‌دهد. قبلاً `return next()` داخل `finally` استثنا را
			// دور می‌ریخت و هیچ‌کس خبردار نمی‌شد.
			console.error('[postScheduler] channel post handling failed:', err);
			throw err;
		}

		// این `next()` باید برای **همه‌ی** مسیرهای غیرخطا اجرا شود، نه فقط مسیر
		// «پست تازه‌ی صف‌شده»: فیچر پسوند بعد از این ثبت می‌شود و ویرایش پست هم
		// باید به آن برسد (وگرنه «stamp نامعتبر ⇒ پسوند دوباره» روی ویرایش‌ها
		// کار نمی‌کند). به همین دلیل مسیرها `return` نمی‌کنند.
		await next();
	});
}
