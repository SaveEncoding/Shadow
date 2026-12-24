import type { WebImageMode } from '../db/settings.js';
import type { GroupVisibility } from '../db/groupVisibility.js';
import { GROUP_HOME_BUTTONS, sectionKeyboard } from './buttonSections.js';
import { InlineKeyboard } from 'grammy';
import { escapeHtml } from '../../core/text/escape.js';
import { CRON_NOTIFY_KEYS, isCronNotifyEnabled, type CronNotifyKey, type CronNotifyState } from '../../core/settings/cronNotify.js';
import { Role, roleLabel } from '../constants/roles.js';

/**
 * شکلی از ردیف `channels` که این صفحه‌ها لازم دارند.
 * عمداً محلی است (نه `ChannelRow` از لایه‌ی db) تا `ui` به `db` وابسته نشود؛
 * از نظر ساختاری با ردیف واقعی سازگار است.
 */
export interface ChannelLike {
	channel_id: number;
	title: string;
	username: string | null;
	owner_id: number | null;
	registered_by: number;
	official_suffix: string | null;
	official_suffix_entities: string | null;
	suffix_skip_marker: string | null;
}

/** دو نوع ورودی «منتظر متن» که UI می‌شناسد */
export type PendingKind = 'suffix' | 'skip';

/** آمار نقش‌ها برای صفحه‌ی آمار */
export interface RoleStatsView {
	/** برچسب هر سطح نقش (RoleLabel) */
	labels?: Record<string, string>;
	counts: Record<string, number>;
	total: number;
}

export interface StatsInfo {
	channelCount: number;
	roleStats?: RoleStatsView | null;
	userRole: number;
}

export function homeText(userRole: number = Role.NORMAL): string {
	const roleLine = userRole >= Role.EXEC_ADMIN ? `\nسطح دسترسی شما: <b>${roleLabel(userRole)}</b>` : '';
	return `🏠 <b>منوی اصلی</b>${roleLine}\n\n` + `یکی از گزینه‌ها را انتخاب کنید.\n` + `<i>پیمایش داخل همین پیام انجام می‌شود.</i>`;
}

export function homeKeyboard(userRole: number = Role.NORMAL): InlineKeyboard {
	const kb = sectionKeyboard('home')
		.text('➕ ثبت کانال', 'm:a')
		.success()
		.text('📋 کانال‌های من', 'm:l')
		.primary()
		.row()
		.text('♟ شطرنج', 'cg:h')
		.success()
		.text('📅 زمان‌بندی پست', 'ps:h')
		.success()
		.row()
		.text('🎬 زیرنویس و ویدیو', 'm:soon:media')
		.primary()
		.row()
		.text('📈 آمار', 'm:st')
		.primary()
		.text('⚙️ تنظیمات', 'm:se')
		.success()
		.row()
		.text('ℹ️ راهنما', 'm:hp')
		.primary()
		.text('📞 پشتیبانی', 'm:sp')
		.primary()
		.row()
		.text('🤝 مشارکت در اتحادیه', 'ap:h')
		.primary();

	if (userRole >= Role.EXEC_ADMIN) {
		kb.row().text('🛡 پنل مدیریت', 'm:ad').success();
	}
	return kb;
}

export function groupHomeKeyboard(visibility: GroupVisibility, manager: boolean): InlineKeyboard {
	const kb = sectionKeyboard('home');
	const add = (...ids: (keyof typeof GROUP_HOME_BUTTONS)[]) => {
		for (const id of ids) {
			const { label, callback, defaultStyle } = GROUP_HOME_BUTTONS[id];
			kb.text(label, callback).style(defaultStyle);
		}
	};
	if (visibility.chess) add('chess');
	if (visibility.echo) add('echo');
	if (visibility.help) {
		if (visibility.chess || visibility.echo) kb.row();
		add('help');
	}
	if (manager) {
		if (visibility.chess || visibility.echo || visibility.help) kb.row();
		add('channels', 'add');
		kb.row();
		add('schedule');
		kb.row();
		add('stats', 'settings');
		kb.row();
		add('admin');
	}
	return kb;
}

export function addChannelText(): string {
	return (
		`➕ <b>ثبت کانال جدید</b>\n\n` +
		`<b>مرحله ۱:</b> بات را به‌عنوان <b>ادمین</b> به کانال اضافه کنید ` +
		`(حداقل دسترسی ویرایش پیام برای پسوند خودکار).\n\n` +
		`<b>مرحله ۲:</b> یک پست از همان کانال را به همین چت <b>فوروارد</b> کنید.\n\n` +
		`بات خودش بررسی می‌کند:\n` +
		`• آیا شما ادمین/مالک کانال هستید؟\n` +
		`• آیا کانال قبلاً ثبت شده؟\n\n` +
		`<i>ثبت با لینک/یوزرنیم به‌زودی اضافه می‌شود؛ فعلاً فقط فوروارد.</i>`
	);
}

export function addChannelKeyboard(): InlineKeyboard {
	return sectionKeyboard('add').text('🏠 منوی اصلی', 'm:h').danger();
}

export function channelsListText(channels: readonly ChannelLike[], userId: number): string {
	if (!channels.length) {
		return `📋 <b>کانال‌های من</b>\n\n` + `هنوز کانالی ثبت نکرده‌اید.\n` + `از «ثبت کانال» یک پست فوروارد کنید.`;
	}
	let t = `📋 <b>کانال‌های من</b> <i>(${channels.length})</i>\n\nیکی را انتخاب کنید:\n`;
	for (const ch of channels) {
		const un = ch.username ? `@${ch.username}` : 'خصوصی';
		const badge = ch.owner_id === userId ? '👑' : ch.registered_by === userId ? '📌' : '🛡';
		const sfx = ch.official_suffix ? ' · ✍️' : '';
		t += `${badge} <b>${escapeHtml(ch.title)}</b> (${un})${sfx}\n`;
	}
	t += `\n<i>✍️ = پسوند رسمی تنظیم شده</i>`;
	return t;
}

export function channelsListKeyboard(channels: readonly ChannelLike[]): InlineKeyboard {
	const kb = sectionKeyboard('channels');
	for (const ch of channels) {
		const label = truncate(ch.title || String(ch.channel_id), 28);
		kb.text(label, `m:c:${ch.channel_id}`).primary().row();
	}
	kb.text('➕ ثبت کانال', 'm:a').success().text('🏠 منوی اصلی', 'm:h').danger();
	return kb;
}

export function channelDetailText(ch: ChannelLike, userId: number): string {
	const un = ch.username ? `@${ch.username}` : '— (خصوصی)';
	const role = ch.owner_id === userId ? 'مالک' : ch.registered_by === userId ? 'ثبت‌کننده' : 'ادمین';
	const sfx = ch.official_suffix ? escapeHtml(String(ch.official_suffix).slice(0, 120)) : '<i>تنظیم نشده</i>';
	const marker = ch.suffix_skip_marker ? `<code>${escapeHtml(ch.suffix_skip_marker)}</code>` : '<i>تنظیم نشده</i>';

	return (
		`📺 <b>${escapeHtml(ch.title)}</b>\n\n` +
		`شناسه: <code>${ch.channel_id}</code>\n` +
		`یوزرنیم: ${un}\n` +
		`نقش شما: <b>${role}</b>\n\n` +
		`✍️ پسوند رسمی:\n${sfx}\n\n` +
		`⏭ مارکر رد خودکار:\n${marker}\n\n` +
		`<i>گزینه‌های خاکستری = هنوز پیاده‌سازی نشده‌اند.</i>`
	);
}

export function channelDetailKeyboard(channelId: number | string): InlineKeyboard {
	return sectionKeyboard('channel')
		.text('✍️ پسوند رسمی', `m:cs:${channelId}`)
		.success()
		.text('⏭ مارکر رد', `m:sk:${channelId}`)
		.success()
		.row()
		.text('✏️ ویرایش اطلاعات', 'm:soon:edit')
		.primary()
		.text('⚙️ تنظیمات پیشرفته', 'm:soon:adv')
		.primary()
		.row()
		.text('📊 آمار کانال', 'm:soon:chstat')
		.primary()
		.text('🗑 حذف', 'm:soon:del')
		.primary()
		.row()
		.text('« لیست کانال‌ها', 'm:l')
		.danger()
		.text('🏠 منوی اصلی', 'm:h')
		.danger();
}

export function channelSuffixHelpText(ch: ChannelLike): string {
	let current = ch.official_suffix ? escapeHtml(String(ch.official_suffix)) : '<i>خالی</i>';
	if (ch.official_suffix && ch.official_suffix_entities) {
		try {
			const n = JSON.parse(ch.official_suffix_entities)?.length || 0;
			if (n > 0) current += `\n<i>(${n} فرمت ذخیره‌شده)</i>`;
		} catch {
			/* ignore */
		}
	}
	return (
		`✍️ <b>پسوند رسمی</b> — ${escapeHtml(ch.title)}\n\n` +
		`وضعیت فعلی:\n${current}\n\n` +
		`با دکمه‌های زیر تنظیم کنید؛ بعد از «تنظیم پسوند» متن را در چت بفرستید.\n` +
		`<i>فرمت تلگرام (بولد، ایتالیک، اسپویلر، لینک و …) در پسوند ذخیره می‌شود.</i>\n\n` +
		`پس از ذخیره، روی پست‌های جدید/ادیت‌شدهٔ کانال به‌صورت خودکار اعمال می‌شود.`
	);
}

export function channelSuffixKeyboard(channelId: number | string): InlineKeyboard {
	return sectionKeyboard('suffix')
		.text('✏️ تنظیم پسوند', `m:cs:set:${channelId}`)
		.success()
		.text('🗑 پاک کردن', `m:cs:clr:${channelId}`)
		.danger()
		.row()
		.text('« بازگشت به کانال', `m:c:${channelId}`)
		.danger()
		.text('🏠 منوی اصلی', 'm:h')
		.danger();
}

export function channelSkipHelpText(ch: ChannelLike): string {
	const current = ch.suffix_skip_marker ? `<code>${escapeHtml(ch.suffix_skip_marker)}</code>` : '<i>خالی (همه پست‌ها پسوند می‌گیرند)</i>';
	return (
		`⏭ <b>مارکر رد خودکار</b> — ${escapeHtml(ch.title)}\n\n` +
		`وضعیت: ${current}\n\n` +
		`اگر این عبارت در متن/کپشن پست باشد، پسوند خودکار اضافه <b>نمی‌شود</b>.\n\n` +
		`با دکمه «تنظیم مارکر» عبارت را در چت بفرستید (مثلاً <code>#nosuffix</code>).`
	);
}

export function channelSkipKeyboard(channelId: number | string): InlineKeyboard {
	return sectionKeyboard('skip')
		.text('✏️ تنظیم مارکر', `m:sk:set:${channelId}`)
		.success()
		.text('🗑 پاک کردن', `m:sk:clr:${channelId}`)
		.danger()
		.row()
		.text('« بازگشت به کانال', `m:c:${channelId}`)
		.danger()
		.text('🏠 منوی اصلی', 'm:h')
		.danger();
}

export function backToChannelKeyboard(channelId: number | string): InlineKeyboard {
	return new InlineKeyboard().text('« بازگشت به کانال', `m:c:${channelId}`).danger().text('🏠 منوی اصلی', 'm:h').danger();
}

/** Waiting for the user to type the new suffix/marker. */
export function awaitInputText(kind: PendingKind, channelTitle: string): string {
	const label = kind === 'suffix' ? 'پسوند رسمی' : 'مارکر رد';
	return (
		`✏️ <b>در انتظار ${label}</b>\n` +
		`کانال: <b>${escapeHtml(channelTitle)}</b>\n\n` +
		`متن مورد نظر را در یک پیام بفرستید.\n` +
		(kind === 'suffix' ? `<i>می‌توانید متن را بولد/اسپویلر/لینک کنید؛ فرمت ذخیره می‌شود.</i>\n` : '') +
		`<i>برای انصراف از دکمه زیر استفاده کنید (۵ دقیقه مهلت).</i>`
	);
}

export function awaitInputKeyboard(channelId: number | string, kind: PendingKind): InlineKeyboard {
	const cancel = kind === 'suffix' ? `m:cs:x:${channelId}` : `m:sk:x:${channelId}`;
	const back = kind === 'suffix' ? `m:cs:${channelId}` : `m:sk:${channelId}`;
	return new InlineKeyboard().text('❌ انصراف', cancel).danger().row().text('« بازگشت', back).danger().text('🏠 منوی اصلی', 'm:h').danger();
}

export function confirmClearText(kind: PendingKind, channelTitle: string): string {
	const label = kind === 'suffix' ? 'پسوند رسمی' : 'مارکر رد';
	return `⚠️ <b>پاک کردن ${label}</b>\n` + `کانال: <b>${escapeHtml(channelTitle)}</b>\n\n` + `مطمئن هستید؟`;
}

export function confirmClearKeyboard(channelId: number | string, kind: PendingKind): InlineKeyboard {
	const yes = kind === 'suffix' ? `m:cs:clr2:${channelId}` : `m:sk:clr2:${channelId}`;
	const no = kind === 'suffix' ? `m:cs:${channelId}` : `m:sk:${channelId}`;
	return new InlineKeyboard().text('✅ بله، پاک شود', yes).danger().text('خیر', no).danger().row().text('🏠 منوی اصلی', 'm:h').danger();
}

export function statsText(info: StatsInfo): string {
	let t = `📈 <b>آمار</b>\n\n`;
	t += `• کانال‌های شما: <b>${info.channelCount}</b>\n`;
	if (info.roleStats && info.userRole >= Role.EXEC_ADMIN) {
		t += `\n<b>کاربران ربات (بر اساس نقش)</b>\n`;
		for (const [lvl, label] of Object.entries(
			// RoleLabel imported dynamically avoided — inline from stats object keys
			info.roleStats.labels || {},
		)) {
			t += `• ${label}: <b>${info.roleStats.counts[lvl] ?? 0}</b>\n`;
		}
		t += `\nجمع: <b>${info.roleStats.total}</b>`;
	} else {
		t += `\n<i>آمار نقش‌ها فقط برای ادمین‌های ربات نمایش داده می‌شود.</i>`;
	}
	return t;
}

export function statsKeyboard(): InlineKeyboard {
	return sectionKeyboard('stats').text('🏠 منوی اصلی', 'm:h').danger();
}

export function settingsText(): string {
	return (
		`⚙️ <b>تنظیمات</b>\n\n` +
		`<b>در دسترس:</b>\n` +
		`• گپ لاگ خطا (برای ادمین‌ها):\n` +
		`  <code>/seterrorlog</code> در گروه مورد نظر\n` +
		`  <code>/geterrorlog</code>\n` +
		`• خاموش/روشن کردن پیام‌های خودکار کرون: پنل مدیریت → 🔔 اعلان‌های خودکار\n` +
		`• نقش شما: <code>/whoami</code>\n\n` +
		`<b>به‌زودی:</b>\n` +
		`• زبان · اعلان‌های شخصی · مدیریت حساب`
	);
}

export function settingsKeyboard(): InlineKeyboard {
	return sectionKeyboard('settings')
		.text('🌐 زبان', 'm:soon:lang')
		.primary()
		.text('🔔 اعلان‌ها', 'm:soon:notif')
		.primary()
		.row()
		.text('🏠 منوی اصلی', 'm:h')
		.danger();
}

export function helpText(): string {
	return (
		`ℹ️ <b>راهنما</b>\n\n` +
		`<b>ثبت کانال</b>\n` +
		`۱) بات را ادمین کانال کنید\n` +
		`۲) یک پست کانال را به بات فوروارد کنید\n\n` +
		`<b>پسوند رسمی</b>\n` +
		`از «کانال‌های من» → کانال → پسوند رسمی، یا دستور <code>/setsuffix</code>\n\n` +
		`<b>پنل مدیریت</b>\n` +
		`برای ادمین‌های ربات: مدیریت نقش‌ها و آمار کاربران\n\n` +
		`دستورات اختیاری: /start · /whoami · /setsuffix · /setsuffixskip`
	);
}

export function helpKeyboard(): InlineKeyboard {
	return sectionKeyboard('help')
		.text('📚 FAQ', 'm:soon:faq')
		.primary()
		.text('📜 قوانین', 'm:soon:rules')
		.primary()
		.row()
		.text('🏠 منوی اصلی', 'm:h')
		.danger();
}

export function supportText(): string {
	return (
		`📞 <b>پشتیبانی</b>\n\n` +
		`برای گزارش مشکل یا پیشنهاد، به سازنده پیام دهید یا از گپ لاگ خطا (اگر تنظیم شده) استفاده کنید.\n\n` +
		`<i>سیستم تیکت به‌زودی.</i>`
	);
}

export function supportKeyboard(): InlineKeyboard {
	return sectionKeyboard('support').text('🏠 منوی اصلی', 'm:h').danger();
}

export function adminHubText(userRole: number): string {
	return `🛡 <b>پنل مدیریت ربات</b>\n\n` + `سطح شما: <b>${roleLabel(userRole)}</b>\n\n` + `مدیریت نقش کاربران، آمار و تنظیمات سراسری ربات.`;
}

/** Re-export shape used by admin panel keyboard with home back to m:h */
export function adminHubKeyboard(userRole: number, managementSettingsAvailable = false, allianceAvailable = false): InlineKeyboard {
	const kb = sectionKeyboard('admin')
		.text('📈 آمار نقش‌ها', 'm:st')
		.primary()
		.text('📋 کاربران ویژه', 'admin:list_privileged')
		.primary()
		.row();
	if (userRole >= Role.FOUNDER) {
		kb.text('👥 مدیریت نقش‌ها', 'admin:roles').success().row();
	}
	if (allianceAvailable) kb.text('🤝 حالت اتحادیه', 'admin:alliance').success().row();
	kb.text('🔔 اعلان‌های خودکار', 'admin:cron').success().row();
	kb.text('⚙️ تنظیمات', 'm:se').success().row();
	if (managementSettingsAvailable && userRole >= Role.DEVELOPER) {
		kb.text('🖼 کیفیت عکس‌های وب', 'admin:webimage').success().row();
		kb.text('👥 قابلیت‌های عمومی گروه', 'admin:groups').success().row();
		kb.text('🎛 مدیریت دکمه‌ها', 'bm').success().row();
	}
	kb.text('🏠 منوی اصلی', 'm:h').danger();
	return kb;
}

const WEB_IMAGE_LABEL: Record<WebImageMode, string> = { document: '📎 سند بدون فشرده‌سازی', inline: '🖼 عکس داخل پیام (فشرده)' };

export function webImageModeText(mode: WebImageMode): string {
	return [
		'🖼 <b>کیفیت عکس‌های وب</b>',
		'',
		`حالت فعلی: <b>${WEB_IMAGE_LABEL[mode]}</b>`,
		'',
		'• <b>سند:</b> فایل بدون فشرده‌سازی دوباره ارسال می‌شود. در آلبوم ترکیبی، ویدیو هم کنار عکس‌ها به‌صورت فایل می‌آید.',
		'• <b>داخل پیام:</b> عکس و ویدیو داخل پیام نمایش داده می‌شوند، ولی تلگرام ممکن است عکس را کوچک یا فشرده کند.',
		'',
		'در حالت بدون عضویت، پیش‌نمایش عمومی تلگرام ممکن است از فایل اصلی کوچک‌تر باشد.',
		'این تنظیم برای همهٔ مقصدها و پست‌های وبِ دارای عکس، هنگام ارسال اعمال می‌شود. روی فوروارد دستی یا کانال‌هایی که بات در آن‌ها ادمین است اثری ندارد.',
	].join('\n');
}

export function webImageModeKeyboard(mode: WebImageMode): InlineKeyboard {
	const kb = new InlineKeyboard();
	for (const choice of ['document', 'inline'] as const) {
		kb.text(`${choice === mode ? '✓ ' : ''}${WEB_IMAGE_LABEL[choice]}`, `admin:webimage:set:${choice}`)
			.success()
			.row();
	}
	return kb.text('« پنل مدیریت', 'm:ad').danger().text('🏠 منوی اصلی', 'm:h').danger();
}

/** برچسب فارسی هر کرون در صفحه‌ی اعلان‌ها */
export const CRON_NOTIFY_LABEL: Record<CronNotifyKey, string> = {
	cleanup: '🧹 پاک‌سازی روزانه کاربران',
	admin_sync: '🔄 همگام‌سازی ادمین‌های کانال',
};

/**
 * صفحه‌ی «اعلان‌های خودکار» (فقط ادمین‌ها).
 * عمداً صریح می‌نویسیم که فقط پیام خاموش می‌شود، نه خودِ کرون؛ وگرنه ادمین
 * فکر می‌کند با خاموش‌کردن پیام، پاک‌سازی/همگام‌سازی هم متوقف شده است.
 */
export function cronNotifyText(state: CronNotifyState): string {
	const flag = (on: boolean) => (on ? '✅ روشن' : '⛔ خاموش');

	let text = `🔔 <b>اعلان‌های خودکار</b>\n\n`;
	text += `این کلیدها فقط <b>پیام گزارشی در گپ لاگ</b> را خاموش می‌کنند؛\n`;
	text += `خودِ کارهای زمان‌بندی‌شده (پاک‌سازی و همگام‌سازی) طبق برنامه اجرا می‌شوند.\n\n`;
	text += `حالت کلی: <b>${flag(state.master)}</b>\n`;

	if (!state.master) {
		text += `<i>تا وقتی حالت کلی خاموش است، هیچ‌کدام از پیام‌های زیر فرستاده نمی‌شود.</i>\n`;
	}

	for (const key of CRON_NOTIFY_KEYS) {
		const effective = isCronNotifyEnabled(state, key);
		const stored = state.items[key];
		const note = stored && !effective ? ' <i>(فعلاً بی‌اثر: حالت کلی خاموش)</i>' : '';
		text += `• ${CRON_NOTIFY_LABEL[key]}: <b>${flag(stored)}</b>${note}\n`;
	}

	return text;
}

/** دکمه‌های toggle؛ هر دکمه وضعیت فعلی خودش را نشان می‌دهد */
export function cronNotifyKeyboard(state: CronNotifyState): InlineKeyboard {
	const mark = (on: boolean) => (on ? '✅' : '⛔');

	const kb = sectionKeyboard('cron')
		.text(`${mark(state.master)} همه اعلان‌های خودکار`, 'admin:cron:t:master')
		.success()
		.row();

	for (const key of CRON_NOTIFY_KEYS) {
		kb.text(`${mark(state.items[key])} ${CRON_NOTIFY_LABEL[key]}`, `admin:cron:t:${key}`)
			.success()
			.row();
	}

	kb.text('« پنل مدیریت', 'm:ad').danger().text('🏠 منوی اصلی', 'm:h').danger();
	return kb;
}

export function soonText(featureKey: string): string {
	const names: Record<string, string> = {
		edit: 'ویرایش اطلاعات کانال',
		adv: 'تنظیمات پیشرفته / ضد اسپم',
		chstat: 'آمار تفصیلی کانال',
		del: 'حذف کانال از سیستم',
		lang: 'تغییر زبان',
		notif: 'اعلان‌های شخصی',
		faq: 'سوالات متداول',
		rules: 'قوانین استفاده',
	};
	const name = names[featureKey] || 'این قابلیت';
	return `🚧 <b>به‌زودی</b>\n\n` + `${escapeHtml(name)} هنوز در این نسخه فعال نشده است.\n` + `از منوی اصلی به بخش‌های آماده سر بزنید.`;
}

export function soonKeyboard(): InlineKeyboard {
	return new InlineKeyboard().text('🏠 منوی اصلی', 'm:h').danger();
}

function truncate(s: unknown, n: number): string {
	const t = String(s);
	return t.length <= n ? t : t.slice(0, n - 1) + '…';
}
