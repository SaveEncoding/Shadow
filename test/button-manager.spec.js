import { env } from 'cloudflare:test';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Bot } from 'grammy';
import { startCommand } from '../src/telegram/commands/start.js';
import { Role } from '../src/telegram/constants/roles.js';
import { editButtonLayout, getButtonLayout } from '../src/telegram/db/buttonLayouts.js';
import { setSetting } from '../src/telegram/db/settings.js';
import { buttonManagerFeature } from '../src/telegram/features/buttonManager.js';
import { menuFeature } from '../src/telegram/features/menu.js';
import { adminPanelFeature } from '../src/telegram/features/adminPanel.js';
import { channelScheduleKeyboard } from '../src/telegram/ui/schedulerScreens.js';
import { BUTTON_SECTIONS, sectionButtons } from '../src/telegram/ui/buttonSections.js';
import { layoutTemplate } from '../src/telegram/ui/buttonLayoutPreview.js';
import { renderScreen } from '../src/telegram/ui/render.js';
import { createScheduleTables } from './helpers/scheduleSchema.js';

const db = env.my_database;
const founder = 111;
const developer = 222;
const admin = 333;
const normal = 444;
const botInfo = { id: 999, is_bot: true, first_name: 'Shadow', username: 'shadow_test_bot' };
let updateId = 0;

function setup() {
	const bot = new Bot('123:test', { botInfo });
	const cfg = { my_database: db, FOUNDER_TELEGRAM_ID: String(founder) };
	buttonManagerFeature(bot, cfg);
	startCommand(bot, cfg);
	menuFeature(bot, cfg);
	adminPanelFeature(bot, cfg);
	bot.callbackQuery('test:channel-schedule', (ctx) =>
		renderScreen(ctx, 'Example', channelScheduleKeyboard({ channelId: -1005, rules: [], pending: 12, xSources: false })),
	);
	const calls = [];
	let messageId = 40;
	bot.api.config.use(async (_, method, payload) => {
		const result =
			method === 'answerCallbackQuery' ? true : { message_id: payload.message_id ?? ++messageId, text: payload.text, from: botInfo };
		calls.push({ method, payload, result });
		return { ok: true, result };
	});
	const user = (id) => ({ id, is_bot: false, first_name: 'Test' });
	const chat = (id, type) => ({ id: type === 'private' ? id : -1001, type });
	const tap = async (data, id = developer, type = 'private') =>
		bot.handleUpdate({
			update_id: ++updateId,
			callback_query: {
				id: `${updateId}`,
				from: user(id),
				chat_instance: 'test',
				data,
				message: { message_id: 51, date: 1_700_000_000, chat: chat(id, type), text: 'previous' },
			},
		});
	const send = async (text, id = developer, reply = undefined) =>
		bot.handleUpdate({
			update_id: ++updateId,
			message: {
				message_id: ++messageId,
				from: user(id),
				chat: chat(id, 'private'),
				date: 1_700_000_000,
				text,
				...(reply ? { reply_to_message: { ...reply, date: 1_700_000_000, chat: chat(id, 'private') } } : {}),
				...(text.startsWith('/') ? { entities: [{ type: 'bot_command', offset: 0, length: text.split(' ')[0].length }] } : {}),
			},
		});
	const latest = () => calls.findLast(({ method }) => method === 'sendMessage' || method === 'editMessageText');
	const buttons = () => latest()?.payload.reply_markup?.inline_keyboard?.flat() ?? [];
	const find = (data) => buttons().find((button) => button.callback_data === data);
	const press = async (data, id = developer) => {
		expect(find(data)).toBeDefined();
		await tap(data, id);
	};
	return { tap, send, latest, find, press, buttons, calls };
}

beforeAll(async () => {
	await db.exec('CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY, role INTEGER NOT NULL);');
	await db.exec(
		'CREATE TABLE IF NOT EXISTS bot_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT DEFAULT (CURRENT_TIMESTAMP));',
	);
	await createScheduleTables(db);
});

beforeEach(async () => {
	await db.exec('DELETE FROM bot_settings;');
	await db.exec('DELETE FROM users;');
	await db
		.prepare('INSERT INTO users (id, role) VALUES (?, ?), (?, ?), (?, ?)')
		.bind(developer, Role.DEVELOPER, admin, Role.EXEC_ADMIN, normal, Role.NORMAL)
		.run();
});

describe('section button manager', () => {
	it('admits founder and developer, keeps recovery separate from layouts, and denies lower roles or group mutations', async () => {
		const ui = setup();
		await ui.send('/buttons', founder);
		expect(ui.find('bm:g')).toBeDefined();
		await ui.press('bm:p', founder);
		expect(ui.find('bm:s:p:home')).toBeDefined();
		await ui.tap('m:ad');
		expect(ui.find('bm')).toBeDefined();
		await ui.press('bm');
		await ui.press('bm:p');
		expect(ui.find('bm:v:p:settings')).toBeDefined();
		expect(ui.find('bm:s:p:settings')).toBeUndefined();
		await ui.send('/buttons', admin);
		expect(ui.latest().payload.text).toContain('دسترسی کافی ندارید');
		await ui.tap('bm:x:p:home:0:help', normal);
		await ui.tap('bm:x:p:home:0:help', developer, 'group');
		expect(ui.calls.findLast(({ method }) => method === 'answerCallbackQuery').payload.text).toContain('گفت‌وگوی خصوصی');
		expect((await getButtonLayout(db, 'p', 'home')).layout.revision).toBe(0);
		await ui.tap('bm:x:p:home:0:admin', founder);
		await ui.send('/start', founder);
		expect(ui.find('m:ad')).toBeUndefined();
		await ui.send('/buttons', founder);
		expect(ui.find('bm:g')).toBeDefined();
		await ui.press('bm:p', founder);
		expect(ui.find('bm:s:p:home')).toBeDefined();
	});

	it('renames, hides and restores a built-in in its original position, without affecting other menus or access', async () => {
		const ui = setup();
		await ui.send('/buttons');
		await ui.press('bm:p');
		await ui.press('bm:s:p:home');
		await ui.press('bm:b:p:home:help');
		await ui.press('bm:n:p:home:0:help');
		const prompt = ui.latest();
		expect(prompt.payload.reply_markup.force_reply).toBe(true);
		await ui.send('<راهنمای تازه>', developer, prompt.result);
		await ui.send('/start', normal);
		const originalOrder = ui.buttons().map((button) => button.callback_data);
		expect(ui.find('m:hp').text).toBe('<راهنمای تازه>');
		await ui.tap('bm:b:p:home:help');
		expect(ui.latest().payload.text).toContain('&lt;راهنمای تازه&gt;');
		await ui.press('bm:x:p:home:1:help');
		await ui.send('/start', normal);
		expect(ui.find('m:hp')).toBeUndefined();
		await ui.tap('m:hp', normal); // legacy callback still opens the original authorized section
		expect(ui.find('m:soon:faq')).toBeDefined();
		expect(ui.find('m:h')).toBeDefined();
		await ui.tap('bm:h:p:home');
		expect(ui.find('bm:b:p:home:help').text).toBe('<راهنمای تازه>');
		await ui.press('bm:b:p:home:help');
		await ui.press('bm:r:p:home:2:help');
		await ui.tap('m:h', normal);
		expect(ui.find('m:hp').text).toBe('<راهنمای تازه>');
		expect(ui.buttons().map((button) => button.callback_data)).toEqual(originalOrder);
	});

	it('adds, retargets, hides, and restores a shortcut while respecting destination role requirements', async () => {
		const ui = setup();
		await ui.tap('bm:s:p:settings');
		await ui.press('bm:d:p:settings:0:new');
		await ui.press('bm:t:p:settings:0:new:schedule');
		await ui.send('تقویم انتشار', developer, ui.latest().result);
		await ui.tap('m:se', normal);
		expect(ui.find('ps:h').text).toBe('تقویم انتشار');
		await ui.tap('bm:b:p:settings:a1');
		await ui.press('bm:d:p:settings:1:a1');
		await ui.press('bm:t:p:settings:1:a1:roles');
		await ui.tap('m:se', developer);
		expect(ui.find('admin:roles')).toBeUndefined();
		await ui.tap('admin:roles', developer);
		expect(ui.latest().payload.text).toContain('دسترسی کافی ندارید');
		await ui.tap('m:se', founder);
		expect(ui.find('admin:roles').text).toBe('تقویم انتشار');
		await ui.tap('bm:b:p:settings:a1');
		await ui.press('bm:x:p:settings:2:a1');
		await ui.tap('m:se', founder);
		expect(ui.find('admin:roles')).toBeUndefined();
		await ui.tap('bm:h:p:settings');
		await ui.press('bm:b:p:settings:a1');
		await ui.press('bm:r:p:settings:3:a1');
		await ui.tap('m:se', founder);
		expect(ui.find('admin:roles').text).toBe('تقویم انتشار');
	});

	it('rejects stale, unrelated, expired or deauthorized prompt replies and rejects multiline labels', async () => {
		const ui = setup();
		await ui.tap('bm:n:p:home:0:help');
		const prompt = ui.latest().result;
		await ui.send('not a reply');
		await ui.send('line 1\nline 2', developer, prompt);
		expect(ui.latest().payload.text).toContain('۴۰ نویسه');
		await ui.tap('bm:x:p:home:0:stats', founder);
		await ui.send('stale edit', developer, prompt);
		expect(ui.latest().payload.text).toContain('تغییر ذخیره نشد');
		await ui.tap('bm:n:p:home:1:help');
		const expired = ui.latest().result;
		await setSetting(
			db,
			`button_layout_prompt_v1:${developer}`,
			JSON.stringify({
				messageId: expired.message_id,
				scope: 'p',
				expiresAt: Date.now() - 1,
				section: 'home',
				revision: 1,
				edit: { type: 'rename', id: 'help' },
			}),
		);
		await ui.send('expired', developer, expired);
		expect(ui.latest().payload.text).toContain('منقضی');
		await ui.tap('bm:n:p:home:1:help');
		const active = ui.latest().result;
		await db.prepare('UPDATE users SET role = ? WHERE id = ?').bind(Role.EXEC_ADMIN, developer).run();
		await ui.send('no power', developer, active);
		expect(ui.latest().payload.text).toContain('دسترسی کافی ندارید');
		expect((await getButtonLayout(db, 'p', 'home')).layout).toEqual({ revision: 1, builtIn: { stats: { hidden: true } }, custom: [] });
	});

	it('does not switch on disabled contextual controls and keeps live values and fixed navigation', async () => {
		const ui = setup();
		await editButtonLayout(db, 'p', 'schedchan', 0, { type: 'rename', id: 'x', label: 'توییتر' });
		await editButtonLayout(db, 'p', 'schedchan', 1, { type: 'rename', id: 'queue', label: 'در انتظار' });
		await editButtonLayout(db, 'p', 'schedchan', 2, { type: 'visibility', id: 'manual', hidden: true });
		await ui.tap('test:channel-schedule');
		expect(ui.find('ps:xsrc:-1005')).toBeUndefined();
		expect(ui.find('ps:man:-1005')).toBeUndefined();
		expect(ui.find('ps:q:-1005').text).toBe('در انتظار (۱۲)');
		expect(ui.find('m:h')).toBeDefined();
		expect(await editButtonLayout(db, 'p', 'schedchan', 3, { type: 'visibility', id: 'home', hidden: true })).toBe('invalid');
	});

	it('rejects unsupported targets and enforces one write when two editors submit the same revision', async () => {
		const ui = setup();
		await ui.tap('bm:t:p:home:0:new:unregistered');
		expect(ui.calls.at(-1).payload.text).toContain('مقصد نامعتبر');
		const results = await Promise.all([
			editButtonLayout(db, 'p', 'home', 0, { type: 'rename', id: 'help', label: 'اول' }),
			editButtonLayout(db, 'p', 'home', 0, { type: 'rename', id: 'stats', label: 'دوم' }),
		]);
		expect([...results].sort()).toEqual(['saved', 'stale']);
		const { layout } = await getButtonLayout(db, 'p', 'home');
		expect(layout.revision).toBe(1);
		expect(Object.keys(layout.builtIn)).toHaveLength(1);
		const updated = await Promise.all([
			editButtonLayout(db, 'p', 'home', 1, { type: 'rename', id: 'chess', label: 'بازی' }),
			editButtonLayout(db, 'p', 'home', 1, { type: 'rename', id: 'settings', label: 'تنظیم' }),
		]);
		expect([...updated].sort()).toEqual(['saved', 'stale']);
		expect(Object.keys((await getButtonLayout(db, 'p', 'home')).layout.builtIn)).toHaveLength(2);
	});

	it('keeps hidden shortcuts when the visible limit is reached and pages through the hidden list', async () => {
		const ui = setup();
		let revision = 0;
		for (let i = 0; i < 9; i++) {
			expect(await editButtonLayout(db, 'p', 'support', revision++, { type: 'add', label: `میان‌بر ${i}`, destination: 'home' })).toBe(
				'saved',
			);
			const id = `a${revision}`;
			expect(await editButtonLayout(db, 'p', 'support', revision++, { type: 'visibility', id, hidden: true })).toBe('saved');
		}
		await ui.tap('bm:h:p:support');
		expect(ui.find('bm:b:p:support:a17')).toBeUndefined();
		await ui.press('bm:h:p:support:1');
		expect(ui.find('bm:b:p:support:a17').text).toBe('میان‌بر 8');
		for (let i = 0; i < 8; i++) {
			expect(await editButtonLayout(db, 'p', 'support', revision++, { type: 'add', label: `دکمه ${i}`, destination: 'home' })).toBe(
				'saved',
			);
		}
		expect(await editButtonLayout(db, 'p', 'support', revision, { type: 'visibility', id: 'a17', hidden: false })).toBe('full');
		const { layout } = await getButtonLayout(db, 'p', 'support');
		expect(layout.custom.filter((button) => button.hidden)).toHaveLength(9);
		expect(layout.custom.filter((button) => !button.hidden)).toHaveLength(8);
	});

	it('returns the default keyboard when a settings row cannot be decoded', async () => {
		const ui = setup();
		await setSetting(db, 'button_layout_v1:settings', '{');
		await ui.tap('m:se', normal);
		expect(ui.find('m:soon:lang')).toBeDefined();
		expect(ui.find('m:h')).toBeDefined();
	});
});

it('keeps legacy layouts private and lets a private editor color either layout independently', async () => {
	await setSetting(db, 'button_layout_v1:home', JSON.stringify({ revision: 1, builtIn: { chess: { label: 'شطرنج خصوصی' } }, custom: [] }));
	const ui = setup();
	await ui.send('/buttons');
	await ui.press('bm:g');
	await ui.press('bm:s:g:home');
	await ui.press('bm:b:g:home:chess');
	await ui.press('bm:c:g:home:0:chess');
	for (const style of ['success', 'primary', 'danger']) expect(ui.find(`bm:y:g:home:0:chess:${style}`).style).toBe(style);
	await ui.press('bm:y:g:home:0:chess:primary');
	expect((await getButtonLayout(db, 'g', 'home')).layout.builtIn.chess.style).toBe('primary');
	await ui.tap('bm:y:g:home:0:chess:danger'); // stale color screen cannot overwrite
	expect(ui.latest().payload.text).toContain('تغییر ذخیره نشد');
	await ui.tap('bm:y:p:home:1:chess:orange');
	await ui.tap('bm:x:home:1:chess'); // pre-split callbacks cannot change either scope
	expect((await getButtonLayout(db, 'p', 'home')).layout.revision).toBe(1);
	await ui.tap('bm:y:p:home:1:chess:danger');
	await ui.send('/start', normal);
	expect(ui.find('cg:h')).toMatchObject({ text: 'شطرنج خصوصی', style: 'danger' });
	await ui.tap('bm:y:p:home:2:chess:default');
	await ui.send('/start', normal);
	expect(ui.find('cg:h').text).toBe('شطرنج خصوصی');
	expect(ui.find('cg:h').style).toBe('success');
	expect((await getButtonLayout(db, 'p', 'home')).layout.builtIn.chess.style).toBeUndefined();
	expect((await getButtonLayout(db, 'g', 'home')).layout.builtIn.chess.style).toBe('primary');
});

it('styles custom shortcuts without changing their destinations or the controls beside them', async () => {
	const ui = setup();
	await ui.tap('bm:t:p:settings:0:new:schedule');
	await ui.send('تقویم', developer, ui.latest().result);
	await ui.tap('bm:y:p:settings:1:a1:danger');
	await ui.tap('m:se', normal);
	expect(ui.find('ps:h')).toEqual({ text: 'تقویم', callback_data: 'ps:h', style: 'danger' });
	expect(ui.find('m:h').style).toBe('danger');
	await ui.tap('bm:y:p:settings:2:a1:default');
	await ui.tap('m:se', normal);
	expect(ui.find('ps:h')).toEqual({ text: 'تقویم', callback_data: 'ps:h', style: 'success' });
});

it.each(['p', 'g'])('assigns all %s section template buttons a style and can preview every editable default', (scope) => {
	for (const section of Object.keys(BUTTON_SECTIONS)) {
		const buttons = layoutTemplate(scope, section).inline_keyboard.flat();
		for (const button of buttons) expect(['primary', 'success', 'danger'], `${section}/${button.text}`).toContain(button.style);
		for (const item of sectionButtons(section, scope)) {
			const controls = buttons.filter((b) =>
				typeof item.callback === 'string' ? b.callback_data === item.callback : item.callback.test(b.callback_data),
			);
			expect(controls, `${section}/${item.id}`).toHaveLength(1);
		}
	}
});

it('shows the automatic color in the editor and does not write overrides for untouched layouts', async () => {
	const ui = setup();
	await ui.send('/start', normal);
	expect(ui.find('m:hp').style).toBe('primary');
	expect(ui.find('m:a').style).toBe('success');
	await ui.send('/buttons');
	await ui.press('bm:g');
	expect(ui.find('bm:v:g:help').style).toBe('primary');
	expect(ui.find('bm:v:g:add').style).toBe('success');
	expect(ui.find('bm:e').style).toBe('danger');
	await ui.press('bm:s:g:home');
	expect(ui.find('bm:b:g:home:add').style).toBe('success');
	await ui.press('bm:b:g:home:add');
	expect(ui.latest().payload.text).toContain('رنگ خودکار (سبز)');
	await ui.press('bm:c:g:home:0:add');
	expect(ui.find('bm:y:g:home:0:add:default')).toMatchObject({ text: '✓ رنگ خودکار (سبز)', style: 'success' });
	expect((await getButtonLayout(db, 'p', 'home')).layout.revision).toBe(0);
	expect((await getButtonLayout(db, 'g', 'home')).layout.revision).toBe(0);
});

it('binds a typed label to the chosen layout, not to the chat where it was entered', async () => {
	const ui = setup();
	await ui.tap('bm:n:g:home:0:echo');
	const prompt = ui.latest();
	expect(prompt.payload.text).toContain('گپ گروهی');
	await ui.tap('bm:y:p:home:0:chess:primary', founder);
	await ui.send('بازگو', developer, prompt.result);
	expect((await getButtonLayout(db, 'g', 'home')).layout.builtIn.echo.label).toBe('بازگو');
	expect((await getButtonLayout(db, 'p', 'home')).layout.builtIn).toMatchObject({ chess: { style: 'primary' } });
});

it.each(['p', 'g'])('walks every %s layout section using menu navigation rather than exposing all edit lists at once', async (scope) => {
	const ui = setup();
	await ui.send('/buttons');
	await ui.press(`bm:${scope}`);
	const seen = new Set();
	async function visit(section) {
		if (seen.has(section)) return;
		seen.add(section);
		if (section !== 'home') await ui.tap(`bm:v:${scope}:${section}`);
		expect(ui.latest().payload.text).toContain(BUTTON_SECTIONS[section].label);
		expect(ui.find('bm:e').text).toBe('خروج');
		expect(ui.find(`bm:s:${scope}:${section}`).text).toBe('تغییر دکمه');
		const actions = ui.buttons().map((button) => button.callback_data);
		expect(actions.every((data) => data === 'bm' || data.startsWith('bm:'))).toBe(true);
		expect(actions.filter((data) => data.startsWith('bm:s:'))).toEqual([`bm:s:${scope}:${section}`]);
		for (const data of actions) if (data.startsWith(`bm:v:${scope}:`)) await visit(data.split(':').at(-1));
	}
	await visit('home');
	expect([...seen].sort()).toEqual(Object.keys(BUTTON_SECTIONS).sort());
});

it('uses the selected layout when previewing, keeps hidden navigation reachable, and edits only the current section', async () => {
	const ui = setup();
	await editButtonLayout(db, 'g', 'home', 0, { type: 'visibility', id: 'schedule', hidden: true });
	await editButtonLayout(db, 'g', 'home', 1, { type: 'rename', id: 'settings', label: 'تنظیمات گروه' });
	await editButtonLayout(db, 'g', 'home', 2, { type: 'style', id: 'settings', style: 'primary' });
	await ui.send('/buttons');
	await ui.press('bm:g');
	expect(ui.find('bm:v:g:settings')).toMatchObject({ text: 'تنظیمات گروه', style: 'primary' });
	expect(ui.find('bm:v:g:schedule').text).toContain('مسیر پنهان');
	expect(ui.find('bm:v:g:schedule').style).toBe('success');
	await ui.press('bm:v:g:schedule');
	expect(ui.find('bm:v:g:schedchan').text).toContain('کانال نمونه');
	await ui.press('bm:v:g:schedchan');
	const menu = ui.latest();
	await ui.press('bm:i'); // action buttons never invoke real workflows, including when opened from a DM
	expect(ui.latest()).toEqual(menu);
	expect(ui.calls.at(-1).payload.text).toContain('پیش‌نمایش اجرا نمی‌شود');
	await ui.press('bm:v:g:queue');
	await ui.press('bm:v:g:schedchan');
	await ui.press('bm:s:g:schedchan');
	expect(ui.find('bm:b:g:schedchan:source')).toBeDefined();
	expect(ui.find('bm:b:g:home:settings')).toBeUndefined();
	await ui.press('bm:v:g:schedchan');
	await ui.press('bm:e');
	expect(ui.find('m:se').text).toBe('⚙️ تنظیمات');
	expect(ui.find('bm:e')).toBeUndefined();
	expect((await getButtonLayout(db, 'g', 'schedchan')).layout.revision).toBe(0);
});

it('exits from a button detail to the normal menu and invalidates an unanswered label prompt for that editor', async () => {
	const ui = setup();
	await ui.send('/buttons');
	await ui.press('bm:p');
	await ui.press('bm:v:p:settings');
	await ui.press('bm:s:p:settings');
	await ui.press('bm:b:p:settings:language');
	await ui.press('bm:n:p:settings:0:language');
	const prompt = ui.latest().result;
	await ui.tap('bm:e');
	expect(ui.find('m:se')).toBeDefined();
	await ui.send('لازم نیست', developer, prompt);
	expect((await getButtonLayout(db, 'p', 'settings')).layout.revision).toBe(0);
	expect(ui.latest().payload.text).toContain('منقضی');
});
