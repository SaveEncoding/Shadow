import { Api } from 'grammy';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { publicSourceChannelId } from '../src/core/schedule/publicFeed.js';
import { appendItem, createQueuedPost, finalizePost, getPost, listReadyPosts, reschedulePost } from '../src/telegram/db/postQueue.js';
import { publishOne } from '../src/telegram/publishQueue.js';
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
				extra: { sourceUrl: asset.url },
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
