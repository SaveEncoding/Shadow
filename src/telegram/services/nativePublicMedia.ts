/** Optional authenticated reads for explicitly configured public-feed sources. */
import { InputFile } from 'grammy';
import { isValidChannelUsername, normalizeUsername, publicSourceChannelId } from '../../core/schedule/publicFeed.js';
import type { QueuePost } from '../../core/schedule/types.js';
import type { Env } from '../../types.js';
import { getSourceRule } from '../db/postQueue.js';
import type { WebImageMode } from '../db/settings.js';
import { buildPublishPlan, type PublishPlan } from './postPublisher.js';
import { prepareDownloadedWebPlan } from './webImagePublish.js';

export type NativePublicEnv = Pick<
	Env,
	| 'MTPROTO_PUBLIC_SOURCES'
	| 'MTPROTO_READER_URL'
	| 'MTPROTO_READER_TOKEN'
	| 'MTPROTO_READER_ACCESS_CLIENT_ID'
	| 'MTPROTO_READER_ACCESS_CLIENT_SECRET'
>;
export type NativeKind = 'photo' | 'video' | 'text';
export type NativeAsset = { bytes: Uint8Array; extension: string; width?: number; height?: number };
export type NativeRequest = { username: string; items: { id: number; kind: NativeKind }[] };
export type NativeConfig = { endpoint: URL; token: string; access?: { id: string; secret: string } };
export type NativeFailure = 'setup' | 'source' | 'protected' | 'content' | 'limit' | 'retry' | 'rate';
export class NativeReadError extends Error {
	constructor(
		public readonly reason: NativeFailure,
		public readonly waitSeconds = 0,
	) {
		super(reason);
	}
}
export type NativeReader = (config: NativeConfig, request: NativeRequest) => Promise<NativeAsset[]>;
export type NativePlan =
	{ kind: 'ready'; plan: PublishPlan; note: string | null } | { kind: 'native-failed'; reason: string; retryAfter: number | null };

const NOTES: Record<NativeFailure, string> = {
	setup: 'دسترسی حساب تلگرام برای برداشت با کیفیت بالاتر آماده نیست؛ نسخهٔ کوچک‌تر منتشر نشد.',
	source: 'دسترسی یا شناسهٔ منبع عمومی تأیید نشد؛ چیزی منتشر نشد.',
	protected: 'تلگرام ذخیره یا فوروارد این محتوا را محدود کرده است؛ چیزی منتشر نشد.',
	content: 'رسانه یا ترتیب آلبوم از منبع اصلی قابل تأیید نبود؛ چیزی منتشر نشد.',
	limit: 'حجم رسانه بالاتر از سقف دریافت شدو بود؛ چیزی منتشر نشد.',
	retry: 'دریافت از حساب تلگرام موقتاً ممکن نبود؛ نسخهٔ پیش‌نمایش منتشر نشد.',
	rate: 'تلگرام برداشت از حساب را موقتاً محدود کرده است؛ نسخهٔ پیش‌نمایش منتشر نشد.',
};

export function nativePublicUsername(env: NativePublicEnv | undefined, post: QueuePost): string | null {
	if (!env?.MTPROTO_PUBLIC_SOURCES || !post.sourceUsername || !isValidChannelUsername(post.sourceUsername)) return null;
	const username = normalizeUsername(post.sourceUsername);
	if (post.sourceChannelId !== publicSourceChannelId(username)) return null;
	const configured = env.MTPROTO_PUBLIC_SOURCES.split(',').filter(isValidChannelUsername).map(normalizeUsername);
	return configured.includes(username) ? username : null;
}

function ids(post: QueuePost): NativeRequest['items'] {
	if (post.items.length < 1 || post.items.length > 10) throw new NativeReadError('content');
	const found = new Set<number>();
	return post.items.map((item) => {
		const kind = item.kind;
		if (kind !== 'photo' && kind !== 'video' && (kind !== 'text' || post.items.length !== 1)) throw new NativeReadError('content');
		// Older single-media rows have an encoded key; never infer missing album IDs by index or adjacency.
		const id =
			item.extra?.telegramMessageId ??
			(post.items.length === 1 ? (kind === 'text' ? item.sourceMessageId : Math.floor(item.sourceMessageId / 1000)) : null);
		if (typeof id !== 'number' || !Number.isInteger(id) || id < 1 || id > 0x7fffffff || found.has(id)) throw new NativeReadError('content');
		found.add(id);
		return { id, kind };
	});
}

function failure(error: unknown): NativePlan {
	const e = error instanceof NativeReadError ? error : new NativeReadError('retry');
	return {
		kind: 'native-failed',
		reason: NOTES[e.reason],
		retryAfter: e.reason === 'rate' || e.reason === 'retry' ? Math.max(60, e.waitSeconds) : null,
	};
}

export async function prepareNativePublicPlan(
	db: D1Database,
	env: NativePublicEnv,
	username: string,
	post: QueuePost,
	mode: WebImageMode,
	injected?: NativeReader,
): Promise<NativePlan> {
	try {
		const rule = await getSourceRule(db, post.sourceChannelId);
		if (
			!rule?.enabled ||
			normalizeUsername(rule.pollUsername ?? '') !== username ||
			rule.targetChannelId !== post.targetChannelId ||
			nativePublicUsername(env, post) !== username
		)
			throw new NativeReadError('source');
		let endpoint: URL;
		try {
			endpoint = new URL(env.MTPROTO_READER_URL ?? '');
			if (
				endpoint.protocol !== 'https:' ||
				endpoint.username ||
				endpoint.password ||
				endpoint.search ||
				endpoint.hash ||
				endpoint.pathname !== '/v1/media' ||
				(endpoint.port && endpoint.port !== '443')
			)
				throw new Error();
		} catch {
			throw new NativeReadError('setup');
		}
		const token = env.MTPROTO_READER_TOKEN?.trim() ?? '';
		if (!/^[A-Za-z0-9_-]{43,256}$/.test(token)) throw new NativeReadError('setup');
		const accessId = env.MTPROTO_READER_ACCESS_CLIENT_ID?.trim();
		const accessSecret = env.MTPROTO_READER_ACCESS_CLIENT_SECRET?.trim();
		if (Boolean(accessId) !== Boolean(accessSecret)) throw new NativeReadError('setup');
		const access = accessId && accessSecret ? { id: accessId, secret: accessSecret } : undefined;
		const items = ids(post);
		const read = injected ?? (await import('./nativeReaderHttp.js')).readNativePublicMedia;
		const assets = await read({ endpoint, token, access }, { username, items });
		if (items[0]!.kind === 'text') {
			const plan = buildPublishPlan(post, post.targetChannelId);
			if (assets.length || plan.method === 'unsupported') throw new NativeReadError('content');
			return { kind: 'ready', plan, note: null };
		}
		if (assets.length !== items.length || assets.some((a) => a.bytes.length === 0 || !/^(jpg|png|webp|mp4)$/.test(a.extension)))
			throw new NativeReadError('content');
		const plan = prepareDownloadedWebPlan(
			post,
			mode,
			assets.map((a, i) => new InputFile(a.bytes, `item-${i + 1}.${a.extension}`)),
		);
		if (plan.kind !== 'ready') throw new NativeReadError('content');
		const largest = assets.filter((a) => a.width && a.height).map((a) => `${a.width}×${a.height}`);
		return {
			kind: 'ready',
			plan: plan.plan,
			note: largest.length
				? `بزرگ‌ترین نسخهٔ موجود در تلگرام: ${largest.join('، ')}. ${mode === 'inline' ? 'تلگرام ممکن است هنگام ارسال داخل پیام فشرده کند.' : 'فایل‌های دریافت‌شده بدون تغییر ارسال شدند.'}`
				: null,
		};
	} catch (error) {
		return failure(error);
	}
}
