/**
 * خواندن پست‌های یک کانال **عمومی** از پیش‌نمایش وب تلگرام (`t.me/s/<username>`).
 *
 * چرا این مسیر؟
 *   Bot API هیچ راهی برای خواندن کانالی که بات در آن ادمین/عضو نیست ندارد:
 *   بات‌ها نمی‌توانند عضو کانال شوند و `getChatHistory` هم فقط در MTProto است.
 *   تنها منبع عمومی، همین صفحه‌ی وب است (همان چیزی که در مرورگر می‌بینید).
 *
 * محدودیت‌های ذاتی همین صفحه (باید در UI صادقانه گفته شود):
 *   - فقط کانال‌های **عمومی** (دارای @username).
 *   - فقط آخرین پست‌ها (~۲۰ مورد) در هر بار خواندن.
 *   - متن، عکس و ویدیوی کوچک بله؛ فایل، ویس، استیکر و نظرسنجی خیر.
 *
 * این فایل کاملاً خالص است: رشته می‌گیرد، داده می‌دهد — بدون شبکه، بدون D1.
 */

import { htmlToTextAndEntities, type HtmlTextEntity } from '../text/htmlToEntities.js';

export interface FeedMedia {
	kind: 'photo' | 'video';
	url: string;
	/** Exact Telegram message ID advertised by a public album member link. */
	telegramMessageId?: number;
}

export interface FeedPost {
	/** شناسه‌ی پیام در کانال (از `data-post="username/ID"`) */
	messageId: number;
	/** متن یا کپشن، بدون تگ */
	text: string;
	entities: HtmlTextEntity[];
	/** عکس‌ها/ویدیوهای همین پست؛ بیش از یکی = آلبوم */
	media: FeedMedia[];
	/** اگر محتوا از نوعی است که در وب قابل خواندن نیست: دلیل فارسی، وگرنه null */
	unsupported: string | null;
	/** یک گروهِ قابل تشخیص که پیش‌نمایش همهٔ فایل‌هایش را نمی‌دهد. */
	incompleteAlbum?: true;
}

/** علامت‌های محتوایی که پیش‌نمایش وب قابل استفاده‌ای از آن‌ها نمی‌دهد */
const UNSUPPORTED_MARKERS: ReadonlyArray<{ needle: string; reason: string }> = [
	{ needle: 'tgme_widget_message_poll', reason: 'نظرسنجی (poll)' },
	{ needle: 'tgme_widget_message_document', reason: 'فایل/سند' },
	{ needle: 'tgme_widget_message_voice', reason: 'پیام صوتی (voice)' },
	{ needle: 'tgme_widget_message_roundvideo', reason: 'ویدیو پیام (round video)' },
	{ needle: 'tgme_widget_message_sticker', reason: 'استیکر' },
	{ needle: 'tgme_widget_message_location', reason: 'موقعیت مکانی' },
	{ needle: 'tgme_widget_message_contact', reason: 'مخاطب (contact)' },
];

function classTokens(tag: string): string[] {
	const match = tag.match(/\sclass\s*=\s*("([^"]*)"|'([^']*)')/i);
	return (match?.[2] ?? match?.[3] ?? '').split(/\s+/).filter(Boolean);
}

function unescapeUrl(raw: string): string {
	return raw
		.replace(/&amp;/g, '&')
		.replace(/&#38;/g, '&')
		.replace(/&quot;/g, '"');
}

/** محتوای یک المان با شمارش عمق (برای div های تودرتو) */
export function extractElementInner(html: string, contentStart: number, tagName = 'div'): string {
	const pattern = new RegExp(`<(/?)${tagName}\\b`, 'gi');
	pattern.lastIndex = contentStart;
	let depth = 1;
	let match: RegExpExecArray | null;
	while ((match = pattern.exec(html)) !== null) {
		if (match[1] === '/') {
			depth--;
			if (depth === 0) return html.slice(contentStart, match.index);
		} else {
			depth++;
		}
	}
	return html.slice(contentStart);
}

/** URL تصویر یک بلوک عکس از `style="background-image:url('...')"` */
function backgroundUrl(tag: string): string | null {
	const match = tag.match(/background-image\s*:\s*url\(\s*['"]?([^'")\s]+)['"]?\s*\)/i);
	return match ? unescapeUrl(match[1]!) : null;
}

function mediaSrc(tag: string, allowDataSrc: boolean): string | null {
	const match = tag.match(allowDataSrc ? /\s(?:src|data-src)\s*=\s*(?:"([^"]+)"|'([^']+)')/i : /\ssrc\s*=\s*(?:"([^"]+)"|'([^']+)')/i);
	const raw = match?.[1] ?? match?.[2];
	return raw ? unescapeUrl(raw) : null;
}

/** در پیش‌نمایش وب هر آیتم آلبوم wrapper خودش را دارد؛ URL یکسان دو آیتم را یکی نمی‌کند. */
function parseGroupedMedia(block: string, username: string): FeedMedia[] | null | 'incomplete' {
	const wrap = [...block.matchAll(/<div\b[^>]*>/gi)].find((tag) => classTokens(tag[0]).includes('tgme_widget_message_grouped_wrap'));
	if (!wrap) return null;
	const inner = extractElementInner(block, wrap.index! + wrap[0].length);
	const members = [...inner.matchAll(/<(a|div)\b[^>]*>/gi)].filter((tag) => classTokens(tag[0]).includes('grouped_media_wrap'));
	if (members.length < 2 || members.length > MAX_FEED_MEDIA) return 'incomplete';

	const media: FeedMedia[] = [];
	for (const [index, member] of members.entries()) {
		const classes = classTokens(member[0]);
		const start = member.index! + member[0].length;
		const body = extractElementInner(inner.slice(0, members[index + 1]?.index ?? inner.length), start, member[1]!.toLowerCase());
		const href = /\shref\s*=\s*["']https:\/\/t\.me\/([A-Za-z0-9_]+)\/(\d+)\?single["']/i.exec(member[0]);
		const id = href?.[1]?.toLowerCase() === username.toLowerCase() ? Number(href[2]) : 0;
		const source = Number.isInteger(id) && id > 0 && id <= 0x7fffffff ? { telegramMessageId: id } : {};

		if (classes.includes('tgme_widget_message_photo_wrap')) {
			const innerPhoto = [...body.matchAll(/<(?:a|div|i)\b[^>]*>/gi)].find((tag) =>
				classTokens(tag[0]).includes('tgme_widget_message_photo'),
			);
			const url = backgroundUrl(member[0]) ?? (innerPhoto ? backgroundUrl(innerPhoto[0]) : null);
			if (!url) return 'incomplete';
			media.push({ kind: 'photo', url, ...source });
		} else if (classes.includes('tgme_widget_message_video_player')) {
			const video = /<video\b[^>]*>/i.exec(body);
			if (!video) return 'incomplete';
			const videoBody = extractElementInner(body, video.index + video[0].length, 'video');
			const sources = [...videoBody.matchAll(/<source\b[^>]*>/gi)];
			const url = mediaSrc(video[0], true) ?? sources.map((tag) => mediaSrc(tag[0], false)).find((src) => src !== null);
			if (!url) return 'incomplete';
			media.push({ kind: 'video', url, ...source });
		} else {
			return 'incomplete';
		}
	}
	return media;
}

/**
 * پارس صفحه‌ی `t.me/s/<username>`.
 * @param html بدنه‌ی HTML صفحه
 * @param username اگر داده شود، فقط پست‌های همین کانال برداشته می‌شوند
 */
export function parsePublicFeed(html: string, username?: string): FeedPost[] {
	const source = String(html ?? '');
	const marker = /data-post="([A-Za-z0-9_]+)\/(\d+)"/g;

	const starts: Array<{ index: number; name: string; id: number }> = [];
	let match: RegExpExecArray | null;
	while ((match = marker.exec(source)) !== null) {
		starts.push({ index: match.index, name: match[1]!, id: Number(match[2]!) });
	}

	const wanted = username?.replace(/^@/, '').toLowerCase();
	const posts: FeedPost[] = [];
	const seen = new Set<number>();

	for (let i = 0; i < starts.length; i++) {
		const start = starts[i]!;
		if (wanted && start.name.toLowerCase() !== wanted) continue;
		if (seen.has(start.id)) continue;

		const blockEnd = i + 1 < starts.length ? starts[i + 1]!.index : source.length;
		const block = source.slice(start.index, blockEnd);
		seen.add(start.id);
		posts.push(parsePostBlock(block, start.id, start.name));
	}

	return posts.sort((a, b) => a.messageId - b.messageId);
}

function parsePostBlock(block: string, messageId: number, username: string): FeedPost {
	// ── متن/کپشن ──
	let text = '';
	let entities: HtmlTextEntity[] = [];
	const textTag = /<div\b[^>]*>/gi;
	let tagMatch: RegExpExecArray | null;
	while ((tagMatch = textTag.exec(block)) !== null) {
		if (!classTokens(tagMatch[0]).includes('tgme_widget_message_text')) continue;
		const inner = extractElementInner(block, tagMatch.index + tagMatch[0].length);
		const parsed = htmlToTextAndEntities(inner);
		text = parsed.text;
		entities = parsed.entities;
		break;
	}

	const grouped = parseGroupedMedia(block, username);
	if (grouped === 'incomplete') {
		return { messageId, text, entities, media: [], unsupported: 'پیش‌نمایش عمومی همهٔ آیتم‌های آلبوم را ندارد.', incompleteAlbum: true };
	}
	if (grouped) return { messageId, text, entities, media: grouped, unsupported: null };

	// ── رسانه‌ها ──
	const media: FeedMedia[] = [];
	const seenUrls = new Set<string>();

	for (const tag of block.matchAll(/<(?:a|i|div)\b[^>]*>/gi)) {
		const classes = classTokens(tag[0]);
		const isPhoto = classes.includes('tgme_widget_message_photo_wrap') || classes.includes('tgme_widget_message_photo');
		if (!isPhoto) continue;
		const url = backgroundUrl(tag[0]);
		if (!url || seenUrls.has(url)) continue;
		seenUrls.add(url);
		media.push({ kind: 'photo', url });
	}

	for (const tag of block.matchAll(/<video\b[^>]*>/gi)) {
		const src = tag[0].match(/\s(?:src|data-src)\s*=\s*"([^"]+)"/i);
		if (!src) continue;
		const url = unescapeUrl(src[1]!);
		if (seenUrls.has(url)) continue;
		seenUrls.add(url);
		media.push({ kind: 'video', url });
	}
	for (const tag of block.matchAll(/<source\b[^>]*>/gi)) {
		const src = tag[0].match(/\ssrc\s*=\s*"([^"]+)"/i);
		if (!src) continue;
		const url = unescapeUrl(src[1]!);
		if (seenUrls.has(url) || media.some((m) => m.kind === 'video')) continue;
		seenUrls.add(url);
		media.push({ kind: 'video', url });
	}

	// ── محتوای پشتیبانی‌نشده ──
	let unsupported: string | null = null;
	if (media.length === 0) {
		for (const marker of UNSUPPORTED_MARKERS) {
			if (block.includes(marker.needle)) {
				unsupported = marker.reason;
				break;
			}
		}
		// ویدیویی که لینک مستقیم ندارد (تلگرام برای فایل‌های بزرگ فقط تصویر می‌دهد)
		if (!unsupported && block.includes('tgme_widget_message_video_player')) {
			unsupported = 'ویدیو (لینک مستقیم ندارد)';
		}
	}

	if (!unsupported && media.length === 0 && text.trim().length === 0) {
		unsupported = 'محتوای ناشناخته';
	}

	return { messageId, text, entities, media, unsupported };
}

/**
 * شناسه‌ی ساختگی برای یک کانال عمومی.
 *
 * چرا؟ هر قانون در `post_sources` با `source_channel_id` یکتا می‌شود و در دکمه‌ها/
 * `post_seen` همین عدد کلید است. برای کانالی که بات عضوش نیست، شناسه‌ی تلگرامی
 * را نداریم؛ پس از روی یوزرنیم یک عدد منفی **قطعی** می‌سازیم. بازه‌اش از
 * شناسه‌های واقعی کانال (`-100…`) جدا است، و همان یوزرنیم همیشه همان عدد را می‌دهد
 * (پس افزودن دوباره‌ی یک کانال، قانون تکراری نمی‌سازد).
 */
export function publicSourceChannelId(username: string): number {
	const clean = username.replace(/^@/, '').trim().toLowerCase();
	let hash = 0x811c9dc5; // FNV-1a
	for (let i = 0; i < clean.length; i++) {
		hash ^= clean.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193) >>> 0;
	}
	return -(1_000_000 + (hash % 2_000_000_000));
}

/** یوزرنیم معتبر تلگرام (۴ تا ۳۲ کاراکتر، با حرف شروع می‌شود) */
export function isValidChannelUsername(raw: string): boolean {
	return /^@?[A-Za-z][A-Za-z0-9_]{3,31}$/.test(String(raw ?? '').trim());
}

/** نرمال‌سازی: بدون @ و با حروف کوچک */
export function normalizeUsername(raw: string): string {
	return String(raw ?? '')
		.trim()
		.replace(/^@/, '')
		.toLowerCase();
}

/** حداکثر تعداد رسانه در یک پست/آلبوم (سقف تلگرام) */
export const MAX_FEED_MEDIA = 10;

export function maxFeedMedia(): number {
	return MAX_FEED_MEDIA;
}

/** شناسه‌ی بزرگ‌ترین پیام صفحه (برای تعیین «از حالا به بعد») */
export function latestMessageId(posts: FeedPost[]): number {
	let max = 0;
	for (const post of posts) if (post.messageId > max) max = post.messageId;
	return max;
}
