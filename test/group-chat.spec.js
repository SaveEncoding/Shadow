import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, expect, it, vi } from 'vitest';
import schema from '../src/telegram/db/schema.sql?raw';
import { readAlliance, replaceAlliance } from '../src/telegram/db/alliance.js';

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
const founderDm = { id: founder.id, type: 'private', first_name: founder.first_name };
const bobDm = { id: bob.id, type: 'private', first_name: bob.first_name };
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
	const chats = new Map([dm, founderDm, bobDm, group, otherGroup, basicGroup, channel].map((chat) => [chat.id, chat]));
	const calls = [];
	const messages = new Map();
	const members = new Map();
	const bindings = { ...env, TELEGRAM_TOKEN: token, TELEGRAM_WEBHOOK_SECRET: 'group-test', FOUNDER_TELEGRAM_ID: String(founder.id) };
	let sequence = 100;
	let updateId = 0;
	let failEdit = false;
	// method -> retry_after; the next call of that method answers 429 instead of running.
	const rateLimits = new Map();
	const stored = (c, m) => messages.get(`${c}:${m}`);
	const save = (m) => messages.set(`${m.chat.id}:${m.message_id}`, m);
	vi.stubGlobal(
		'fetch',
		vi.fn(async (url, init) => {
			const method = String(url).split('/').pop();
			const payload = JSON.parse(init.body);
			calls.push({ method, payload });
			if (rateLimits.has(method)) {
				const retryAfter = rateLimits.get(method);
				rateLimits.delete(method);
				return Response.json({
					ok: false,
					error_code: 429,
					description: `Too Many Requests: retry after ${retryAfter}`,
					parameters: { retry_after: retryAfter },
				});
			}
			let result = true;
			if (method === 'getMe') result = shadow;
			if (method === 'getChat') result = chats.get(payload.chat_id);
			if (method === 'getChatMember') {
				const member = members.get(`${payload.chat_id}:${payload.user_id}`) ?? { status: members.get(payload.user_id) ?? 'member' };
				result = { ...member, user: { id: payload.user_id } };
			}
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
		rateLimitNextEdit: (retryAfter = 0) => {
			rateLimits.set('editMessageText', retryAfter);
		},
		rateLimitNextSend: (retryAfter = 0) => {
			rateLimits.set('sendMessage', retryAfter);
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

it('opens the right owner-bound menu when a person sends only Shadow or شدو', async () => {
	const t = await setup();
	await t.message('/start@shadow_test_bot');
	const commandMenu = t.sends().at(-1);
	const call = await t.message('  ShAdOw\n');
	const menu = t.sends().at(-1);
	expect(menu.message_id).not.toBe(commandMenu.message_id);
	expect(menu.text).toBe(commandMenu.text);
	expect(buttons(menu)).toEqual(buttons(commandMenu));
	expect(menu.message_thread_id).toBe(topic);
	expect(menu.reply_parameters.message_id).toBe(call.message_id);
	t.clear();
	await t.tap('g:help', menu, bob);
	expect(t.calls.map((c) => c.method)).toEqual(['answerCallbackQuery']);
	await t.tap('g:help', menu, alice);
	expect(t.calls.at(-1).method).toBe('editMessageText');

	t.clear();
	await t.message('Shadow', { user: bob, thread: topic + 1, reply_to_message: menu });
	expect(t.calls).toEqual([]);
	const replyCall = await t.message('Shadow', { user: bob, reply_to_message: menu });
	const bobMenu = t.sends().at(-1);
	expect(bobMenu.reply_parameters.message_id).toBe(replyCall.message_id);
	t.clear();
	await t.tap('g:help', bobMenu, alice);
	expect(t.calls.map((c) => c.method)).toEqual(['answerCallbackQuery']);
	await t.tap('g:help', bobMenu, bob);
	expect(t.calls.at(-1).method).toBe('editMessageText');

	await t.message(' شدو ', { chat: basicGroup, user: founder });
	const managerMenu = t.sends().at(-1);
	expect(managerMenu.chat).toEqual(basicGroup);
	expect(buttons(managerMenu)).toContain('m:l');
	expect(managerMenu.message_thread_id).toBeUndefined();

	await t.message('/start', { chat: dm });
	const privateStart = t.sends().at(-1);
	await t.message('شدو', { chat: dm });
	const privateMenu = t.sends().at(-1);
	expect(privateMenu.message_id).not.toBe(privateStart.message_id);
	expect(privateMenu.text).toBe(privateStart.text);
	expect(buttons(privateMenu)).toEqual(buttons(privateStart));
});

it('does not call Shadow for partial matches, captions, forwards or non-user messages', async () => {
	const t = await setup();
	await t.message('unrelated private text', { chat: dm });
	t.clear();
	for (const chat of [group, dm]) {
		for (const text of ['Shadow!', 'Hi Shadow', 'شدو سلام', 'shadowbot', '@Shadow', 'Shadow شدو', '\n  ']) await t.message(text, { chat });
		await t.message('Shadow', {
			chat,
			forward_origin: { type: 'hidden_user', date: now / 1000, sender_user_name: 'someone else' },
		});
		await t.message('', {
			chat,
			text: undefined,
			caption: 'شدو',
			photo: [{ file_id: 'test', file_unique_id: 'test', height: 50, width: 100 }],
		});
		await t.message('Shadow', { chat, user: shadow });
	}
	await t.message('Shadow', { sender_chat: group });
	expect(t.calls).toEqual([]);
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
	const input = await t.message('Shadow', { reply_to_message: prompt });
	expect(t.calls).toEqual([
		{
			method: 'sendMessage',
			payload: {
				chat_id: group.id,
				message_thread_id: topic,
				reply_parameters: { message_id: input.message_id, allow_sending_without_reply: true },
				link_preview_options: { is_disabled: true },
				text: 'Shadow',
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

it('keeps privileged group actions from ordinary members and Telegram-only admins without interrupting the private menu', async () => {
	const t = await setup();
	t.members.set(alice.id, 'administrator');
	await t.message('/start', { user: alice });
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
		await t.message(`${cmd} example-private-content`, { user: alice });
		expect(t.calls.map((c) => c.method)).toEqual(['sendMessage']);
		expect(t.calls[0].payload.text).toContain('https://t.me/shadow_test_bot');
		expect(t.calls[0].payload.text).not.toContain('example-private-content');
	}
	for (const data of ['ps:h', 'ps:q:-100800', 'ps:pub:3', 'admin:roles', 'm:l', 'asfx:-100800:42:t', 'cg:stats', 'bm:root']) {
		t.clear();
		await t.tap(data, ownGroupMenu, alice);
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

it('lets Shadow founders and developers set independent group switches and owns the group settings panel', async () => {
	const t = await setup();
	const state = async () => (await import('../src/telegram/db/groupVisibility.js')).getGroupVisibility(db);
	const latest = (chat, original) => t.stored(chat.id, original.message_id);
	await t.message('/start', { chat: founderDm, user: founder });
	const founderMenu = t.sends().at(-1);
	await t.tap('m:ad', founderMenu, founder);
	expect(buttons(latest(founderDm, founderMenu))).toContain('admin:groups');
	await t.tap('admin:groups', latest(founderDm, founderMenu), founder);
	expect(buttons(latest(founderDm, founderMenu))).toEqual([
		'admin:groups:set:chess:0',
		'admin:groups:set:echo:0',
		'admin:groups:set:help:0',
		'm:ad',
		'm:h',
	]);
	expect(await state()).toEqual({ chess: true, echo: true, help: true });
	const original = latest(founderDm, founderMenu);
	await t.tap('admin:groups:set:echo:0', original, founder);
	await t.tap('admin:groups:set:echo:0', original, founder);
	expect(await state()).toEqual({ chess: true, echo: false, help: true });
	expect(buttons(latest(founderDm, founderMenu))).toContain('admin:groups:set:echo:1');
	await t.tap('admin:groups:set:schedule:1', original, founder);
	expect(await db.prepare("SELECT COUNT(*) AS n FROM bot_settings WHERE key LIKE 'group_visible_%'").first('n')).toBe(1);

	await t.message('/start', { chat: bobDm, user: bob });
	const bobMenu = t.sends().at(-1);
	await t.tap('admin:groups:set:echo:1', bobMenu, bob);
	expect(await state()).toEqual({ chess: true, echo: false, help: true });
	await db.prepare('UPDATE users SET role = 2 WHERE id = ?').bind(bob.id).run();
	await t.tap('m:ad', bobMenu, bob);
	expect(buttons(latest(bobDm, bobMenu))).not.toContain('admin:groups');
	await t.tap('admin:groups:set:echo:1', bobMenu, bob);
	expect(await state()).toEqual({ chess: true, echo: false, help: true });
	await db.prepare('UPDATE users SET role = 3 WHERE id = ?').bind(bob.id).run();
	await t.tap('admin:groups', bobMenu, bob);
	await t.tap('admin:groups:set:chess:0', latest(bobDm, bobMenu), bob);
	expect(await state()).toEqual({ chess: false, echo: false, help: true });

	await t.message('/start', { user: founder });
	const groupMenu = t.sends().at(-1);
	t.clear();
	await t.tap('admin:groups:set:echo:1', groupMenu, founder);
	expect(t.calls.map((c) => c.method)).toEqual(['answerCallbackQuery']);
	expect(await state()).toEqual({ chess: false, echo: false, help: true });
	await t.tap('m:ad', groupMenu, founder);
	await t.tap('admin:groups', latest(group, groupMenu), founder);
	const panel = latest(group, groupMenu);
	expect(buttons(panel)).toContain('admin:groups:set:echo:1');
	t.clear();
	await t.tap('admin:groups:set:echo:1', panel, bob);
	expect(t.calls.map((c) => c.method)).toEqual(['answerCallbackQuery']);
	expect(await state()).toEqual({ chess: false, echo: false, help: true });
	await t.tap('admin:groups:set:echo:1', panel, founder);
	expect(await state()).toEqual({ chess: false, echo: true, help: true });
	await t.tap('m:ad', latest(group, groupMenu), founder);
	await t.tap('admin:webimage', latest(group, groupMenu), founder);
	await t.tap('admin:webimage:set:inline', latest(group, groupMenu), founder);
	expect(await db.prepare("SELECT value FROM bot_settings WHERE key = 'web_image_publish_mode'").first('value')).toBe('inline');
});

it('hides disabled echo and chess in both group types and stops stale buttons, aliases, and pending echo replies', async () => {
	const t = await setup();
	const { setGroupVisibility } = await import('../src/telegram/db/groupVisibility.js');
	await t.message('/start');
	const oldMenu = t.sends().at(-1);
	await t.message('/echo');
	const prompt = t.sends().at(-1);
	await t.message('/chess');
	const chessMenu = t.sends().at(-1);
	await t.tap('cg:l:0', chessMenu);
	const board = t.stored(group.id, chessMenu.message_id);
	const expiry = () =>
		db
			.prepare('SELECT expires_at FROM ui_idle_keyboards WHERE chat_id = ? AND message_id = ?')
			.bind(group.id, board.message_id)
			.first('expires_at');
	const originalExpiry = await expiry();
	await setGroupVisibility(db, 'chess', false);
	await setGroupVisibility(db, 'echo', false);
	t.time.mockReturnValue(now + 60_000);
	t.clear();
	await t.tap('cg:h', oldMenu);
	await t.tap('cg:m:12-28', board);
	await t.tap('g:echo', oldMenu);
	expect(t.calls.map((c) => c.method)).toEqual(Array(3).fill('answerCallbackQuery'));
	expect(await expiry()).toBe(originalExpiry);
	expect(await db.prepare('SELECT moves FROM chess_games').first('moves')).toBe('[]');
	t.clear();
	for (const command of ['/chess', '/sh', '/echo', '/echo@shadow_test_bot public text']) await t.message(command);
	await t.message('do not repeat this', { reply_to_message: prompt });
	expect(t.calls).toEqual([]);
	for (const chat of [group, basicGroup, otherGroup]) {
		await t.message('Shadow', { chat });
		expect(buttons(t.sends().at(-1))).toEqual(['g:help']);
		await t.message('/help', { chat });
		expect(t.sends().at(-1).text).not.toMatch(/\/(echo|chess)/);
	}
	await t.message('/chess', { chat: dm });
	expect(buttons(t.sends().at(-1))).toContain('cg:stats');
	await t.message('ش original private echo', { chat: dm });
	expect(t.sends().at(-1).text).toBe('original private echo');

	await setGroupVisibility(db, 'chess', true);
	await setGroupVisibility(db, 'echo', true);
	await t.message('/start');
	expect(buttons(t.sends().at(-1))).toEqual(['cg:h', 'g:echo', 'g:help']);
	await t.message('/echo public again');
	expect(t.sends().at(-1).text).toBe('public again');
	await t.tap('cg:m:12-28', board);
	expect(await db.prepare('SELECT moves FROM chess_games').first('moves')).toBe('["e4"]');
});

it('keeps a private-chat link when all group features are off and does not broadcast old messages or confidential input', async () => {
	const t = await setup();
	const { setGroupVisibility } = await import('../src/telegram/db/groupVisibility.js');
	await t.message('/help');
	const oldHelp = t.sends().at(-1);
	await setGroupVisibility(db, 'echo', false);
	await setGroupVisibility(db, 'chess', false);
	await setGroupVisibility(db, 'help', false);
	t.clear();
	await t.message('/help');
	await t.tap('g:help', oldHelp);
	expect(t.calls.map((c) => c.method)).toEqual(['answerCallbackQuery']);
	expect(t.stored(group.id, oldHelp.message_id).text).toBe(oldHelp.text);
	await t.tap('g:home', oldHelp);
	const empty = t.stored(group.id, oldHelp.message_id);
	expect(buttons(empty)).toEqual([]);
	expect(empty.text).toContain('https://t.me/shadow_test_bot');
	await t.message('شدو');
	expect(t.sends().at(-1).reply_markup).toBeUndefined();
	expect(t.sends().at(-1).text).toContain('https://t.me/shadow_test_bot');
	await t.message('/post not-for-the-group');
	expect(t.sends().at(-1).text).toContain('https://t.me/shadow_test_bot');
	expect(t.sends().at(-1).text).not.toContain('not-for-the-group');
	expect(t.calls.some((c) => c.method === 'deleteMessage')).toBe(false);
});

it('does not treat a failed visibility read as default-on or change private chess', async () => {
	const t = await setup();
	await t.message('/start');
	const menu = t.sends().at(-1);
	await t.message('/echo');
	const prompt = t.sends().at(-1);
	await db.exec('DROP TABLE bot_settings');
	t.clear();
	await t.message('/echo do not echo on error');
	await t.message('/chess');
	await t.message('do not repeat a pending reply on error', { reply_to_message: prompt });
	await t.message('Shadow');
	await t.tap('g:echo', menu);
	expect(t.calls.map((c) => c.method)).toEqual(['answerCallbackQuery']);
	await t.message('/chess', { chat: dm });
	expect(buttons(t.sends().at(-1))).toContain('cg:stats');
});

it('registers and configures a channel using owner-bound group prompts without crossing into a private pending input', async () => {
	const t = await setup();
	const { setPendingInput, getPendingInput } = await import('../src/telegram/db/pendingInput.js');
	const fromChannel = { type: 'channel', date: now / 1000, chat: channel, message_id: 30 };
	const act = { user: founder };
	await t.message('/start', act);
	const menu = t.sends().at(-1);
	const tap = (data) => t.tap(data, t.stored(group.id, menu.message_id), founder);
	const state = () => db.prepare('SELECT registered_by, official_suffix FROM channels WHERE channel_id = ?').bind(channel.id).first();
	expect(buttons(menu)).toContain('m:a');
	await tap('m:a');
	const registration = t.sends().at(-1);
	expect(registration.reply_markup).toEqual({ force_reply: true, selective: true });
	expect(registration.message_thread_id).toBe(topic);
	t.members.set(founder.id, 'creator');
	t.members.set(bob.id, 'creator');
	await t.message('unqualified forward', { ...act, forward_origin: fromChannel });
	await t.message('wrong user', { user: bob, reply_to_message: registration, forward_origin: fromChannel });
	await t.message('wrong topic', { ...act, thread: topic + 1, reply_to_message: registration, forward_origin: fromChannel });
	expect(await state()).toBeNull();
	await t.message('right user, group and topic', { ...act, reply_to_message: registration, forward_origin: fromChannel });
	expect(await state()).toEqual({ registered_by: founder.id, official_suffix: null });
	await setPendingInput(db, founder.id, { channelId: channel.id, type: 'skip', promptChatId: founderDm.id, expiresAt: now / 1000 + 180 });
	await tap('m:h');
	await tap('m:l');
	await tap(`m:c:${channel.id}`);
	await tap(`m:cs:${channel.id}`);
	await tap(`m:cs:set:${channel.id}`);
	const suffix = t.sends().at(-1);
	t.clear();
	await t.message('stray suffix', act);
	await t.message('wrong user suffix', { user: alice, reply_to_message: suffix });
	await t.message('wrong topic suffix', { ...act, thread: topic + 1, reply_to_message: suffix });
	expect(t.calls).toEqual([]);
	await t.message('Shadow', { ...act, reply_to_message: suffix });
	expect(await state()).toEqual({ registered_by: founder.id, official_suffix: 'Shadow' });
	await t.message('not reusable', { ...act, reply_to_message: suffix });
	expect((await state()).official_suffix).toBe('Shadow');
	expect((await getPendingInput(db, founder.id, now / 1000)).type).toBe('skip');
	await t.message('شدو', { ...act, chat: founderDm });
	expect(t.sends().at(-1).text).toContain('مارکر رد ذخیره شد');
	expect(await getPendingInput(db, founder.id, now / 1000)).toBeNull();
	await tap('m:h');
	await tap('m:a');
	const typedPrompt = t.sends().at(-1);
	const typedChannel = { ...channel, id: -1008912500821, title: 'Channel by ID' };
	t.chats.set(typedChannel.id, typedChannel);
	await t.message(String(typedChannel.id), { ...act, reply_to_message: typedPrompt });
	expect(await db.prepare('SELECT title FROM channels WHERE channel_id = ?').bind(typedChannel.id).first('title')).toBe(typedChannel.title);
});

it('schedules, reschedules, edits, previews and publishes a draft from an owned group menu', async () => {
	const t = await setup();
	const { registerChannel } = await import('../src/telegram/db/channels.js');
	const { getPost, getSourceRule } = await import('../src/telegram/db/postQueue.js');
	const source = { id: -100850, type: 'channel', title: 'Source', username: 'source_test' };
	const act = { user: founder };
	await t.message('/start', act);
	await registerChannel(db, founder.id, channel, { isOwner: true });
	await t.message('/schedule', act);
	const hub = t.sends().at(-1);
	const tap = (data, menu = hub) => t.tap(data, t.stored(group.id, menu.message_id), founder);
	expect(hub.text).toContain(channel.title);
	await tap(`ps:c:${channel.id}`);
	await tap(`ps:src:${channel.id}`);
	const sourcePrompt = t.sends().at(-1);
	t.members.set(shadow.id, 'administrator');
	await t.message('a source post', {
		...act,
		reply_to_message: sourcePrompt,
		forward_origin: { type: 'channel', date: now / 1000, chat: source, message_id: 50 },
	});
	expect((await getSourceRule(db, source.id)).notifyChatId).toBe(founder.id);
	await tap(`ps:man:${channel.id}`, t.sends().at(-1));
	const manual = t.sends().at(-1);
	const count = () => db.prepare('SELECT COUNT(*) as n FROM post_queue').first('n');
	await t.message('unowned draft', { user: alice, reply_to_message: manual });
	await t.message('wrong topic draft', { ...act, thread: topic + 1, reply_to_message: manual });
	expect(await count()).toBe(0);
	await t.message('draft text in the group', { ...act, reply_to_message: manual });
	const detail = t.sends().at(-1);
	const id = await db.prepare('SELECT id FROM post_queue').first('id');
	expect(detail.chat.id).toBe(group.id);
	expect(detail.message_thread_id).toBe(topic);
	expect(detail.text).toContain('draft text in the group');
	await tap(`ps:dp:p${id}`, detail);
	await tap(`ps:dc:p${id}`, detail);
	const delay = t.sends().at(-1);
	await t.message('wrong value in ordinary chat', act);
	await t.message('90', { ...act, reply_to_message: delay });
	const rescheduled = t.sends().at(-1);
	expect((await getPost(db, id)).publishAt).toBe(now / 1000 + 90 * 60);
	await tap(`ps:txt:${id}`, rescheduled);
	const edit = t.sends().at(-1);
	await t.message('not edited by another member', { user: alice, reply_to_message: edit });
	expect((await getPost(db, id)).items[0].text).toBe('draft text in the group');
	await t.message('updated draft text', { ...act, reply_to_message: edit });
	const updated = t.sends().at(-1);
	expect((await getPost(db, id)).items[0].text).toBe('updated draft text');
	expect(updated.text).toContain('updated draft text');
	await t.tap(`ps:pub:${id}`, updated, bob);
	expect((await getPost(db, id)).status).toBe('scheduled');
	t.clear();
	await tap(`ps:pub:${id}`, updated);
	expect((await getPost(db, id)).status).toBe('published');
	const publication = t.calls.find(({ method, payload }) => method === 'sendMessage' && payload.chat_id === channel.id);
	expect(publication.payload.text).toBe('updated draft text');
	expect(publication.payload.message_thread_id).toBeUndefined();
});

it('keeps group album follow-ups with the owner, group and topic after an accepted first reply', async () => {
	const t = await setup();
	const { registerChannel } = await import('../src/telegram/db/channels.js');
	const act = { user: founder };
	await t.message('/start', act);
	await registerChannel(db, founder.id, channel, { isOwner: true });
	await t.message('/schedule', act);
	const hub = t.sends().at(-1);
	await t.tap(`ps:c:${channel.id}`, hub, founder);
	await t.tap(`ps:man:${channel.id}`, t.stored(group.id, hub.message_id), founder);
	const prompt = t.sends().at(-1);
	const album = (id) => ({ photo: [{ file_id: id, file_unique_id: id, width: 100, height: 100 }], media_group_id: 'group-scope-123' });
	await t.message('', { ...act, ...album('first'), reply_to_message: prompt });
	await t.message('', { ...act, ...album('second') });
	await t.message('', { ...act, ...album('third'), reply_to_message: prompt });
	await t.message('', { ...act, ...album('bad-thread'), thread: topic + 1 });
	await t.message('', { ...act, ...album('bad-group'), chat: otherGroup });
	await t.message('', { user: bob, ...album('another-user') });
	const { results } = await db.prepare('SELECT file_id FROM post_queue_items ORDER BY source_message_id').all();
	expect(results.map((row) => row.file_id)).toEqual(['first', 'second', 'third']);
	expect(await db.prepare('SELECT created_by FROM post_queue').first('created_by')).toBe(founder.id);
	expect(await db.prepare('SELECT COUNT(*) as n FROM post_capture_sessions').first('n')).toBe(0);
});

it('opens group personal stats and edits bot button settings only through authorized owner replies', async () => {
	const t = await setup();
	const { getButtonLayout } = await import('../src/telegram/db/buttonLayouts.js');
	const act = { user: founder };
	await t.message('/start', act);
	const menu = t.sends().at(-1);
	await t.tap('m:st', menu, founder);
	expect(t.stored(group.id, menu.message_id).text).toContain('کانال‌های شما');
	await t.message('/chess', act);
	const chess = t.sends().at(-1);
	expect(buttons(chess)).toContain('cg:stats');
	await t.tap('cg:stats', chess, founder);
	expect(t.stored(group.id, chess.message_id).text).toContain('آمار شطرنج');
	await t.message('/buttons', act);
	const editor = t.sends().at(-1);
	const tap = (data) => t.tap(data, t.stored(group.id, editor.message_id), founder);
	await tap('bm:g');
	await tap('bm:s:g:home');
	await tap('bm:b:g:home:chess');
	await tap('bm:n:g:home:0:chess');
	const prompt = t.sends().at(-1);
	await t.message('/start', { user: bob });
	await db.prepare('UPDATE users SET role = 3 WHERE id = ?').bind(bob.id).run();
	await t.message('wrong author', { user: bob, reply_to_message: prompt });
	await t.message('wrong topic', { ...act, thread: topic + 1, reply_to_message: prompt });
	expect((await getButtonLayout(db, 'g', 'home')).layout.revision).toBe(0);
	await t.message('new button label', { ...act, reply_to_message: prompt });
	expect((await getButtonLayout(db, 'g', 'home')).layout.builtIn.chess.label).toBe('new button label');
	expect(t.stored(group.id, editor.message_id).text).toContain('تغییر ذخیره شد');
	await tap('bm:b:g:home:chess');
	await tap('bm:c:g:home:1:chess');
	const palette = t.stored(group.id, editor.message_id);
	await t.tap('bm:y:g:home:1:chess:danger', palette, bob);
	expect((await getButtonLayout(db, 'g', 'home')).layout.revision).toBe(1);
	await tap('bm:y:g:home:1:chess:danger');
	expect((await getButtonLayout(db, 'g', 'home')).layout.builtIn.chess).toMatchObject({ label: 'new button label', style: 'danger' });
	expect((await getButtonLayout(db, 'p', 'home')).layout.revision).toBe(0);
});

it('rechecks a manager role on group replies and expires old group prompts without touching private sessions', async () => {
	const t = await setup();
	await t.message('/start', { user: bob });
	await db.prepare('UPDATE users SET role = 3 WHERE id = ?').bind(bob.id).run();
	await t.message('/start', { user: bob });
	const menu = t.sends().at(-1);
	await t.tap('m:a', menu, bob);
	const old = t.sends().at(-1);
	const newChannel = { ...channel, id: -1008912500821 };
	const forwarded = { type: 'channel', date: now / 1000, chat: newChannel, message_id: 52 };
	t.members.set(bob.id, 'creator');
	await db.prepare('UPDATE users SET role = 0 WHERE id = ?').bind(bob.id).run();
	await t.message('role removed', { user: bob, reply_to_message: old, forward_origin: forwarded });
	expect(await db.prepare('SELECT COUNT(*) AS n FROM channels').first('n')).toBe(0);
	await db.prepare('UPDATE users SET role = 3 WHERE id = ?').bind(bob.id).run();
	t.time.mockReturnValue(now + 300000);
	await t.message('prompt expired', { user: bob, reply_to_message: old, forward_origin: forwarded });
	expect(await db.prepare('SELECT COUNT(*) AS n FROM channels').first('n')).toBe(0);
	await t.cron();
	expect(await db.prepare('SELECT COUNT(*) AS n FROM ui_group_inputs').first('n')).toBe(0);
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

it('renders group-specific colors for ordinary members while keeping feature switches and group ownership', async () => {
	const t = await setup();
	const { editButtonLayout } = await import('../src/telegram/db/buttonLayouts.js');
	const { setGroupVisibility } = await import('../src/telegram/db/groupVisibility.js');
	await editButtonLayout(db, 'p', 'home', 0, { type: 'style', id: 'chess', style: 'danger' });
	await editButtonLayout(db, 'g', 'home', 0, { type: 'style', id: 'chess', style: 'primary' });
	await editButtonLayout(db, 'g', 'home', 1, { type: 'visibility', id: 'echo', hidden: true });
	await editButtonLayout(db, 'g', 'home', 2, { type: 'add', destination: 'help', label: 'Group help shortcut' });
	await editButtonLayout(db, 'g', 'home', 3, { type: 'style', id: 'a3', style: 'danger' });
	await editButtonLayout(db, 'g', 'home', 4, { type: 'add', destination: 'admin', label: 'Private admin shortcut' });
	await t.message('Shadow');
	const menu = t.sends().at(-1);
	const button = (menu, callback_data) => menu.reply_markup.inline_keyboard.flat().find((b) => b.callback_data === callback_data);
	expect(button(menu, 'cg:h').style).toBe('primary');
	expect(button(menu, 'g:help').style).toBe('primary');
	expect(button(menu, 'g:echo')).toBeUndefined();
	expect(button(menu, 'm:hp')).toEqual({ text: 'Group help shortcut', callback_data: 'm:hp', style: 'danger' });
	expect(button(menu, 'm:ad')).toBeUndefined();
	t.clear();
	await t.tap('m:hp', menu, bob);
	expect(t.calls.map((c) => c.method)).toEqual(['answerCallbackQuery']);
	await t.tap('m:hp', menu, alice);
	expect(t.calls.at(-1).method).toBe('editMessageText');
	await t.message('Shadow', { chat: dm });
	expect(button(t.sends().at(-1), 'cg:h').style).toBe('danger');
	await setGroupVisibility(db, 'help', false);
	await t.message('/start', { chat: basicGroup });
	const disabled = t.sends().at(-1);
	expect(button(disabled, 'm:hp')).toBeUndefined();
	expect(button(disabled, 'g:help')).toBeUndefined();
	expect(button(disabled, 'cg:h').style).toBe('primary');
});

it('keeps the group preview and Exit owner-bound and cancels the pending label for that editor in its topic', async () => {
	const t = await setup();
	const { getButtonLayout } = await import('../src/telegram/db/buttonLayouts.js');
	const act = { user: founder };
	await t.message('/start', { user: bob });
	await db.prepare('UPDATE users SET role = 3 WHERE id = ?').bind(bob.id).run();
	await t.message('/buttons', act);
	const editor = t.sends().at(-1);
	const current = () => t.stored(group.id, editor.message_id);
	const tap = (action) => t.tap(action, current(), founder);
	await tap('bm:g');
	await t.tap('bm:v:g:channels', current(), bob);
	expect(buttons(current())).toContain('bm:s:g:home');
	await tap('bm:v:g:channels');
	await tap('bm:v:g:channel');
	await tap('bm:v:g:suffix');
	const count = t.sends().length;
	await tap('bm:i');
	expect(t.sends()).toHaveLength(count);
	await tap('bm:s:g:suffix');
	await tap('bm:b:g:suffix:set');
	await tap('bm:n:g:suffix:0:set');
	const prompt = t.sends().at(-1);
	expect(prompt.message_thread_id).toBe(topic);
	await t.tap('bm:e', { ...current(), message_thread_id: topic + 1 }, founder);
	await t.tap('bm:e', current(), bob);
	expect(buttons(current())).toContain('bm:e');
	await tap('bm:e');
	expect(buttons(current())).toContain('m:l');
	expect(buttons(current()).some((data) => data.startsWith('bm:'))).toBe(false);
	await t.message('نباید ذخیره شود', { ...act, reply_to_message: prompt });
	expect((await getButtonLayout(db, 'g', 'suffix')).layout.revision).toBe(0);
});

async function openDuelInvite(t, opts) {
	await t.message('/chess', opts);
	const menu = t.sends().at(-1);
	await t.tap('cg:duel', menu, opts?.user ?? alice);
	return { menu, invite: t.sends().at(-1) };
}

const duelAction = (m, action) => buttons(m).find((data) => data?.replace(/^cg:d:\d+:/, '') === action);
const duelRow = (m) =>
	db.prepare('SELECT * FROM chess_group_duels WHERE chat_id = ? AND message_id = ?').bind(m.chat.id, m.message_id).first();

it('runs a two-player game on one group message with separate seats, turns, and PGN', async () => {
	const t = await setup();
	const opponent = { ...bob, first_name: '<Bob>&' };
	const { menu, invite } = await openDuelInvite(t);
	const current = () => t.stored(invite.chat.id, invite.message_id);
	expect(buttons(menu)).toEqual(expect.arrayContaining(['cg:l:0', 'cg:l:1', 'cg:l:4', 'cg:duel']));
	expect(invite.message_id).not.toBe(menu.message_id);
	expect(invite.message_thread_id).toBe(topic);
	expect(invite.reply_parameters.message_id).toBe(menu.message_id);
	expect(invite.text).toContain('منتظر بازیکن سیاه');
	expect(buttons(invite)).toEqual(['cg:d:0:j', 'cg:d:0:c']);
	const tap = (action, user = alice, m = current()) => t.tap(duelAction(m, action), m, user);
	t.clear();
	await tap('j');
	await tap('c', opponent);
	await t.tap('cg:l:1', menu, opponent);
	expect(t.calls.map((c) => c.method)).toEqual(Array(3).fill('answerCallbackQuery'));
	expect((await duelRow(invite)).status).toBe('waiting');

	await tap('j', opponent);
	expect(current().text).toContain('Alice');
	expect(current().text).toContain('&lt;Bob&gt;&amp;');
	expect(current().text).toContain('نوبت <b>Alice</b>');
	const start = current();
	expect(buttons(start)).not.toContain('cg:u');
	expect(buttons(start).every((data) => new TextEncoder().encode(data).length <= 64)).toBe(true);
	t.clear();
	await tap('s:12', founder);
	await tap('s:12', opponent);
	expect(t.calls.map((c) => c.method)).toEqual(Array(2).fill('answerCallbackQuery'));
	await tap('s:12');
	const firstSelection = current();
	await tap('m:12-28', opponent);
	expect(current().text).not.toContain('1. e4');
	await tap('m:12-28');
	expect(current().text).toContain('نوبت <b>&lt;Bob&gt;&amp;</b>');
	await tap('m:12-28', alice, firstSelection);
	await tap('s:52', alice);
	await tap('s:52', opponent);
	await tap('m:52-36', opponent);
	expect(current().text).toContain('نوبت <b>Alice</b>');
	expect(JSON.parse((await duelRow(invite)).game_json).moves).toEqual(['e4', 'e5']);
	await tap('r', opponent); // Black resigns even though it is White's turn.
	expect(current().text).toContain('برنده: Alice (سفید)');
	expect(buttons(current())).toEqual([expect.stringMatching(/^cg:d:\d+:p$/)]);
	await tap('p', opponent);
	const pgn = t.sends().at(-1);
	expect(pgn.message_thread_id).toBe(topic);
	expect(pgn.reply_parameters.message_id).toBe(invite.message_id);
	expect(pgn.text).toContain('[White "Alice"]');
	expect(pgn.text).toContain('[Black "&lt;Bob&gt;&amp;"]');
	expect(pgn.text).toContain('1. e4 e5 1-0');
	expect(pgn.reply_markup).toBeUndefined();
	expect(await db.prepare('SELECT COUNT(*) AS n FROM chess_games').first('n')).toBe(0);
});

it('keeps shared callbacks on the exact board, with group visibility and solo ownership unchanged', async () => {
	const t = await setup();
	const { setGroupVisibility } = await import('../src/telegram/db/groupVisibility.js');
	const { menu, invite } = await openDuelInvite(t);
	const join = duelAction(invite, 'j');
	t.clear();
	await t.tap(join, { ...invite, ...topicFields(topic + 1) }, bob);
	await t.tap(join, { ...invite, chat: otherGroup }, bob);
	await t.tap(join, { ...invite, message_id: menu.message_id }, bob);
	await t.tap(join, { ...invite, reply_markup: undefined }, bob);
	await t.tap(join, { ...invite, from: { ...shadow, id: shadow.id + 10 } }, bob);
	await t.tap(join, invite, { ...bob, is_bot: true });
	expect(t.calls.map((c) => c.method)).toEqual(Array(5).fill('answerCallbackQuery'));
	expect((await duelRow(invite)).status).toBe('waiting');
	await setGroupVisibility(db, 'chess', false);
	await t.tap(join, invite, bob);
	expect((await duelRow(invite)).status).toBe('waiting');
	await setGroupVisibility(db, 'chess', true);
	await t.tap(join, invite, bob);
	const board = t.stored(group.id, invite.message_id);
	await setGroupVisibility(db, 'chess', false);
	await t.tap(duelAction(board, 's:12'), board, alice);
	expect((await duelRow(invite)).revision).toBe(1);
	await setGroupVisibility(db, 'chess', true);
	t.clear();
	await t.tap('cg:l:1', menu, bob);
	await t.tap('g:home', board, alice);
	await t.tap('cg:s:12', board, bob);
	expect(t.calls.map((c) => c.method)).toEqual(Array(3).fill('answerCallbackQuery'));
	await t.tap('cg:l:1', menu, alice);
	expect((await duelRow(invite)).status).toBe('active');
	expect(await db.prepare('SELECT mode FROM chess_games').first('mode')).toBe('engine');
	await t.message('/chess', { chat: dm });
	expect(buttons(t.sends().at(-1))).not.toContain('cg:duel');
});

it('has one waiting invitation and one active game per player and topic, even for overlapping requests', async () => {
	const t = await setup();
	await db.prepare('DROP TABLE chess_group_duels').run(); // Verify a deployed database without the new table.
	await t.message('/chess');
	const menu = t.sends().at(-1);
	await Promise.all([t.tap('cg:duel', menu), t.tap('cg:duel', menu)]);
	expect(t.sends()).toHaveLength(2);
	const invite = t.sends().at(-1);
	const other = (await openDuelInvite(t, { user: founder })).invite;
	await Promise.all([t.tap(duelAction(invite, 'j'), invite, bob), t.tap(duelAction(other, 'j'), other, bob)]);
	const rows = (await db.prepare('SELECT * FROM chess_group_duels ORDER BY id').all()).results;
	expect(rows.filter((r) => r.status === 'active').map((r) => r.black_id)).toEqual([bob.id]);
	const waiting = rows.find((r) => r.status === 'waiting');
	const waitingMsg = t.stored(group.id, waiting.message_id);
	await t.tap(duelAction(waitingMsg, 'c'), waitingMsg, waiting.white_id === alice.id ? alice : founder);
	expect(await duelRow(waitingMsg)).toBeNull();
	expect(t.stored(group.id, waiting.message_id).text).toContain('لغو شد');
	const newTopic = (await openDuelInvite(t, { thread: topic + 1 })).invite;
	await t.tap(duelAction(newTopic, 'j'), newTopic, bob);
	expect((await duelRow(newTopic)).black_id).toBe(bob.id);
});

it('expires unused challenges and lets either player revive the same active board after idle cleanup', async () => {
	const t = await setup();
	const { invite } = await openDuelInvite(t);
	t.time.mockReturnValue(now + 300_000);
	await t.tap(duelAction(invite, 'j'), invite, bob);
	expect((await duelRow(invite)).status).toBe('waiting');
	await t.cron();
	expect(await duelRow(invite)).toBeNull();
	expect(buttons(t.stored(group.id, invite.message_id))).toEqual([]);
	const live = (await openDuelInvite(t, { chat: basicGroup })).invite;
	await t.tap(duelAction(live, 'j'), live, bob);
	t.time.mockReturnValue(now + 600_000);
	await t.cron();
	expect(buttons(t.stored(basicGroup.id, live.message_id))).toEqual([]);
	await t.message('/chess', { chat: basicGroup, user: founder });
	expect(buttons(t.sends().at(-1))).not.toContain('cg:duel:resume');
	for (const user of [bob, alice]) {
		await t.message('/chess', { chat: basicGroup, user });
		const ownMenu = t.sends().at(-1);
		expect(buttons(ownMenu)).toContain('cg:duel:resume');
		t.clear();
		await t.tap('cg:duel:resume', ownMenu, user);
		expect(t.calls.filter((c) => c.method === 'editMessageText').map((c) => c.payload.message_id)).toEqual([live.message_id]);
		expect(t.calls.some((c) => c.method === 'sendMessage')).toBe(false);
	}
	const board = t.stored(basicGroup.id, live.message_id);
	await t.tap(duelAction(board, 's:12'), board);
	expect((await duelRow(live)).selected).toBe(12);
});

it('gates promotion by turn and revision, applying only one move on a double-click', async () => {
	const t = await setup();
	const { newGame } = await import('../src/core/chess/game.js');
	const { invite } = await openDuelInvite(t);
	await db
		.prepare('UPDATE chess_group_duels SET game_json = ? WHERE message_id = ?')
		.bind(JSON.stringify(newGame('7k/P7/8/8/8/8/8/7K w - - 0 1')), invite.message_id)
		.run();
	const board = () => t.stored(group.id, invite.message_id);
	await t.tap(duelAction(invite, 'j'), invite, bob);
	await t.tap(duelAction(board(), 's:48'), board());
	await t.tap(duelAction(board(), 'm:48-56'), board());
	const promotion = board();
	expect(promotion.text).toContain('ترفیع');
	const queen = duelAction(promotion, 'pr:48-56-5');
	await t.tap(queen, promotion, bob);
	expect(JSON.parse((await duelRow(invite)).game_json).moves).toEqual([]);
	await Promise.all([t.tap(queen, promotion), t.tap(queen, promotion)]);
	expect(JSON.parse((await duelRow(invite)).game_json).moves).toEqual(['a8=Q+']);
	expect(board().text).toContain('نوبت <b>Bob</b>');
});

it('ends the shared game on checkmate and frees both players to start again', async () => {
	const t = await setup();
	const { invite } = await openDuelInvite(t);
	const board = () => t.stored(group.id, invite.message_id);
	const tap = (action, user) => t.tap(duelAction(board(), action), board(), user);
	await tap('j', bob);
	for (const [from, to, user] of [
		[13, 21, alice], // f3
		[52, 36, bob], // ...e5
		[14, 30, alice], // g4
		[59, 31, bob], // ...Qh4#
	]) {
		await tap(`s:${from}`, user);
		await tap(`m:${from}-${to}`, user);
	}
	const row = await duelRow(invite);
	expect(row.status).toBe('finished');
	expect(JSON.parse(row.game_json)).toMatchObject({ result: '0-1', reason: 'checkmate', moves: ['f3', 'e5', 'g4', 'Qh4#'] });
	expect(board().text).toContain('برنده: Bob (سیاه)');
	const next = (await openDuelInvite(t, { user: bob })).invite;
	await t.tap(duelAction(next, 'j'), next, alice);
	expect((await duelRow(next)).status).toBe('active');
});

it('retries a rate-limited screen edit instead of dropping the new screen', async () => {
	const t = await setup();
	await t.message('/start@shadow_test_bot');
	const menu = t.sends().at(-1);
	t.clear();
	t.rateLimitNextEdit(0);
	await t.tap('g:help', menu);
	expect(t.calls.map((c) => c.method)).toEqual(['answerCallbackQuery', 'editMessageText', 'editMessageText']);
	expect(t.stored(group.id, menu.message_id).text).toContain('راهنمای Shadow');
	expect(t.calls.some((c) => c.method === 'sendMessage')).toBe(false);
});

it('keeps the current screen when Telegram asks for a wait longer than one update can hold', async () => {
	const t = await setup();
	await t.message('/start@shadow_test_bot');
	const menu = t.sends().at(-1);
	t.clear();
	t.rateLimitNextEdit(20);
	await t.tap('g:help', menu);
	expect(t.calls.map((c) => c.method)).toEqual(['answerCallbackQuery', 'editMessageText']);
	expect(t.calls.some((c) => c.method === 'sendMessage')).toBe(false);
	expect(t.stored(group.id, menu.message_id).text).toContain('Shadow در گروه');
});

it('delivers the fallback screen when Telegram rate-limits the send itself', async () => {
	const t = await setup();
	await t.message('/start@shadow_test_bot');
	const menu = t.sends().at(-1);
	t.clear();
	t.failNextEdit();
	t.rateLimitNextSend(0);
	await t.tap('g:help', menu);
	expect(t.calls.map((c) => c.method)).toEqual(['answerCallbackQuery', 'editMessageText', 'sendMessage', 'sendMessage']);
	const screen = t.sends().at(-1);
	expect(screen.message_id).not.toBe(menu.message_id);
	expect(screen.text).toContain('راهنمای Shadow');
});

it('asks a rate-limited chess player for another tap instead of pointing them at /chess', async () => {
	const t = await setup();
	const { invite } = await openDuelInvite(t);
	await t.tap(duelAction(invite, 'j'), invite, bob);
	const board = () => t.stored(group.id, invite.message_id);
	const before = board().text;
	t.clear();
	t.rateLimitNextEdit(20);
	await t.tap(duelAction(board(), 's:12'), board(), alice);
	expect(t.calls.map((c) => c.method)).toEqual(['editMessageText', 'answerCallbackQuery']);
	expect(t.calls.at(-1).payload.text).toContain('محدودیت نرخ');
	expect(t.calls.at(-1).payload.text).not.toContain('/chess');
	expect(board().text).toBe(before);
	// The selection is already saved, so the next tap continues from the same board.
	expect((await duelRow(invite)).selected).toBe(12);
});

const setAllianceGroup = async (chat) => {
	const active = chat ? { channel, group: chat, revision: crypto.randomUUID() } : null;
	expect(await replaceAlliance(db, await readAlliance(db), { active, draft: null })).toBe(true);
	return active;
};

it('opens alliance mode only in the active group, in the initiating topic, without changing ordinary startup', async () => {
	const t = await setup();
	await t.message('شدو');
	expect(t.sends().at(-1).text).toContain('Shadow در گروه');
	const active = await setAllianceGroup(group);
	for (const [i, text] of ['/start', '/start@shadow_test_bot', '  ShAdOw  ', 'شدو'].entries()) {
		const thread = topic + i;
		const call = await t.message(text, { thread });
		const menu = t.sends().at(-1);
		expect(menu.message_thread_id).toBe(thread);
		expect(menu.reply_parameters.message_id).toBe(call.message_id);
		expect(menu.text).toContain('حالت اتحادیه');
		expect(menu.text).not.toContain(channel.title);
		expect(buttons(menu)).toEqual([`ag:check:${active.revision}`, `ag:join:${active.revision}`, 'g:home']);
	}
	const menu = t.sends().at(-1);
	await t.message('/start@shadow_test_bot', { thread: menu.message_thread_id, reply_to_message: menu });
	expect(t.sends().at(-1).text).toContain('حالت اتحادیه');
	await t.tap('g:home', menu);
	expect(t.stored(group.id, menu.message_id).text).toContain('Shadow در گروه');
	for (const text of ['/start', 'شدو']) {
		await t.message(text, { chat: otherGroup });
		expect(t.sends().at(-1).text).toContain('Shadow در گروه');
		await t.message(text, { chat: dm });
		expect(buttons(t.sends().at(-1))).toContain('ap:h');
	}
	const sends = t.sends().length;
	await t.message('/start@someone_else');
	await t.message('please shadow');
	expect(t.sends()).toHaveLength(sends);
	await setAllianceGroup(basicGroup);
	await t.message('Shadow', { chat: basicGroup });
	expect(t.sends().at(-1).text).toContain('حالت اتحادیه');
	expect(t.sends().at(-1).message_thread_id).toBeUndefined();
	await setAllianceGroup(null);
	await t.message('/start', { chat: basicGroup });
	expect(t.sends().at(-1).text).toContain('Shadow در گروه');
});

it('checks membership privately and hands off to the private picker panel only through the owner-bound group menu', async () => {
	const t = await setup();
	const active = await setAllianceGroup(group);
	t.members.set(shadow.id, 'administrator');
	t.members.set(`${group.id}:${alice.id}`, { status: 'restricted', is_member: true });
	await t.message('/start');
	const menu = t.sends().at(-1);
	const [check, join] = buttons(menu);
	for (const [user, clicked] of [
		[bob, menu],
		[alice, { ...menu, message_thread_id: topic + 1 }],
		[alice, { ...menu, chat: otherGroup }],
		[alice, { ...menu, reply_markup: { inline_keyboard: [] } }],
	]) {
		t.clear();
		await t.tap(join, clicked, user);
		expect(t.calls.map((c) => c.method)).toEqual(['answerCallbackQuery']);
		expect(t.calls[0].payload).not.toHaveProperty('url');
	}
	t.clear();
	await t.tap(check, menu);
	expect(t.calls.filter((c) => c.method === 'getChatMember').map((c) => c.payload.chat_id)).toEqual(
		expect.arrayContaining([channel.id, group.id]),
	);
	expect(t.calls.at(-1)).toMatchObject({
		method: 'answerCallbackQuery',
		payload: { show_alert: true, text: expect.stringContaining('تأیید شد') },
	});
	expect(t.calls.some((c) => ['sendMessage', 'editMessageText'].includes(c.method))).toBe(false);
	t.members.set(`${channel.id}:${alice.id}`, { status: 'left' });
	await t.tap(check, menu);
	expect(t.calls.at(-1).payload.text).toContain('تأیید نشد');
	t.clear();
	await t.tap('ap:h', menu);
	expect(t.calls.map((c) => c.method)).toEqual(['answerCallbackQuery']);
	t.clear();
	await t.tap(join, menu);
	expect(t.calls).toEqual([
		{ method: 'answerCallbackQuery', payload: expect.objectContaining({ url: 'https://t.me/shadow_test_bot?start=alliance_participate' }) },
	]);
	await t.message('/start alliance_participate', { chat: dm });
	const privateMenu = t.sends().at(-1);
	expect(privateMenu.chat).toEqual(dm);
	expect(privateMenu.text).toContain('مشارکت در اتحادیه');
	expect(buttons(privateMenu)).toContain('ap:pick');
	expect((await readAlliance(db)).active).toEqual(active);
});

it('rejects buttons from an old activation even when the alliance is reactivated in the same group', async () => {
	const t = await setup();
	await setAllianceGroup(group);
	await t.message('/start');
	const menu = t.sends().at(-1);
	const [check, join] = buttons(menu);
	for (const revisedGroup of [otherGroup, group, null]) {
		await setAllianceGroup(revisedGroup);
		for (const action of [check, join]) {
			t.clear();
			await t.tap(action, menu);
			expect(t.calls).toEqual([
				{
					method: 'answerCallbackQuery',
					payload: expect.objectContaining({ show_alert: true, text: expect.stringContaining('دیگر معتبر نیست') }),
				},
			]);
			expect(t.calls[0].payload).not.toHaveProperty('url');
		}
	}
});
