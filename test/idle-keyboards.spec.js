import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import schema from '../src/telegram/db/schema.sql?raw';
import { Api, Bot, GrammyError, InlineKeyboard } from 'grammy';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { armKeyboard, touchKeyboard } from '../src/telegram/db/idleKeyboards.js';
import {
	gateIdleKeyboardCallbacks,
	keyboardIdleMs,
	removeIdleKeyboards,
	trackIdleKeyboards,
} from '../src/telegram/services/idleKeyboards.js';
import { createSchedulerApi } from '../src/telegram/publishQueue.js';

const workerEnv = { ...env, TELEGRAM_TOKEN: '123:test' };
const db = env.my_database;
const t0 = 1_800_000_000_000;
const ttl = 300_000;
const message = { chat_id: 42, message_id: 500 };
const kb = new InlineKeyboard().text('Continue', 'continue');
const legacyDate = t0 / 1000;
const setClock = (now) => vi.spyOn(Date, 'now').mockReturnValue(now);
const cleanupApi = () => ({ editMessageReplyMarkup: vi.fn().mockResolvedValue(true) });
const saved = () =>
	db
		.prepare('SELECT * FROM ui_idle_keyboards ORDER BY chat_id, message_id')
		.all()
		.then(({ results }) => results);
const getBotInfo = { id: 99, is_bot: true, first_name: 'Shadow', username: 'shadow_test' };
let serial = 0;
function callback(chatId = message.chat_id, id = message.message_id, date = legacyDate) {
	return {
		update_id: ++serial,
		callback_query: {
			id: String(serial),
			from: { id: 42, is_bot: false, first_name: 'Tester' },
			chat_instance: 'test',
			data: 'continue',
			message: { chat: { id: chatId, type: 'private' }, message_id: id, date, text: 'Choose an action' },
		},
	};
}

function fakeTelegram(api) {
	const calls = vi.fn((method, payload) => {
		if (method === 'sendMessage') return { message_id: message.message_id, chat: { id: payload.chat_id }, text: payload.text };
		if (method === 'sendPhoto') return { message_id: message.message_id + 1, chat: { id: payload.chat_id } };
		return true;
	});
	api.config.use(async (_prev, method, payload) => ({ ok: true, result: calls(method, payload) }));
	return calls;
}

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

describe('idle callback keyboards', () => {
	it('defaults to 5 minutes and validates the optional Worker setting', () => {
		expect(keyboardIdleMs(workerEnv)).toBe(ttl);
		expect(keyboardIdleMs({ ...workerEnv, TELEGRAM_BUTTON_IDLE_SECONDS: '600' })).toBe(600_000);
		for (const setting of ['0', '1e2', '1.5', '86401', '-2', 'invalid', '']) {
			expect(keyboardIdleMs({ ...workerEnv, TELEGRAM_BUTTON_IDLE_SECONDS: setting })).toBe(ttl);
		}
	});

	it('tracks regular and media messages by their Telegram IDs, skipping forced replies and links', async () => {
		setClock(t0);
		const api = new Api(workerEnv.TELEGRAM_TOKEN);
		fakeTelegram(api);
		trackIdleKeyboards(api, workerEnv);
		await api.sendMessage(42, 'Pick one', { reply_markup: kb });
		await api.sendPhoto(43, 'file_id', { reply_markup: kb });
		await api.sendMessage(44, 'A link', { reply_markup: new InlineKeyboard().url('More', 'https://example.test') });
		await api.sendMessage(45, 'Type a value', { reply_markup: { force_reply: true } });
		await api.sendMessage(46, 'Plain text');
		expect(await saved()).toEqual([
			{ ...message, expires_at: t0 + ttl, next_attempt_at: t0 + ttl, claim_until: 0 },
			{ chat_id: 43, message_id: 501, expires_at: t0 + ttl, next_attempt_at: t0 + ttl, claim_until: 0 },
		]);
	});

	it('arms a tracked preview sent by the scheduled publisher without a webhook Context', async () => {
		setClock(t0);
		// Inspect the scheduled client's installed transformer with fake transport underneath it.
		const scheduledApi = createSchedulerApi(workerEnv.TELEGRAM_TOKEN, workerEnv);
		const transport = new Api(workerEnv.TELEGRAM_TOKEN);
		fakeTelegram(transport);
		transport.config.use(...scheduledApi.config.installedTransformers());
		await transport.sendMessage(42, 'Scheduled post is queued', { reply_markup: kb });
		expect(await saved()).toEqual([expect.objectContaining({ ...message, expires_at: t0 + ttl })]);
	});

	it('acts on valid taps, renews just that message, and stops late taps even before cron', async () => {
		const time = setClock(t0);
		const bot = new Bot(workerEnv.TELEGRAM_TOKEN, { botInfo: getBotInfo });
		const calls = fakeTelegram(bot.api);
		trackIdleKeyboards(bot.api, workerEnv);
		bot.use(gateIdleKeyboardCallbacks(workerEnv));
		const action = vi.fn(async (ctx) => ctx.answerCallbackQuery());
		bot.callbackQuery('continue', action);
		await bot.api.sendMessage(42, 'First menu', { reply_markup: kb });
		await bot.api.sendMessage(43, 'Another menu', { reply_markup: kb });
		time.mockReturnValue(t0 + ttl - 1000);
		await bot.handleUpdate(callback());
		expect(action).toHaveBeenCalledTimes(1);
		time.mockReturnValue(t0 + ttl);
		await bot.handleUpdate(callback(43));
		expect(action).toHaveBeenCalledTimes(1);
		expect(calls).toHaveBeenLastCalledWith('answerCallbackQuery', expect.objectContaining({ text: expect.stringContaining('/start') }));
		expect((await saved()).map((row) => row.expires_at)).toEqual([t0 + 2 * ttl - 1000, t0 + ttl]);

		const cronApi = cleanupApi();
		await removeIdleKeyboards(workerEnv, t0 + ttl, cronApi);
		expect(cronApi.editMessageReplyMarkup).toHaveBeenCalledExactlyOnceWith(43, 500, { reply_markup: { inline_keyboard: [] } });
		expect(await saved()).toHaveLength(1);
		time.mockReturnValue(t0 + 2 * ttl - 1000);
		await bot.handleUpdate(callback());
		expect(action).toHaveBeenCalledTimes(1);
	});

	it('does not remove fresh buttons, then removes an idle keyboard without a tap', async () => {
		await armKeyboard(db, message, t0, ttl);
		const api = cleanupApi();
		await removeIdleKeyboards(workerEnv, t0 + ttl - 1, api);
		expect(api.editMessageReplyMarkup).not.toHaveBeenCalled();
		await removeIdleKeyboards(workerEnv, t0 + ttl, api);
		expect(api.editMessageReplyMarkup).toHaveBeenCalledExactlyOnceWith(42, 500, { reply_markup: { inline_keyboard: [] } });
		expect(await saved()).toEqual([]);
	});

	it('allows a new render to refresh a keyboard and leaves another chat with the same message ID alone', async () => {
		const time = setClock(t0);
		const api = new Api(workerEnv.TELEGRAM_TOKEN);
		fakeTelegram(api);
		trackIdleKeyboards(api, workerEnv);
		await api.sendMessage(42, 'One menu', { reply_markup: kb });
		await api.sendMessage(43, 'Another menu', { reply_markup: kb });
		time.mockReturnValue(t0 + 10_000);
		await api.editMessageText(42, 500, 'Fresh menu', { reply_markup: kb });
		const cronApi = cleanupApi();
		await removeIdleKeyboards(workerEnv, t0 + ttl, cronApi);
		expect(cronApi.editMessageReplyMarkup).toHaveBeenCalledExactlyOnceWith(43, 500, { reply_markup: { inline_keyboard: [] } });
		expect(await saved()).toEqual([expect.objectContaining({ ...message, expires_at: t0 + 10_000 + ttl })]);
	});

	it('keeps duplicate cron ticks and a competing keyboard refresh from overwriting a claimed message', async () => {
		await armKeyboard(db, message, t0, ttl);
		let finish;
		let notify;
		const waiting = new Promise((resolve) => (finish = resolve));
		const started = new Promise((resolve) => (notify = resolve));
		const api = {
			editMessageReplyMarkup: vi.fn(() => {
				notify();
				return waiting;
			}),
		};
		const sweep = removeIdleKeyboards(workerEnv, t0 + ttl, api);
		await started;
		try {
			await removeIdleKeyboards(workerEnv, t0 + ttl + 1, api);
			expect(api.editMessageReplyMarkup).toHaveBeenCalledTimes(1);
			expect(await armKeyboard(db, message, t0 + ttl + 1, ttl)).toBe(false);
			expect(await touchKeyboard(db, message, t0, t0 + ttl + 1, ttl)).toBe(false);
		} finally {
			finish(true);
			await sweep;
		}
		expect(await saved()).toEqual([]);
	});

	it('defers a rate-limited removal but does not reactivate the keyboard', async () => {
		const now = t0 + ttl;
		setClock(now);
		await armKeyboard(db, message, t0, ttl);
		const api = cleanupApi();
		api.editMessageReplyMarkup.mockRejectedValueOnce(
			new GrammyError(
				'rate limited',
				{ ok: false, error_code: 429, description: 'Too Many Requests', parameters: { retry_after: 180 } },
				'editMessageReplyMarkup',
				{},
			),
		);
		await removeIdleKeyboards(workerEnv, now, api);
		expect(await touchKeyboard(db, message, t0, now + 1000, ttl)).toBe(false);
		await removeIdleKeyboards(workerEnv, now + 179_999, api);
		expect(api.editMessageReplyMarkup).toHaveBeenCalledTimes(1);
		await removeIdleKeyboards(workerEnv, now + 180_000, api);
		expect(api.editMessageReplyMarkup).toHaveBeenCalledTimes(2);
		expect(await saved()).toEqual([]);
	});

	it('forgets deleted or already stripped messages rather than retrying forever', async () => {
		await armKeyboard(db, message, t0, ttl);
		const api = cleanupApi();
		api.editMessageReplyMarkup.mockRejectedValueOnce(
			new GrammyError(
				'gone',
				{ ok: false, error_code: 400, description: 'Bad Request: message to edit not found' },
				'editMessageReplyMarkup',
				{},
			),
		);
		await removeIdleKeyboards(workerEnv, t0 + ttl, api);
		expect(await saved()).toEqual([]);
	});

	it('sweeps only a bounded batch of expired keyboards per tick', async () => {
		for (let id = 1; id <= 13; id++) {
			await armKeyboard(db, { ...message, message_id: id }, t0, ttl);
		}
		const api = cleanupApi();
		await removeIdleKeyboards(workerEnv, t0 + ttl, api);
		expect(api.editMessageReplyMarkup).toHaveBeenCalledTimes(12);
		expect(await saved()).toHaveLength(1);
		await removeIdleKeyboards(workerEnv, t0 + ttl + 60_000, api);
		expect(api.editMessageReplyMarkup).toHaveBeenCalledTimes(13);
	});

	it('rejects a stale pre-deploy keyboard on its first tap and does not use removal edit time to revive it', async () => {
		setClock(t0 + ttl * 2);
		const bot = new Bot(workerEnv.TELEGRAM_TOKEN, { botInfo: getBotInfo });
		const calls = fakeTelegram(bot.api);
		bot.use(gateIdleKeyboardCallbacks(workerEnv));
		const action = vi.fn();
		bot.callbackQuery('continue', action);
		const legacy = callback();
		legacy.callback_query.message.edit_date = (t0 + ttl * 2) / 1000;
		await bot.handleUpdate(legacy);
		expect(action).not.toHaveBeenCalled();
		expect(calls).toHaveBeenLastCalledWith('answerCallbackQuery', expect.objectContaining({ text: expect.stringContaining('/start') }));
		const api = cleanupApi();
		await removeIdleKeyboards(workerEnv, t0 + ttl * 2, api);
		expect(api.editMessageReplyMarkup).toHaveBeenCalledTimes(1);
	});

	it('opens a real /start menu through the Worker webhook and strips it on the minute cron', async () => {
		const time = setClock(t0);
		const worker = (await import('../src/index.js')).default;
		const schemaStatements = schema
			.replace(/--[^\n]*/g, '')
			.split(';')
			.map((part) => part.trim())
			.filter(Boolean);
		await db.batch(schemaStatements.map((statement) => db.prepare(statement)));
		const telegram = new Map();
		const calls = vi.fn(async (url, init) => {
			const method = String(url).split('/').pop();
			const payload = JSON.parse(init.body);
			let result = true;
			if (method === 'getMe') result = getBotInfo;
			if (method === 'sendMessage') {
				result = { ...payload, message_id: message.message_id, date: legacyDate, chat: { id: 42, type: 'private' } };
				telegram.set(result.message_id, result);
			}
			if (method === 'editMessageReplyMarkup') {
				result = { ...telegram.get(payload.message_id), reply_markup: payload.reply_markup };
				telegram.set(payload.message_id, result);
			}
			return Response.json({ ok: true, result });
		});
		vi.stubGlobal('fetch', calls);
		const bindings = { ...workerEnv, TELEGRAM_WEBHOOK_SECRET: 'local-test-secret' };
		const from = { id: 42, is_bot: false, first_name: 'Tester' };
		const sendUpdate = async (body) => {
			const ctx = createExecutionContext();
			const response = await worker.fetch(
				new Request('https://shadow.example.test/telegram', {
					method: 'POST',
					headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': bindings.TELEGRAM_WEBHOOK_SECRET },
					body: JSON.stringify(body),
				}),
				bindings,
				ctx,
			);
			await waitOnExecutionContext(ctx);
			expect(response.status).toBe(200);
		};
		await sendUpdate({
			update_id: ++serial,
			message: {
				message_id: 1,
				from,
				date: legacyDate,
				chat: { id: 42, type: 'private' },
				text: '/start',
				entities: [{ type: 'bot_command', offset: 0, length: 6 }],
			},
		});
		const original = telegram.get(message.message_id);
		const firstButton = original.reply_markup.inline_keyboard[0][0];
		expect(firstButton.callback_data).toBeTruthy();
		expect(await saved()).toEqual([expect.objectContaining({ ...message, expires_at: t0 + ttl })]);
		time.mockReturnValue(t0 + ttl);
		const late = callback();
		late.callback_query.data = firstButton.callback_data;
		late.callback_query.message = original;
		await sendUpdate(late);
		const lateAnswer = calls.mock.calls.at(-1);
		expect(String(lateAnswer[0])).toMatch(/\/answerCallbackQuery$/);
		expect(JSON.parse(lateAnswer[1].body).text).toContain('/start');
		const ctx = createExecutionContext();
		await worker.scheduled({ cron: '* * * * *' }, bindings, ctx);
		await waitOnExecutionContext(ctx);
		expect(telegram.get(message.message_id)).toEqual({ ...original, reply_markup: { inline_keyboard: [] } });
		expect(telegram.size).toBe(1);
		expect(await saved()).toEqual([]);
	});
});
