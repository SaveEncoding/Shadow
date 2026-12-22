/**
 * دانلودِ امنِ رسانه‌ی وب برای آپلود مستقیم به تلگرام.
 *
 * وقتی تلگرام نتواند لینک یک رسانه را خودش بگیرد، Shadow همان فایل را از میزبانِ
 * مجاز می‌گیرد و خودِ فایل را به تلگرام می‌دهد. چون این Worker از طرف خودش
 * درخواست می‌زند، ورودی فقط از فهرست صریحِ میزبان‌های مورد اعتماد پذیرفته می‌شود:
 *   - فقط HTTPS، بدون نام‌کاربری/رمز در لینک و فقط درگاه ۴۴۳؛
 *   - هر ریدایرکت دستی دنبال و دوباره با همان فهرست بررسی می‌شود؛
 *   - نوعِ پاسخ (هدر + شناسه‌ی ابتدای فایل)، اندازه و زمان محدود است؛
 *   - هیچ لینک یا اعتباری در خروجیِ خطا و لاگ نمی‌آید.
 */

export type MediaKind = 'photo' | 'video';

/** میزبان‌هایی که شدو از آن‌ها رسانه می‌گیرد: پیش‌نمایش وب تلگرام و تصاویر/ویدیوهای X */
const TRUSTED_HOST_SUFFIXES = ['telesco.pe', 'cdn-telegram.org', 'telegram-cdn.org'];
const TRUSTED_HOSTS = ['pbs.twimg.com', 'video.twimg.com'];

export const MAX_REDIRECTS = 3;
export const DOWNLOAD_TIMEOUT_MS = 15_000;
export const MAX_PHOTO_BYTES = 10 * 1024 * 1024;
export const MAX_VIDEO_BYTES = 20 * 1024 * 1024;
/** سقف مجموع بایت‌های یک پست (حافظه‌ی Worker محدود است) */
export const MAX_POST_DOWNLOAD_BYTES = 40 * 1024 * 1024;

export type DownloadFailureReason = 'untrusted_origin' | 'bad_redirect' | 'http_status' | 'bad_type' | 'too_large' | 'timeout' | 'network';

export type DownloadResult =
	| { ok: true; data: Uint8Array; contentType: string; extension: string }
	| { ok: false; reason: DownloadFailureReason; status: number | null };

export function isTrustedMediaHost(hostname: string): boolean {
	const host = hostname.toLowerCase().replace(/\.$/, '');
	if (TRUSTED_HOSTS.includes(host)) return true;
	return TRUSTED_HOST_SUFFIXES.some((suffix) => host.endsWith(`.${suffix}`));
}

/** آدرس را فقط در صورتی برمی‌گرداند که روی میزبان مجاز و با شرایط امن باشد */
export function parseTrustedMediaUrl(raw: string, base?: string): URL | null {
	let url: URL;
	try {
		url = base ? new URL(raw, base) : new URL(raw);
	} catch {
		return null;
	}
	if (url.protocol !== 'https:') return null;
	if (url.username || url.password) return null;
	if (url.port && url.port !== '443') return null;
	if (!isTrustedMediaHost(url.hostname)) return null;
	return url;
}

const IMAGE_TYPES: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };
const VIDEO_TYPES: Record<string, string> = { 'video/mp4': 'mp4' };

function startsWith(data: Uint8Array, bytes: number[], offset = 0): boolean {
	return bytes.every((byte, index) => data[offset + index] === byte);
}

/** نوعِ واقعیِ فایل از روی چند بایتِ اول (هدر Content-Type به‌تنهایی کافی نیست) */
function sniffMatches(kind: MediaKind, contentType: string, data: Uint8Array): boolean {
	if (kind === 'video') return data.length > 12 && startsWith(data, [0x66, 0x74, 0x79, 0x70], 4);
	if (contentType === 'image/jpeg') return startsWith(data, [0xff, 0xd8, 0xff]);
	if (contentType === 'image/png') return startsWith(data, [0x89, 0x50, 0x4e, 0x47]);
	if (contentType === 'image/webp')
		return data.length > 12 && startsWith(data, [0x52, 0x49, 0x46, 0x46]) && startsWith(data, [0x57, 0x45, 0x42, 0x50], 8);
	return false;
}

async function readCapped(response: Response, limit: number): Promise<Uint8Array | 'too_large'> {
	const declared = Number(response.headers.get('content-length'));
	if (Number.isFinite(declared) && declared > limit) {
		await response.body?.cancel().catch(() => undefined);
		return 'too_large';
	}
	if (!response.body) {
		const buffer = new Uint8Array(await response.arrayBuffer());
		return buffer.length > limit ? 'too_large' : buffer;
	}
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		total += value.length;
		if (total > limit) {
			await reader.cancel().catch(() => undefined);
			return 'too_large';
		}
		chunks.push(value);
	}
	const out = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.length;
	}
	return out;
}

/**
 * @param limits.maxBytes سقف این فایل؛ پیش‌فرض بر اساس نوع
 */
export async function downloadTrustedMedia(
	rawUrl: string,
	kind: MediaKind,
	options: { fetchImpl?: typeof fetch; timeoutMs?: number; maxBytes?: number } = {},
): Promise<DownloadResult> {
	const doFetch = options.fetchImpl ?? fetch;
	const limit = Math.min(options.maxBytes ?? Infinity, kind === 'video' ? MAX_VIDEO_BYTES : MAX_PHOTO_BYTES);
	const signal = AbortSignal.timeout(options.timeoutMs ?? DOWNLOAD_TIMEOUT_MS);

	const start = parseTrustedMediaUrl(rawUrl);
	if (!start) return { ok: false, reason: 'untrusted_origin', status: null };

	let current: URL = start;
	try {
		for (let hop = 0; ; hop++) {
			// بدون کوکی/اعتبار؛ ریدایرکت‌ها دستی بررسی می‌شوند
			const response = await doFetch(current.toString(), {
				method: 'GET',
				redirect: 'manual',
				signal,
				headers: {
					'User-Agent': 'Mozilla/5.0 (compatible; ShadowBot/1.0; +https://github.com/SaveEncoding/Shadow)',
					Accept: kind === 'video' ? 'video/*' : 'image/*',
				},
			});

			if (response.status >= 300 && response.status < 400) {
				await response.body?.cancel().catch(() => undefined);
				const location = response.headers.get('location');
				const next: URL | null = location ? parseTrustedMediaUrl(location, current.toString()) : null;
				if (!next || hop >= MAX_REDIRECTS) return { ok: false, reason: 'bad_redirect', status: response.status };
				current = next;
				continue;
			}

			if (response.status !== 200) {
				await response.body?.cancel().catch(() => undefined);
				return { ok: false, reason: 'http_status', status: response.status };
			}

			const contentType = (response.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
			const extension = (kind === 'video' ? VIDEO_TYPES : IMAGE_TYPES)[contentType];
			if (!extension) {
				await response.body?.cancel().catch(() => undefined);
				return { ok: false, reason: 'bad_type', status: response.status };
			}

			const data = await readCapped(response, limit);
			if (data === 'too_large') return { ok: false, reason: 'too_large', status: response.status };
			if (!sniffMatches(kind, contentType, data)) return { ok: false, reason: 'bad_type', status: response.status };
			return { ok: true, data, contentType, extension };
		}
	} catch (err) {
		const name = (err as { name?: unknown } | null)?.name;
		return { ok: false, reason: name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'network', status: null };
	}
}
