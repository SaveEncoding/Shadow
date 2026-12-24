import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, expect, it, vi } from 'vitest';
import schema from '../src/telegram/db/schema.sql?raw';
import { listAllianceParticipants } from '../src/telegram/db/allianceParticipants.js';
import { getAllianceTargets } from '../src/telegram/db/alliance.js';

const db = env.my_database;
const now = 1_800_000_000_000;
const founder = { id: 247507, first_name: 'Founder', is_bot: false };
const developer = { id: 247508, first_name: 'Developer', is_bot: false };
const member = { id: 247509, first_name: 'Member', is_bot: false };
const other = { id: 247510, first_name: 'Other', is_bot: false };
const shadow = { id: 123, first_name: 'Shadow', is_bot: true, username: 'shadow_test_bot', can_join_groups: true };
const channel = { id: -1001234567890, title: 'کانال خبر & اطلاعیه', type: 'channel' };
const group = { id: -1009876543210, title: 'گپ <اتحادیه>', type: 'supergroup', is_forum: true };
const newChannel = { id: -1001234567891, title: 'کانال دوم', type: 'channel' };
const participant = { id: -1001234567892, title: 'کانال خصوصی <آزمایشی> & دوستان', type: 'channel' };
const newGroup = { id: -87654, title: 'گپ دوم', type: 'group' };
const dm = { id: founder.id, first_name: founder.first_name, type: 'private' };
const result = (chat) => ({ id: chat.id, title: chat.title });
const entry = 'admin:alliance';

async function setup() {
	vi.resetModules();
	const time = vi.spyOn(Date, 'now').mockReturnValue(now);
	const worker = (await import('../src/index.js')).default;
	await db.batch(
		schema
			.replace(/--[^\n]*/g, '')
			.split(';')
			.map((part) => part.trim())
			.filter(Boolean)
			.map((part) => db.prepare(part)),
	);
	await db.prepare('INSERT INTO users (id, first_name, role) VALUES (?, ?, ?)').bind(developer.id, developer.first_name, 3).run();
	const bindings = {
		...env,
		TELEGRAM_TOKEN: '123:test',
		TELEGRAM_WEBHOOK_SECRET: 'alliance-test',
		FOUNDER_TELEGRAM_ID: String(founder.id),
	};
	const chats = new Map([channel, group, newChannel, newGroup, participant].map((chat) => [chat.id, chat]));
	const members = new Map();
	const calls = [];
	const hooks = { getChatMember: null };
	let seq = 100;
	vi.stubGlobal(
		'fetch',
		vi.fn(async (url, init) => {
			const method = String(url).split('/').pop();
			const payload = JSON.parse(init.body);
			calls.push({ method, payload });
			let value = true;
			if (method === 'getMe') value = shadow;
			if (method === 'getChat') value = chats.get(payload.chat_id);
			if (method === 'getChatMember') {
				await hooks.getChatMember?.(payload);
				value =
					members.get(`${payload.chat_id}:${payload.user_id}`) ??
					(payload.user_id === shadow.id ? { status: 'administrator', can_post_messages: true } : { status: 'creator' });
			}
			if (method === 'sendMessage' || method === 'editMessageText') {
				value = {
					...payload,
					date: Math.floor(Date.now() / 1000),
					message_id: payload.message_id ?? seq++,
					chat: { ...dm, id: payload.chat_id },
					from: shadow,
				};
			}
			return value !== undefined
				? Response.json({ ok: true, result: value })
				: Response.json({ ok: false, error_code: 400, description: 'Bad Request: chat not found' });
		}),
	);
	async function dispatch(update) {
		const ctx = createExecutionContext();
		const response = await worker.fetch(
			new Request('https://shadow.example.test/telegram', {
				method: 'POST',
				headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': 'alliance-test' },
				body: JSON.stringify({ update_id: seq++, ...update }),
			}),
			bindings,
			ctx,
		);
		await waitOnExecutionContext(ctx);
		expect(response.status).toBe(200);
	}
	const privateChat = (user) => ({ ...dm, id: user.id });
	const message = (chat, extra) => ({ message_id: seq++, date: Math.floor(Date.now() / 1000), chat, ...extra });
	const text = (text, user = founder, chat = privateChat(user)) =>
		dispatch({
			message: message(chat, {
				from: user,
				text,
				entities: [{ type: 'bot_command', offset: 0, length: text.length }],
			}),
		});
	const tap = (data, user = founder, chat = privateChat(user)) =>
		dispatch({
			callback_query: {
				id: String(seq),
				from: user,
				data,
				chat_instance: 'alliance',
				message: message(chat, { from: shadow, text: 'Menu' }),
			},
		});
	const share = (request_id, chat_id, user = founder, chat = privateChat(user)) =>
		dispatch({
			message: message(chat, { from: user, chat_shared: { request_id, chat_id, title: 'Unverified title' } }),
		});
	const latestScreen = () => calls.findLast((call) => call.payload.reply_markup?.inline_keyboard)?.payload;
	const button = (prefix) =>
		latestScreen()
			?.reply_markup.inline_keyboard.flat()
			.find((b) => b.callback_data.startsWith(prefix))?.callback_data;
	const picker = () => calls.findLast((call) => call.payload.reply_markup?.keyboard)?.payload.reply_markup.keyboard[0][0].request_chat;
	const start = async () => {
		await tap(`${entry}:start`);
		return picker().request_id;
	};
	const selectPair = async (chosenChannel = channel, chosenGroup = group) => {
		await share(await start(), chosenChannel.id);
		await share(picker().request_id, chosenGroup.id);
		return button(`${entry}:apply:`);
	};
	return { text, tap, share, start, selectPair, calls, picker, button, latestScreen, time, members, chats, hooks };
}

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

it('selects one channel and one forum group in private, confirms both, and exits without publishing', async () => {
	const t = await setup();
	await t.tap('m:ad');
	expect(t.button(entry)).toBe(entry);
	await t.tap(entry);
	expect(t.latestScreen().text).toContain('غیرفعال');
	expect(await getAllianceTargets(db)).toBeNull();
	const selectChannel = await t.start();
	expect(t.picker()).toEqual({ request_id: selectChannel, chat_is_channel: true, bot_is_member: true });
	await t.share(selectChannel, channel.id);
	const selectGroup = t.picker().request_id;
	expect(selectGroup).not.toBe(selectChannel);
	expect(t.picker()).toEqual({ request_id: selectGroup, chat_is_channel: false, bot_is_member: true });
	await t.share(selectGroup, group.id);
	expect(t.latestScreen().text).toContain('کانال خبر &amp; اطلاعیه');
	expect(t.latestScreen().text).toContain('گپ &lt;اتحادیه&gt;');
	expect(t.latestScreen().text).not.toContain('Unverified title');
	expect(await getAllianceTargets(db)).toBeNull();
	expect(t.calls.find((c) => c.payload.reply_markup?.remove_keyboard)).toBeDefined();
	await t.tap(t.button(`${entry}:apply:`));
	expect(await getAllianceTargets(db)).toMatchObject({ channel: result(channel), group: result(group) });
	await t.text('/alliance');
	expect(t.latestScreen().text).toContain('<b>فعال</b>');
	await t.tap(t.button(`${entry}:off:`));
	expect(await getAllianceTargets(db)).toBeNull();
	expect(t.latestScreen().text).toContain('غیرفعال');

	expect(
		t.calls.every((c) => c.payload.chat_id === undefined || c.payload.chat_id === dm.id || ['getChat', 'getChatMember'].includes(c.method)),
	).toBe(true);
	expect(await db.prepare('SELECT COUNT(*) AS n FROM channels').first('n')).toBe(0);
});

it('allows only the configured founder in a private chat to configure or disable', async () => {
	const t = await setup();
	await t.tap('m:ad', developer);
	expect(t.button(entry)).toBeUndefined();
	await t.tap(`${entry}:start`, developer);
	await t.tap(`${entry}:start`, founder, group);
	await t.text('/alliance', developer);
	expect(t.picker()).toBeUndefined();
	const id = await t.start();
	await t.share(id, channel.id, developer);
	await t.share(id, channel.id, founder, group);
	expect(t.calls.some((c) => c.method === 'getChat')).toBe(false);
	await t.share(id, channel.id);
	await t.share(t.picker().request_id, group.id);
	const apply = t.button(`${entry}:apply:`);
	await t.tap(apply, developer);
	expect(await getAllianceTargets(db)).toBeNull();
	await t.tap(apply);
	await t.tap(t.button(`${entry}:off:`), developer);
	expect(await getAllianceTargets(db)).toMatchObject({ channel: result(channel) });
});

it('validates the chat type, founder and bot admin roles, and channel posting permission, including at confirmation', async () => {
	const t = await setup();
	const id = await t.start();
	await t.share(id, group.id);
	await t.share(id, -123456789);
	t.members.set(`${channel.id}:${shadow.id}`, { status: 'administrator', can_post_messages: false });
	await t.share(id, channel.id);
	t.members.delete(`${channel.id}:${shadow.id}`);
	t.members.set(`${channel.id}:${founder.id}`, { status: 'member' });
	await t.share(id, channel.id);
	expect(t.picker().request_id).toBe(id);
	t.members.delete(`${channel.id}:${founder.id}`);
	await t.share(id, channel.id);
	const groupId = t.picker().request_id;
	t.members.set(`${group.id}:${shadow.id}`, { status: 'member' });
	await t.share(groupId, group.id);
	expect(t.button(`${entry}:apply:`)).toBeUndefined();
	t.members.delete(`${group.id}:${shadow.id}`);
	await t.share(groupId, group.id);
	const apply = t.button(`${entry}:apply:`);
	t.members.set(`${channel.id}:${shadow.id}`, { status: 'left' });
	await t.tap(apply);
	expect(await getAllianceTargets(db)).toBeNull();
	expect(t.calls.findLast((c) => c.method === 'answerCallbackQuery').payload.text).toContain('تغییر نکرد');
});

it('preserves the active pair on cancellation and switches atomically after a new confirmation', async () => {
	const t = await setup();
	await t.tap(await t.selectPair());
	const old = await getAllianceTargets(db);
	const staleExit = t.button(`${entry}:off:`);
	const oldApply = await t.selectPair(newChannel, newGroup);
	const cancel = t.button(`${entry}:cancel:`);
	await t.tap(cancel);
	await t.tap(oldApply);
	expect(await getAllianceTargets(db)).toEqual(old);
	const newApply = await t.selectPair(newChannel, newGroup);
	await t.tap(newApply);
	await t.tap(staleExit);
	await t.tap(newApply);
	expect(await getAllianceTargets(db)).toMatchObject({ channel: result(newChannel), group: result(newGroup) });
});

it('ignores stale picker replies and expired drafts, and allows reopening and cancelling a draft', async () => {
	const t = await setup();
	const stale = await t.start();
	const fresh = await t.start();
	await t.share(stale, channel.id);
	expect(t.picker().request_id).toBe(fresh);
	await t.text('/alliance');
	await t.tap(t.button(`${entry}:resume:`));
	expect(t.picker().request_id).toBe(fresh);
	t.time.mockReturnValue(now + 600_000);
	await t.share(fresh, channel.id);
	expect(t.calls.findLast((c) => c.method === 'sendMessage').payload.reply_markup).toEqual({ remove_keyboard: true });
	await t.text('/alliance');
	expect(t.button(`${entry}:resume:`)).toBeUndefined();
	await t.tap(t.button(`${entry}:cancel:`));
	await t.text('/alliance');
	expect(t.button(`${entry}:cancel:`)).toBeUndefined();
	expect(await getAllianceTargets(db)).toBeNull();
});

it('lets only one concurrent channel answer advance the current draft', async () => {
	const t = await setup();
	const id = await t.start();
	await Promise.all([t.share(id, channel.id), t.share(id, newChannel.id)]);
	expect(t.calls.filter((c) => c.payload.reply_markup?.keyboard?.[0]?.[0]?.request_chat?.chat_is_channel === false)).toHaveLength(1);
	await t.share(t.picker().request_id, group.id);
	await t.tap(t.button(`${entry}:apply:`));
	const active = await getAllianceTargets(db);
	expect([channel.id, newChannel.id]).toContain(active.channel.id);
	expect(active.group.id).toBe(group.id);
});

async function openPool(t) {
	await t.tap(await t.selectPair());
	const active = await getAllianceTargets(db);
	t.members.set(`${channel.id}:${member.id}`, { status: 'member' });
	t.members.set(`${group.id}:${member.id}`, { status: 'restricted', is_member: true });
	// A regular channel administrator does not need posting rights personally.
	t.members.set(`${participant.id}:${member.id}`, { status: 'administrator', can_post_messages: false });
	return active;
}

async function pickParticipation(t, user = member, target = participant) {
	await t.tap('ap:pick', user);
	const request = t.picker();
	await t.share(request.request_id, target.id, user);
	return t.button('ap:a:');
}

const pool = (active, by = null) => listAllianceParticipants(db, active.revision, by, 20, 0);
const latestNotice = (t) => t.calls.findLast((c) => c.method === 'answerCallbackQuery' && c.payload.text)?.payload.text;

it('lets a member of both alliance chats enroll a previously unregistered private channel as its non-owner admin', async () => {
	const t = await setup();
	await t.text('/start', member);
	expect(t.button('ap:h')).toBe('ap:h');
	await t.tap('ap:h', member);
	expect(t.latestScreen().text).toContain('هنوز فعال نیست');
	const active = await openPool(t);
	await t.text('/alliance_join', member);
	expect(t.latestScreen().text).toContain('کانال‌هایی که شما ثبت کرده‌اید');
	const apply = await pickParticipation(t);
	expect(t.picker()).toMatchObject({ chat_is_channel: true, bot_is_member: true, user_administrator_rights: { can_manage_chat: true } });
	expect(t.picker()).not.toHaveProperty('chat_is_created');
	expect(t.picker()).not.toHaveProperty('bot_administrator_rights');
	expect(t.latestScreen().text).toContain('کانال خصوصی &lt;آزمایشی&gt; &amp; دوستان');
	expect(t.latestScreen().text).not.toContain('Unverified title');
	expect(await pool(active)).toEqual([]);
	await t.tap(apply, other);
	expect(await pool(active)).toEqual([]);
	await t.tap(apply, member);
	expect(await pool(active, member.id)).toMatchObject([{ channel_id: participant.id, title: participant.title }]);
	expect(await db.prepare('SELECT COUNT(*) AS n FROM channels').first('n')).toBe(0);
	await t.text('/alliance_join', other);
	expect(t.latestScreen().text).not.toContain('آزمایشی');
	await t.tap('ap:h', founder);
	expect(t.latestScreen().text).toContain('آزمایشی');
	expect(t.button('ap:r:')).toBeDefined();
	expect(t.calls.filter((c) => ['sendMessage', 'editMessageText'].includes(c.method)).every((c) => c.payload.chat_id > 0)).toBe(true);
});

it('rejects nonmembers, an ordinary channel member, a bot that cannot post and the main alliance channel', async () => {
	const t = await setup();
	const active = await openPool(t);
	t.members.set(`${group.id}:${member.id}`, { status: 'restricted', is_member: false });
	expect(await pickParticipation(t)).toBeUndefined();
	expect(t.calls.at(-1).payload.text).toContain('عضو هر دو');
	t.members.set(`${group.id}:${member.id}`, { status: 'member' });
	t.members.set(`${channel.id}:${member.id}`, { status: 'left' });
	expect(await pickParticipation(t)).toBeUndefined();
	t.members.set(`${channel.id}:${member.id}`, { status: 'member' });
	t.members.set(`${participant.id}:${member.id}`, { status: 'member' });
	expect(await pickParticipation(t)).toBeUndefined();
	t.members.set(`${participant.id}:${member.id}`, { status: 'administrator' });
	t.members.set(`${participant.id}:${shadow.id}`, { status: 'administrator', can_post_messages: false });
	expect(await pickParticipation(t)).toBeUndefined();
	t.members.delete(`${participant.id}:${shadow.id}`);
	t.members.set(`${group.id}:${shadow.id}`, { status: 'member' });
	expect(await pickParticipation(t)).toBeUndefined();
	t.members.delete(`${group.id}:${shadow.id}`);
	expect(await pickParticipation(t, member, channel)).toBeUndefined();
	expect(await pickParticipation(t, member, group)).toBeUndefined();
	expect(await pool(active)).toEqual([]);
});

it('rechecks membership, channel admin and bot posting rights at confirmation and does not run this picker in a group', async () => {
	const t = await setup();
	const active = await openPool(t);
	const apply = await pickParticipation(t);
	await t.tap(apply, member, group);
	expect(await pool(active)).toEqual([]);
	t.members.set(`${group.id}:${member.id}`, { status: 'kicked' });
	await t.tap(apply, member);
	expect(latestNotice(t)).toContain('عضو هر دو');
	t.members.set(`${group.id}:${member.id}`, { status: 'member' });
	t.members.set(`${participant.id}:${member.id}`, { status: 'left' });
	await t.tap(apply, member);
	expect(latestNotice(t)).toContain('ادمین');
	t.members.set(`${participant.id}:${member.id}`, { status: 'administrator' });
	t.members.set(`${participant.id}:${shadow.id}`, { status: 'administrator', can_post_messages: false });
	await t.tap(apply, member);
	expect(await pool(active)).toEqual([]);
	t.members.delete(`${participant.id}:${shadow.id}`);
	await t.tap(apply, member);
	expect(await pool(active)).toHaveLength(1);
});

it('enrolls one row under concurrent confirmations and lets a current channel admin leave after leaving the alliance', async () => {
	const t = await setup();
	const active = await openPool(t);
	const first = await pickParticipation(t);
	const second = await pickParticipation(t, other);
	await Promise.all([t.tap(first, member), t.tap(second, other), t.tap(first, member)]);
	expect(await pool(active)).toHaveLength(1);
	t.members.set(`${group.id}:${other.id}`, { status: 'left' });
	t.members.set(`${participant.id}:${shadow.id}`, { status: 'administrator', can_post_messages: false });
	await t.text('/alliance_join', other);
	expect(t.latestScreen().text).not.toContain('آزمایشی');
	const withdrawal = await pickParticipation(t, other);
	expect(t.latestScreen().text).toContain('از قبل در اتحادیه');
	await t.tap(withdrawal, other);
	expect(await pool(active)).toEqual([]);
	await t.tap(first, member);
	await t.tap(second, other);
	expect(await pool(active)).toEqual([]);
});

it('allows the configured founder to remove from the private pool without granting that power to other users or to stale buttons', async () => {
	const t = await setup();
	const active = await openPool(t);
	await t.tap(await pickParticipation(t), member);
	await t.tap('ap:h');
	await t.tap(t.button('ap:r:'));
	const remove = t.button('ap:d:');
	await t.tap(remove, developer);
	expect(await pool(active)).toHaveLength(1);
	await t.tap(remove);
	expect(await pool(active)).toEqual([]);
	await t.tap(await pickParticipation(t), member);
	await t.tap(remove);
	expect(await pool(active)).toHaveLength(1);
});

it('rejects expired, wrong-actor, stale and concurrent selection after the founder turns the mode off', async () => {
	const t = await setup();
	const active = await openPool(t);
	const exit = t.button('admin:alliance:off:');
	await t.tap('ap:pick', member);
	const old = t.picker().request_id;
	await t.tap('ap:pick', member);
	await t.share(old, participant.id, member);
	await t.share(t.picker().request_id, participant.id, other);
	expect(t.button('ap:a:')).toBeUndefined();
	const expired = await pickParticipation(t);
	t.time.mockReturnValue(now + 600_000);
	await t.tap(expired, member);
	expect(await pool(active)).toEqual([]);
	const inFlight = await pickParticipation(t);
	t.hooks.getChatMember = async ({ chat_id, user_id }) => {
		if (chat_id === participant.id && user_id === member.id) {
			t.hooks.getChatMember = null;
			await t.tap(exit);
		}
	};
	await t.tap(inFlight, member);
	expect(await getAllianceTargets(db)).toBeNull();
	expect(await db.prepare('SELECT COUNT(*) AS n FROM alliance_participants').first('n')).toBe(0);
});

it('upgrades an existing database and does not carry over the previous activation pool', async () => {
	const t = await setup();
	const active = await openPool(t);
	await db.batch([db.prepare('DROP TABLE alliance_participants'), db.prepare('DROP TABLE alliance_participation_drafts')]);
	await t.tap(await pickParticipation(t), member);
	expect(await pool(active)).toHaveLength(1);
	// Activating the same destination pair still creates a fresh revision.
	await t.tap(await t.selectPair());
	const next = await getAllianceTargets(db);
	expect(next.revision).not.toBe(active.revision);
	expect(await pool(next)).toEqual([]);
	expect(await pool(active)).toEqual([]);
});
