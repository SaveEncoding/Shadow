import { InlineKeyboard } from 'grammy';
import type { InlineKeyboardButton } from 'grammy/types';
import { GROUP_DUEL_RESUME, GROUP_DUEL_START } from '../constants/groupChess.js';
import { Role } from '../constants/roles.js';

interface SectionButton {
	id: string;
	label: string;
	callback: string | RegExp;
}

interface Section {
	label: string;
	buttons: readonly SectionButton[];
}

const channel = (prefix: string) => new RegExp(`^${prefix}:-?\\d+$`);

// Only explicitly registered controls are editable. Object rows and the
// back/home, cancel, confirm, game board, and other workflow controls stay intact.
export const BUTTON_SECTIONS = {
	home: {
		label: '🏠 منوی اصلی',
		buttons: [
			{ id: 'add', label: '➕ ثبت کانال', callback: 'm:a' },
			{ id: 'channels', label: '📋 کانال‌های من', callback: 'm:l' },
			{ id: 'chess', label: '♟ شطرنج', callback: 'cg:h' },
			{ id: 'schedule', label: '📅 زمان‌بندی پست', callback: 'ps:h' },
			{ id: 'media', label: '🎬 زیرنویس و ویدیو', callback: 'm:soon:media' },
			{ id: 'stats', label: '📈 آمار', callback: 'm:st' },
			{ id: 'settings', label: '⚙️ تنظیمات', callback: 'm:se' },
			{ id: 'help', label: 'ℹ️ راهنما', callback: 'm:hp' },
			{ id: 'support', label: '📞 پشتیبانی', callback: 'm:sp' },
			{ id: 'alliance-participation', label: '🤝 مشارکت در اتحادیه', callback: 'ap:h' },
			{ id: 'admin', label: '🛡 پنل مدیریت', callback: 'm:ad' },
		],
	},
	add: { label: '➕ ثبت کانال', buttons: [] },
	channels: { label: '📋 کانال‌های من', buttons: [{ id: 'add', label: '➕ ثبت کانال', callback: 'm:a' }] },
	channel: {
		label: '📺 جزئیات کانال',
		buttons: [
			{ id: 'suffix', label: '✍️ پسوند رسمی', callback: channel('m:cs') },
			{ id: 'skip', label: '⏭ مارکر رد', callback: channel('m:sk') },
			{ id: 'edit', label: '✏️ ویرایش اطلاعات', callback: 'm:soon:edit' },
			{ id: 'advanced', label: '⚙️ تنظیمات پیشرفته', callback: 'm:soon:adv' },
			{ id: 'stats', label: '📊 آمار کانال', callback: 'm:soon:chstat' },
			{ id: 'delete', label: '🗑 حذف', callback: 'm:soon:del' },
		],
	},
	suffix: {
		label: '✍️ پسوند رسمی کانال',
		buttons: [
			{ id: 'set', label: '✏️ تنظیم پسوند', callback: channel('m:cs:set') },
			{ id: 'clear', label: '🗑 پاک کردن پسوند', callback: channel('m:cs:clr') },
		],
	},
	skip: {
		label: '⏭ مارکر رد کانال',
		buttons: [
			{ id: 'set', label: '✏️ تنظیم مارکر', callback: channel('m:sk:set') },
			{ id: 'clear', label: '🗑 پاک کردن مارکر', callback: channel('m:sk:clr') },
		],
	},
	stats: { label: '📈 آمار', buttons: [] },
	settings: {
		label: '⚙️ تنظیمات',
		buttons: [
			{ id: 'language', label: '🌐 زبان', callback: 'm:soon:lang' },
			{ id: 'notifications', label: '🔔 اعلان‌ها', callback: 'm:soon:notif' },
		],
	},
	help: {
		label: 'ℹ️ راهنما',
		buttons: [
			{ id: 'faq', label: '📚 FAQ', callback: 'm:soon:faq' },
			{ id: 'rules', label: '📜 قوانین', callback: 'm:soon:rules' },
		],
	},
	support: { label: '📞 پشتیبانی', buttons: [] },
	admin: {
		label: '🛡 پنل مدیریت',
		buttons: [
			{ id: 'stats', label: '📈 آمار نقش‌ها', callback: 'm:st' },
			{ id: 'users', label: '📋 کاربران ویژه', callback: 'admin:list_privileged' },
			{ id: 'roles', label: '👥 مدیریت نقش‌ها', callback: 'admin:roles' },
			{ id: 'cron', label: '🔔 اعلان‌های خودکار', callback: 'admin:cron' },
			{ id: 'webimage', label: '🖼 کیفیت عکس‌های وب', callback: 'admin:webimage' },
			{ id: 'settings', label: '⚙️ تنظیمات', callback: 'm:se' },
		],
	},
	roles: { label: '👥 مدیریت نقش‌ها', buttons: [{ id: 'users', label: '📋 لیست ادمین‌ها/VIP', callback: 'admin:list_privileged' }] },
	users: { label: '📋 کاربران ویژه', buttons: [] },
	cron: {
		label: '🔔 اعلان‌های خودکار',
		buttons: [
			{ id: 'master', label: 'همه اعلان‌های خودکار', callback: 'admin:cron:t:master' },
			{ id: 'cleanup', label: 'پاک‌سازی روزانه کاربران', callback: 'admin:cron:t:cleanup' },
			{ id: 'sync', label: 'همگام‌سازی ادمین‌های کانال', callback: 'admin:cron:t:admin_sync' },
		],
	},
	schedule: { label: '📅 زمان‌بندی پست', buttons: [{ id: 'help', label: 'ℹ️ راهنمای زمان‌بندی', callback: 'ps:help' }] },
	schedhelp: { label: 'ℹ️ راهنمای زمان‌بندی', buttons: [] },
	schedchan: {
		label: '📅 زمان‌بندی یک کانال',
		buttons: [
			{ id: 'source', label: '➕ افزودن منبع (بات ادمین)', callback: channel('ps:src') },
			{ id: 'public', label: '🌐 کانال عمومی (بدون عضویت)', callback: channel('ps:pubsrc') },
			{ id: 'x', label: '🐦 حساب X', callback: channel('ps:xsrc') },
			{ id: 'manual', label: '📥 کپی دستی', callback: channel('ps:man') },
			{ id: 'queue', label: '📋 صف', callback: channel('ps:q') },
		],
	},
	queue: { label: '📋 صف پست‌های کانال', buttons: [] },
	chess: {
		label: '♟ شطرنج',
		buttons: [
			{ id: 'resume', label: '▶️ ادامه‌ی بازی', callback: 'cg:resume' },
			{ id: 'level1', label: 'سطح ۱', callback: 'cg:l:1' },
			{ id: 'level2', label: 'سطح ۲', callback: 'cg:l:2' },
			{ id: 'level3', label: 'سطح ۳', callback: 'cg:l:3' },
			{ id: 'level4', label: 'سطح ۴', callback: 'cg:l:4' },
			{ id: 'two', label: '👥 دو نفره', callback: 'cg:l:0' },
			{ id: 'stats', label: '📊 آمار', callback: 'cg:stats' },
		],
	},
	chessstats: { label: '📊 آمار شطرنج', buttons: [] },
} satisfies Record<string, Section>;

export type ButtonSection = keyof typeof BUTTON_SECTIONS;
export type ButtonScope = 'p' | 'g';

export const isButtonScope = (value: unknown): value is ButtonScope => value === 'p' || value === 'g';

type DefaultStyle = NonNullable<InlineKeyboardButton['style']>;

export const GROUP_HOME_BUTTONS = {
	chess: { label: '♟ شطرنج', callback: 'cg:h', defaultStyle: 'success' },
	echo: { label: '🔁 بازگویی متن', callback: 'g:echo', defaultStyle: 'success' },
	help: { label: 'ℹ️ راهنمای گروه', callback: 'g:help', defaultStyle: 'primary' },
	channels: { label: '📋 کانال‌های من', callback: 'm:l', defaultStyle: 'primary' },
	add: { label: '➕ ثبت کانال', callback: 'm:a', defaultStyle: 'success' },
	schedule: { label: '📅 زمان‌بندی و پیش‌نویس‌ها', callback: 'ps:h', defaultStyle: 'success' },
	stats: { label: '📈 آمار', callback: 'm:st', defaultStyle: 'primary' },
	settings: { label: '⚙️ تنظیمات', callback: 'm:se', defaultStyle: 'success' },
	admin: { label: '🛡 پنل مدیریت', callback: 'm:ad', defaultStyle: 'success' },
} satisfies Record<string, { label: string; callback: string; defaultStyle: DefaultStyle }>;
const groupHomeSectionButtons = Object.entries(GROUP_HOME_BUTTONS).map(([id, button]) => ({ id, ...button }));

// Static navigational destinations only: do not accept raw callback data,
// external URLs, or object IDs. Destination handlers still check permissions.
export const BUTTON_DESTINATIONS = {
	home: { label: BUTTON_SECTIONS.home.label, callback: 'm:h', defaultStyle: 'danger', minRole: Role.NORMAL },
	add: { label: BUTTON_SECTIONS.add.label, callback: 'm:a', defaultStyle: 'success', minRole: Role.NORMAL },
	channels: { label: BUTTON_SECTIONS.channels.label, callback: 'm:l', defaultStyle: 'primary', minRole: Role.NORMAL },
	stats: { label: BUTTON_SECTIONS.stats.label, callback: 'm:st', defaultStyle: 'primary', minRole: Role.NORMAL },
	settings: { label: BUTTON_SECTIONS.settings.label, callback: 'm:se', defaultStyle: 'success', minRole: Role.NORMAL },
	help: { label: BUTTON_SECTIONS.help.label, callback: 'm:hp', defaultStyle: 'primary', minRole: Role.NORMAL },
	support: { label: BUTTON_SECTIONS.support.label, callback: 'm:sp', defaultStyle: 'primary', minRole: Role.NORMAL },
	schedule: { label: BUTTON_SECTIONS.schedule.label, callback: 'ps:h', defaultStyle: 'success', minRole: Role.NORMAL },
	schedhelp: { label: BUTTON_SECTIONS.schedhelp.label, callback: 'ps:help', defaultStyle: 'primary', minRole: Role.NORMAL },
	chess: { label: BUTTON_SECTIONS.chess.label, callback: 'cg:h', defaultStyle: 'success', minRole: Role.NORMAL },
	chessstats: { label: BUTTON_SECTIONS.chessstats.label, callback: 'cg:stats', defaultStyle: 'primary', minRole: Role.NORMAL },
	admin: { label: BUTTON_SECTIONS.admin.label, callback: 'm:ad', defaultStyle: 'success', minRole: Role.EXEC_ADMIN },
	users: { label: BUTTON_SECTIONS.users.label, callback: 'admin:list_privileged', defaultStyle: 'primary', minRole: Role.EXEC_ADMIN },
	cron: { label: BUTTON_SECTIONS.cron.label, callback: 'admin:cron', defaultStyle: 'success', minRole: Role.EXEC_ADMIN },
	roles: { label: BUTTON_SECTIONS.roles.label, callback: 'admin:roles', defaultStyle: 'success', minRole: Role.FOUNDER },
} satisfies Record<string, { label: string; callback: string; minRole: number; defaultStyle: DefaultStyle }>;

export type ButtonDestination = keyof typeof BUTTON_DESTINATIONS;

export const isButtonSection = (value: string): value is ButtonSection => Object.prototype.hasOwnProperty.call(BUTTON_SECTIONS, value);
export const isButtonDestination = (value: string): value is ButtonDestination =>
	Object.prototype.hasOwnProperty.call(BUTTON_DESTINATIONS, value);
const groupChessSectionButtons: readonly SectionButton[] = [
	...BUTTON_SECTIONS.chess.buttons.map((button) => (button.id === 'two' ? { ...button, label: '👥 کنترل هر دو رنگ' } : button)),
	{ id: 'duel', label: '👥 دو نفره در گروه', callback: GROUP_DUEL_START },
	{ id: 'duelresume', label: '▶️ ادامهٔ بازی دونفره', callback: GROUP_DUEL_RESUME },
];

export const sectionButtons = (section: ButtonSection, scope: ButtonScope): readonly SectionButton[] => {
	if (scope === 'g' && section === 'home') return groupHomeSectionButtons;
	if (scope === 'g' && section === 'chess') return groupChessSectionButtons;
	if (scope === 'g' && section === 'help') return []; // The group help screen has only fixed navigation.
	return BUTTON_SECTIONS[section].buttons;
};

const keyboardSections = new WeakMap<InlineKeyboard, ButtonSection>();

export function sectionKeyboard(section: ButtonSection): InlineKeyboard {
	const keyboard = new InlineKeyboard();
	keyboardSections.set(keyboard, section);
	return keyboard;
}

export function keyboardSection(keyboard: InlineKeyboard): ButtonSection | undefined {
	return keyboardSections.get(keyboard);
}

export function matchSectionButton(section: ButtonSection, scope: ButtonScope, callback: string): SectionButton | undefined {
	return sectionButtons(section, scope).find((button) =>
		typeof button.callback === 'string' ? button.callback === callback : button.callback.test(callback),
	);
}
