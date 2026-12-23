import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, expect, it, vi } from 'vitest';
import schema from '../src/telegram/db/schema.sql?raw';

const db = env.my_database;
const now = 1_800_000_000_000;
const shadow = { id: 123, is_bot: true, username: 'shadow_test_bot', first_name: 'Shadow', can_join_groups: true };
const alice = { id: 501, is_bot: false, first_name: 'Alice' };
const bob = { id: 502, is_bot: false, first_name: 'Bob' };
const founder = { id: 503, is_bot: false, first_name: 'Founder' };
const group = { id: -100600, type: 'supergroup', title: 'Test group', is_forum: true };
const otherGroup = { id: -100700, type: 'supergroup', title: 'Other test group', is_forum: true };
const basicGroup = { id: -7100, type: 'group', title: 'Basic group' };
const channel = { id: -100800, type: 'channel', title: 'Internal draft channel' };
const dm = { id: alice.id, type: 'private', first_name: alice.first_name };
const topic = 7;
const topicFields = (thread) => (thread ? { is_topic_message: true, message_thread_id: thread } : {});
const token = '123:test';

async function setup({ oldSchema = false } = {}) {
	vi.resetModules();
	const time = vi.spyOn(Date, 'now').mockReturnValue(now);
	const worker = (await import('../src/index.js')).default;
	const sql = (oldSchema ? schema.replace(/^.*topic_id INTEGER.*\n/m, '') : schema).replace(/--[^\n]*/g, '').split(';');
	await db.batch(
		sql
			.map((part) => part.trim())
			.filter(Boolean)
			.map((part) => db.prepare(part)),
	);
	const chats = new Map([dm, group, otherGroup, basicGroup, channel].map((chat) => [chat.id, chat]));
	const calls = [];
	const messages = new Map();
	const members = new Map();
	const bindings = { ...env, TELEGRAM_TOKEN: token, TELEGRAM_WEBHOOK_SECRET: 'group-test', FOUNDER_TELEGRAM_ID: String(founder.id) };
	let sequence = 100;
	let updateId = 0;
	let failEdit = false;
	const stored = (c, m) => messages.get(`${c}:${m}`);
	const save = (m) => messages.set(`${m.chat.id}:${m.message_id}`, m);
	vi.stubGlobal(
		'fetch',
		vi.fn(async (url, init) => {
			const method = String(url).split('/').pop();
			const payload = JSON.parse(init.body);
			calls.push({ method, payload });
			let result = true;
			if (method === 'getMe') result = shadow;
			if (method === 'getChat') result = chats.get(payload.chat_id);
			if (method === 'getChatMember') result = { status: members.get(payload.user_id) ?? 'member', user: { id: payload.user_id } };
			if (method === 'sendMessage') {
				const parent = stored(payload.chat_id, payload.reply_parameters?.message_id);
				if (payload.reply_parameters && !parent && !payload.reply_parameters.allow_sending_without_reply) {
					return Response.json({ ok: false, error_code: 400, description: 'Bad Request: message to be replied not found' });
				}
				result = {
					...payload,
					date: timeValue(),
					message_id: sequence++,
					chat: chats.get(payload.chat_id),
					from: shadow,
					...topicFields(payload.message_thread_id),
					reply_to_message: parent && { ...parent, reply_to_message: undefined },
				};
				save(result);
			}
			if (method === 'editMessageText' || method === 'editMessageReplyMarkup') {
				const original = stored(payload.chat_id, payload.message_id);
				if (!original || (method === 'editMessageText' && failEdit)) {
					failEdit = false;
					return Response.json({ ok: false, error_code: 400, description: 'Bad Request: message to edit not found' });
				}
				result = { ...original, ...payload };
				save(result);
			}
			return Response.json({ ok: true, result });
		}),
	);
	const timeValue = () => Math.floor(Date.now() / 1000);
	async function dispatch(update) {
		const ctx = createExecutionContext();
		const response = await worker.fetch(
			new Request('https://shadow.example.test/telegram', {
				method: 'POST',
				headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': 'group-test' },
				body: JSON.stringify({ ...update, update_id: ++updateId }),
			}),
			bindings,
			ctx,
		);
		await waitOnExecutionContext(ctx);
		expect(response.status).toBe(200);
	}
	const message = async (text, { chat = group, user = alice, thread = chat.is_forum ? topic : 0, ...rest } = {}) => {
		const m = {
			date: timeValue(),
			message_id: sequence++,
			chat,
			from: user,
			text,
			...topicFields(thread),
			...(text.startsWith('/') ? { entities: [{ type: 'bot_command', offset: 0, length: text.split(/\s/)[0].length }] } : {}),
			...rest,
		};
		save(m);
		await dispatch({ message: m });
		return m;
	};
	const tap = (data, m, user = alice) =>
		dispatch({ callback_query: { id: String(updateId), chat_instance: 'group-test', from: user, data, message: m } });
	const sends = () => [...messages.values()].filter((m) => m.from === shadow);
	const clear = () => calls.splice(0);
	const cron = async () => {
		const ctx = createExecutionContext();
		await worker.scheduled({ cron: '* * * * *' }, bindings, ctx);
		await waitOnExecutionContext(ctx);
	};
	return {
		message,
		tap,
		stored,
		sends,
		calls,
		clear,
		time,
		cron,
		chats,
		members,
		failNextEdit: () => {
			failEdit = true;
		},
	};
}

const buttons = (m) => m.reply_markup.inline_keyboard.flat().map((b) => b.callback_data);

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

it('opens a group-specific menu in the initiating topic and gates ownership before edits or idle renewal', async () => {
	const t = await setup();
	const start = await t.message('/start@shadow_test_bot');
	const menu = t.sends().at(-1);
	expect(menu.message_thread_id).toBe(topic);
	expect(menu.reply_parameters.message_id).toBe(start.message_id);
	expect(buttons(menu)).toEqual(['cg:h', 'g:echo', 'g:help']);
	const idle = () =>
		db
			.prepare('SELECT expires_at FROM ui_idle_keyboards WHERE chat_id = ? AND message_id = ?')
			.bind(group.id, menu.message_id)
			.first('expires_at');
	const expires = await idle();
	expect(expires).toBe(now + 300000);
	t.time.mockReturnValue(now + 60000);
	t.clear();
	await t.tap('g:help', menu, bob);
	expect(t.calls.map((c) => c.method)).toEqual(['answerCallbackQuery']);
	expect(await idle()).toBe(expires);
	for (const unavailable of [
		{ ...menu, message_id: menu.message_id + 100 },
		{ ...menu, chat: otherGroup },
		{ ...menu, message_thread_id: topic + 1 },
		{ ...menu, date: 0 },
		{ ...menu, message_id: menu.message_id, from: bob },
	]) {
		t.clear();
		await t.tap('g:help', unavailable);
		expect(t.calls.map((c) => c.method)).toEqual(['answerCallbackQuery']);
	}
	t.clear();
	await t.tap('g:help', menu);
	expect(t.calls.map((c) => c.method)).toEqual(['answerCallbackQuery', 'editMessageText']);
	expect(await idle()).toBe(expires + 60000);
	expect(t.stored(group.id, menu.message_id).text).toContain('راهنمای Shadow');
	t.failNextEdit();
	await t.tap('g:home', t.stored(group.id, menu.message_id));
	const reopened = t.sends().at(-1);
	expect(reopened.message_id).not.toBe(menu.message_id);
	expect(reopened.message_thread_id).toBe(topic);
	t.clear();
	await t.tap('g:help', reopened, bob);
	expect(t.calls.map((c) => c.method)).toEqual(['answerCallbackQuery']);
	await t.tap('g:help', reopened);
	expect(t.calls.at(-1).method).toBe('editMessageText');
	await t.message('/help', { chat: basicGroup, user: bob });
	expect(t.sends().at(-1).chat).toEqual(basicGroup);
	expect(t.sends().at(-1).message_thread_id).toBeUndefined();
});

it('limits public text prompts to their addressed user and topic, consumes them once, and ignores unrelated group messages', async () => {
	const t = await setup();
	const start = await t.message('/start');
	const menu = t.sends().at(-1);
	await t.tap('g:echo', menu);
	const prompt = t.sends().at(-1);
	expect(prompt.reply_markup).toEqual({ force_reply: true, selective: true });
	expect(prompt.reply_parameters).toEqual({ message_id: start.message_id });
	t.clear();
	await t.message('unrelated public message');
	await t.message('ش plain shorthand');
	await t.message('/echo@anotherbot something');
	await t.message('/echo anonymous', { sender_chat: group });
	await t.message('leave my prompt alone', { user: bob, reply_to_message: prompt });
	await t.message('/chess', { user: bob, reply_to_message: menu });
	await t.message('other topic', { thread: topic + 1, reply_to_message: prompt });
	await t.message('other chat', { chat: otherGroup, reply_to_message: prompt });
	await t.message('not an input prompt', { reply_to_message: menu });
	await t.message('forwarded', {
		reply_to_message: prompt,
		forward_origin: { type: 'hidden_user', date: now / 1000, sender_user_name: 'unrelated' },
	});
	expect(t.calls).toEqual([]);
	const input = await t.message('repeat <this> in our group', { reply_to_message: prompt });
	expect(t.calls).toEqual([
		{
			method: 'sendMessage',
			payload: {
				chat_id: group.id,
				message_thread_id: topic,
				reply_parameters: { message_id: input.message_id, allow_sending_without_reply: true },
				link_preview_options: { is_disabled: true },
				text: 'repeat <this> in our group',
			},
		},
	]);
	t.clear();
	await t.message('should be ignored after consumption', { reply_to_message: prompt });
	expect(t.calls).toEqual([]);
	await t.message('/echo directly addressed', { user: bob });
	expect(t.calls.map((c) => c.method)).toEqual(['sendMessage']);
	expect(t.calls[0].payload.text).toBe('directly addressed');
	await t.message('/echo');
	const after = t.sends().at(-1);
	t.time.mockReturnValue(now + 300000);
	t.clear();
	await t.message('too late', { reply_to_message: after });
	expect(t.calls).toEqual([]);
	await t.cron();
	expect(await db.prepare("SELECT COUNT(*) AS n FROM ui_group_interactions WHERE kind = 'echo'").first('n')).toBe(0);
	expect(t.calls.some((c) => c.method === 'deleteMessage')).toBe(false);
});

it('keeps channel, personal and privileged actions out of groups without interrupting the private menu', async () => {
	const t = await setup();
	await t.message('/start', { user: founder });
	const ownGroupMenu = t.sends().at(-1);
	for (const cmd of [
		'/schedule',
		'/post',
		'/setsuffix',
		'/getsuffix',
		'/setsuffixskip',
		'/buttons',
		'/whoami',
		'/getrole',
		'/setrole',
		'/geterrorlog',
	]) {
		t.clear();
		await t.message(`${cmd} example-private-content`, { user: founder });
		expect(t.calls.map((c) => c.method)).toEqual(['sendMessage']);
		expect(t.calls[0].payload.text).toContain('https://t.me/shadow_test_bot');
		expect(t.calls[0].payload.text).not.toContain('example-private-content');
	}
	for (const data of ['ps:h', 'ps:q:-100800', 'ps:pub:3', 'admin:roles', 'm:l', 'asfx:-100800:42:t', 'cg:stats', 'bm:root']) {
		t.clear();
		await t.tap(data, ownGroupMenu, founder);
		expect(t.calls.map((c) => c.method)).toEqual(['answerCallbackQuery']);
	}
	await t.message('/start', { chat: dm });
	const privateMenu = t.sends().at(-1);
	expect(buttons(privateMenu)).toContain('ps:h');
	await t.tap('ps:h', privateMenu);
	expect(t.calls.at(-1).method).toBe('editMessageText');
	expect(t.calls.at(-1).payload.chat_id).toBe(dm.id);
});

it('isolates chess by group, topic and player, upgrades an old schema, and does not publish private stats', async () => {
	const t = await setup({ oldSchema: true });
	await db
		.prepare(`INSERT INTO chess_games (chat_id, user_id, start_fen, fen, status) VALUES (?, ?, 'legacy', 'legacy', 'active')`)
		.bind(group.id, bob.id)
		.run();
	await t.message('/chess');
	const aliceBoard = t.sends().at(-1);
	expect(buttons(aliceBoard)).not.toContain('cg:stats');
	expect(buttons(aliceBoard)).not.toContain('cg:resume');
	await t.tap('cg:l:0', aliceBoard);
	await t.message('/chess', { user: bob });
	const bobBoard = t.sends().at(-1);
	expect(buttons(bobBoard)).not.toContain('cg:resume');
	await t.tap('cg:l:0', bobBoard, bob);
	await t.message('/chess', { thread: topic + 1 });
	const topicBoard = t.sends().at(-1);
	expect(buttons(topicBoard)).not.toContain('cg:resume');
	await t.tap('cg:l:0', topicBoard);
	await t.message('/chess', { chat: otherGroup });
	const crossGroupBoard = t.sends().at(-1);
	expect(buttons(crossGroupBoard)).not.toContain('cg:resume');
	await t.tap('cg:l:0', crossGroupBoard);
	await t.message('/chess', { chat: dm });
	expect(buttons(t.sends().at(-1))).toContain('cg:stats');
	const board = t.stored(group.id, aliceBoard.message_id);
	await t.tap('cg:m:12-28', board, bob);
	await t.tap('cg:m:12-28', board, alice);
	const rows = (await db.prepare('SELECT chat_id, user_id, topic_id, moves FROM chess_games ORDER BY id').all()).results;
	expect(rows.map((r) => Object.values(r))).toEqual([
		[group.id, bob.id, null, '[]'],
		[group.id, alice.id, topic, '["e4"]'],
		[group.id, bob.id, topic, '[]'],
		[group.id, alice.id, topic + 1, '[]'],
		[otherGroup.id, alice.id, topic, '[]'],
	]);
	await t.tap('cg:p', t.stored(group.id, board.message_id));
	const pgn = t.sends().at(-1);
	expect(pgn.message_thread_id).toBe(topic);
	expect(pgn.text).toContain('e4');
	t.clear();
	await t.tap('cg:resume', pgn, bob);
	expect(t.calls.map((c) => c.method)).toEqual(['answerCallbackQuery']);
	await t.tap('cg:resume', pgn, alice);
	expect(t.calls.at(-1).method).toBe('editMessageText');
});

it('requires current group administration and the existing Shadow role to designate a non-public error-log group', async () => {
	const t = await setup();
	const current = () => db.prepare("SELECT value FROM bot_settings WHERE key = 'error_log_chat_id'").first('value');
	t.members.set(bob.id, 'administrator');
	await t.message('/seterrorlog', { user: bob });
	expect(await current()).toBeNull();
	expect(t.calls.every((c) => c.method !== 'getChatMember')).toBe(true);
	await t.message('/seterrorlog', { user: founder });
	expect(await current()).toBeNull();
	t.members.set(founder.id, 'administrator');
	t.chats.set(group.id, { ...group, active_usernames: ['public-alias'] });
	await t.message('/seterrorlog', { user: founder });
	expect(await current()).toBeNull();
	t.chats.set(group.id, group);
	await t.message('/seterrorlog', { user: founder });
	expect(await current()).toBe(String(group.id));
	expect(t.calls.at(-1).payload.message_thread_id).toBe(topic);
});

it('publishes a due post to its channel without refreshing or recreating a legacy group preview', async () => {
	const t = await setup();
	const { createQueuedPost, appendItem, finalizePost, setPreviewMessage, getPost } = await import('../src/telegram/db/postQueue.js');
	const postId = await createQueuedPost(db, {
		sourceChannelId: 0,
		sourceTitle: null,
		sourceUsername: null,
		targetChannelId: channel.id,
		mediaGroupId: null,
		createdBy: alice.id,
		now: now / 1000,
	});
	await appendItem(
		db,
		postId,
		{ sourceMessageId: 1, kind: 'text', fileId: null, text: 'Publish only to the target channel', entities: null, extra: null },
		now / 1000,
	);
	await finalizePost(db, postId, now / 1000, now / 1000);
	await setPreviewMessage(db, postId, group.id, 12345);
	await t.cron();
	expect((await getPost(db, postId)).status).toBe('published');
	expect(t.calls.filter((c) => c.method === 'sendMessage').map((c) => [c.payload.chat_id, c.payload.text])).toEqual([
		[channel.id, 'Publish only to the target channel'],
	]);
	expect(t.calls.some((c) => c.method === 'editMessageText')).toBe(false);
});
