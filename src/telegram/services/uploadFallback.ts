/**
 * مسیر جایگزینِ انتشار: وقتی تلگرام نتوانست لینک رسانه را خودش بگیرد، Shadow
 * همان فایل را از میزبانِ مجاز دانلود می‌کند و خودِ فایل را به تلگرام می‌دهد.
 *
 * چه چیزی عوض می‌شود؟ فقط مرجعِ آیتم‌هایی که URL هستند (به‌جای لینک، `InputFile`).
 * آیتم‌های دارای `file_id`، ترتیب آیتم‌ها، کپشن‌ها و بقیه‌ی گزینه‌ها دست‌نخورده می‌مانند.
 *
 * این مسیر فقط وقتی اجرا می‌شود که شکستِ اول قطعاً «ارسال نشد» باشد (HTTP 400
 * از تلگرام؛ آلبوم یک‌جا رد می‌شود)؛ پس دوباره ارسال‌کردن پست تکراری نمی‌سازد.
 */

import { InputFile } from 'grammy';
import { MAX_POST_DOWNLOAD_BYTES, downloadTrustedMedia, type DownloadFailureReason, type MediaKind } from './mediaDownload.js';
import type { PublishPlan, SingleStepPlan } from './postPublisher.js';

/** شکستِ دانلود یک آیتم؛ عمداً شاملِ لینک یا متن خطای خام نیست */
export interface DownloadFailure {
	/** شماره‌ی آیتم در پست (از ۱) */
	position: number;
	reason: DownloadFailureReason;
	status: number | null;
}

export type UploadPlanOutcome =
	| { kind: 'not-applicable' }
	| { kind: 'download-failed'; failures: DownloadFailure[] }
	| { kind: 'ready'; plan: PublishPlan; uploaded: number };

const SINGLE_METHOD_KIND: Record<string, MediaKind> = { sendPhoto: 'photo', sendVideo: 'video' };

function isUrl(value: unknown): value is string {
	return typeof value === 'string' && /^https?:\/\//i.test(value);
}

interface Slot {
	position: number;
	kind: MediaKind;
	url: string;
	assign: (file: InputFile) => void;
}

/** آیتم‌های URL-محور که می‌شود آپلود کرد؛ `null` یعنی نقشه برای این مسیر مناسب نیست */
function collectSlots(step: SingleStepPlan): { slots: Slot[]; step: SingleStepPlan } | null {
	if (step.method === 'sendMediaGroup') {
		const [chatId, media, other] = step.args;
		if (!Array.isArray(media)) return null;
		const copy = media.map((entry) => ({ ...(entry as Record<string, unknown>) }));
		const slots: Slot[] = [];
		for (const [index, entry] of copy.entries()) {
			if (!isUrl(entry.media)) continue;
			const kind = entry.type === 'video' ? 'video' : entry.type === 'photo' ? 'photo' : null;
			if (!kind) return null;
			slots.push({ position: index + 1, kind, url: entry.media, assign: (file) => void (entry.media = file) });
		}
		return { slots, step: { ...step, args: [chatId, copy, other] } };
	}

	const kind = SINGLE_METHOD_KIND[step.method];
	if (!kind) return null;
	const args = [...step.args];
	if (!isUrl(args[1])) return { slots: [], step: { ...step, args } };
	const url = args[1];
	return { slots: [{ position: 1, kind, url, assign: (file) => void (args[1] = file) }], step: { ...step, args } };
}

/**
 * ساختِ نقشه‌ای که به‌جای لینک‌ها، فایل‌های دانلودشده را می‌فرستد.
 * هیچ‌چیز ارسال نمی‌شود؛ اگر حتی یک آیتم دانلود نشود، `download-failed` برمی‌گردد و
 * پستِ نیمه‌کاره ساخته نمی‌شود.
 */
export async function buildUploadPlan(plan: PublishPlan, options: { fetchImpl?: typeof fetch } = {}): Promise<UploadPlanOutcome> {
	let first: SingleStepPlan;
	if (plan.method === 'sequence') {
		// فقط وقتی قدم اول رسانه است (قدم‌های بعدی متنِ ادامه‌اند)
		first = plan.steps[0]!;
	} else if (plan.method === 'unsupported') {
		return { kind: 'not-applicable' };
	} else {
		first = plan;
	}

	const collected = collectSlots(first);
	if (!collected || collected.slots.length === 0) return { kind: 'not-applicable' };

	const failures: DownloadFailure[] = [];
	const files = new Map<Slot, InputFile>();
	let budget = MAX_POST_DOWNLOAD_BYTES;

	// ترتیب آیتم‌ها را دست نمی‌زنیم و دانلودها پشت‌سرهم‌اند (حافظه و اتصال‌های Worker محدود است)
	for (const slot of collected.slots) {
		const result = await downloadTrustedMedia(slot.url, slot.kind, { fetchImpl: options.fetchImpl, maxBytes: budget });
		if (!result.ok) {
			failures.push({ position: slot.position, reason: result.reason, status: result.status });
			continue;
		}
		budget -= result.data.length;
		files.set(slot, new InputFile(result.data, `item-${slot.position}.${result.extension}`));
	}

	if (failures.length > 0) return { kind: 'download-failed', failures };

	for (const [slot, file] of files) slot.assign(file);

	if (plan.method === 'sequence') {
		return { kind: 'ready', plan: { ...plan, steps: [collected.step, ...plan.steps.slice(1)] }, uploaded: files.size };
	}
	return { kind: 'ready', plan: collected.step, uploaded: files.size };
}

const REASON_LABELS: Record<DownloadFailureReason, string> = {
	untrusted_origin: 'میزبان لینک در فهرست مجاز نیست',
	bad_redirect: 'ریدایرکت نامعتبر',
	http_status: 'پاسخ میزبان',
	bad_type: 'نوع فایل نامعتبر',
	too_large: 'حجم فایل بیش از سقف',
	timeout: 'پاسخ میزبان دیر رسید',
	network: 'اتصال به میزبان برقرار نشد',
};

/** خلاصه‌ی فارسیِ شکست‌های دانلود برای اعلانِ ادمین (بدون لینک) */
export function describeDownloadFailures(failures: DownloadFailure[], toDigits: (n: number) => string): string {
	return failures
		.map((failure) => {
			const status = failure.status !== null ? ` (HTTP ${failure.status})` : '';
			return `آیتم ${toDigits(failure.position)}: ${REASON_LABELS[failure.reason]}${status}`;
		})
		.join('؛ ');
}
