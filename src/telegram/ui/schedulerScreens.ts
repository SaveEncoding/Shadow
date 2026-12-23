import { sectionKeyboard } from './buttonSections.js';
/**
 * متن و کیبورد فیچر «کپی و زمان‌بندی پست».
 *
 * فقط نمایش: هیچ دسترسی‌ای به D1 یا API تلگرام ندارد، بنابراین بدون شبیه‌سازی بات تست می‌شود.
 * همه‌ی تاریخ‌ها به وقت تهران و شمسی نمایش داده می‌شوند.
 */

import { InlineKeyboard } from 'grammy';
import { escapeHtml } from '../services/telegramService.js';
import { UNCERTAIN_PUBLISH_ERROR, type PostItem, type QueuePost, type SourceRule } from '../../core/schedule/types.js';
import { isValidChannelUsername, publicSourceChannelId } from '../../core/schedule/publicFeed.js';
import { xSourceChannelId } from '../../core/sources/x.js';
import { isUnfetchableUrlError } from '../services/postPublisher.js';
import { hasWebImages } from '../services/webImagePublish.js';
import { DELAY_PRESETS, formatDelay, formatRemaining, formatTehran, previewSnippet, toPersianDigits } from '../../core/schedule/timing.js';

const KIND_LABELS: Record<string, string> = {
	text: '📝 متن',
	photo: '🖼 عکس',
	video: '🎬 ویدیو',
	document: '📄 فایل',
	audio: '🎵 صدا',
	voice: '🎤 ویس',
	animation: '🎞 گیف',
	sticker: '🏷 استیکر',
	unsupported: '⛔️ ناشناخته',
};

const STATUS_LABELS: Record<string, string> = {
	collecting: '⏳ در حال جمع‌آوری',
	scheduled: '🕒 زمان‌بندی‌شده',
	publishing: '🚀 در حال ارسال',
	published: '✅ منتشر شده',
	failed: '⚠️ ناموفق',
	canceled: '🗑 لغو شده',
};

export function kindLabel(kind: string): string {
	return KIND_LABELS[kind] ?? '📦 محتوا';
}

export function statusLabel(status: string): string {
	return STATUS_LABELS[status] ?? status;
}

/** خلاصه‌ی محتوای یک پست در یک خط */
export function describeItems(items: PostItem[], includeSnippet = true): string {
	if (items.length === 0) return 'بدون محتوا';
	if (items.length === 1) {
		const item = items[0]!;
		const snippet = includeSnippet ? previewSnippet(item.text, 40) : null;
		return snippet ? `${kindLabel(item.kind)} — «${escapeHtml(snippet)}»` : kindLabel(item.kind);
	}
	const kinds = new Set(items.map((i) => kindLabel(i.kind)));
	return `🖼 آلبوم ${toPersianDigits(items.length)} آیتمی (${[...kinds].join('، ')})`;
}

// ─────────────────────────── خانه‌ی فیچر ───────────────────────────

export function schedulerHomeText(channels: Array<{ title: string; pending: number }>): string {
	const lines = [
		'📅 <b>کپی و زمان‌بندی پست</b>',
		'',
		'بات پست‌های کانال مبدأ را برمی‌دارد و پس از مدتی که خودت تعیین می‌کنی در کانال مقصد منتشر می‌کند.',
		'',
		'<b>چرا با تأخیر؟</b> تا قبل از انتشار فرصت داشته باشی متن یا کپشن را ویرایش کنی.',
		'',
	];

	if (channels.length === 0) {
		lines.push('هنوز کانالی ثبت نکرده‌ای. اول از «➕ ثبت کانال» کانالت را ثبت کن.');
	} else {
		lines.push('<b>کانال مقصد را انتخاب کن:</b>');
		for (const ch of channels) {
			const badge = ch.pending > 0 ? ` — ${toPersianDigits(ch.pending)} در صف` : '';
			lines.push(`• ${escapeHtml(ch.title)}${badge}`);
		}
	}

	return lines.join('\n');
}

export function schedulerHomeKeyboard(channels: Array<{ id: number; title: string; pending: number }>): InlineKeyboard {
	const kb = sectionKeyboard('schedule');
	for (const ch of channels) {
		const label = ch.pending > 0 ? `📅 ${ch.title} (${toPersianDigits(ch.pending)})` : `📅 ${ch.title}`;
		kb.text(label.slice(0, 60), `ps:c:${ch.id}`).primary().row();
	}
	kb.text('ℹ️ راهنما', 'ps:help').primary().row().text('🏠 منوی اصلی', 'm:h').danger();
	return kb;
}

// ─────────────────────────── صفحه‌ی یک کانال مقصد ───────────────────────────

export interface ChannelScheduleModel {
	channelId: number;
	title: string;
	rules: SourceRule[];
	pending: number;
	lastPublishedAt: number | null;
	now: number;
	/** منابع X روشن است؟ (پیش‌فرض خاموش — تعلیق) */
	xSources?: boolean;
}

/** نام نمایشی منبع: عنوان، وگرنه @یوزرنیم، وگرنه شناسه */
export function sourceName(rule: {
	sourceTitle: string | null;
	sourceUsername: string | null;
	sourceChannelId: number;
	pollUsername?: string | null;
	xHandle?: string | null;
}): string {
	if (rule.xHandle) return `🐦 @${rule.xHandle}`;
	if (rule.pollUsername) return `@${rule.pollUsername}`;
	if (rule.sourceTitle) return rule.sourceTitle;
	if (rule.sourceUsername) return `@${rule.sourceUsername}`;
	return toPersianDigits(rule.sourceChannelId);
}

export function channelScheduleText(model: ChannelScheduleModel): string {
	const lines = [`📅 <b>${escapeHtml(model.title)}</b>`, ''];

	if (model.rules.length === 0) {
		lines.push(
			'هنوز منبعی وصل نشده است.',
			'',
			'<b>منبع</b> یعنی کانالی که بات پست‌هایش را برمی‌دارد. برای فعال‌کردن:',
			'۱. بات را در کانال مبدأ <b>ادمین</b> کن.',
			'۲. روی «➕ افزودن منبع» بزن و یک پست از آن کانال را به همین چت <b>فوروارد</b> کن.',
		);
	} else {
		lines.push('<b>منابع فعال:</b>');
		for (const rule of model.rules) {
			const state = rule.enabled ? '🟢' : '⏸';
			const mode = rule.pollUsername ? ' 🌐 بدون عضویت' : rule.xHandle ? ' 🐦 X' : '';
			lines.push(`${state} ${escapeHtml(sourceName(rule))}${mode} — تأخیر ${formatDelay(rule.delayMinutes)}`);
		}
	}

	lines.push(
		'',
		`🕒 در صف: <b>${toPersianDigits(model.pending)}</b> پست`,
		model.lastPublishedAt ? `✅ آخرین انتشار: ${formatTehran(model.lastPublishedAt)}` : '✅ هنوز چیزی منتشر نشده است.',
	);

	return lines.join('\n');
}

export function channelScheduleKeyboard(model: ChannelScheduleModel): InlineKeyboard {
	const kb = sectionKeyboard('schedchan');

	model.rules.forEach((rule, index) => {
		kb.text(`⏱ تأخیر #${toPersianDigits(index + 1)}`, `ps:dp:r${rule.sourceChannelId}`)
			.success()
			.text(rule.enabled ? '⏸ خاموش' : '▶️ روشن', `ps:tog:${rule.sourceChannelId}`)
			.style(rule.enabled ? 'danger' : 'success')
			.text('🗑 حذف', `ps:rdel:${rule.sourceChannelId}`)
			.danger()
			.row();
	});

	kb.text('➕ افزودن منبع (بات ادمین)', `ps:src:${model.channelId}`)
		.success()
		.row()
		.text('🌐 کانال عمومی (بدون عضویت)', `ps:pubsrc:${model.channelId}`)
		.success();
	// دکمه‌ی X فقط وقتی نمایش داده می‌شود که فیچر روشن باشد (پیش‌فرض: تعلیق)
	if (model.xSources === true) kb.text('🐦 حساب X', `ps:xsrc:${model.channelId}`).success();
	kb.row()
		.text('📥 کپی دستی', `ps:man:${model.channelId}`)
		.success()
		.row()
		.text(`📋 صف (${toPersianDigits(model.pending)})`, `ps:q:${model.channelId}`)
		.primary()
		.row()
		.text('🔙 کانال‌ها', 'ps:h')
		.danger()
		.text('🏠 منو', 'm:h')
		.danger();
	return kb;
}

// ─────────────────────────── افزودن منبع ───────────────────────────

export function addSourceText(targetTitle: string): string {
	return [
		`➕ <b>افزودن منبع برای ${escapeHtml(targetTitle)}</b>`,
		'',
		'<b>مرحله ۱:</b> بات را در کانال مبدأ <b>ادمین</b> کن (دسترسی خواندن پست‌ها کافی است).',
		'',
		'<b>مرحله ۲:</b> یک پست از همان کانال را به همین چت <b>فوروارد</b> کن.',
		'',
		'<i>بات از همان فوروارد می‌فهمد کانال مبدأ کدام است و بررسی می‌کند که ادمینش باشد.</i>',
	].join('\n');
}

export const CUSTOM_DELAY_HEADING = '⏱ تأخیر سفارشی';
export const CUSTOM_DELAY_INSTRUCTIONS = 'در پاسخ به همین پیام مدت را بنویس. عددِ تنها یعنی دقیقه؛ مثل «۹۰» یا «۲ روز و ۳ ساعت».';

export function customDelayPromptText(label: string): string {
	return `${CUSTOM_DELAY_HEADING}\n${label}\n${CUSTOM_DELAY_INSTRUCTIONS}\nبرای لغو، در پاسخ \u2066/cancel\u2069 را بفرست.`;
}

export function addSourceKeyboard(channelId: number): InlineKeyboard {
	const kb = new InlineKeyboard();
	for (const minutes of [15, 30, 60]) {
		kb.text(`⏱ ${formatDelay(minutes)}`, `ps:sd:${channelId}:${minutes}`).success();
	}
	kb.row()
		.text('۲ روز', `ps:sd:${channelId}:2880`)
		.success()
		.text('۷ روز', `ps:sd:${channelId}:10080`)
		.success()
		.row()
		.text(CUSTOM_DELAY_HEADING, `ps:dc:s${channelId}`)
		.success()
		.row()
		.text('🔙 بازگشت', `ps:c:${channelId}`)
		.danger();
	return kb;
}

export function addSourceDelayText(targetTitle: string, minutes: number): string {
	return [
		`⏱ <b>تأخیر پیش‌فرض</b> — ${escapeHtml(targetTitle)}`,
		'',
		`پست‌های جدید پس از <b>${formatDelay(minutes)}</b> منتشر می‌شوند.`,
		'',
		'در این فاصله می‌توانی متن را ویرایش کنی، زمان را جابه‌جا کنی یا پست را لغو کنی.',
	].join('\n');
}

export function manualCaptureText(targetTitle: string, delayMinutes: number): string {
	return [
		`📥 <b>کپی دستی</b> — ${escapeHtml(targetTitle)}`,
		'',
		'یک پست از هر کانالی را به همین چت <b>فوروارد</b> کن (یا خودت بفرست).',
		'برای حفظ فایل اصلی عکس، آن را به شکل <b>فایل</b> بفرست یا فوروارد کن. عکس عادی با کیفیتی که تلگرام در اختیار بات می‌گذارد کپی می‌شود.',
		'',
		`پس از ${formatDelay(delayMinutes)} در کانال مقصد منتشر می‌شود.`,
		'',
		'<i>محدودیت: عکس، ویدیو، فایل، صدا، ویس، گیف، استیکر و متن. نظرسنجی و موقعیت مکانی پشتیبانی نمی‌شوند.</i>',
	].join('\n');
}

export function manualCaptureKeyboard(channelId: number): InlineKeyboard {
	return new InlineKeyboard().text('🔙 بازگشت', `ps:c:${channelId}`).danger();
}

// ─────────────────── کانال عمومی (بدون عضویت بات) ───────────────────

export function publicSourceText(targetTitle: string): string {
	return [
		`🌐 <b>کانال عمومی برای ${escapeHtml(targetTitle)}</b>`,
		'',
		'آدرس کانال عمومی را بفرست (مثلاً <code>@my_channel</code> یا <code>my_channel</code>).',
		'',
		'<b>در این حالت بات لازم نیست عضو یا ادمین کانال مبدأ باشد.</b>',
		'پست‌ها از پیش‌نمایش عمومی وب تلگرام (<code>t.me/s/…</code>) خوانده می‌شوند.',
		'',
		'<b>محدودیت‌ها:</b>',
		'• فقط کانال <b>عمومی</b> (دارای @username) — کانال خصوصی پیش‌نمایش ندارد.',
		'• فقط پست‌های <b>تازه</b>: کانال از لحظه‌ی اتصال به بعد پایش می‌شود.',
		'• هر دقیقه چک می‌شود؛ شاید یکی دو دقیقه تأخیر اضافه پیدا کند.',
		'• متن و عکس و ویدیوی کوچک بله؛ فایل، ویس، استیکر و نظرسنجی نه.',
		'• پیش‌نمایش عمومی ممکن است از فایل اصلی کوچک‌تر باشد. مدیر ربات می‌تواند بین ارسال عکس داخل پیام و ارسال به‌شکل سند جابه‌جا شود.',
		'',
		'<i>برای انصراف /cancel را بفرست.</i>',
	].join('\n');
}

export function publicSourceKeyboard(channelId: number): InlineKeyboard {
	return new InlineKeyboard().text('🔙 بازگشت', `ps:c:${channelId}`).danger();
}

export function publicSourceAddedText(sourceTitle: string, targetTitle: string, delayMinutes: number): string {
	return [
		`✅ کانال <b>${escapeHtml(sourceTitle)}</b> به «${escapeHtml(targetTitle)}» وصل شد.`,
		'',
		`از این به بعد پست‌های تازه‌اش پس از <b>${formatDelay(delayMinutes)}</b> در کانال مقصد منتشر می‌شوند.`,
		'',
		'<i>خانه‌ی کانال را برای تغییر تأخیر یا قطع این منبع می‌توانی باز کنی.</i>',
	].join('\n');
}

// ─────────────────────────── حساب X (توییتر) ───────────────────────────

export function xSourceText(targetTitle: string): string {
	return [
		`🐦 <b>حساب X برای ${escapeHtml(targetTitle)}</b>`,
		'',
		'آدرس حساب X را بفرست (مثلاً <code>@openai</code> یا <code>x.com/openai</code>).',
		'',
		'از این به بعد هر پستی که آن حساب منتشر کند (متن، عکس و آلبوم) با تأخیر در کانال مقصد می‌نشیند و می‌توانی اول ویرایشش کنی.',
		'',
		'<b>نکته‌های مهم:</b>',
		'• X دسترسی رایگان ندارد؛ سرور باید کلید API یا پل RSS داشته باشد (اگر نداشته باشد، همین‌جا به تو می‌گوید).',
		'• هر حساب حداکثر هر ۵ دقیقه یک‌بار خوانده می‌شود (کنترل هزینه).',
		'• فقط پست‌های <b>تازه</b>؛ آرشیو حساب کپی نمی‌شود.',
		'• عکس‌ها کامل می‌آیند؛ ویدیو در X فقط HLS است و تلگرام نمی‌تواند بردارد، پس لینک اصل پست به متن اضافه می‌شود.',
		'',
		'<i>برای انصراف /cancel را بفرست.</i>',
	].join('\n');
}

export function xSourceKeyboard(channelId: number): InlineKeyboard {
	return new InlineKeyboard().text('🔙 بازگشت', `ps:c:${channelId}`).danger();
}

export function xSourceAddedText(handle: string, targetTitle: string, delayMinutes: number): string {
	return [
		`✅ حساب X <b>@${escapeHtml(handle)}</b> به «${escapeHtml(targetTitle)}» وصل شد.`,
		'',
		`از این به بعد پست‌های تازه‌اش حداکثر با ~۵ دقیقه تأخیر برداشته و پس از <b>${formatDelay(delayMinutes)}</b> در کانال مقصد منتشر می‌شوند.`,
		'',
		'<i>تا اولین پست تازه، صف خالی می‌ماند.</i>',
	].join('\n');
}

// ─────────────────────────── انتخاب تأخیر ───────────────────────────

/**
 * @param scope `r<sourceChannelId>` برای یک قانون، `p<postId>` برای جابه‌جایی یک پست
 */
export function delayPickerText(scopeKind: 'rule' | 'post', currentMinutes: number | null, now: number): string {
	const lines = [scopeKind === 'rule' ? '⏱ <b>تأخیر انتشار</b>' : '⏰ <b>زمان انتشار را تغییر بده</b>', ''];
	if (scopeKind === 'rule') {
		lines.push(
			'هر پست جدید مبدأ، این مدت بعد منتشر می‌شود.',
			'',
			currentMinutes !== null ? `مقدار فعلی: <b>${formatDelay(currentMinutes)}</b>` : '',
			'',
			'<i>این تغییر فقط برای پست‌های تازه است. برای جابه‌جایی پستِ در صف، از «⏰ تغییر زمان» استفاده کن.</i>',
		);
	} else {
		lines.push('فاصلهٔ زمانی تا انتشار را از همین لحظه انتخاب کن:');
	}
	return lines.filter(Boolean).join('\n');
}

export function delayPickerKeyboard(scope: string, scopeKind: 'rule' | 'post'): InlineKeyboard {
	const kb = new InlineKeyboard();
	DELAY_PRESETS.forEach((preset, index) => {
		kb.text(preset.label, `ps:ds:${scope}:${preset.minutes}`).success();
		if (index % 2 === 1) kb.row();
	});
	if (DELAY_PRESETS.length % 2 === 1) kb.row();
	kb.text(CUSTOM_DELAY_HEADING, `ps:dc:${scope}`).success().row();
	kb.text('🔙 بازگشت', scopeKind === 'rule' ? 'ps:h' : `ps:p:${scope.slice(1)}`).danger();
	return kb;
}

// ─────────────────────────── صف و جزئیات پست ───────────────────────────

export function queueText(posts: QueuePost[], channelTitle: string, now: number): string {
	const lines = [`📋 <b>صف انتشار</b> — ${escapeHtml(channelTitle)}`, ''];

	if (posts.length === 0) {
		lines.push('صف خالی است. هر پست تازه‌ای که از منبع برسد اینجا نمایش داده می‌شود.');
		return lines.join('\n');
	}

	posts.forEach((post, index) => {
		const when = post.status === 'scheduled' ? formatTehran(post.publishAt) : statusLabel(post.status);
		const remaining = post.status === 'scheduled' ? ` (${formatRemaining(post.publishAt, now)})` : '';
		lines.push(`${toPersianDigits(index + 1)}. ${describeItems(post.items)}`);
		lines.push(`   ${when}${remaining}`);
	});

	return lines.join('\n');
}

export function queueKeyboard(posts: QueuePost[], channelId: number): InlineKeyboard {
	const kb = sectionKeyboard('queue');
	for (const post of posts) {
		const snippet = previewSnippet(post.items.map((i) => i.text ?? '').join(' '), 24) || kindLabel(post.items[0]?.kind ?? 'text');
		kb.text(`🔎 ${snippet}`.slice(0, 58), `ps:p:${post.id}`).primary().row();
	}
	kb.text('🔙 بازگشت', `ps:c:${channelId}`).danger();
	return kb;
}

export function postDetailText(post: QueuePost, channelTitle: string, now: number, showDiagnostics = true): string {
	const lines = ['🔎 <b>جزئیات پست</b>', '', `${statusLabel(post.status)} — مقصد: <b>${escapeHtml(channelTitle)}</b>`];

	if (post.status === 'scheduled' || post.status === 'collecting') {
		lines.push(`⏰ ${formatTehran(post.publishAt)}`);
		lines.push(`⏳ ${formatRemaining(post.publishAt, now)}`);
	}
	if (post.status === 'published' && post.publishedAt) {
		lines.push(`✅ منتشر شده در ${formatTehran(post.publishedAt)}`);
	}
	if (post.status === 'failed' && post.lastError) {
		lines.push(
			showDiagnostics
				? `⚠️ خطا: <code>${escapeHtml(post.lastError.slice(0, 200))}</code>`
				: '⚠️ انتشار انجام نشد. برای جزئیات خطا، صف را در چت خصوصی باز کنید.',
		);
	}

	if (post.sourceChannelId) {
		lines.push(`👤 منبع: ${escapeHtml(post.sourceTitle ?? (post.sourceUsername ? `@${post.sourceUsername}` : 'کانال مبدأ'))}`);
	} else {
		lines.push('👤 منبع: کپی دستی');
	}

	lines.push('', `<b>محتوا</b> (${describeItems(post.items)})`);

	const primary = post.items.find((item) => (item.text ?? '').trim().length > 0);
	if (primary?.text) {
		const text = primary.text.length > 900 ? `${primary.text.slice(0, 900)}…` : primary.text;
		// متن کاربر ممکن است HTML داشته باشد؛ با <code> امن نمایش داده می‌شود.
		lines.push('', `<code>${escapeHtml(text)}</code>`);
	} else {
		lines.push('', '<i>این پست متن یا کپشن ندارد.</i>');
	}

	if (post.edited) lines.push('', '✏️ <i>این پست توسط ادمین ویرایش شده است.</i>');

	return lines.join('\n');
}

export function postDetailKeyboard(post: QueuePost, now: number): InlineKeyboard {
	const kb = new InlineKeyboard();
	const active = post.status === 'scheduled' || post.status === 'collecting' || post.status === 'failed';

	if (active) {
		const uncertain = post.lastError === UNCERTAIN_PUBLISH_ERROR;
		const collecting = post.mediaGroupId !== null && (post.status === 'collecting' || (post.finalizeAt !== null && post.finalizeAt > now));
		if (!uncertain && !collecting) kb.text('✅ انتشار الان', `ps:pub:${post.id}`).success().row();
		const hasText = post.items.some((item) => (item.text ?? '').length > 0 || item.kind === 'text');
		if (hasText) {
			kb.text('✏️ ویرایش متن', `ps:txt:${post.id}`).success().row();
		}
		if (!uncertain && !collecting) kb.text('⏰ تغییر زمان', `ps:dp:p${post.id}`).success();
		kb.text('🗑 انصراف', `ps:del:${post.id}`).danger().row();
	}

	kb.text('👁 پیش‌نمایش اصل پست', `ps:view:${post.id}`).primary().row();
	kb.text('🔙 صف', `ps:q:${post.targetChannelId}`).danger().text('🏠 منو', 'm:h').danger();
	return kb;
}

export function awaitingEditText(field: 'text' | 'caption', currentText: string | null): string {
	const what = field === 'text' ? 'متن جدید پست' : 'کپشن جدید';
	const lines = [`✏️ <b>${what}</b> را بفرست.`, '', 'می‌توانی از بولد، ایتالیک، لینک و اسپویلر استفاده کنی؛ قالب‌بندی حفظ می‌شود.'];
	if (currentText) {
		lines.push('', 'متن فعلی:', `<code>${escapeHtml(currentText.slice(0, 600))}</code>`);
	}
	lines.push('', '<i>برای انصراف دستور /cancel را بفرست.</i>');
	return lines.join('\n');
}

export function awaitingEditKeyboard(postId: number): InlineKeyboard {
	return new InlineKeyboard().text('✖️ انصراف', `ps:txtcancel:${postId}`).danger();
}

// ─────────────────────────── اعلان‌ها ───────────────────────────

export function queuedNotificationText(post: QueuePost, channelTitle: string, now: number): string {
	const lines = [
		'📥 <b>پست تازه در صف</b>',
		'',
		describeItems(post.items),
		'',
		`مقصد: <b>${escapeHtml(channelTitle)}</b>`,
		`⏰ انتشار: ${formatTehran(post.publishAt)}`,
		`⏳ ${formatRemaining(post.publishAt, now)}`,
		'',
		'تا قبل از انتشار می‌توانی ویرایش کنی، زمان را عوض کنی یا لغو کنی.',
	];
	const username = post.sourceUsername;
	if (username && post.sourceChannelId === publicSourceChannelId(username) && hasWebImages(post)) {
		lines.push('', '⚠️ عکس از پیش‌نمایش عمومی تلگرام است؛ ممکن است از فایل اصلی کوچک‌تر باشد.');
	}
	return lines.join('\n');
}

export function publishedNotificationText(post: QueuePost, channelTitle: string, link: string | null, note: string | null = null): string {
	const lines = ['✅ <b>منتشر شد</b>', '', describeItems(post.items), '', `مقصد: <b>${escapeHtml(channelTitle)}</b>`];
	if (post.publishedAt) lines.push(`🕒 ${formatTehran(post.publishedAt)}`);
	if (link) lines.push('', `🔗 ${link}`);
	// پست منتشر شده ولی کامل نبوده (مثلاً یک آیتم آلبوم حذف شده)؛ ادمین باید بداند
	if (note) lines.push('', `⚠️ ${escapeHtml(note)}`);
	return lines.join('\n');
}

// Build a public post link from queue metadata, never from a media URL or caption.
function publicOriginLink(post: QueuePost): string | null {
	const username = post.sourceUsername?.replace(/^@/, '');
	const item = post.items[0];
	if (!username || !isValidChannelUsername(username) || !item || !Number.isSafeInteger(item.sourceMessageId)) return null;

	let messageId = item.sourceMessageId;
	if (post.sourceChannelId > -1_000_000_000_000) {
		// Web media stores the real message ID * 1000 + index; web text stores the ID directly.
		// Do not mistake manual posts or hashed X IDs for a public Telegram post.
		if (post.sourceChannelId !== publicSourceChannelId(username) || post.sourceChannelId === xSourceChannelId(username)) return null;
		if (item.kind !== 'text') messageId = Math.floor(messageId / 1000);
	}

	return messageId > 0 ? `https://t.me/${username}/${messageId}` : null;
}

// Only emit fixed diagnostic labels. Raw API errors can contain URLs, credentials or user data.
function publishFailureLabel(error: string | null, code: number | null, kind: 'publish' | 'unsupported' | 'stuck'): string {
	if (kind === 'unsupported') return 'محتوای پست قابل ارسال نیست.';
	if (kind === 'stuck') return 'انتشار نیمه‌تمام ماند؛ وضعیت کانال مقصد را بررسی کن.';
	const mediaCode = error?.match(/\bWEBPAGE_(?:CURL_FAILED|MEDIA_EMPTY|NOT_FOUND|URL_INVALID)\b/i)?.[0];
	if (mediaCode) return mediaCode.toUpperCase();
	if (isUnfetchableUrlError(error)) return 'failed to get HTTP URL content';
	if (code === 403 || /bot is not a member|not enough rights|chat write forbidden/i.test(error ?? '')) return 'تلگرام اجازهٔ ارسال نداد.';
	if (code === 429) return 'تلگرام موقتاً ارسال را محدود کرد (429).';
	if (code !== null && code >= 500 && code < 600) return 'خطای موقت سرور تلگرام.';
	return 'جزئیات امنی برای نمایش ثبت نشده است.';
}

export function failedNotificationText(
	post: QueuePost,
	channelTitle: string,
	failure: { at: number; kind?: 'publish' | 'unsupported' | 'stuck'; errorCode?: number | null; mediaHint?: string | null },
): string {
	const kind = failure.kind ?? 'publish';
	const code = failure.errorCode ?? null;
	const origin = publicOriginLink(post);
	const time = new Date(failure.at * 1000).toISOString().slice(0, 19).replace('T', ' ');
	const hint =
		failure.mediaHint ??
		(isUnfetchableUrlError(post.lastError)
			? 'تلگرام نتوانست یکی از آیتم‌ها را خودش دریافت کند؛ ممکن است لینک از سرورهای تلگرام در دسترس نباشد.'
			: code === 403
				? 'مطمئن شو بات در کانال مقصد ادمین است و اجازه‌ی ارسال دارد.'
				: null);
	return [
		'⚠️ <b>انتشار ناموفق بود</b>',
		'',
		describeItems(post.items, false),
		`مقصد: <b>${escapeHtml(channelTitle)}</b>`,
		`شناسهٔ صف: <code>${post.id}</code>`,
		`${kind === 'stuck' ? 'زمان تشخیص توقف' : 'زمان خطا'}: <code>${time} UTC</code>`,
		`پست مبدأ: ${origin ? `<a href="${origin}">باز کردن پست اصلی</a>` : 'لینک عمومی ثبت نشده است.'}`,
		`خطا: <code>${publishFailureLabel(post.lastError, code, kind)}</code>`,
		...(hint ? [`<i>${escapeHtml(hint)}</i>`] : []),
	].join('\n');
}

export function cancellingKeyboard(): InlineKeyboard {
	return new InlineKeyboard().text('🏠 منو', 'm:h').danger();
}

export function helpText(xSources = false): string {
	return [
		'ℹ️ <b>راهنمای زمان‌بندی پست</b>',
		'',
		'<b>۱. کانال مقصد</b> — کانالی که پست‌ها باید در آن منتشر شوند. باید قبلاً ثبت شده و تو ادمینش باشی.',
		'',
		'<b>۲. منبع</b> — کانالی که پست‌هایش کپی می‌شوند. بات باید در آن ادمین باشد تا پست‌ها را ببیند.',
		'',
		'<b>۳. تأخیر</b> — فاصله‌ی بین رسیدن پست و انتشار آن. این پنجره برای ویرایش توست.',
		'',
		'<b>۴. ویرایش</b> — روی پست در صف بزن و «✏️ ویرایش متن» را انتخاب کن. تغییر روی همان پستی که در کانال می‌رود اعمال می‌شود.',
		'',
		'<b>۵. کپی دستی</b> — اگر بات نمی‌تواند در کانال مبدأ ادمین شود، پست را خودت برای بات فوروارد کن.',
		'',
		'<b>۶. کانال عمومی بدون عضویت</b> — برای کانال عمومی (@username) بات لازم نیست عضو باشد؛ از پیش‌نمایش وب تلگرام خوانده می‌شود (فقط متن/عکس/ویدیوی کوچک، تا ~۱ دقیقه تأخیر).',
		'',
		xSources
			? '<b>۷. حساب X (توییتر)</b> — متن، عکس و آلبوم حساب‌های X وصل می‌شوند. X دسترسی رایگان ندارد؛ سرور باید کلید API یا پل RSS داشته باشد. هر حساب حداکثر هر ۵ دقیقه خوانده می‌شود و فقط پست‌های تازه می‌آیند.'
			: '<b>۷. حساب X (توییتر)</b> — ⏸ فعلاً تعلیق شده است (تا آماده‌شدن سرور خواندن X). بقیه‌ی منابع دست‌نخورده کار می‌کنند.',
		'',
		'<b>نکته:</b> برای انتشار دقیقاً رأس یک ساعت مشخص، بعد از رسیدن پست «⏰ تغییر زمان» را بزن.',
		'',
		'<i>رسانه‌های تلگرام با file_id دوباره ارسال می‌شوند. عکس‌های وب به‌طور پیش‌فرض به شکل فایل می‌روند و تا زمان انتشار باید لینک منبع در دسترس باشد.</i>',
	].join('\n');
}
