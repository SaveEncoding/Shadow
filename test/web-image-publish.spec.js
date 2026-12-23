import { Api } from 'grammy';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { publicSourceChannelId } from '../src/core/schedule/publicFeed.js';
import {
	appendItem,
	createQueuedPost,
	finalizePost,
	getPost,
	listReadyPosts,
	reschedulePost,
	saveSourceRule,
	setRuleEnabled,
} from '../src/telegram/db/postQueue.js';
import { publishOne } from '../src/telegram/publishQueue.js';
import { readNativePublicMedia } from '../src/telegram/services/nativeReaderHttp.js';
import { setWebImageMode } from '../src/telegram/db/settings.js';
import { CHANNELS_TABLE, createScheduleTables, resetScheduleTables } from './helpers/scheduleSchema.js';

const NOW = 1_800_000_000;
const ADMIN = 555;
const TARGET = -1001234567890;
const PHOTO = 'https://cdn1.telesco.pe/file/source-image.png';
const VIDEO = 'https://cdn4.telesco.pe/file/source-video.mp4';
const PNG = Uint8Array.from(
	atob(
		'iVBORw0KGgoAAAANSUhEUgAAABQAAAAMCAIAAADtbgqsAAAAUUlEQVR4nGNkYGDgYWAnD7EwiLIzMPxkYOAjg4Ro5mNgeM3AwM7AQBobbjM5JNxmiJHnYQy4DfjE0fxMGnvQ+BkZTccmiM/PfDj8iV184PwMAGiQUdV7Qx5LAAAAAElFTkSuQmCC',
	),
	(c) => c.charCodeAt(0),
);
const MP4 = Uint8Array.of(0, 0, 0, 20, 102, 116, 121, 112, 105, 115, 111, 109, 0, 0, 0, 1);
const CAPTION = [{ type: 'bold', offset: 0, length: 11 }];

async function seed(items) {
	const db = env.my_database;
	const id = await createQueuedPost(db, {
		sourceChannelId: publicSourceChannelId('source_chan'),
		sourceTitle: 'Source',
		sourceUsername: 'source_chan',
		targetChannelId: TARGET,
		mediaGroupId: null,
		createdBy: ADMIN,
		now: NOW,
	});
	for (const [index, asset] of items.entries()) {
		await appendItem(
			db,
			id,
			{
				sourceMessageId: 11000 + index,
				kind: asset.kind,
				fileId: asset.fileId ?? null,
				text: index ? null : 'web caption',
				entities: index ? null : CAPTION,
				extra: { sourceUrl: asset.url, telegramMessageId: asset.telegramMessageId },
			},
			NOW,
		);
	}
	await finalizePost(db, id, NOW, NOW);
	return id;
}

function mockTelegram({ loseResponse = false } = {}) {
	const calls = [];
	const api = new Api('123:fake', {
		fetch: async (url, init) => {
			const method = new URL(url).pathname.split('/').at(-1);
			const req = new Request(url, init);
			const contentType = req.headers.get('content-type');
			const multipart = contentType.startsWith('multipart/');
			const raw = multipart ? new Uint8Array(await req.clone().arrayBuffer()) : null;
			const payload = multipart ? await req.formData() : await req.json();
			calls.push({ method, payload, raw, contentType });
			if (loseResponse && method === 'sendDocument') throw new Error('response lost');
			const result = method === 'sendMediaGroup' ? [{ message_id: 901 }, { message_id: 902 }] : { message_id: 900 };
			return Response.json({ ok: true, result });
		},
	});
	return { api, calls };
}

// Workerd's formData() in this project decodes file parts as strings; check raw bytes.
function multipartFile(call, reference) {
	const value = reference.replace('attach://', '');
	const boundary = call.contentType.split('boundary=')[1];
	const rawText = String.fromCharCode(...call.raw);
	const header = `name="${value}";filename=`;
	const offset = rawText.indexOf(header);
	if (offset === -1) throw new Error('No multipart file attachment found');
	const nameStart = offset + header.length;
	const filename = rawText.slice(nameStart, rawText.indexOf('\r\n', nameStart)).replace(/^"|"$/g, '');
	const start = rawText.indexOf('\r\n\r\n', nameStart) + 4;
	const end = rawText.indexOf(`\r\n--${boundary}`, start);
	return { filename, bytes: call.raw.slice(start, end) };
}

function assetResponse(url) {
	if (url === PHOTO) return new Response(PNG, { headers: { 'content-type': 'image/png' } });
	if (url === VIDEO) return new Response(MP4, { headers: { 'content-type': 'video/mp4' } });
	throw new Error('unexpected fixture URL');
}

beforeAll(async () => {
	await createScheduleTables(env.my_database);
	await env.my_database.exec(CHANNELS_TABLE);
});

beforeEach(async () => {
	await resetScheduleTables(env.my_database);
	await env.my_database.exec('DELETE FROM channels;');
	await env.my_database.exec('DELETE FROM bot_settings;');
});

describe('web images without Telegram photo compression', () => {
	it('sends the exact source bytes over real grammY multipart and ignores a legacy compressed file ID', async () => {
		const id = await seed([{ kind: 'photo', url: PHOTO, fileId: 'old-compressed-photo' }]);
		const { api, calls } = mockTelegram();
		const fetchImpl = vi.fn(async (url) => assetResponse(url));
		expect(await publishOne(api, env.my_database, id, NOW + 1, { fetchImpl })).toEqual({ ok: true, status: 'published' });
		const files = calls.filter((c) => c.payload instanceof FormData);
		expect(files.map((c) => c.method)).toEqual(['sendDocument']);
		const body = files[0].payload;
		expect(body.get('chat_id')).toBe(String(TARGET));
		expect(body.get('caption')).toBe('web caption');
		expect(JSON.parse(body.get('caption_entities'))).toEqual(CAPTION);
		const file = multipartFile(files[0], body.get('document'));
		expect(file).toEqual({ filename: 'item-1.png', bytes: PNG });
		expect(calls.some((c) => c.method === 'sendPhoto')).toBe(false);
	});

	it('sends every member of a mixed web album as one ordered document group', async () => {
		const id = await seed([
			{ kind: 'photo', url: PHOTO },
			{ kind: 'video', url: VIDEO, fileId: 'old-video' },
		]);
		const { api, calls } = mockTelegram();
		const fetchImpl = vi.fn(async (url) => assetResponse(url));
		expect((await publishOne(api, env.my_database, id, NOW + 1, { fetchImpl })).status).toBe('published');
		expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([PHOTO, VIDEO]);
		const files = calls.filter((c) => c.payload instanceof FormData);
		expect(files.map((c) => c.method)).toEqual(['sendMediaGroup']);
		const body = files[0].payload;
		const entries = JSON.parse(body.get('media'));
		expect(entries.map(({ type }) => type)).toEqual(['document', 'document']);
		expect(entries[0]).toMatchObject({ caption: 'web caption', caption_entities: CAPTION });
		expect(entries[1].caption).toBeUndefined();
		for (const [index, bytes] of [PNG, MP4].entries()) {
			const file = multipartFile(files[0], entries[index].media);
			expect(file.bytes).toEqual(bytes);
		}
	});

	it('uses the latest setting for already queued posts and keeps mixed inline albums together', async () => {
		const inlinePost = await seed([
			{ kind: 'photo', url: PHOTO },
			{ kind: 'video', url: VIDEO },
		]);
		const documentPost = await seed([{ kind: 'photo', url: PHOTO }]);
		await setWebImageMode(env.my_database, 'inline');
		const { api, calls } = mockTelegram();
		expect((await publishOne(api, env.my_database, inlinePost, NOW + 1, { fetchImpl: async (url) => assetResponse(url) })).status).toBe(
			'published',
		);
		const [inline] = calls.filter((c) => c.method === 'sendMediaGroup');
		const entries = JSON.parse(inline.payload.get('media'));
		expect(entries.map(({ type }) => type)).toEqual(['photo', 'video']);
		expect(entries[0]).toMatchObject({ caption: 'web caption', caption_entities: CAPTION });
		expect(multipartFile(inline, entries[0].media).bytes).toEqual(PNG);
		await setWebImageMode(env.my_database, 'document');
		expect((await publishOne(api, env.my_database, documentPost, NOW + 2, { fetchImpl: async (url) => assetResponse(url) })).status).toBe(
			'published',
		);
		expect(calls.filter((c) => c.payload instanceof FormData).map((c) => c.method)).toEqual(['sendMediaGroup', 'sendDocument']);
	});

	it('publishes a single web image inline with sendPhoto when that mode is selected', async () => {
		await setWebImageMode(env.my_database, 'inline');
		const id = await seed([{ kind: 'photo', url: PHOTO }]);
		const { api, calls } = mockTelegram();
		expect((await publishOne(api, env.my_database, id, NOW + 1, { fetchImpl: async (url) => assetResponse(url) })).status).toBe(
			'published',
		);
		const [sent] = calls.filter((c) => c.payload instanceof FormData);
		expect(sent.method).toBe('sendPhoto');
		expect(sent.payload.get('disable_content_type_detection')).toBeNull();
		expect(multipartFile(sent, sent.payload.get('photo')).bytes).toEqual(PNG);
	});

	it('reports a missing member without posting an incomplete or compressed album', async () => {
		const id = await seed([
			{ kind: 'photo', url: PHOTO, fileId: 'fallback-photo' },
			{ kind: 'video', url: VIDEO },
		]);
		const { api, calls } = mockTelegram();
		const fetchImpl = vi.fn(async (url) => (url === PHOTO ? assetResponse(url) : new Response('', { status: 403 })));
		expect((await publishOne(api, env.my_database, id, NOW + 1, { fetchImpl })).status).toBe('failed');
		expect(calls.map((c) => c.method)).toEqual(['sendMessage']);
		expect(calls[0].payload.chat_id).toBe(ADMIN);
		expect(calls[0].payload.text).toContain('آیتم ۲');
		expect(calls[0].payload.text).toContain('HTTP 403');
		expect(calls[0].payload.text).not.toContain(VIDEO);
	});

	it('retries a temporary source download error, but not an ambiguous document send', async () => {
		const id = await seed([{ kind: 'photo', url: PHOTO }]);
		const { api, calls } = mockTelegram({ loseResponse: true });
		const fetchImpl = vi.fn(async () => new Response('', { status: 503 }));
		expect((await publishOne(api, env.my_database, id, NOW + 1, { fetchImpl })).status).toBe('retry-scheduled');
		expect(calls).toHaveLength(0);
		const { publishAt } = await getPost(env.my_database, id);
		expect((await publishOne(api, env.my_database, id, publishAt, { fetchImpl: async () => assetResponse(PHOTO) })).status).toBe('failed');
		expect(calls.map((c) => c.method)).toEqual(['sendDocument', 'sendMessage']);
		expect(await listReadyPosts(env.my_database, NOW + 100_000, 10)).not.toContain(id);
		expect(await reschedulePost(env.my_database, id, NOW + 600, NOW + 601)).toBe(false);
	});
});

const NATIVE_ENV = {
	MTPROTO_PUBLIC_SOURCES: '@source_chan',
	MTPROTO_READER_URL: 'https://reader.example/v1/media',
	MTPROTO_READER_TOKEN: 'b'.repeat(45),
};

async function nativeRule() {
	await saveSourceRule(env.my_database, {
		sourceChannelId: publicSourceChannelId('source_chan'),
		sourceTitle: 'source',
		sourceUsername: 'source_chan',
		targetChannelId: TARGET,
		delayMinutes: 0,
		addedBy: ADMIN,
		notifyChatId: ADMIN,
		pollUsername: 'source_chan',
		now: NOW,
	});
}

function wire(ids, assets, { truncate = false, manifestIds = ids } = {}) {
	const manifest = new TextEncoder().encode(
		JSON.stringify({
			username: 'source_chan',
			ids: manifestIds,
			assets: assets.map((a) => ({ id: a.id, length: a.bytes.length, extension: a.extension, width: a.width, height: a.height })),
		}),
	);
	const prefix = new Uint8Array(4);
	new DataView(prefix.buffer).setUint32(0, manifest.length);
	const chunks = [prefix.slice(0, 2), prefix.slice(2), manifest.slice(0, 11), manifest.slice(11), ...assets.map((a) => a.bytes)];
	if (truncate) chunks.pop();
	return new Response(
		new ReadableStream({
			start(controller) {
				for (const c of chunks) controller.enqueue(c);
				controller.close();
			},
		}),
		{ headers: { 'content-type': 'application/vnd.shadow.media.v1' } },
	);
}

function nativeFetch(mock) {
	return (config, request) => readNativePublicMedia(config, request, mock);
}

describe('authenticated Telegram media from the external reader', () => {
	it('sends max-quality reader bytes as a document without rereading preview or leaking token to Telegram', async () => {
		await nativeRule();
		const id = await seed([{ kind: 'photo', url: PHOTO, telegramMessageId: 10674, fileId: 'compressed' }]);
		const { api, calls } = mockTelegram();
		const preview = vi.fn(async () => {
			throw new Error('preview requested');
		});
		const reader = vi.fn(async (endpoint, init) => {
			expect(endpoint.href).toBe(NATIVE_ENV.MTPROTO_READER_URL);
			expect(init.redirect).toBe('error');
			expect(init.headers.authorization).toBe(`Bearer ${NATIVE_ENV.MTPROTO_READER_TOKEN}`);
			expect(JSON.parse(init.body)).toEqual({ username: 'source_chan', items: [{ id: 10674, kind: 'photo' }] });
			return wire([10674], [{ id: 10674, bytes: PNG, extension: 'png', width: 2560, height: 1567 }]);
		});
		expect(
			await publishOne(api, env.my_database, id, NOW + 1, { nativeEnv: NATIVE_ENV, nativeReader: nativeFetch(reader), fetchImpl: preview }),
		).toEqual({ ok: true, status: 'published' });
		const media = calls.find((c) => c.method === 'sendDocument');
		expect(multipartFile(media, media.payload.get('document')).bytes).toEqual(PNG);
		expect(calls.some((c) => c.method === 'sendPhoto')).toBe(false);
		expect(JSON.stringify(calls)).not.toContain(NATIVE_ENV.MTPROTO_READER_TOKEN);
		expect(preview).not.toHaveBeenCalled();
	});

	it('preserves ordered member IDs and the existing inline setting for a mixed album', async () => {
		await nativeRule();
		await setWebImageMode(env.my_database, 'inline');
		const id = await seed([
			{ kind: 'photo', url: PHOTO, telegramMessageId: 51 },
			{ kind: 'video', url: VIDEO, telegramMessageId: 58 },
		]);
		const { api, calls } = mockTelegram();
		const reader = vi.fn(async (_endpoint, init) => {
			expect(JSON.parse(init.body).items).toEqual([
				{ id: 51, kind: 'photo' },
				{ id: 58, kind: 'video' },
			]);
			return wire(
				[51, 58],
				[
					{ id: 51, bytes: PNG, extension: 'png' },
					{ id: 58, bytes: MP4, extension: 'mp4' },
				],
			);
		});
		expect((await publishOne(api, env.my_database, id, NOW + 1, { nativeEnv: NATIVE_ENV, nativeReader: nativeFetch(reader) })).ok).toBe(
			true,
		);
		const form = calls.find((c) => c.method === 'sendMediaGroup');
		const group = JSON.parse(form.payload.get('media'));
		expect(group.map((a) => a.type)).toEqual(['photo', 'video']);
		expect(group.map((a) => multipartFile(form, a.media).bytes)).toEqual([PNG, MP4]);
	});

	it.each(['wrong-id', 'truncated', 'protected', 'missing-album-id', 'disabled-rule'])(
		'does not publish with %s and never downgrades to preview',
		async (kind) => {
			await nativeRule();
			const items = [{ kind: 'photo', url: PHOTO, telegramMessageId: 51 }];
			if (kind === 'missing-album-id') items.push({ kind: 'video', url: VIDEO });
			if (kind === 'disabled-rule') await setRuleEnabled(env.my_database, publicSourceChannelId('source_chan'), false, NOW);
			const id = await seed(items);
			const { api, calls } = mockTelegram();
			const preview = vi.fn(async () => assetResponse(PHOTO));
			const reader = vi.fn(async () =>
				kind === 'protected'
					? new Response(null, { status: 451 })
					: wire([51], [{ id: 51, bytes: PNG, extension: 'png' }], {
							truncate: kind === 'truncated',
							manifestIds: kind === 'wrong-id' ? [52] : [51],
						}),
			);
			expect(
				(
					await publishOne(api, env.my_database, id, NOW + 1, {
						nativeEnv: NATIVE_ENV,
						nativeReader: nativeFetch(reader),
						fetchImpl: preview,
					})
				).status,
			).toBe('failed');
			expect(calls.some((c) => c.payload instanceof FormData)).toBe(false);
			expect(preview).not.toHaveBeenCalled();
			if (['missing-album-id', 'disabled-rule'].includes(kind)) expect(reader).not.toHaveBeenCalled();
		},
	);

	it('keeps a flood-limited post scheduled past Retry-After without fetching the preview', async () => {
		await nativeRule();
		const id = await seed([{ kind: 'photo', url: PHOTO, telegramMessageId: 51 }]);
		const { api, calls } = mockTelegram();
		const peek = vi.fn();
		const time = Math.floor(Date.now() / 1000);
		const reader = async () => new Response(null, { status: 429, headers: { 'retry-after': '600' } });
		expect(
			(await publishOne(api, env.my_database, id, time, { nativeEnv: NATIVE_ENV, nativeReader: nativeFetch(reader), fetchImpl: peek }))
				.status,
		).toBe('retry-scheduled');
		const post = await getPost(env.my_database, id);
		expect(post.publishAt).toBeGreaterThanOrEqual(time + 600);
		expect(post.status).toBe('scheduled');
		expect(calls.some((c) => c.payload instanceof FormData)).toBe(false);
		expect(peek).not.toHaveBeenCalled();
	});
});
