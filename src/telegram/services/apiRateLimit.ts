/**
 * پاسخ ۴۲۹ تلگرام («Too Many Requests») — کمی صبر، یک تلاش دوباره.
 *
 * چرا: تلگرام برای هر چت سقف نرخ دارد و وقتی پر شود، به‌جای انجام کار، کد ۴۲۹
 * با پارامتر `retry_after` (ثانیه) برمی‌گرداند. تا امروز هیچ‌جای Shadow این پاسخ
 * را نمی‌گرفت: grammY آن را به GrammyError تبدیل می‌کرد، رندر صفحه می‌افتاد و در
 * بازی شطرنج دونفرهٔ گروه تخته هیچ‌وقت به‌روز نمی‌شد — همان «فریز» ۲۷ دسامبر ۲۰۲۶
 * (`handleTelegramUpdate` → `renderScreen` → `replyInGroup` → 429).
 *
 * این ترنسفورمر همان لایه‌ای است که `trackIdleKeyboards` استفاده می‌کند، پس هر
 * فراخوانی API (send / edit / answer و…) از آن رد می‌شود و هیچ فیچری لازم نیست
 * خودش ۴۲۹ را بگیرد.
 *
 * قراردادها:
 *   - فقط ۴۲۹ دوباره تلاش می‌شود؛ بقیهٔ خطاها (۴۰۰، ۴۰۳، …) دست‌نخورده برمی‌گردند.
 *   - انتظار از `retry_after` تلگرام می‌آید و از `maxWaitMs` بیشتر نمی‌شود. اگر
 *     تلگرام بیشتر از این بخواهد، پاسخ همان‌جا برمی‌گردد تا فراخوان سریع تصمیم
 *     بگیرد؛ وب‌هوک نباید ده‌ها ثانیه باز بماند.
 *   - `maxAttempts` یعنی تعداد کل فراخوانی‌ها (اولی + تلاش‌های دوباره)؛ پیش‌فرض ۲.
 *   - اگر سیگنال لغو شود، دیگر تلاشی نمی‌کنیم.
 */

import type { Api } from 'grammy';
import { GrammyError } from 'grammy';
import type { ResponseParameters } from 'grammy/types';

/** اگر تلگرام عددی نداد، یک ثانیه صبر می‌کنیم. */
export const DEFAULT_RETRY_AFTER_MS = 1_000;
/** پاسخ اول + یک تلاش دوباره؛ بیشتر از این در یک وب‌هوک فقط تأخیر را طولانی می‌کند. */
export const DEFAULT_MAX_ATTEMPTS = 2;
/** سقف انتظار برای هر تلاش؛ بیشتر از این، صفحه نباید منتظر بماند. */
export const DEFAULT_MAX_WAIT_MS = 10_000;

export interface RateLimitRetryOptions {
	/** تعداد کل فراخوانی‌ها، شامل اولی (پیش‌فرض ۲) */
	maxAttempts?: number;
	/** سقف انتظار برای هر ۴۲۹ به میلی‌ثانیه (پیش‌فرض ۱۰ ثانیه) */
	maxWaitMs?: number;
	/** برای تست؛ جای `setTimeout` */
	sleep?: (ms: number) => Promise<void>;
}

export function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

/** `retry_after` تلگرام (ثانیه) به میلی‌ثانیه؛ مقدار نامعتبر یعنی «کمی صبر کن». */
export function retryAfterMs(parameters?: ResponseParameters | null): number {
	const seconds = parameters?.retry_after;
	return typeof seconds === 'number' && Number.isFinite(seconds) && seconds >= 0 ? Math.ceil(seconds * 1000) : DEFAULT_RETRY_AFTER_MS;
}

/** فقط خطای ۴۲۹؛ بقیهٔ خطاها باید همان‌طور که هستند بالا بروند. */
export function isRateLimited(error: unknown): boolean {
	return error instanceof GrammyError && error.error_code === 429;
}

/** انتظار پیشنهادی تلگرام برای یک خطای ۴۲۹؛ `null` یعنی این خطا ۴۲۹ نیست. */
export function rateLimitWaitMs(error: unknown): number | null {
	return error instanceof GrammyError && error.error_code === 429 ? retryAfterMs(error.parameters) : null;
}

/**
 * ترنسفورمر را روی `api` نصب می‌کند. هر ۴۲۹ پیش از تبدیل‌شدن به GrammyError
 * همین‌جا دیده و (در حد بودجه) دوباره فرستاده می‌شود.
 */
export function installRateLimitRetry(api: Api, options: RateLimitRetryOptions = {}): void {
	const maxAttempts = Math.max(1, Math.floor(options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS));
	const maxWaitMs = Math.max(0, Math.floor(options.maxWaitMs ?? DEFAULT_MAX_WAIT_MS));
	const wait = options.sleep ?? sleep;

	api.config.use(async (prev, method, payload, signal) => {
		for (let attempt = 1; ; attempt++) {
			const response = await prev(method, payload, signal);
			if (response.ok || attempt >= maxAttempts || response.error_code !== 429) return response;

			const delay = retryAfterMs(response.parameters);
			if (delay > maxWaitMs || signal?.aborted) return response;

			console.warn(`[apiRateLimit] ${method} answered 429; retrying in ${delay}ms`);
			await wait(delay);
		}
	});
}
