import { InlineKeyboard } from 'grammy';
import type { InlineKeyboardButton } from 'grammy/types';
import { DEFAULT_CRON_NOTIFY_STATE } from '../../core/settings/cronNotify.js';
import { Role } from '../constants/roles.js';
import { matchSectionButton, sectionKeyboard, type ButtonScope, type ButtonSection } from './buttonSections.js';
import { chessHomeKeyboard } from './chessScreens.js';
import { channelScheduleKeyboard, queueKeyboard, schedulerHomeKeyboard } from './schedulerScreens.js';
import {
	addChannelKeyboard,
	adminHubKeyboard,
	channelDetailKeyboard,
	channelSkipKeyboard,
	channelSuffixKeyboard,
	channelsListKeyboard,
	cronNotifyKeyboard,
	groupHomeKeyboard,
	helpKeyboard,
	homeKeyboard,
	settingsKeyboard,
	statsKeyboard,
	supportKeyboard,
} from './screens.js';

// No actual channel, posts, user list, or game is needed to edit a layout.
// Conditional controls are shown so they can be configured before being enabled.
const SAMPLE_CHANNEL = {
	channel_id: -1,
	title: 'کانال نمونه',
	username: null,
	owner_id: null,
	registered_by: 0,
	official_suffix: null,
	official_suffix_entities: null,
	suffix_skip_marker: null,
};

export function layoutTemplate(scope: ButtonScope, section: ButtonSection): InlineKeyboard {
	switch (section) {
		case 'home':
			return scope === 'g' ? groupHomeKeyboard({ chess: true, echo: true, help: true }, true) : homeKeyboard(Role.FOUNDER);
		case 'add':
			return addChannelKeyboard();
		case 'channels':
			return channelsListKeyboard([SAMPLE_CHANNEL]);
		case 'channel':
			return channelDetailKeyboard(SAMPLE_CHANNEL.channel_id);
		case 'suffix':
			return channelSuffixKeyboard(SAMPLE_CHANNEL.channel_id);
		case 'skip':
			return channelSkipKeyboard(SAMPLE_CHANNEL.channel_id);
		case 'stats':
			return statsKeyboard();
		case 'settings':
			return settingsKeyboard();
		case 'help':
			return scope === 'g' ? sectionKeyboard('help').text('🏠 منوی گروه', 'g:home').danger() : helpKeyboard();
		case 'support':
			return supportKeyboard();
		case 'admin':
			return adminHubKeyboard(Role.FOUNDER, true);
		case 'roles':
			return sectionKeyboard('roles')
				.text('📋 لیست ادمین‌ها/VIP', 'admin:list_privileged')
				.primary()
				.row()
				.text('« پنل مدیریت', 'm:ad')
				.danger()
				.text('🏠 منوی اصلی', 'm:h')
				.danger();
		case 'users':
			return sectionKeyboard('users').text('« بازگشت', 'm:ad').danger().text('🏠 منوی اصلی', 'm:h').danger();
		case 'cron':
			return cronNotifyKeyboard(DEFAULT_CRON_NOTIFY_STATE);
		case 'schedule':
			return schedulerHomeKeyboard([{ id: SAMPLE_CHANNEL.channel_id, title: SAMPLE_CHANNEL.title, pending: 0 }]);
		case 'schedhelp':
			return sectionKeyboard('schedhelp').text('🔙 بازگشت', 'ps:h').danger().text('🏠 منو', 'm:h').danger();
		case 'schedchan':
			return channelScheduleKeyboard({
				channelId: SAMPLE_CHANNEL.channel_id,
				title: SAMPLE_CHANNEL.title,
				rules: [],
				pending: 0,
				lastPublishedAt: null,
				now: 0,
				xSources: true,
			});
		case 'queue':
			return queueKeyboard([], SAMPLE_CHANNEL.channel_id);
		case 'chess':
			return chessHomeKeyboard({ hasActiveGame: true, hasDuel: scope === 'g', group: scope === 'g', groupStats: true });
		case 'chessstats':
			return sectionKeyboard('chessstats').text('🔙 بازگشت', 'cg:h').danger();
	}
}

const routes = new Map<string, ButtonSection>([
	['g:home', 'home'],
	['m:h', 'home'],
	['m:a', 'add'],
	['m:l', 'channels'],
	[`m:c:${SAMPLE_CHANNEL.channel_id}`, 'channel'],
	[`m:cs:${SAMPLE_CHANNEL.channel_id}`, 'suffix'],
	[`m:sk:${SAMPLE_CHANNEL.channel_id}`, 'skip'],
	['m:st', 'stats'],
	['m:se', 'settings'],
	['m:hp', 'help'],
	['g:help', 'help'],
	['m:sp', 'support'],
	['m:ad', 'admin'],
	['admin:roles', 'roles'],
	['admin:list_privileged', 'users'],
	['admin:cron', 'cron'],
	['ps:h', 'schedule'],
	['ps:help', 'schedhelp'],
	[`ps:c:${SAMPLE_CHANNEL.channel_id}`, 'schedchan'],
	[`ps:q:${SAMPLE_CHANNEL.channel_id}`, 'queue'],
	['cg:h', 'chess'],
	['cg:stats', 'chessstats'],
]);

export const previewCallback = (scope: ButtonScope, section: ButtonSection) => `bm:v:${scope}:${section}`;
export const EXIT_BUTTON = 'خروج';

export function layoutPreviewKeyboard(
	scope: ButtonScope,
	section: ButtonSection,
	template: InlineKeyboard,
	customized: InlineKeyboard,
	builtIn: Readonly<Record<string, { hidden?: boolean; label?: string; style?: InlineKeyboardButton['style'] }>>,
): InlineKeyboard {
	const linked = new Set<ButtonSection>();
	const kb = new InlineKeyboard(
		customized.inline_keyboard
			.map((row) =>
				row.flatMap((button) => {
					if (!('callback_data' in button)) return [];
					const target = routes.get(button.callback_data);
					if (target) linked.add(target);
					return [{ ...button, callback_data: target ? previewCallback(scope, target) : 'bm:i' }];
				}),
			)
			.filter((row) => row.length > 0),
	);
	// Keep a route to a child section even when the visible link was hidden.
	for (const button of template.inline_keyboard.flat()) {
		if (!('callback_data' in button)) continue;
		const target = routes.get(button.callback_data);
		const item = matchSectionButton(section, scope, button.callback_data);
		if (!target || linked.has(target) || !item || !builtIn[item.id]?.hidden) continue;
		kb.row()
			.text(`🙈 ${builtIn[item.id]?.label ?? button.text} (مسیر پنهان)`, previewCallback(scope, target))
			.style(builtIn[item.id]?.style ?? button.style);
		linked.add(target);
	}
	// Group support is a valid shortcut destination, but not on the default group home.
	if (scope === 'g' && section === 'help' && !linked.has('support'))
		kb.row().text('📞 پشتیبانی (مقصد میان‌بر)', previewCallback(scope, 'support')).primary();
	if (section === 'home') kb.row().text('« انتخاب محیط', 'bm').danger();
	return kb.row().text('تغییر دکمه', `bm:s:${scope}:${section}`).success().text(EXIT_BUTTON, 'bm:e').danger();
}
