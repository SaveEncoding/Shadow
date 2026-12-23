/** Fetch web image bytes once and publish as files or as Telegram photos. */
import { InputFile } from 'grammy';
import type { QueuePost } from '../../core/schedule/types.js';
import type { WebImageMode } from '../db/settings.js';
import { downloadTrustedMedia, MAX_POST_DOWNLOAD_BYTES } from './mediaDownload.js';
import { buildPublishPlan, type PublishPlan } from './postPublisher.js';
import type { DownloadFailure } from './uploadFallback.js';

function webUrl(item: QueuePost['items'][number]): string | null {
	const url = item.extra?.sourceUrl;
	return typeof url === 'string' && url.length > 0 ? url : null;
}

export function hasWebImages(post: Pick<QueuePost, 'items'>): boolean {
	return post.items.some((item) => item.kind === 'photo' && webUrl(item) !== null);
}

/** Ask X for its largest hosted rendition without requesting a different encoding. */
function originalImageUrl(raw: string): string {
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		return raw; // The shared downloader reports an untrusted origin.
	}
	if (url.origin !== 'https://pbs.twimg.com' || url.username || url.password) return raw;
	const match = /^\/media\/[A-Za-z0-9_-]+(?:\.(jpe?g|png|webp)(?::[A-Za-z0-9_-]+)?)?$/i.exec(url.pathname);
	if (!match) return raw;
	if (match[1]) {
		url.pathname = url.pathname.split('.')[0]!;
		url.searchParams.set('format', match[1].toLowerCase().replace(/^jpeg$/, 'jpg'));
	}
	if (!url.searchParams.has('format')) return raw;
	url.searchParams.set('name', 'orig');
	return url.toString();
}

export type WebImagePlan =
	{ kind: 'unsupported'; reason: string } | { kind: 'download-failed'; failure: DownloadFailure } | { kind: 'ready'; plan: PublishPlan };

export async function prepareWebImagePlan(
	post: QueuePost,
	mode: WebImageMode,
	options: { fetchImpl?: typeof fetch } = {},
): Promise<WebImagePlan> {
	// Telegram will not mix documents and videos in a group. Make every member a file
	// so mixed web albums are still sent once, in order, with the original caption.
	// An old photo/video file_id is not a document ID and may represent a resized photo.
	const urls = post.items.map(webUrl);
	if (post.items.some((item, index) => !urls[index] || (item.kind !== 'photo' && item.kind !== 'video'))) {
		return { kind: 'unsupported', reason: 'لینک فایل یکی از رسانه‌ها در دسترس نیست؛ پست ناقص یا با کیفیت پایین‌تر ارسال نشد.' };
	}

	// Download all members before sending anything to the target. The same trusted
	// hosts, redirect rules, content checks and byte budget as the existing fallback apply.
	const files: InputFile[] = [];
	let budget = MAX_POST_DOWNLOAD_BYTES;
	for (const [index, item] of post.items.entries()) {
		const raw = urls[index]!;
		const kind = item.kind === 'video' ? 'video' : 'photo';
		const result = await downloadTrustedMedia(kind === 'photo' ? originalImageUrl(raw) : raw, kind, {
			fetchImpl: options.fetchImpl,
			maxBytes: budget,
		});
		if (!result.ok) {
			return { kind: 'download-failed', failure: { position: index + 1, reason: result.reason, status: result.status } };
		}
		budget -= result.data.length;
		files.push(new InputFile(result.data, `item-${index + 1}.${result.extension}`));
	}

	return prepareDownloadedWebPlan(post, mode, files);
}

/** Use the same Bot API send plan for Web and authenticated source bytes. */
export function prepareDownloadedWebPlan(post: QueuePost, mode: WebImageMode, files: InputFile[]): WebImagePlan {
	if (files.length !== post.items.length || files.length === 0) return { kind: 'unsupported', reason: 'رسانه‌های پست کامل نیستند.' };
	const plan = buildPublishPlan(
		{
			...post,
			items: post.items.map((item) => ({
				...item,
				kind: mode === 'document' ? 'document' : item.kind,
				fileId: null,
				extra: { ...(mode === 'inline' && item.kind === 'video' ? item.extra : null), sourceUrl: null },
			})),
		},
		post.targetChannelId,
		files,
	);
	if (plan.method === 'unsupported') return { kind: 'unsupported', reason: plan.reason };

	const step = plan.method === 'sequence' ? plan.steps[0]! : plan;
	if (step.method === 'sendDocument') step.args[2] = { ...(step.args[2] as Record<string, unknown>), disable_content_type_detection: true };
	return { kind: 'ready', plan };
}
