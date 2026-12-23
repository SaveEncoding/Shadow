/**
 * انتشار یک پست از صف در کانال مقصد.
 *
 * طراحی دو مرحله‌ای (مثل «نقشه‌ی اجرا» در معماری مدیا):
 *   ۱. `buildPublishPlan` کاملاً خالص است و فقط می‌گوید «چه متدی با چه آرگومان‌هایی».
 *   ۲. `executePublishPlan` آن را روی کلاینت تلگرام اجرا می‌کند.
 *
 * چرا دوباره از file_id ارسال می‌کنیم و از `copyMessage` استفاده نمی‌کنیم؟
 *   - `copyMessage` اجازه‌ی تغییر **متن** را نمی‌دهد (فقط کپشن)، پس ویرایش ادمین بی‌اثر می‌شد.
 *   - اگر پست مبدأ حذف شود، `copyMessage` شکست می‌خورد؛ file_id مستقل از پیام مبدأ است.
 *   - یک مسیر کد به‌جای دو مسیر (کپی دست‌نخورده و ارسال ویرایش‌شده).
 */

import type { InputFile } from 'grammy';
import type { PostItem, QueuePost } from '../../core/schedule/types.js';
import { MAX_CAPTION_LENGTH, splitTextWithEntities } from '../../core/text/split.js';
import type { HtmlTextEntity } from '../../core/text/htmlToEntities.js';

/** حداقل رابطی که از کلاینت تلگرام لازم داریم (تا در تست قابل جایگزینی باشد) */
export interface PublisherApi {
	sendMessage(chatId: number, text: string, other?: Record<string, unknown>): Promise<{ message_id: number }>;
	sendPhoto(chatId: number, photo: string, other?: Record<string, unknown>): Promise<{ message_id: number }>;
	sendVideo(chatId: number, video: string, other?: Record<string, unknown>): Promise<{ message_id: number }>;
	sendDocument(chatId: number, document: string, other?: Record<string, unknown>): Promise<{ message_id: number }>;
	sendAudio(chatId: number, audio: string, other?: Record<string, unknown>): Promise<{ message_id: number }>;
	sendVoice(chatId: number, voice: string, other?: Record<string, unknown>): Promise<{ message_id: number }>;
	sendAnimation(chatId: number, animation: string, other?: Record<string, unknown>): Promise<{ message_id: number }>;
	sendSticker(chatId: number, sticker: string, other?: Record<string, unknown>): Promise<{ message_id: number }>;
	sendMediaGroup(chatId: number, media: unknown[], other?: Record<string, unknown>): Promise<Array<{ message_id: number }>>;
}

/** متدهای تلگرامی که برای ارسال استفاده می‌کنیم */
export type SendMethod =
	| 'sendMessage'
	| 'sendPhoto'
	| 'sendVideo'
	| 'sendDocument'
	| 'sendAudio'
	| 'sendVoice'
	| 'sendAnimation'
	| 'sendSticker'
	| 'sendMediaGroup';

/** یک فراخوانی واقعیِ تلگرام (همه‌ی مراحل یک `sequence` از همین نوع‌اند) */
export type SingleStepPlan = { method: SendMethod; args: unknown[]; items: number };

export type PublishPlan =
	| SingleStepPlan
	/** چند پیام پشت‌سرهم (متن بلندتر از سقف تلگرام، یا کپشن + ادامه‌ی متن) */
	| { method: 'sequence'; steps: SingleStepPlan[]; items: number }
	| { method: 'unsupported'; reason: string; items: number };

/** نتیجه‌ی اجرای نقشه؛ `ok: false` همراه با متن و کد خطای تلگرام */
export interface PublishResult {
	ok: boolean;
	messageId: number | null;
	error: string | null;
	errorCode: number | null;
	/**
	 * توضیح فارسی برای ادمین وقتی پست منتشر شده ولی **کامل** نبوده است
	 * (مثلاً استفاده از مسیر آپلود مستقیم).
	 */
	note: string | null;
	/**
	 * `true` وقتی معلوم نیست پیام به کانال رسیده یا نه (خطای شبکه/۵xx بعد از ارسالِ
	 * آپلود، یا آلبومی که فقط بخشی از قدم‌هایش رفته). چنین پستی خودکار دوباره
	 * فرستاده نمی‌شود تا تکراری منتشر نشود.
	 */
	uncertain?: boolean;
}

const SINGLE_MEDIA_METHOD: Record<string, SendMethod> = {
	photo: 'sendPhoto',
	video: 'sendVideo',
	document: 'sendDocument',
	audio: 'sendAudio',
	voice: 'sendVoice',
	animation: 'sendAnimation',
	sticker: 'sendSticker',
};

/**
 * مرجعی که تلگرام برای رسانه می‌پذیرد:
 *   ۱. `file_id` (حالت ادمین؛ پایدارترین راه)
 *   ۲. `sourceUrl` (حالت پیش‌نمایش وب، وقتی نشد فایل را به تلگرام بدهیم)
 */
export function mediaRef(item: PostItem): string | null {
	if (item.fileId) return item.fileId;
	const raw = item.extra ?? {};
	const url = raw.sourceUrl;
	return typeof url === 'string' && url.length > 0 ? url : null;
}

/** entities آیتم به شکل قابل‌استفاده برای شکستن متن */
function entityList(item: PostItem): HtmlTextEntity[] {
	return (item.entities ?? []) as HtmlTextEntity[];
}

function mediaExtra(item: PostItem): Record<string, unknown> {
	const extra: Record<string, unknown> = {};
	const raw = item.extra ?? {};
	if (typeof raw.width === 'number') extra.width = raw.width;
	if (typeof raw.height === 'number') extra.height = raw.height;
	if (typeof raw.duration === 'number') extra.duration = raw.duration;
	if (item.kind === 'video') extra.supports_streaming = true;
	return extra;
}

/**
 * نقشه‌ی ارسال. خروجی خالص است: هیچ I/O ندارد.
 * @param post پست صف (آیتم‌ها مرتب‌شده)
 * @param targetChannelId کانال مقصد
 */
function textPlan(chatId: number, text: string, entities: unknown[]): SingleStepPlan {
	const other: Record<string, unknown> = {};
	if (entities.length > 0) other.entities = entities;
	return { method: 'sendMessage', args: [chatId, text, other], items: 1 };
}

export function buildPublishPlan(post: QueuePost, targetChannelId: number, uploaded?: readonly InputFile[]): PublishPlan {
	const items = post.items;
	if (uploaded && (uploaded.length !== items.length || items.some((item, i) => item.kind === 'text' || !uploaded[i]))) {
		return { method: 'unsupported', reason: 'رسانه‌های پست کامل نیستند.', items: items.length };
	}
	const refAt = (item: PostItem, i: number) => uploaded?.[i] ?? mediaRef(item);

	if (items.length === 0) {
		return { method: 'unsupported', reason: 'این پست محتوای قابل ارسالی ندارد.', items: 0 };
	}

	const first = items[0]!;
	if (post.mediaGroupId !== null && items.length === 1) {
		return { method: 'unsupported', reason: 'از آلبوم فقط یک آیتم دریافت شد؛ آلبوم ناقص ارسال نمی‌شود.', items: 1 };
	}

	// ── پست تک‌آیتمی متنی ──
	if (items.length === 1 && first.kind === 'text') {
		const text = first.text ?? '';
		if (!text.trim()) {
			return { method: 'unsupported', reason: 'متن پست خالی است.', items: 1 };
		}
		const parts = splitTextWithEntities(text, entityList(first));
		if (parts.length === 1) {
			const part = parts[0]!;
			return textPlan(targetChannelId, part.text, part.entities as unknown[]);
		}
		return {
			method: 'sequence',
			items: 1,
			steps: parts.map((part) => textPlan(targetChannelId, part.text, part.entities as unknown[])),
		};
	}

	// ── پست تک‌آیتمی رسانه‌ای ──
	if (items.length === 1) {
		const method = SINGLE_MEDIA_METHOD[first.kind];
		const ref = refAt(first, 0);
		if (!method || !ref) {
			return { method: 'unsupported', reason: 'این نوع رسانه پشتیبانی نمی‌شود.', items: 1 };
		}
		const other: Record<string, unknown> = { ...mediaExtra(first) };

		// کپشن سقف ۱۰۲۴ کاراکتر دارد؛ باقی متن در پیام بعدی می‌آید (نه اینکه گم شود)
		const captionParts = first.text && first.text.trim() ? splitTextWithEntities(first.text, entityList(first), MAX_CAPTION_LENGTH) : [];
		const caption = captionParts[0];
		if (caption) {
			other.caption = caption.text;
			if (caption.entities.length > 0) other.caption_entities = caption.entities;
		}

		const plan: SingleStepPlan = { method, args: [targetChannelId, ref, other], items: 1 };
		const overflow = captionParts.slice(1);
		if (overflow.length === 0) return plan;
		return {
			method: 'sequence',
			items: 1,
			steps: [plan, ...overflow.map((part) => textPlan(targetChannelId, part.text, part.entities))],
		};
	}

	// ── آلبوم (۲ تا ۱۰ آیتم) ──
	if (items.length > 10) {
		return { method: 'unsupported', reason: 'آلبوم بیش از ۱۰ آیتم دارد.', items: items.length };
	}

	const compatible =
		items.every((item) => item.kind === 'photo' || item.kind === 'video') ||
		items.every((item) => item.kind === 'document') ||
		items.every((item) => item.kind === 'audio');
	if (!compatible) {
		return { method: 'unsupported', reason: 'انواع رسانهٔ آلبوم برای ارسال یکجا با هم سازگار نیستند.', items: items.length };
	}

	const missingRef = items.find((item, i) => !refAt(item, i));
	if (missingRef) {
		return { method: 'unsupported', reason: 'یکی از رسانه‌های آلبوم مرجعی برای ارسال ندارد.', items: items.length };
	}

	// تلگرام در آلبوم فقط کپشنِ **اولین** آیتم را نشان می‌دهد؛ کپشن آیتم‌های بعدی
	// هرگز دیده نمی‌شود ولی سرور آن‌ها را پردازش می‌کند: هر لینکی که در آن‌ها باشد
	// یعنی یک تلاش تازه برای ساختن پیش‌نمایش، و اگر تلگرام نتواند آن را بگیرد،
	// پاسخ `WEBPAGE_CURL_FAILED` می‌دهد و **کل آلبوم** رد می‌شود. پس کپشن را فقط
	// روی آیتم اول می‌نشانیم — همان کاری که در مسیر پولینگ وب (`pollSources.js`)
	// هنگام ذخیره‌ی پست انجام می‌شود.
	//
	// اگر آیتم اول متنی نداشته باشد، اولین کپشنِ غیرخالی را بالا می‌کشیم تا متن
	// پست بی‌دلیل گم نشود.
	const captionSource = items.find((item) => (item.text ?? '').trim().length > 0) ?? null;
	const captionParts = captionSource?.text ? splitTextWithEntities(captionSource.text, entityList(captionSource), MAX_CAPTION_LENGTH) : [];
	const albumCaption = captionParts[0] ?? null;

	const media = items.map((item, index) => {
		const type = item.kind;
		const entry: Record<string, unknown> = { type, media: refAt(item, index) };
		if (index === 0 && albumCaption) {
			// سقف کپشن ۱۰۲۴ است؛ بیشتر از آن در پیام جدا نمی‌گنجد
			entry.caption = albumCaption.text;
			if (albumCaption.entities.length > 0) entry.caption_entities = albumCaption.entities;
		}
		if (type === 'video') {
			const raw = item.extra ?? {};
			if (typeof raw.width === 'number') entry.width = raw.width;
			if (typeof raw.height === 'number') entry.height = raw.height;
			if (typeof raw.duration === 'number') entry.duration = raw.duration;
			entry.supports_streaming = true;
		}
		return entry;
	});

	return { method: 'sendMediaGroup', args: [targetChannelId, media, {}], items: items.length };
}

/**
 * خطاهایی که یعنی تلگرام نتوانست یک URL را خودش بگیرد.
 *
 * `WEBPAGE_CURL_FAILED` معروف‌ترینِ آن‌هاست: سرور تلگرام سراغ URL رفته (برای
 * دانلود رسانه یا ساختن پیش‌نمایش لینک) و شکست خورده — معمولاً ۴۰۳ یا تایم‌اوت
 * برای User-Agentِ خودش. کدش ۴۰۰ است، پس در حلقه‌ی انتشار «غیرقابل تلاش مجدد»
 * حساب می‌شود و پست برای همیشه می‌شکست.
 */
const UNFETCHABLE_URL_ERRORS = /WEBPAGE_(CURL_FAILED|MEDIA_EMPTY|NOT_FOUND|URL_INVALID)|failed to get http url content/i;

export function isUnfetchableUrlError(message: string | null): boolean {
	return message !== null && UNFETCHABLE_URL_ERRORS.test(message);
}

/** استخراج کد/متن خطای تلگرام به شکل یکسان */
export function describeTelegramError(err: unknown): { message: string; code: number | null } {
	const anyErr = err as { description?: string; message?: string; error_code?: number; name?: string } | null;
	const message = anyErr?.description || anyErr?.message || (anyErr?.name ? String(anyErr.name) : '') || 'خطای نامشخص تلگرام';
	const code = typeof anyErr?.error_code === 'number' ? anyErr.error_code : null;
	return { message, code };
}

/**
 * اجرای نقشه روی کلاینت. خطاها گرفته و به شکل ساختاری برگردانده می‌شوند
 * تا حلقه‌ی کرون هرگز با یک پست خراب متوقف نشود.
 */
/**
 * مسیر جایگزین وقتی تلگرام قطعاً (HTTP 400) نتوانسته لینکِ رسانه را بگیرد و چیزی
 * ارسال نشده است. `null` یعنی جایگزینی در کار نیست و همان خطا گزارش می‌شود.
 */
export type UnfetchableFallback = (plan: PublishPlan) => Promise<PublishResult | null>;

export async function executePublishPlan(api: PublisherApi, plan: PublishPlan, fallback?: UnfetchableFallback): Promise<PublishResult> {
	if (plan.method === 'unsupported') {
		return { ok: false, messageId: null, error: plan.reason, errorCode: null, note: null };
	}

	// چند پیام: اگر یکی شکست بخورد، همان شکست برگردانده می‌شود تا ادمین بداند
	// پست ناقص منتشر شده (نسبت به سکوت، صادقانه‌تر است).
	if (plan.method === 'sequence') {
		let firstId: number | null = null;
		for (const step of plan.steps) {
			const result = await executePlanOnce(api, step);
			if (!result.ok) {
				if (firstId === null && fallback && result.errorCode === 400 && isUnfetchableUrlError(result.error)) {
					const alt = await fallback(plan);
					if (alt) return alt;
				}
				// بخشی از پست رفته؛ تکرارِ خودکار پیام اول را تکراری می‌کند
				return {
					ok: false,
					messageId: firstId,
					error: result.error,
					errorCode: result.errorCode,
					note: result.note,
					uncertain: firstId !== null || result.uncertain === true,
				};
			}
			if (firstId === null) firstId = result.messageId;
		}
		return { ok: firstId !== null, messageId: firstId, error: null, errorCode: null, note: null };
	}

	const result = await executePlanOnce(api, plan);

	// فقط وقتی تلگرام با ۴۰۰ به‌طور قطعی درخواست را رد کرد، همان آلبوم کامل را با آپلود امتحان می‌کنیم.
	// اگر دانلود ممکن نبود، هیچ آلبوم ناقص یا تک‌رسانه‌ای به مقصد نمی‌فرستیم.
	if (!result.ok && fallback && result.errorCode === 400 && isUnfetchableUrlError(result.error)) {
		const alt = await fallback(plan);
		if (alt) return alt;
	}

	return result;
}

async function executePlanOnce(api: PublisherApi, plan: SingleStepPlan): Promise<PublishResult> {
	try {
		const fn = (api as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>)[plan.method];
		if (typeof fn !== 'function') {
			return { ok: false, messageId: null, error: `متد ${plan.method} در کلاینت موجود نیست.`, errorCode: null, note: null };
		}
		const result = (await fn.apply(api, plan.args)) as { message_id?: number } | Array<{ message_id?: number }>;
		if (
			plan.method === 'sendMediaGroup' &&
			(!Array.isArray(result) || result.length !== plan.items || !result.every((entry) => Number.isInteger(entry?.message_id)))
		) {
			return {
				ok: false,
				messageId: null,
				error: 'تعداد پیام‌های تأییدشدهٔ آلبوم با تعداد آیتم‌ها یکی نیست.',
				errorCode: null,
				note: null,
				uncertain: true,
			};
		}
		const messageId = Array.isArray(result) ? (result[0]?.message_id ?? null) : (result?.message_id ?? null);
		return { ok: true, messageId: messageId === null ? null : Number(messageId), error: null, errorCode: null, note: null };
	} catch (err) {
		const { message, code } = describeTelegramError(err);
		const uncertain = plan.method === 'sendMediaGroup' && (code === null || code >= 500);
		return { ok: false, messageId: null, error: message, errorCode: code, note: null, ...(uncertain ? { uncertain } : {}) };
	}
}

/** میان‌بر: نقشه + اجرا */
export async function publishPost(api: PublisherApi, post: QueuePost, targetChannelId: number) {
	const plan = buildPublishPlan(post, targetChannelId);
	return executePublishPlan(api, plan);
}
