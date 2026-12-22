import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { InputFile } from 'grammy';
import { publishOne } from '../src/telegram/publishQueue.js';
import { appendItem, createQueuedPost, finalizePost, listReadyPosts, reschedulePost } from '../src/telegram/db/postQueue.js';
import { downloadTrustedMedia, parseTrustedMediaUrl, isTrustedMediaHost } from '../src/telegram/services/mediaDownload.js';
import { CHANNELS_TABLE, createScheduleTables, resetScheduleTables } from './helpers/scheduleSchema.js';
import { publicSourceChannelId } from '../src/core/schedule/publicFeed.js';
import { feedItemKey } from '../src/telegram/pollSources.js';

const NOW = 1_800_000_000;
const TARGET = -1001234567890;
const SOURCE = publicSourceChannelId('source_chan');
const ADMIN_CHAT = 555;
const URL1 = 'https://cdn1.telesco.pe/file/one-secret-sig.jpg';
const URL2 = 'https://cdn4.telesco.pe/file/two-secret-sig.jpg';

const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
const MP4 = Uint8Array.of(0, 0, 0, 20, 102, 116, 121, 112, 105, 115, 111, 109, 0, 0, 0, 1);
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);

function respond(body, { status = 200, type = 'image/jpeg', headers = {} } = {}) {
	return new Response(body, { status, headers: { 'content-type': type, ...headers } });
}

describe('trusted media origins', () => {
	it('accepts only explicit https hosts without credentials or odd ports', () => {
		expect(isTrustedMediaHost('cdn1.telesco.pe')).toBe(true);
		expect(isTrustedMediaHost('pbs.twimg.com')).toBe(true);
		expect(isTrustedMediaHost('telesco.pe')).toBe(false);
		expect(isTrustedMediaHost('evil-telesco.pe')).toBe(false);
		expect(isTrustedMediaHost('cdn1.telesco.pe.evil.example')).toBe(false);
		expect(parseTrustedMediaUrl('http://cdn1.telesco.pe/a.jpg')).toBeNull();
		expect(parseTrustedMediaUrl('https://user:pw@cdn1.telesco.pe/a.jpg')).toBeNull();
		expect(parseTrustedMediaUrl('https://cdn1.telesco.pe:8443/a.jpg')).toBeNull();
		expect(parseTrustedMediaUrl('https://127.0.0.1/a.jpg')).toBeNull();
		expect(parseTrustedMediaUrl('https://cdn1.telesco.pe/a.jpg')).not.toBeNull();
	});
});

describe('downloadTrustedMedia', () => {
	it('downloads a valid photo', async () => {
		const fetchImpl = vi.fn(async () => respond(JPEG));
		const r = await downloadTrustedMedia(URL1, 'photo', { fetchImpl });
		expect(r).toMatchObject({ ok: true, contentType: 'image/jpeg', extension: 'jpg' });
		expect(fetchImpl.mock.calls[0][1]).toMatchObject({ redirect: 'manual', method: 'GET' });
	});

	it('never fetches an untrusted origin', async () => {
		const fetchImpl = vi.fn();
		expect(await downloadTrustedMedia('https://evil.example/a.jpg', 'photo', { fetchImpl })).toEqual({
			ok: false,
			reason: 'untrusted_origin',
			status: null,
		});
		expect(fetchImpl).not.toHaveBeenCalled();
	});

	it('follows redirects only to trusted hosts', async () => {
		const fetchImpl = vi
			.fn()
			.mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: 'https://cdn4.telesco.pe/real.jpg' } }))
			.mockResolvedValueOnce(respond(JPEG));
		expect((await downloadTrustedMedia(URL1, 'photo', { fetchImpl })).ok).toBe(true);
		expect(fetchImpl.mock.calls[1][0]).toBe('https://cdn4.telesco.pe/real.jpg');

		for (const location of ['https://evil.example/x.jpg', 'http://cdn1.telesco.pe/x.jpg', 'https://169.254.169.254/latest']) {
			const f = vi.fn().mockResolvedValue(new Response(null, { status: 301, headers: { location } }));
			expect(await downloadTrustedMedia(URL1, 'photo', { fetchImpl: f })).toEqual({ ok: false, reason: 'bad_redirect', status: 301 });
			expect(f).toHaveBeenCalledTimes(1);
		}
	});

	it('stops after too many redirects', async () => {
		const f = vi.fn(async () => new Response(null, { status: 302, headers: { location: URL2 } }));
		expect(await downloadTrustedMedia(URL1, 'photo', { fetchImpl: f })).toMatchObject({ ok: false, reason: 'bad_redirect' });
		expect(f).toHaveBeenCalledTimes(4);
	});

	it('reports the HTTP status, wrong types, mismatched bytes and oversize files', async () => {
		expect(await downloadTrustedMedia(URL1, 'photo', { fetchImpl: async () => respond('x', { status: 403 }) })).toEqual({
			ok: false,
			reason: 'http_status',
			status: 403,
		});
		expect(await downloadTrustedMedia(URL1, 'photo', { fetchImpl: async () => respond('<html>', { type: 'text/html' }) })).toMatchObject({
			ok: false,
			reason: 'bad_type',
		});
		// header says jpeg, bytes are PNG
		expect(await downloadTrustedMedia(URL1, 'photo', { fetchImpl: async () => respond(PNG) })).toMatchObject({
			ok: false,
			reason: 'bad_type',
		});
		expect(
			await downloadTrustedMedia(URL1, 'photo', {
				fetchImpl: async () => respond(JPEG, { headers: { 'content-length': String(99 * 1024 * 1024) } }),
			}),
		).toMatchObject({ ok: false, reason: 'too_large' });
		// no content-length: the stream is cut at the limit
		expect(await downloadTrustedMedia(URL1, 'photo', { maxBytes: 8, fetchImpl: async () => respond(JPEG) })).toMatchObject({
			ok: false,
			reason: 'too_large',
		});
	});

	it('maps network errors and timeouts without exposing messages', async () => {
		expect(
			await downloadTrustedMedia(URL1, 'photo', {
				fetchImpl: async () => {
					throw new Error(`boom ${URL1}`);
				},
			}),
		).toEqual({ ok: false, reason: 'network', status: null });
		expect(
			await downloadTrustedMedia(URL1, 'photo', {
				fetchImpl: async () => {
					throw Object.assign(new Error('t'), { name: 'TimeoutError' });
				},
			}),
		).toEqual({ ok: false, reason: 'timeout', status: null });
	});
});

/** تلگرامِ ساختگی: آلبومِ دارای لینک رد می‌شود؛ آلبومِ دارای فایل می‌رود */
class UploadApi {
	constructor({ groupUploadError = null } = {}) {
		this.calls = [];
		this.groupUploadError = groupUploadError;
		this.nextId = 2000;
	}
	async sendPhoto(chatId, photo) {
		this.calls.push({ method: 'sendPhoto', args: [chatId, photo] });
		if (typeof photo === 'string') throw Object.assign(new Error(`Bad Request: failed to get HTTP URL content`), { error_code: 400 });
		return { message_id: ++this.nextId, photo: [{ file_id: 'f', width: 1, height: 1 }] };
	}
	async sendMediaGroup(chatId, media) {
		this.calls.push({ method: 'sendMediaGroup', args: [chatId, media] });
		if (media.some((m) => typeof m.media === 'string' && m.media.startsWith('http'))) {
			throw Object.assign(new Error('Bad Request: failed to get HTTP URL content'), { error_code: 400 });
		}
		if (this.groupUploadError) throw this.groupUploadError;
		return media.map(() => ({ message_id: ++this.nextId }));
	}
	async sendMessage(chatId, text) {
		this.calls.push({ method: 'sendMessage', args: [chatId, text] });
		return { message_id: ++this.nextId };
	}
	async editMessageText(chatId, messageId, text) {
		this.calls.push({ method: 'editMessageText', args: [chatId, messageId, text] });
		return true;
	}
	async deleteMessage() {
		return true;
	}
	async copyMessage() {
		return { message_id: ++this.nextId };
	}
	async answerCallbackQuery() {
		return true;
	}
	notices() {
		return this.calls.filter((c) => c.method === 'sendMessage' || c.method === 'editMessageText').map((c) => String(c.args.at(-1)));
	}
	groupCalls() {
		return this.calls.filter((c) => c.method === 'sendMediaGroup' && c.args[0] === TARGET);
	}
}

async function queueAlbum(items) {
	const db = env.my_database;
	const id = await createQueuedPost(db, {
		sourceChannelId: SOURCE,
		sourceTitle: 'مبدأ',
		sourceUsername: 'source_chan',
		targetChannelId: TARGET,
		mediaGroupId: null,
		createdBy: ADMIN_CHAT,
		now: NOW,
	});
	for (const [index, item] of items.entries()) {
		await appendItem(
			db,
			id,
			{
				sourceMessageId: feedItemKey(11, index),
				kind: 'video',
				fileId: item.fileId ?? null,
				text: index === 0 ? 'cap' : null,
				entities: null,
				extra: item.url ? { sourceUrl: item.url } : null,
			},
			NOW,
		);
	}
	await finalizePost(db, id, NOW, NOW);
	return id;
}

beforeAll(async () => {
	await createScheduleTables(env.my_database);
	await env.my_database.exec(CHANNELS_TABLE);
});

beforeEach(async () => {
	await resetScheduleTables(env.my_database);
	await env.my_database.exec('DELETE FROM channels;');
	await env.my_database
		.prepare('INSERT INTO channels (channel_id, title, username) VALUES (?, ?, ?)')
		.bind(TARGET, 'کانال مقصد', 'target_chan')
		.run();
});

describe('upload fallback in publishOne', () => {
	it('uploads the downloaded files in album order when Telegram cannot fetch the links', async () => {
		const id = await queueAlbum([{ url: URL1 }, { url: URL2 }]);
		const api = new UploadApi();
		const fetchImpl = vi.fn(async (url) => respond(url === URL1 ? MP4 : Uint8Array.from([...MP4, 1]), { type: 'video/mp4' }));

		expect(await publishOne(api, env.my_database, id, NOW + 10, { fetchImpl })).toEqual({ ok: true, status: 'published' });

		const groups = api.groupCalls();
		expect(groups).toHaveLength(2); // links rejected once, then the uploaded files
		const uploaded = groups[1].args[1];
		expect(uploaded.map((m) => m.media instanceof InputFile)).toEqual([true, true]);
		expect(uploaded[0].caption).toBe('cap');
		expect(fetchImpl.mock.calls.map((c) => c[0])).toEqual([URL1, URL2]);
		expect(api.notices().join('\n')).not.toContain('secret-sig');
	});

	it('keeps existing file_ids in place when only some items are link-only', async () => {
		const id = await queueAlbum([{ fileId: 'existing-file-id' }, { url: URL2 }]);
		const api = new UploadApi();
		const fetchImpl = vi.fn(async () => respond(MP4, { type: 'video/mp4' }));

		expect((await publishOne(api, env.my_database, id, NOW + 10, { fetchImpl })).status).toBe('published');
		const uploaded = api.groupCalls().at(-1).args[1];
		expect(uploaded[0].media).toBe('existing-file-id');
		expect(uploaded[1].media instanceof InputFile).toBe(true);
		expect(fetchImpl).toHaveBeenCalledTimes(1);
	});

	it('does not send a surviving file_id by itself when another item cannot be downloaded', async () => {
		const id = await queueAlbum([{ fileId: 'existing-file-id' }, { url: URL2 }]);
		const api = new UploadApi();
		const fetchImpl = vi.fn(async () => respond('no', { status: 403 }));
		expect(await publishOne(api, env.my_database, id, NOW + 10, { fetchImpl })).toEqual({ ok: false, status: 'failed' });
		expect(api.calls.filter((c) => c.args[0] === TARGET).map((c) => c.method)).toEqual(['sendMediaGroup']);
		expect(api.notices().at(-1)).toContain('آیتم ۲');
	});

	it('reports the failing item and HTTP status, without links, and sends nothing partial', async () => {
		const id = await queueAlbum([{ url: URL1 }, { url: URL2 }]);
		const api = new UploadApi();
		const fetchImpl = vi.fn(async (url) => (url === URL1 ? respond(MP4, { type: 'video/mp4' }) : respond('no', { status: 403 })));
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			expect(await publishOne(api, env.my_database, id, NOW + 10, { fetchImpl })).toEqual({ ok: false, status: 'failed' });
			const logged = JSON.stringify(warn.mock.calls);
			expect(logged).toContain('#2 http_status 403');
			expect(logged).not.toContain('secret-sig');
		} finally {
			warn.mockRestore();
		}
		expect(api.groupCalls()).toHaveLength(1); // only the original link attempt
		const text = api.notices().at(-1);
		expect(text).toContain('آیتم ۲');
		expect(text).toContain('HTTP 403');
		expect(text).not.toContain('secret-sig');
		expect(text).not.toContain('telesco.pe');
	});

	it('does not auto-retry or resend when the upload outcome is unknown', async () => {
		const id = await queueAlbum([{ url: URL1 }, { url: URL2 }]);
		const api = new UploadApi({ groupUploadError: new Error('network lost') });
		const fetchImpl = vi.fn(async () => respond(MP4, { type: 'video/mp4' }));

		expect(await publishOne(api, env.my_database, id, NOW + 10, { fetchImpl })).toEqual({ ok: false, status: 'failed' });
		expect(api.groupCalls()).toHaveLength(2);
		expect(api.notices().at(-1)).toContain('معلوم نیست پست به کانال رسیده');
		// Cron and stale manual buttons cannot schedule or resend an ambiguous delivery.
		expect(await listReadyPosts(env.my_database, NOW + 100_000, 10)).not.toContain(id);
		expect(await reschedulePost(env.my_database, id, NOW + 100, NOW + 100)).toBe(false);
		expect((await publishOne(api, env.my_database, id, NOW + 100, { fetchImpl })).status).toBe('skipped');
		expect(api.groupCalls()).toHaveLength(2);
	});

	it('does not download anything for errors that are not a definite fetch failure', async () => {
		const id = await queueAlbum([{ url: URL1 }, { url: URL2 }]);
		const api = new UploadApi();
		api.sendMediaGroup = async () => {
			throw Object.assign(new Error('Internal Server Error'), { error_code: 500 });
		};
		const fetchImpl = vi.fn();
		expect((await publishOne(api, env.my_database, id, NOW + 10, { fetchImpl })).status).toBe('failed');
		expect(fetchImpl).not.toHaveBeenCalled();
		expect(await listReadyPosts(env.my_database, NOW + 100_000, 10)).not.toContain(id);
	});

	it('does not download links from untrusted hosts', async () => {
		const id = await queueAlbum([{ url: 'https://evil.example/a.jpg' }, { url: URL2 }]);
		const api = new UploadApi();
		const fetchImpl = vi.fn(async () => respond(MP4, { type: 'video/mp4' }));
		expect((await publishOne(api, env.my_database, id, NOW + 10, { fetchImpl })).status).toBe('failed');
		expect(fetchImpl).not.toHaveBeenCalledWith('https://evil.example/a.jpg', expect.anything());
		expect(api.notices().at(-1)).toContain('آیتم ۱');
	});
});
