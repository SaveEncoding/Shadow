import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { publishOne } from '../src/telegram/publishQueue.js';
import { mediaFetchHint } from '../src/telegram/publishQueue.js';
import { appendItem, createQueuedPost, finalizePost, getPost } from '../src/telegram/db/postQueue.js';
import { CHANNELS_TABLE, createScheduleTables, resetScheduleTables } from './helpers/scheduleSchema.js';
import { publicSourceChannelId } from '../src/core/schedule/publicFeed.js';
import { feedItemKey } from '../src/telegram/pollSources.js';

/**
 * آیتمی که `file_id` ندارد (منبع وبی که اسپول نشده) در لحظه‌ی انتشار باید
 * تلگرام بتواند لینکش را خودش بگیرد؛ اگر نتواند، کل پست شکست می‌خورد
 * (`failed to get HTTP URL content`). این تست‌ها دو چیز را تثبیت می‌کنند:
 *   ۱. درست پیش از ارسال، دوباره برای گرفتن `file_id` تلاش می‌کنیم؛
 *   ۲. وقتی نشد، پیامِ شکست می‌گوید چرا (نه اینکه تقصیرِ دسترسی باشد).
 */

const NOW = 1_800_000_000;
const TARGET = -1001234567890;
const SOURCE = publicSourceChannelId('source_chan');
const ADMIN_CHAT = 555;
const CDN = 'https://cdn4.telegram-cdn.org/file/abc123.jpg?sig=fake-signature';

/** کلاینتی که فقط برای ارسال به چت ادمین `file_id` می‌دهد (نقشِ اسپول) */
class SpoolApi {
	constructor({ spoolFails = false, publishFails = null } = {}) {
		this.calls = [];
		this.spoolFails = spoolFails;
		this.publishFails = publishFails;
		this.nextId = 1000;
	}

	_record(method, args) {
		this.calls.push({ method, args });
	}

	async sendPhoto(chatId, photo) {
		this._record('sendPhoto', [chatId, photo]);
		if (chatId === ADMIN_CHAT) {
			if (this.spoolFails) {
				const err = new Error(`Bad Request: failed to get HTTP URL content ${CDN}`);
				err.error_code = 400;
				throw err;
			}
			return { message_id: ++this.nextId, photo: [{ file_id: 'file-from-spool', width: 800, height: 600 }] };
		}
		if (this.publishFails) {
			const err = new Error(this.publishFails);
			err.error_code = 400;
			throw err;
		}
		return { message_id: ++this.nextId, photo: [{ file_id: 'x', width: 1, height: 1 }] };
	}

	async sendVideo(chatId, video) {
		this._record('sendVideo', [chatId, video]);
		return { message_id: ++this.nextId, video: { file_id: 'video-from-spool' } };
	}

	async sendMessage(chatId, text) {
		this._record('sendMessage', [chatId, text]);
		return { message_id: ++this.nextId };
	}

	async editMessageText(chatId, messageId, text) {
		this._record('editMessageText', [chatId, messageId, text]);
		return true;
	}

	async deleteMessage(chatId, messageId) {
		this._record('deleteMessage', [chatId, messageId]);
		return true;
	}

	async copyMessage() {
		return { message_id: ++this.nextId };
	}
	async answerCallbackQuery() {
		return true;
	}

	texts() {
		return this.calls.filter((c) => c.method === 'sendMessage' || c.method === 'editMessageText').map((c) => String(c.args.at(-1)));
	}
}

async function queueUrlOnlyPost() {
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
	await appendItem(
		db,
		id,
		{
			sourceMessageId: feedItemKey(11, 0),
			kind: 'photo',
			fileId: null,
			text: 'private-caption',
			entities: null,
			extra: { sourceUrl: CDN },
		},
		NOW,
	);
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

describe('re-spooling right before publish', () => {
	it('takes a file_id before sending, so the publish no longer depends on the URL', async () => {
		const postId = await queueUrlOnlyPost();
		const api = new SpoolApi();

		const result = await publishOne(api, env.my_database, postId, NOW + 10);

		expect(result.status).toBe('published');
		// ارسالِ نهایی به کانال با file_id است، نه با لینک
		const toChannel = api.calls.filter((c) => c.method === 'sendPhoto' && c.args[0] === TARGET);
		expect(toChannel).toHaveLength(1);
		expect(toChannel[0].args[1]).toBe('file-from-spool');
		// پیام موقتِ اسپول پاک شده است
		expect(api.calls.some((c) => c.method === 'deleteMessage')).toBe(true);
		// و برای تلاشِ بعدی ذخیره شده است
		expect((await getPost(env.my_database, postId)).items[0].fileId).toBe('file-from-spool');
	});

	it('reports the public origin and observed failure time only to the existing admin chat, without raw URLs or errors', async () => {
		const postId = await queueUrlOnlyPost();
		const api = new SpoolApi({
			spoolFails: true,
			publishFails: `Bad Request: failed to send message #1 with the error message "WEBPAGE_CURL_FAILED" ${CDN} synthetic-secret`,
		});
		const attemptAt = NOW + 10;
		const failureAt = NOW + 75;
		const clock = vi.spyOn(Date, 'now').mockReturnValue(attemptAt * 1000);
		const sendPhoto = api.sendPhoto.bind(api);
		vi.spyOn(api, 'sendPhoto').mockImplementation((chatId, photo) => {
			if (chatId === TARGET) clock.mockReturnValue(failureAt * 1000);
			return sendPhoto(chatId, photo);
		});
		try {
			expect(await publishOne(api, env.my_database, postId, attemptAt)).toEqual({ ok: false, status: 'failed' });
		} finally {
			clock.mockRestore();
		}

		const toChannel = api.calls.filter((c) => c.method === 'sendPhoto' && c.args[0] === TARGET);
		expect(toChannel[0].args[1]).toBe(CDN);
		const notices = api.calls.filter((c) => c.method === 'sendMessage');
		expect(notices).toHaveLength(1);
		expect(notices[0].args[0]).toBe(ADMIN_CHAT);
		const text = notices[0].args[1];
		expect(text).toContain('https://t.me/source_chan/11');
		expect(text).toContain(`<code>${postId}</code>`);
		expect(text).toContain(`${new Date(failureAt * 1000).toISOString().slice(0, 19).replace('T', ' ')} UTC`);
		expect(text).toContain('WEBPAGE_CURL_FAILED');
		expect(text).toContain('file_id هم ناموفق بود');
		for (const privateValue of [
			'cdn4.telegram-cdn.org',
			'fake-signature',
			'synthetic-secret',
			'private-caption',
			'ادمین است و اجازه‌ی ارسال دارد',
		]) {
			expect(text).not.toContain(privateValue);
		}
	});
});

describe('mediaFetchHint', () => {
	const post = (items) => ({ items });

	it('reports the item count and failed spool attempt without including URLs or raw error text', () => {
		const hint = mediaFetchHint(
			post([{ kind: 'photo', fileId: null, extra: { sourceUrl: CDN } }]),
			'Bad Request: failed to get HTTP URL content',
			`Bad Request: failed to get HTTP URL content ${CDN}`,
		);
		expect(hint).not.toContain('cdn4.telegram-cdn.org');
		expect(hint).not.toContain('Bad Request');
		expect(hint).toContain('۱ آیتم');
		expect(hint).toContain('file_id هم ناموفق بود');
	});

	it('stays silent when the error is not about fetching', () => {
		expect(
			mediaFetchHint(post([{ kind: 'photo', fileId: null, extra: { sourceUrl: CDN } }]), 'Forbidden: bot is not a member', null),
		).toBeNull();
	});

	it('stays silent when every item has a file_id', () => {
		expect(mediaFetchHint(post([{ kind: 'photo', fileId: 'f1', extra: null }]), 'failed to get HTTP URL content', null)).toBeNull();
	});
});
