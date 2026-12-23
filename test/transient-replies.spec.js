import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { GrammyError } from 'grammy';
import { afterEach, expect, it, vi } from 'vitest';
import schema from '../src/telegram/db/schema.sql?raw';
import { queueTransientReply } from '../src/telegram/db/transientReplies.js';
import { getSourceRule, saveSourceRule, startCaptureSession } from '../src/telegram/db/postQueue.js';
import { removeTransientReplies, replyTransient, TRANSIENT_REPLY_TTL_MS } from '../src/telegram/services/transientReplies.js';

const db = env.my_database;
const workerEnv = { ...env, TELEGRAM_TOKEN: '123:test' };
const t0 = 1_800_000_000_000;
const ttl = TRANSIENT_REPLY_TTL_MS;
const chat = { id: 42, type: 'private' };
const bot = { id: 123, is_bot: true, first_name: 'Shadow', username: 'shadow_test' };
const user = { id: 42, is_bot: false, first_name: 'Tester' };
const clock = () => vi.spyOn(Date, 'now').mockReturnValue(t0);
const cleanupApi = () => ({ deleteMessage: vi.fn().mockResolvedValue(true) });
const saved = async () => (await db.prepare('SELECT * FROM ui_transient_replies ORDER BY bot_id, chat_id, message_id').all()).results;
const seed = (messageId, chatId = chat.id, botId = bot.id) =>
	queueTransientReply(db, botId, { chat_id: chatId, message_id: messageId, sent_at: t0 }, t0 + ttl);
const telegramError = (code, description, parameters) =>
	new GrammyError(description, { ok: false, error_code: code, description, parameters }, 'deleteMessage', {});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

it('creates the table on the first transient send and never registers unconfirmed or non-private sends', async () => {
	clock();
	const api = cleanupApi();
	await removeTransientReplies(workerEnv, t0, api); // Existing installation without the new table.
	expect(api.deleteMessage).not.toHaveBeenCalled();
	const sent = { date: t0 / 1000, chat, message_id: 71 };
	const ctx = { chat, me: bot, reply: vi.fn().mockResolvedValue(sent) };
	const options = { reply_markup: { force_reply: true } };
	await expect(replyTransient(ctx, db, 'name the button', options)).resolves.toBe(sent);
	expect(ctx.reply).toHaveBeenCalledExactlyOnceWith('name the button', options);
	ctx.reply.mockResolvedValueOnce({ ...sent, message_id: 72 });
	await replyTransient({ ...ctx, chat: { ...chat, type: 'group' } }, db, 'group reply');
	ctx.reply.mockResolvedValueOnce({ ...sent, chat: { id: 43, type: 'private' }, message_id: 73 });
	await replyTransient(ctx, db, 'different chat');
	ctx.reply.mockResolvedValueOnce({
		...sent,
		message_id: 74,
		reply_markup: { inline_keyboard: [[{ text: 'Cancel', callback_data: 'cancel' }]] },
	});
	await replyTransient(ctx, db, 'Unexpected interactive reply');
	ctx.reply.mockRejectedValueOnce(new Error('send failed'));
	await expect(replyTransient(ctx, db, 'failed send')).rejects.toThrow('send failed');
	expect(await saved()).toEqual([
		{ bot_id: bot.id, chat_id: chat.id, message_id: 71, sent_at: t0, next_attempt_at: t0 + ttl, claim_until: 0 },
	]);
});

it('keeps an already sent reply usable if D1 registration fails without sending it twice', async () => {
	const sent = { chat, message_id: 71 };
	const ctx = { chat, me: bot, reply: vi.fn().mockResolvedValue(sent) };
	const brokenDb = {
		prepare: () => {
			throw new Error('D1 temporarily unavailable');
		},
	};
	const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
	await expect(replyTransient(ctx, brokenDb, 'type a value')).resolves.toBe(sent);
	expect(ctx.reply).toHaveBeenCalledOnce();
	expect(logged).toHaveBeenCalledOnce();
});

it("waits until the deadline, matches chat and message IDs together, and does not touch another bot's records", async () => {
	clock();
	const api = cleanupApi();
	await seed(71);
	await seed(71, 43);
	await seed(71, 44, 555);
	await seed(72, 42, 555);
	await removeTransientReplies(workerEnv, t0 + ttl - 1, api);
	await removeTransientReplies({ ...workerEnv, TELEGRAM_TOKEN: 'invalid' }, t0 + ttl, api);
	expect(api.deleteMessage).not.toHaveBeenCalled();
	await removeTransientReplies(workerEnv, t0 + ttl, api);
	expect(api.deleteMessage.mock.calls.sort()).toEqual([
		[42, 71],
		[43, 71],
	]);
	expect((await saved()).map((row) => [row.bot_id, row.chat_id, row.message_id])).toEqual([
		[555, 42, 72],
		[555, 44, 71],
	]);
});

it('leases a bounded batch to one cron run even while Telegram is slow', async () => {
	clock();
	for (let id = 1; id <= 7; id++) await seed(id);
	let blocked;
	let release;
	const started = new Promise((resolve) => {
		blocked = resolve;
	});
	const finish = new Promise((resolve) => {
		release = resolve;
	});
	const first = cleanupApi();
	first.deleteMessage.mockImplementationOnce(() => {
		blocked();
		return finish;
	});
	const sweep = removeTransientReplies(workerEnv, t0 + ttl, first);
	await started;
	try {
		const second = cleanupApi();
		await removeTransientReplies(workerEnv, t0 + ttl + 1, second);
		expect(second.deleteMessage).toHaveBeenCalledExactlyOnceWith(42, 7);
	} finally {
		release(true);
		await sweep;
	}
	expect(first.deleteMessage).toHaveBeenCalledTimes(6);
	expect(await saved()).toEqual([]);
});

it('retries network errors and honors Telegram retry_after, while forgetting missing or undeletable messages', async () => {
	clock();
	const api = cleanupApi();
	for (let id = 1; id <= 4; id++) await seed(id);
	api.deleteMessage.mockImplementation(async (_chat, id) => {
		if (id === 1) throw telegramError(429, 'Too Many Requests', { retry_after: 180 });
		if (id === 2) throw telegramError(400, 'Bad Request: message to delete not found');
		if (id === 3) throw telegramError(400, "Bad Request: message can't be deleted");
		throw new Error('network down');
	});
	const due = t0 + ttl;
	await removeTransientReplies(workerEnv, due, api);
	expect((await saved()).map((row) => [row.message_id, row.next_attempt_at, row.claim_until])).toEqual([
		[1, due + 180_000, 0],
		[4, due + 120_000, 0],
	]);
	api.deleteMessage.mockResolvedValue(true).mockClear();
	await removeTransientReplies(workerEnv, due + 119_999, api);
	expect(api.deleteMessage).not.toHaveBeenCalled();
	await removeTransientReplies(workerEnv, due + 120_000, api);
	expect(api.deleteMessage).toHaveBeenCalledExactlyOnceWith(42, 4);
	await removeTransientReplies(workerEnv, due + 180_000, api);
	expect(api.deleteMessage).toHaveBeenLastCalledWith(42, 1);
	expect(await saved()).toEqual([]);
});

it('drops expired bookkeeping without trying to delete a message past the safe Telegram age', async () => {
	clock();
	await seed(71);
	const api = cleanupApi();
	await removeTransientReplies(workerEnv, t0 + 47 * 60 * 60_000, api);
	expect(api.deleteMessage).not.toHaveBeenCalled();
	expect(await saved()).toEqual([]);
});

it('uses the actual webhook and minute cron to clean a prompt and correction, without deleting results, menus, user messages, or the queue and publication record', async () => {
	const time = clock();
	const worker = (await import('../src/index.js')).default;
	const schemaStatements = schema
		.replace(/--[^\n]*/g, '')
		.split(';')
		.map((part) => part.trim())
		.filter(Boolean);
	await db.batch(schemaStatements.map((statement) => db.prepare(statement)));
	const target = -1001234;
	await db.batch([
		db.prepare('INSERT INTO users (id, first_name) VALUES (?, ?)').bind(user.id, user.first_name),
		db
			.prepare('INSERT INTO channels (channel_id, title, registered_by, owner_id) VALUES (?, ?, ?, ?)')
			.bind(target, 'Test channel', user.id, user.id),
		db.prepare('INSERT INTO channel_admins (channel_id, user_id) VALUES (?, ?)').bind(target, user.id),
	]);
	const source = -1005678;
	await saveSourceRule(db, {
		sourceChannelId: source,
		sourceTitle: 'Test source',
		sourceUsername: null,
		targetChannelId: target,
		delayMinutes: 30,
		addedBy: user.id,
		notifyChatId: chat.id,
		now: t0 / 1000,
	});
	const chatMessages = new Map();
	const deletes = [];
	let nextMessageId = 101;
	vi.stubGlobal(
		'fetch',
		vi.fn(async (url, init) => {
			const method = String(url).split('/').pop();
			const payload = JSON.parse(init.body);
			let result = true;
			if (method === 'getMe') result = bot;
			if (method === 'sendMessage') {
				result = {
					...payload,
					message_id: nextMessageId++,
					date: Date.now() / 1000,
					chat: payload.chat_id === chat.id ? chat : { id: payload.chat_id, type: 'channel' },
					from: bot,
				};
				chatMessages.set(result.message_id, result);
			}
			if (method === 'editMessageReplyMarkup' || method === 'editMessageText') {
				const original = chatMessages.get(payload.message_id);
				if (!original) return Response.json({ ok: false, error_code: 400, description: 'message to edit not found' });
				result = { ...original, ...payload };
				chatMessages.set(result.message_id, result);
			}
			if (method === 'deleteMessage') {
				deletes.push(payload);
				chatMessages.delete(payload.message_id);
			}
			return Response.json({ ok: true, result });
		}),
	);
	const bindings = { ...workerEnv, TELEGRAM_WEBHOOK_SECRET: 'local-test-secret' };
	let serial = 0;
	const webhook = async (update) => {
		const ctx = createExecutionContext();
		const response = await worker.fetch(
			new Request('https://shadow.example.test/telegram', {
				method: 'POST',
				headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': bindings.TELEGRAM_WEBHOOK_SECRET },
				body: JSON.stringify({ ...update, update_id: ++serial }),
			}),
			bindings,
			ctx,
		);
		await waitOnExecutionContext(ctx);
		expect(response.status).toBe(200);
	};
	const message = async (text, extra = {}) => {
		const msg = { message_id: nextMessageId++, from: user, date: Math.floor(Date.now() / 1000), chat, text, ...extra };
		chatMessages.set(msg.message_id, msg);
		await webhook({ message: msg });
		return msg;
	};
	const cron = async (at) => {
		time.mockReturnValue(at);
		const ctx = createExecutionContext();
		await worker.scheduled({ cron: '* * * * *' }, bindings, ctx);
		await waitOnExecutionContext(ctx);
	};

	await message('/start', { entities: [{ type: 'bot_command', offset: 0, length: 6 }] });
	const menu = chatMessages.get(102);
	await webhook({ callback_query: { id: 'delay', from: user, chat_instance: 'test', data: `ps:dc:r${source}`, message: menu } });
	const prompt = chatMessages.get(103);
	expect(prompt.reply_markup.force_reply).toBe(true);
	await message('invalid', { reply_to_message: prompt });
	const correction = chatMessages.get(105);
	expect(correction.text).toContain('مدت پذیرفته نشد');

	// The existing 15-minute input window still works almost until its original deadline.
	await cron(t0 + 14 * 60_000);
	expect(deletes).toEqual([]);
	const answer = await message('2 hours', { reply_to_message: prompt });
	expect((await getSourceRule(db, source)).delayMinutes).toBe(120);
	const confirmation = chatMessages.get(answer.message_id + 1);
	expect(confirmation.text).toContain('تنظیم شد');
	const resultScreen = chatMessages.get(answer.message_id + 2);
	expect(resultScreen.reply_markup.inline_keyboard.length).toBeGreaterThan(0);

	await startCaptureSession(db, {
		userId: user.id,
		targetChannelId: target,
		mode: 'manual',
		delayMinutes: 6,
		expiresAt: Date.now() / 1000 + 900,
	});
	const draft = await message('Scheduled publication text');
	const queueRecord = await db.prepare('SELECT status, preview_message_id, publish_at FROM post_queue').first();
	expect(queueRecord.status).toBe('scheduled');
	const queueMessage = chatMessages.get(queueRecord.preview_message_id);
	expect(queueMessage.reply_markup.inline_keyboard.length).toBeGreaterThan(0);
	const queueConfirmation = chatMessages.get(queueMessage.message_id + 1);
	expect(queueConfirmation.text).toContain('ثبت شد');

	await cron(Math.max(t0 + ttl, queueRecord.publish_at * 1000));
	expect(deletes.sort((a, b) => a.message_id - b.message_id)).toEqual([
		{ chat_id: chat.id, message_id: prompt.message_id },
		{ chat_id: chat.id, message_id: correction.message_id },
	]);
	expect(chatMessages.get(confirmation.message_id)).toEqual(confirmation);
	expect(chatMessages.has(menu.message_id)).toBe(true);
	expect(chatMessages.has(resultScreen.message_id)).toBe(true);
	expect(chatMessages.get(answer.message_id)).toEqual(answer);
	expect(chatMessages.get(draft.message_id)).toEqual(draft);
	expect(chatMessages.get(queueConfirmation.message_id)).toEqual(queueConfirmation);
	expect((await db.prepare('SELECT status FROM post_queue').first()).status).toBe('published');
	expect(chatMessages.get(queueMessage.message_id).text).toContain('منتشر شد');
	expect([...chatMessages.values()].some((msg) => msg.chat.id === target && msg.text === draft.text)).toBe(true);
	expect(await saved()).toEqual([]);
});
