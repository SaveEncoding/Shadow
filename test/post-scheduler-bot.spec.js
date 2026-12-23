import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { createBot, executionCtxStorage } from '../src/telegram/bot.js';
import { menuFeature } from '../src/telegram/features/menu.js';
import { getPendingInput, setPendingInput } from '../src/telegram/db/pendingInput.js';
import { postSchedulerFeature } from '../src/telegram/features/postScheduler.js';
import { channelSuffixFeature } from '../src/telegram/features/channelSuffix.js';
import { publishDuePosts } from '../src/telegram/publishQueue.js';
import { setWebImageMode } from '../src/telegram/db/settings.js';
import { ALBUM_GRACE_SECONDS } from '../src/core/schedule/timing.js';
import {
	findCaptureSession,
	getPost,
	getSourceRule,
	markFailed,
	saveSourceRule,
	startCaptureSession,
} from '../src/telegram/db/postQueue.js';
import { CHANNEL_ADMINS_TABLE, CHANNELS_TABLE, createScheduleTables, resetScheduleTables } from './helpers/scheduleSchema.js';
import { getPollSource, listRulesForTarget } from '../src/telegram/db/postQueue.js';
import { publicSourceChannelId } from '../src/core/schedule/publicFeed.js';
import { feedPage } from './helpers/feedFixture.js';
import { countingDb } from './helpers/countingDb.js';

/**
 * تست یکپارچه‌ی «بات واقعی + فیچر زمان‌بندی پست».
 *
 * مثل تست شطرنج، یک `Bot` واقعی grammY با شبکه‌ی قلابی می‌سازیم: middlewareها،
 * regex های callback_data و ترتیب ثبت‌ها همان چیزی است که در تولید اجرا می‌شود.
 */

const BOT_INFO = {
	id: 999,
	is_bot: true,
	first_name: 'Shadow',
	username: 'shadow_test_bot',
	can_join_groups: true,
	can_read_all_group_messages: false,
	supports_inline_queries: false,
};

const USER = { id: 777, is_bot: false, first_name: 'Ali', language_code: 'fa' };
const CHAT = { id: 777, type: 'private', first_name: 'Ali' };
const TARGET = -1001234567890;
const SOURCE = -1009876543210;

/** وضعیت بات در کانال‌ها؛ تست می‌تواند تغییرش دهد */
let memberStatus = 'administrator';
/** @type {Array<{ method: string, payload: any }>} */
let calls = [];
let editFails = false;
let nextReplyId = 1000;

function fakeResult(method, payload) {
	switch (method) {
		case 'getMe':
			return BOT_INFO;
		case 'sendMediaGroup':
			return payload.media.map((_, index) => ({ message_id: 60 + index, date: 0, chat: { id: payload.chat_id } }));
		case 'getChatMember':
			return { status: memberStatus, user: BOT_INFO, can_post_messages: true };
		case 'sendMessage':
			return {
				message_id: payload.reply_markup?.force_reply ? nextReplyId++ : 50,
				date: 0,
				chat: { id: payload.chat_id, type: payload.chat_id === USER.id ? 'private' : 'channel' },
				text: payload.text,
			};
		case 'editMessageText':
			if (editFails) {
				const err = new Error('Bad Request: message to edit not found');
				err.error_code = 400;
				throw err;
			}
			return { message_id: 50, date: 0, chat: { id: 1, type: 'private' }, text: payload.text ?? '' };
		case 'sendChatAction':
		case 'answerCallbackQuery':
			return true;
		default:
			if (method.startsWith('send')) {
				return { message_id: 60, date: 0, chat: { id: payload.chat_id } };
			}
			return true;
	}
}

/** `register` پیش‌فرض فقط فیچر زمان‌بندی است؛ تست زنجیره می‌تواند فیچر دیگری هم اضافه کند. */
async function setupBot(register) {
	calls = [];
	const bot = createBot({ ...env, TELEGRAM_TOKEN: '123:test', TELEGRAM_WEBHOOK_SECRET: 'secret' });
	if (register) await register(bot);
	else postSchedulerFeature(bot, env);
	bot.api.config.use((prev, method, payload) => {
		calls.push({ method, payload });
		try {
			return Promise.resolve({ ok: true, result: fakeResult(method, payload) });
		} catch (err) {
			return Promise.reject(err);
		}
	});
	await bot.init();
	calls = [];
	return bot;
}

let updateId = 1;

function messageUpdate(text, extra = {}) {
	return {
		update_id: updateId++,
		message: {
			message_id: 10,
			date: 1_700_000_000,
			chat: CHAT,
			from: USER,
			text,
			entities: [{ type: 'bot_command', offset: 0, length: text.split(' ')[0].length }],
			...extra,
		},
	};
}

/** فوروارد یک پست کانال به چت خصوصی بات */
function forwardedUpdate({
	from = { id: SOURCE, title: 'کانال مبدأ', username: 'source_chan', type: 'channel' },
	text = 'پست کانال',
	messageId = 101,
} = {}) {
	return {
		update_id: updateId++,
		message: {
			message_id: messageId,
			date: 1_700_000_000,
			chat: CHAT,
			from: USER,
			text,
			forward_origin: {
				type: 'channel',
				date: 1_700_000_000,
				chat: from,
				message_id: messageId,
			},
		},
	};
}

function channelPostUpdate({ chatId = SOURCE, messageId = 500, text = 'خبر تازه', edited = false } = {}) {
	const post = {
		message_id: messageId,
		date: 1_700_000_000,
		chat: { id: chatId, type: 'channel', title: 'کانال مبدأ', username: 'source_chan' },
		text,
	};
	return { update_id: updateId++, ...(edited ? { edited_channel_post: post } : { channel_post: post }) };
}

function callbackUpdate(data, from = USER) {
	return {
		update_id: updateId++,
		callback_query: {
			id: String(updateId),
			from,
			chat_instance: 'ci',
			data,
			message: { message_id: 50, date: Math.floor(Date.now() / 1000), chat: CHAT, text: 'previous' },
		},
	};
}

async function dispatch(bot, update) {
	const pending = [];
	await executionCtxStorage.run({ waitUntil: (promise) => pending.push(promise), passThroughOnException: () => {} }, () =>
		bot.handleUpdate(update),
	);
	await Promise.all(pending);
}

const lastCall = (method) => [...calls].reverse().find((c) => c.method === method);
const allTexts = () => calls.filter((c) => c.method === 'sendMessage' || c.method === 'editMessageText').map((c) => c.payload.text ?? '');
const lastScreenText = () => {
	const call = lastCall('editMessageText') ?? lastCall('sendMessage');
	return call?.payload.text ?? '';
};
const callbacksOf = (payload) => (payload?.reply_markup?.inline_keyboard ?? []).flat().map((b) => b.callback_data);
const lastCallbacks = () => callbacksOf(lastCall('editMessageText')?.payload ?? lastCall('sendMessage')?.payload);
const toasts = () => calls.filter((c) => c.method === 'answerCallbackQuery').map((c) => c.payload.text ?? '');
const channelMessages = () => calls.filter((c) => c.method === 'sendMessage' && c.payload.chat_id === TARGET);

/** صفحه‌ی پیش‌نمایش وب؛ تست می‌تواند عوضش کند */
let feedHtml = '';
let fetchCalls = [];

function stubFeed(html) {
	feedHtml = html;
	vi.stubGlobal('fetch', async (url) => {
		fetchCalls.push(String(url));
		return new Response(feedHtml, { status: 200 });
	});
}

beforeAll(async () => {
	await createScheduleTables(env.my_database);
	await env.my_database.exec(CHANNELS_TABLE);
	await env.my_database.exec(CHANNEL_ADMINS_TABLE);
	await env.my_database.exec(
		'CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY, username TEXT, first_name TEXT NOT NULL, last_name TEXT, language_code TEXT, role INTEGER NOT NULL DEFAULT 0, created_at TEXT DEFAULT (CURRENT_TIMESTAMP), updated_at TEXT DEFAULT (CURRENT_TIMESTAMP));',
	);
	await env.my_database.exec(
		'CREATE TABLE IF NOT EXISTS user_logs (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, action TEXT NOT NULL, details TEXT, created_at TEXT DEFAULT (CURRENT_TIMESTAMP));',
	);
});

beforeEach(async () => {
	await resetScheduleTables(env.my_database);
	await env.my_database.prepare("DELETE FROM bot_settings WHERE key LIKE 'schedule_delay_prompt:%'").run();
	await env.my_database.exec('DELETE FROM channels;');
	await env.my_database.exec('DELETE FROM channel_admins;');
	memberStatus = 'administrator';
	editFails = false;

	await env.my_database
		.prepare('INSERT INTO channels (channel_id, title, username) VALUES (?, ?, ?)')
		.bind(TARGET, 'کانال من', 'my_channel')
		.run();
	await env.my_database.prepare('INSERT INTO channel_admins (channel_id, user_id) VALUES (?, ?)').bind(TARGET, USER.id).run();

	fetchCalls = [];
	stubFeed(feedPage([{ channel: 'my_pub_chan', id: 5, html: 'آخرین پست' }]));
});

afterEach(() => {
	vi.unstubAllGlobals();
});

async function addSourceRule() {
	const db = env.my_database;
	// از مسیر واقعی UI: انتخاب «افزودن منبع» و بعد فوروارد
	const bot = await setupBot();
	await dispatch(bot, callbackUpdate(`ps:src:${TARGET}`));
	await dispatch(bot, forwardedUpdate());
	return bot;
}

async function requestDelay(bot, scope) {
	const id = nextReplyId;
	await dispatch(bot, callbackUpdate(`ps:dc:${scope}`));
	const payload = lastCall('sendMessage').payload;
	expect(payload.reply_markup.force_reply).toBe(true);
	return { message_id: id, date: 0, chat: CHAT, from: BOT_INFO, text: payload.text };
}

function delayReply(text, prompt, extra = {}) {
	return messageUpdate(text, { entities: undefined, reply_to_message: prompt, ...extra });
}

describe('screens', () => {
	it('/schedule shows the hub with a button per channel', async () => {
		const bot = await setupBot();
		await dispatch(bot, messageUpdate('/schedule'));

		expect(lastScreenText()).toContain('کانال من');
		expect(lastCallbacks()).toContain(`ps:c:${TARGET}`);
	});

	it('the hub explains what to do when there is no channel yet', async () => {
		await env.my_database.exec('DELETE FROM channel_admins;');
		const bot = await setupBot();
		await dispatch(bot, messageUpdate('/post'));

		expect(lastScreenText()).toContain('کانالی');
	});

	it('the channel page offers adding a source, a manual copy and the queue', async () => {
		const bot = await setupBot();
		await dispatch(bot, callbackUpdate(`ps:c:${TARGET}`));

		const buttons = lastCallbacks();
		expect(buttons).toContain(`ps:src:${TARGET}`);
		expect(buttons).toContain(`ps:man:${TARGET}`);
		expect(buttons).toContain(`ps:q:${TARGET}`);
		expect(lastScreenText()).toContain('کانال من');
	});
});

describe('adding a source channel', () => {
	it('registers the source when a post of it is forwarded', async () => {
		const bot = await addSourceRule();

		const texts = allTexts();
		expect(texts.some((t) => t.includes('ثبت شد'))).toBe(true);

		const rule = await getSourceRule(env.my_database, SOURCE);
		expect(rule.targetChannelId).toBe(TARGET);
		expect(rule.sourceTitle).toBe('کانال مبدأ');
		expect(rule.sourceUsername).toBe('source_chan');
		expect(rule.notifyChatId).toBe(USER.id); // پیش‌نمایش به چت خصوصی سازنده
		expect(rule.delayMinutes).toBe(30);

		// بررسی ادمین‌بودن بات در کانال مبدأ انجام شده است
		const check = calls.find((c) => c.method === 'getChatMember');
		expect(check.payload.chat_id).toBe(SOURCE);
		expect(bot).toBeTruthy();
	});

	it('accepts a custom delay during source setup and uses it for new posts', async () => {
		const bot = await setupBot();
		await dispatch(bot, callbackUpdate(`ps:src:${TARGET}`));
		const prompt = await requestDelay(bot, `s${TARGET}`);
		await dispatch(bot, delayReply('۲ هفته و ۳ ساعت', prompt));
		await dispatch(bot, forwardedUpdate());
		const minutes = 14 * 1440 + 180;
		expect((await getSourceRule(env.my_database, SOURCE)).delayMinutes).toBe(minutes);
		await dispatch(bot, channelPostUpdate());
		const row = await env.my_database.prepare('SELECT publish_at, created_at FROM post_queue').first();
		expect(row.publish_at - row.created_at).toBe(minutes * 60);
		await publishDuePosts(env, { api: bot.api, now: row.publish_at - 1 });
		expect(channelMessages()).toHaveLength(0);
		await publishDuePosts(env, { api: bot.api, now: row.publish_at });
		expect(channelMessages()).toHaveLength(1);
	});

	it('refuses a source channel where the bot is not an admin', async () => {
		memberStatus = 'member';
		const bot = await setupBot();
		await dispatch(bot, callbackUpdate(`ps:src:${TARGET}`));
		await dispatch(bot, forwardedUpdate());

		expect(allTexts().some((t) => t.includes('ادمین'))).toBe(true);
		expect(await getSourceRule(env.my_database, SOURCE)).toBeNull();
	});

	it('/cancel closes the waiting-for-forward session', async () => {
		const bot = await setupBot();
		await dispatch(bot, callbackUpdate(`ps:src:${TARGET}`));
		await dispatch(bot, messageUpdate('/cancel'));

		expect(allTexts().some((t) => t.includes('لغو شد'))).toBe(true);

		// دیگر منتظر فوروارد نیستیم: فوروارد بعدی قانون نمی‌سازد
		await dispatch(bot, forwardedUpdate());
		expect(await getSourceRule(env.my_database, SOURCE)).toBeNull();
	});

	it('refuses a message that is not a forward from a channel', async () => {
		const bot = await setupBot();
		await dispatch(bot, callbackUpdate(`ps:src:${TARGET}`));
		await dispatch(bot, messageUpdate('سلام، این فوروارد نیست'));

		expect(allTexts().some((t) => t.includes('فوروارد'))).toBe(true);
		expect(await getSourceRule(env.my_database, SOURCE)).toBeNull();
	});
});

describe('per-message cost', () => {
	it('looks up both pending sessions with a single query per private message', async () => {
		const { db: counted, counter } = countingDb(env.my_database);
		const envWithCounter = { ...env, my_database: counted };
		const bot = createBot({ ...envWithCounter, TELEGRAM_TOKEN: '123:test', TELEGRAM_WEBHOOK_SECRET: 'secret' });
		postSchedulerFeature(bot, envWithCounter);
		bot.api.config.use((prev, method, payload) => {
			calls.push({ method, payload });
			return Promise.resolve({ ok: true, result: fakeResult(method, payload) });
		});
		await bot.init();

		counter.reset();
		await dispatch(bot, messageUpdate('یک پیام معمولی'));
		const sessionQueries = counter.log.filter((sql) => sql.includes('post_edit_sessions') || sql.includes('post_capture_sessions'));

		// قبلاً دو کوئری بود (یکی برای ویرایش، یکی برای فوروارد)؛ حالا یکی با UNION ALL
		expect(sessionQueries).toHaveLength(1);
		expect(sessionQueries[0]).toContain('UNION ALL');
	});
});

describe('capturing channel posts', () => {
	it('queues a new post of the source channel and notifies the admin', async () => {
		const bot = await addSourceRule();
		calls = [];

		await dispatch(bot, channelPostUpdate({ text: 'خبر فوری' }));

		// اعلان صف به چت خصوصی ادمین
		const notice = calls.find((c) => c.method === 'sendMessage' && c.payload.chat_id === USER.id);
		expect(notice).toBeTruthy();
		expect(notice.payload.text).toContain('صف');
		expect(notice.payload.text).toContain('خبر فوری');

		// دکمه‌های ویرایش/انتشار/لغو روی همان پیام
		const buttons = callbacksOf(notice.payload);
		expect(buttons.some((b) => b.startsWith('ps:pub:'))).toBe(true);
		expect(buttons.some((b) => b.startsWith('ps:txt:'))).toBe(true);
		expect(buttons.some((b) => b.startsWith('ps:del:'))).toBe(true);

		// هنوز چیزی در کانال مقصد منتشر نشده است
		expect(channelMessages()).toHaveLength(0);
	});

	it('republishes the best source-channel photo by file ID rather than uploading a preview', async () => {
		const bot = await addSourceRule();
		const update = channelPostUpdate({ text: '' });
		Object.assign(update.channel_post, {
			photo: [
				{ file_id: 'source-largest', width: 2560, height: 1600 },
				{ file_id: 'source-preview', width: 640, height: 400 },
			],
			caption: 'source caption',
		});
		await dispatch(bot, update);
		const post = await env.my_database.prepare('SELECT id, publish_at FROM post_queue').first();
		await publishDuePosts(env, { api: bot.api, now: post.publish_at });
		const sent = calls.filter((c) => c.payload?.chat_id === TARGET && c.method.startsWith('send'));
		expect(sent.map((c) => c.method)).toEqual(['sendPhoto']);
		expect(sent[0].payload).toMatchObject({ photo: 'source-largest', caption: 'source caption' });
	});

	it('surfaces a handler error to bot.catch instead of swallowing it', async () => {
		// شرط: خطای داخل هندلر باید از زنجیره بیرون بیاید (تا `handleTelegramUpdate`
		// آن را لاگ و به ادمین گزارش کند)، نه اینکه با `return next()` در finally بلعیده شود.
		const db = env.my_database;
		let exploded = false;
		const brokenDb = new Proxy(db, {
			get(target, key) {
				if (key === 'prepare') {
					return (sql) => {
						if (String(sql).includes('post_seen')) {
							exploded = true;
							throw new Error('boom from db');
						}
						return target.prepare(sql);
					};
				}
				const value = target[key];
				return typeof value === 'function' ? value.bind(target) : value;
			},
		});

		const bot = createBot({ ...env, TELEGRAM_TOKEN: '123:test', TELEGRAM_WEBHOOK_SECRET: 'secret' });
		postSchedulerFeature(bot, { ...env, my_database: brokenDb });
		bot.api.config.use((prev, method, payload) => {
			calls.push({ method, payload });
			return Promise.resolve({ ok: true, result: fakeResult(method, payload) });
		});
		await bot.init();

		// یک قانون واقعی روی D1 سالم بساز تا مسیر capture اجرا شود
		await saveSourceRule(db, {
			sourceChannelId: SOURCE,
			sourceTitle: 'کانال مبدأ',
			sourceUsername: 'source_chan',
			targetChannelId: TARGET,
			delayMinutes: 30,
			notifyChatId: USER.id,
			addedBy: USER.id,
			now: 1_700_000_000,
		});

		// خطا باید از زنجیره بیرون بیاید تا `handleTelegramUpdate` بگیرد و به ادمین گزارش کند
		await expect(dispatch(bot, channelPostUpdate({ text: 'خطا بده' }))).rejects.toThrow(/boom from db/);
		expect(exploded).toBe(true);
	});

	it('does not copy posts of an unknown channel', async () => {
		const bot = await setupBot();
		await dispatch(bot, channelPostUpdate({ chatId: -100555, text: 'از کانال دیگر' }));

		expect(calls.filter((c) => c.method === 'sendMessage')).toHaveLength(0);
	});
});

describe('editing before publish', () => {
	it('saves the edited text and publishes exactly that text', async () => {
		const bot = await addSourceRule();
		await dispatch(bot, channelPostUpdate({ text: 'متن اولیه' }));

		const post = await env.my_database.prepare('SELECT id FROM post_queue ORDER BY id DESC LIMIT 1').first();
		const postId = Number(post.id);

		await dispatch(bot, callbackUpdate(`ps:txt:${postId}`));
		expect(lastScreenText()).toContain('متن جدید');

		await dispatch(bot, messageUpdate('متن ویرایش‌شده توسط ادمین'));

		const stored = await getPost(env.my_database, postId);
		expect(stored.edited).toBe(true);
		expect(stored.items[0].text).toBe('متن ویرایش‌شده توسط ادمین');

		// «انتشار الان»
		calls = [];
		await dispatch(bot, callbackUpdate(`ps:pub:${postId}`));

		const sent = channelMessages();
		expect(sent).toHaveLength(1);
		expect(sent[0].payload.text).toBe('متن ویرایش‌شده توسط ادمین');
		expect((await getPost(env.my_database, postId)).status).toBe('published');
	});

	it('re-publishes a failed post when the admin presses publish now', async () => {
		// رگرسیون: پستِ `failed` قفل نمی‌شد، پس دکمه هیچ کاری نمی‌کرد و پیام
		// «در حال ارسال» نشان می‌داد — در حالی که هیچ‌کس آن را نمی‌فرستاد.
		const bot = await addSourceRule();
		await dispatch(bot, channelPostUpdate({ text: 'پستی که شکست خورد' }));
		const postId = Number((await env.my_database.prepare('SELECT id FROM post_queue ORDER BY id DESC LIMIT 1').first()).id);

		await markFailed(env.my_database, postId, 'WEBPAGE_CURL_FAILED', 1_800_000_000, null, 3);
		expect((await getPost(env.my_database, postId)).status).toBe('failed');

		calls = [];
		await dispatch(bot, callbackUpdate(`ps:pub:${postId}`));

		expect(channelMessages()).toHaveLength(1);
		expect(channelMessages()[0].payload.text).toBe('پستی که شکست خورد');
		expect((await getPost(env.my_database, postId)).status).toBe('published');
	});

	it('does not claim a post that is already published', async () => {
		const bot = await addSourceRule();
		await dispatch(bot, channelPostUpdate({ text: 'منتشر شده' }));
		const postId = Number((await env.my_database.prepare('SELECT id FROM post_queue ORDER BY id DESC LIMIT 1').first()).id);

		await dispatch(bot, callbackUpdate(`ps:pub:${postId}`));
		calls = [];
		await dispatch(bot, callbackUpdate(`ps:pub:${postId}`));

		expect(channelMessages()).toHaveLength(0);
		expect(toasts().some((t) => t.includes('در وضعیت قابل‌انتشار'))).toBe(true);
	});

	it('/cancel leaves the edit session without touching the post', async () => {
		const bot = await addSourceRule();
		await dispatch(bot, channelPostUpdate({ text: 'متن اولیه' }));
		const postId = Number((await env.my_database.prepare('SELECT id FROM post_queue ORDER BY id DESC LIMIT 1').first()).id);

		await dispatch(bot, callbackUpdate(`ps:txt:${postId}`));
		await dispatch(bot, messageUpdate('/cancel'));

		const stored = await getPost(env.my_database, postId);
		expect(stored.items[0].text).toBe('متن اولیه');
		expect(stored.edited).toBe(false);
	});
});

describe('queue management', () => {
	async function queueOne() {
		const bot = await addSourceRule();
		await dispatch(bot, channelPostUpdate({ text: 'پست در صف' }));
		const postId = Number((await env.my_database.prepare('SELECT id FROM post_queue ORDER BY id DESC LIMIT 1').first()).id);
		return { bot, postId };
	}

	it('shows pending posts in the queue', async () => {
		const { bot } = await queueOne();
		await dispatch(bot, callbackUpdate(`ps:q:${TARGET}`));

		expect(lastScreenText()).toContain('پست در صف');
	});

	it('cancels a post so it is never published', async () => {
		const { bot, postId } = await queueOne();
		await dispatch(bot, callbackUpdate(`ps:del:${postId}`));

		expect((await getPost(env.my_database, postId)).status).toBe('canceled');
		expect(toasts().some((t) => t.includes('لغو'))).toBe(true);
	});

	it('reschedules a post with a preset delay', async () => {
		const { bot, postId } = await queueOne();
		const before = (await getPost(env.my_database, postId)).publishAt;

		await dispatch(bot, callbackUpdate(`ps:dp:p${postId}`));
		expect(lastCallbacks().some((b) => b.startsWith(`ps:ds:p${postId}:`))).toBe(true);

		await dispatch(bot, callbackUpdate(`ps:ds:p${postId}:180`));
		const after = await getPost(env.my_database, postId);
		expect(after.publishAt).toBeGreaterThan(before);
		expect(after.status).toBe('scheduled');
	});

	it('changes the delay of a rule', async () => {
		const bot = await addSourceRule();
		await dispatch(bot, callbackUpdate(`ps:dp:r${SOURCE}`));
		await dispatch(bot, callbackUpdate(`ps:ds:r${SOURCE}:120`));

		expect((await getSourceRule(env.my_database, SOURCE)).delayMinutes).toBe(120);
	});

	it('sets a long preset and a custom rule delay without rewriting existing queue times', async () => {
		const { bot, postId } = await queueOne();
		const before = (await getPost(env.my_database, postId)).publishAt;
		await dispatch(bot, callbackUpdate(`ps:ds:r${SOURCE}:10080`));
		expect((await getSourceRule(env.my_database, SOURCE)).delayMinutes).toBe(10080);
		const prompt = await requestDelay(bot, `r${SOURCE}`);
		await dispatch(bot, delayReply('1 day and nonsense', prompt));
		expect(lastCall('sendMessage').payload.text).toContain('پذیرفته نشد');
		expect((await getSourceRule(env.my_database, SOURCE)).delayMinutes).toBe(10080);
		await dispatch(bot, delayReply('20 days 15 minutes', prompt));
		expect((await getSourceRule(env.my_database, SOURCE)).delayMinutes).toBe(28815);
		expect((await getPost(env.my_database, postId)).publishAt).toBe(before);
		await dispatch(bot, channelPostUpdate({ messageId: 501 }));
		const row = await env.my_database.prepare('SELECT publish_at, created_at FROM post_queue WHERE id <> ?').bind(postId).first();
		expect(row.publish_at - row.created_at).toBe(28815 * 60);
	});

	it('reschedules a queued post using the exact custom duration and consumes the prompt once', async () => {
		const { bot, postId } = await queueOne();
		const prompt = await requestDelay(bot, `p${postId}`);
		await dispatch(bot, delayReply('۱۵ روز و ۴ ساعت', prompt));
		const after = await getPost(env.my_database, postId);
		expect(after.publishAt - after.updatedAt).toBe((15 * 1440 + 240) * 60);
		expect(after.status).toBe('scheduled');
		await dispatch(bot, delayReply('۳ روز', prompt));
		expect(lastCall('sendMessage').payload.text).toContain('دیگر فعال نیست');
		expect((await getPost(env.my_database, postId)).publishAt).toBe(after.publishAt);
	});

	it('ignores unrelated messages and old or canceled prompts', async () => {
		const { bot, postId } = await queueOne();
		const before = (await getPost(env.my_database, postId)).publishAt;
		const old = await requestDelay(bot, `p${postId}`);
		const prompt = await requestDelay(bot, `p${postId}`);
		await dispatch(bot, messageUpdate('۲ روز', { entities: undefined }));
		await dispatch(bot, delayReply('۲ روز', { ...prompt, from: USER }));
		await dispatch(bot, delayReply('۲ روز', old));
		await dispatch(bot, delayReply('/cancel', prompt));
		expect(lastCall('sendMessage').payload.text).toContain('لغو شد');
		await dispatch(bot, delayReply('۲ روز', prompt));
		expect((await getPost(env.my_database, postId)).publishAt).toBe(before);
	});

	it('does not accept a reply after the custom prompt expires', async () => {
		const { bot, postId } = await queueOne();
		const before = (await getPost(env.my_database, postId)).publishAt;
		const prompt = await requestDelay(bot, `p${postId}`);
		await env.my_database
			.prepare("UPDATE bot_settings SET value = json_set(value, '$.expiresAt', 0) WHERE key = ?")
			.bind(`schedule_delay_prompt:${USER.id}`)
			.run();
		await dispatch(bot, delayReply('۲ روز', prompt));
		expect(lastCall('sendMessage').payload.text).toContain('دیگر فعال نیست');
		expect((await getPost(env.my_database, postId)).publishAt).toBe(before);
	});

	it('checks current access again when applying a custom reply', async () => {
		const { bot, postId } = await queueOne();
		const before = (await getPost(env.my_database, postId)).publishAt;
		const prompt = await requestDelay(bot, `p${postId}`);
		await env.my_database.exec('DELETE FROM channel_admins');
		await dispatch(bot, delayReply('۲ روز', prompt));
		expect(lastCall('sendMessage').payload.text).toContain('دسترسی');
		expect((await getPost(env.my_database, postId)).publishAt).toBe(before);
	});

	it('does not let an old prompt override a newer preset or reschedule a canceled post', async () => {
		const { bot, postId } = await queueOne();
		const prompt = await requestDelay(bot, `p${postId}`);
		await dispatch(bot, callbackUpdate(`ps:ds:p${postId}:2880`));
		const before = await getPost(env.my_database, postId);
		await dispatch(bot, delayReply('۳ روز', prompt));
		expect((await getPost(env.my_database, postId)).publishAt).toBe(before.publishAt);
		const canceledPrompt = await requestDelay(bot, `p${postId}`);
		await dispatch(bot, callbackUpdate(`ps:del:${postId}`));
		await dispatch(bot, delayReply('۴ روز', canceledPrompt));
		expect((await getPost(env.my_database, postId)).status).toBe('canceled');
	});

	it('routes a custom delay reply past an unrelated active menu input', async () => {
		const bot = await setupBot((b) => {
			menuFeature(b, env);
			postSchedulerFeature(b, env);
		});
		await dispatch(bot, callbackUpdate(`ps:src:${TARGET}`));
		await dispatch(bot, forwardedUpdate());
		const prompt = await requestDelay(bot, `r${SOURCE}`);
		const now = Math.floor(Date.now() / 1000);
		await setPendingInput(env.my_database, USER.id, { type: 'suffix', channelId: TARGET, expiresAt: now + 60 });
		await dispatch(bot, delayReply('۹ روز', prompt));
		expect((await getSourceRule(env.my_database, SOURCE)).delayMinutes).toBe(12960);
		expect((await getPendingInput(env.my_database, USER.id, now)).type).toBe('suffix');
	});

	it('toggles and deletes a rule', async () => {
		const bot = await addSourceRule();

		await dispatch(bot, callbackUpdate(`ps:tog:${SOURCE}`));
		expect((await getSourceRule(env.my_database, SOURCE)).enabled).toBe(false);

		await dispatch(bot, callbackUpdate(`ps:tog:${SOURCE}`));
		expect((await getSourceRule(env.my_database, SOURCE)).enabled).toBe(true);

		await dispatch(bot, callbackUpdate(`ps:rdel:${SOURCE}`));
		expect(await getSourceRule(env.my_database, SOURCE)).toBeNull();
	});

	it('rejects buttons pressed by someone who is not a channel admin', async () => {
		const { bot, postId } = await queueOne();
		calls = [];

		const stranger = { id: 1234, is_bot: false, first_name: 'Sara' };
		await dispatch(bot, callbackUpdate(`ps:pub:${postId}`, stranger));

		expect(toasts().some((t) => t.includes('دسترسی'))).toBe(true);
		expect((await getPost(env.my_database, postId)).status).toBe('scheduled');
	});
});

describe('public channel (bot is not a member)', () => {
	it('asks for the @username and explains the limits', async () => {
		const bot = await setupBot();
		await dispatch(bot, callbackUpdate(`ps:pubsrc:${TARGET}`));

		const text = lastScreenText();
		expect(text).toContain('@my_channel');
		expect(text).toContain('پیش‌نمایش');
		expect(text).toContain('خصوصی');
	});

	it('registers the source and starts from the newest post', async () => {
		const bot = await setupBot();
		await dispatch(bot, callbackUpdate(`ps:pubsrc:${TARGET}`));
		await dispatch(bot, messageUpdate('@my_pub_chan'));

		const rules = await listRulesForTarget(env.my_database, TARGET);
		expect(rules).toHaveLength(1);
		expect(rules[0].pollUsername).toBe('my_pub_chan');
		expect(rules[0].sourceChannelId).toBe(publicSourceChannelId('my_pub_chan'));

		const poll = await getPollSource(env.my_database, rules[0].id);
		expect(poll.cursorMessageId).toBe(5); // آرشیو یک‌جا سرازیر نمی‌شود

		expect(fetchCalls[0]).toContain('t.me/s/my_pub_chan');
		expect(allTexts().some((t) => t.includes('وصل شد'))).toBe(true);
	});

	it('accepts the username without @ and in any case', async () => {
		const bot = await setupBot();
		await dispatch(bot, callbackUpdate(`ps:pubsrc:${TARGET}`));
		await dispatch(bot, messageUpdate('My_Pub_Chan'));

		const rules = await listRulesForTarget(env.my_database, TARGET);
		expect(rules[0].pollUsername).toBe('my_pub_chan');
	});

	it('rejects an invalid address but keeps the session open', async () => {
		const bot = await setupBot();
		await dispatch(bot, callbackUpdate(`ps:pubsrc:${TARGET}`));
		await dispatch(bot, messageUpdate('نه'));

		expect(allTexts().some((t) => t.includes('درست نیست'))).toBe(true);
		expect(await listRulesForTarget(env.my_database, TARGET)).toHaveLength(0);

		// جلسه باز است: آدرس درست بعدی پذیرفته می‌شود
		await dispatch(bot, messageUpdate('my_pub_chan'));
		expect(await listRulesForTarget(env.my_database, TARGET)).toHaveLength(1);
	});

	it('reports a channel without a public preview', async () => {
		const bot = await setupBot();
		await dispatch(bot, callbackUpdate(`ps:pubsrc:${TARGET}`));

		vi.unstubAllGlobals();
		vi.stubGlobal('fetch', async () => new Response('not found', { status: 404 }));
		await dispatch(bot, messageUpdate('ghost_chan'));

		expect(allTexts().some((t) => t.includes('پیدا نشد'))).toBe(true);
		expect(await listRulesForTarget(env.my_database, TARGET)).toHaveLength(0);
	});

	it('does not add the same channel twice', async () => {
		const bot = await setupBot();
		await dispatch(bot, callbackUpdate(`ps:pubsrc:${TARGET}`));
		await dispatch(bot, messageUpdate('my_pub_chan'));

		await dispatch(bot, callbackUpdate(`ps:pubsrc:${TARGET}`));
		await dispatch(bot, messageUpdate('@my_pub_chan'));

		expect(allTexts().some((t) => t.includes('از قبل'))).toBe(true);
		expect(await listRulesForTarget(env.my_database, TARGET)).toHaveLength(1);
	});

	it('sends the t.me link for a web post instead of trying to copy it', async () => {
		const bot = await setupBot();
		const db = env.my_database;
		const { createQueuedPost, appendItem, finalizePost } = await import('../src/telegram/db/postQueue.js');
		const { feedItemKey } = await import('../src/telegram/pollSources.js');

		const postId = await createQueuedPost(db, {
			sourceChannelId: publicSourceChannelId('my_pub_chan'),
			sourceTitle: '@my_pub_chan',
			sourceUsername: 'my_pub_chan',
			targetChannelId: TARGET,
			mediaGroupId: null,
			createdBy: USER.id,
			now: 1_800_000_000,
		});
		await appendItem(
			db,
			postId,
			{
				sourceMessageId: feedItemKey(77, 0),
				kind: 'text',
				fileId: null,
				text: 'پست وب',
				entities: null,
				extra: null,
			},
			1_800_000_000,
		);
		await finalizePost(db, postId, 1_800_001_800, 1_800_000_000);

		await dispatch(bot, callbackUpdate(`ps:view:${postId}`));

		// کپی از کانال انجام نشده؛ لینک عمومی پست رفته است
		expect(calls.some((c) => c.method === 'copyMessage')).toBe(false);
		const link = calls.find((c) => c.method === 'sendMessage' && String(c.payload.text).includes('t.me'));
		expect(link.payload.text).toBe('https://t.me/my_pub_chan/77');
	});

	it('marks the source as public on the channel screen', async () => {
		const bot = await setupBot();
		await dispatch(bot, callbackUpdate(`ps:pubsrc:${TARGET}`));
		await dispatch(bot, messageUpdate('my_pub_chan'));

		await dispatch(bot, callbackUpdate(`ps:c:${TARGET}`));
		expect(lastScreenText()).toContain('بدون عضویت');
	});

	it('offers public mode when the bot is not an admin of a forwarded public channel', async () => {
		memberStatus = 'member';
		const bot = await setupBot();

		await dispatch(bot, callbackUpdate(`ps:src:${TARGET}`));
		await dispatch(bot, forwardedUpdate());

		const offer = [...calls].reverse().find((c) => c.method === 'sendMessage' && c.payload.reply_markup);
		expect(callbacksOf(offer.payload)).toContain(`ps:usepub:${TARGET}:source_chan`);

		// با زدن دکمه، همان کانال بدون عضویت وصل می‌شود
		await dispatch(bot, callbackUpdate(`ps:usepub:${TARGET}:source_chan`));
		const rules = await listRulesForTarget(env.my_database, TARGET);
		expect(rules[0].pollUsername).toBe('source_chan');
	});

	it('does not offer public mode for a channel without a username', async () => {
		memberStatus = 'member';
		const bot = await setupBot();

		await dispatch(bot, callbackUpdate(`ps:src:${TARGET}`));
		await dispatch(bot, forwardedUpdate({ from: { id: -100777, title: 'کانال خصوصی', type: 'channel' } }));

		const texts = allTexts();
		expect(texts.some((t) => t.includes('ادمین نیست'))).toBe(true);
		expect(texts.some((t) => t.includes('بدون عضویت'))).toBe(false);
	});
});

describe('manual copy', () => {
	function forwardedPhoto(messageId, group, caption, options = {}) {
		const update = forwardedUpdate({ messageId });
		delete update.message.text;
		Object.assign(update.message, {
			media_group_id: group,
			photo: [
				{ file_id: `photo-${messageId}`, width: 2000, height: 1600 },
				{ file_id: `preview-${messageId}`, width: 400, height: 320 },
			],
			caption,
			caption_entities: caption ? [{ type: 'bold', offset: 0, length: caption.length }] : undefined,
			...options,
		});
		return update;
	}

	it('collects a manually forwarded album across concurrent private updates, previews it, and publishes one ordered group', async () => {
		const bot = await setupBot();
		const now = Math.floor(Date.now() / 1000);
		await startCaptureSession(env.my_database, {
			userId: USER.id,
			targetChannelId: TARGET,
			mode: 'manual',
			delayMinutes: 17,
			expiresAt: now + 900,
		});
		await Promise.all([
			dispatch(bot, forwardedPhoto(103, 'forwarded-group')),
			dispatch(bot, forwardedPhoto(101, 'forwarded-group', 'album caption')),
			dispatch(bot, forwardedPhoto(102, 'forwarded-group')),
		]);
		const db = env.my_database;
		const posts = (await db.prepare('SELECT id FROM post_queue').all()).results;
		expect(posts).toHaveLength(1);
		const id = posts[0].id;
		const draft = await getPost(db, id);
		expect(draft.status).toBe('collecting');
		expect(draft.items.map((item) => item.fileId)).toEqual(['photo-101', 'photo-102', 'photo-103']);
		expect(await findCaptureSession(db, USER.id, now)).toBeNull();
		expect(allTexts().filter((text) => text.includes('آلبوم در حال جمع'))).toHaveLength(1);
		expect(draft.previewMessageId).toBeNull();
		await dispatch(bot, callbackUpdate(`ps:pub:${id}`));
		expect(lastCall('sendMediaGroup')).toBeUndefined();
		expect((await getPost(db, id)).status).toBe('collecting');

		// A duplicate and unrelated group do not reset the deadline or create another post.
		await dispatch(bot, forwardedPhoto(102, 'forwarded-group'));
		await dispatch(bot, forwardedPhoto(104, 'unrelated-group'));
		expect((await db.prepare('SELECT id FROM post_queue').all()).results).toHaveLength(1);
		expect((await getPost(db, id)).finalizeAt).toBe(draft.finalizeAt);

		const beforeGrace = await publishDuePosts(env, { api: bot.api, now: draft.finalizeAt - 1 });
		expect(beforeGrace.finalized).toBe(0);
		expect((await getPost(db, id)).previewMessageId).toBeNull();
		await publishDuePosts(env, { api: bot.api, now: draft.finalizeAt });
		const queued = await getPost(db, id);
		expect(queued).toMatchObject({ status: 'scheduled', publishAt: draft.createdAt + 17 * 60, previewMessageId: 50 });
		expect(allTexts().at(-1)).toContain('آلبوم ۳ آیتمی');
		expect(lastCall('sendMediaGroup')).toBeUndefined();

		await publishDuePosts(env, { api: bot.api, now: queued.publishAt });
		const sends = calls.filter((c) => c.payload?.chat_id === TARGET && c.method.startsWith('send'));
		expect(sends.map((c) => c.method)).toEqual(['sendMediaGroup']);
		expect(sends[0].payload.media).toEqual([
			{ type: 'photo', media: 'photo-101', caption: 'album caption', caption_entities: [{ type: 'bold', offset: 0, length: 13 }] },
			{ type: 'photo', media: 'photo-102' },
			{ type: 'photo', media: 'photo-103' },
		]);
		expect((await getPost(db, id)).status).toBe('published');
	});

	it('does not send one delivered member of a manually forwarded album as an individual photo', async () => {
		const bot = await setupBot();
		await dispatch(bot, callbackUpdate(`ps:man:${TARGET}`));
		await dispatch(bot, forwardedPhoto(202, 'only-one-member'));
		const row = await env.my_database.prepare('SELECT id, created_at, publish_at FROM post_queue').first();
		await publishDuePosts(env, { api: bot.api, now: row.created_at + ALBUM_GRACE_SECONDS });
		await publishDuePosts(env, { api: bot.api, now: row.publish_at });
		expect((await getPost(env.my_database, row.id)).status).toBe('failed');
		expect(calls.filter((c) => c.payload?.chat_id === TARGET && ['sendPhoto', 'sendMediaGroup'].includes(c.method))).toHaveLength(0);
		expect(allTexts().at(-1)).toContain('از آلبوم فقط یک آیتم دریافت شد');
	});

	it('keeps a forwarded original file unchanged even when web images are set to inline', async () => {
		await setWebImageMode(env.my_database, 'inline');
		const bot = await setupBot();
		await dispatch(bot, callbackUpdate(`ps:man:${TARGET}`));
		const update = forwardedUpdate({ text: '' });
		Object.assign(update.message, {
			document: { file_id: 'original-image-file', file_name: 'original.png', mime_type: 'image/png' },
			caption: 'full quality file',
		});
		await dispatch(bot, update);
		const post = await env.my_database.prepare('SELECT id, publish_at FROM post_queue').first();
		await publishDuePosts(env, { api: bot.api, now: post.publish_at });
		const sent = calls.filter((c) => c.payload?.chat_id === TARGET && c.method.startsWith('send'));
		expect(sent.map((c) => c.method)).toEqual(['sendDocument']);
		expect(sent[0].payload).toMatchObject({ document: 'original-image-file', caption: 'full quality file' });
	});

	it('queues a forwarded post into the target channel', async () => {
		const bot = await setupBot();
		await dispatch(bot, callbackUpdate(`ps:man:${TARGET}`));
		await dispatch(bot, forwardedUpdate({ text: 'پستی که خودم انتخاب کردم' }));

		const post = await env.my_database.prepare('SELECT * FROM post_queue ORDER BY id DESC LIMIT 1').first();
		expect(post).toBeTruthy();
		expect(post.source_channel_id).toBe(0);
		expect(post.status).toBe('scheduled');

		const stored = await getPost(env.my_database, Number(post.id));
		expect(stored.items[0].text).toBe('پستی که خودم انتخاب کردم');
	});
});

/**
 * زنجیره‌ی middleware برای پست کانال.
 *
 * فیچر پسوند **بعد** از فیچر زمان‌بندی ثبت می‌شود (مثل `main-tel.ts`)، پس فقط
 * وقتی اجرا می‌شود که هندلر زمان‌بندی `next()` را صدا بزند. یک بار در گام ۱
 * `return`های داخل هندلر باعث شدند ویرایش‌ها هیچ‌وقت به پسوند نرسند؛ این تست‌ها
 * همان قرارداد را نگه می‌دارند.
 */
describe('channel post chain', () => {
	const SUFFIX = '— @my_channel';

	/** فیچر پسوند با توکن واقعی می‌سازد و درخواست‌های HTTP تلگرام را ثبت می‌کند */
	function stubTelegramApi() {
		const requests = [];
		vi.stubGlobal('fetch', async (url, init) => {
			requests.push({ method: String(url).split('/').pop(), body: JSON.parse(init.body) });
			return new Response(
				JSON.stringify({ ok: true, result: { message_id: 500, date: 0, chat: { id: TARGET, type: 'channel' }, text: '' } }),
				{
					status: 200,
					headers: { 'content-type': 'application/json' },
				},
			);
		});
		return requests;
	}

	const edits = (requests) => requests.filter((r) => r.method === 'editMessageText');

	async function setupChainBot() {
		const suffixEnv = { ...env, TELEGRAM_TOKEN: '123:test' };
		await env.my_database
			.prepare('UPDATE channels SET official_suffix = ?, official_suffix_entities = NULL WHERE channel_id = ?')
			.bind(SUFFIX, TARGET)
			.run();
		return setupBot(async (bot) => {
			postSchedulerFeature(bot, env);
			channelSuffixFeature(bot, suffixEnv);
		});
	}

	it('a new post that is not queued still reaches the suffix feature', async () => {
		const requests = stubTelegramApi();
		const bot = await setupChainBot();

		await dispatch(bot, channelPostUpdate({ chatId: TARGET, messageId: 500, text: 'خبر تازه' }));

		const edit = edits(requests)[0];
		expect(edit).toBeTruthy();
		expect(edit.body.chat_id).toBe(TARGET);
		expect(edit.body.text).toContain('خبر تازه');
		expect(edit.body.text).toContain(SUFFIX);
	});

	it('an admin edit of a channel post reaches the suffix feature', async () => {
		const requests = stubTelegramApi();
		const bot = await setupChainBot();

		await dispatch(bot, channelPostUpdate({ chatId: TARGET, messageId: 500, text: 'متن ویرایش‌شده', edited: true }));

		const edit = edits(requests)[0];
		expect(edit).toBeTruthy();
		expect(edit.body.text).toContain('متن ویرایش‌شده');
		expect(edit.body.text).toContain(SUFFIX);
	});

	it('an edit whose stamp is still valid is left alone', async () => {
		const requests = stubTelegramApi();
		const bot = await setupChainBot();

		// همان متنی که بات بعد از اعمال پسوند می‌سازد (stamp معتبر)
		await dispatch(bot, channelPostUpdate({ chatId: TARGET, messageId: 500, text: 'خبر تازه' }));
		const stamped = edits(requests)[0].body.text;
		requests.length = 0;

		await dispatch(bot, channelPostUpdate({ chatId: TARGET, messageId: 500, text: stamped, edited: true }));

		expect(edits(requests)).toHaveLength(0);
	});
});
