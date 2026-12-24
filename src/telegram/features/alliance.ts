import { InlineKeyboard, Keyboard, type Bot, type Context, type MiddlewareFn } from 'grammy';
import type { Env } from '../../types.js';
import { escapeHtml } from '../../core/text/escape.js';
import { resolveFounderId } from '../config.js';
import { readAlliance, replaceAlliance, type AllianceDraft, type AllianceChat, type AllianceTargets } from '../db/alliance.js';
import { renderScreen, toastAlert } from '../ui/render.js';

const TTL_MS = 10 * 60 * 1000;
const START = 'admin:alliance:start';
const HOME = 'admin:alliance';
const REMOVE_PICKER = { remove_keyboard: true } as const;
const heading = '🤝 <b>حالت اتحادیه</b>';
const label = (chat: AllianceChat) => `<b>${escapeHtml(chat.title)}</b> (<code>${chat.id}</code>)`;
const pair = (channel: AllianceChat, group: AllianceChat) => `کانال: ${label(channel)}\nگپ: ${label(group)}`;
const requestId = () => (crypto.getRandomValues(new Uint32Array(1))[0]! & 0x7fffffff) % 0x7fffffff;

type ChatKind = 'channel' | 'group';

/** Use the stable ID and current Telegram permissions, never the picker title or a stale local admin record. */
async function verifyTarget(ctx: Context, id: number, kind: ChatKind): Promise<AllianceChat | null> {
	if (!Number.isSafeInteger(id) || id >= 0 || !ctx.from) return null;
	try {
		const chat = await ctx.api.getChat(id);
		if (chat.id !== id || typeof chat.title !== 'string') return null;
		if (kind === 'channel' ? chat.type !== 'channel' : chat.type !== 'group' && chat.type !== 'supergroup') return null;
		const bot = await ctx.api.getChatMember(id, ctx.me.id);
		// Telegram only guarantees getChatMember for other users when Shadow is an admin.
		if (bot.status !== 'administrator' || (kind === 'channel' && !bot.can_post_messages)) return null;
		const founder = await ctx.api.getChatMember(id, ctx.from.id);
		if (founder.status !== 'administrator' && founder.status !== 'creator') return null;
		return { id, title: chat.title };
	} catch {
		return null;
	}
}

function statusKeyboard(active: AllianceTargets | null, draft: AllianceDraft | null) {
	const kb = new InlineKeyboard()
		.text(active ? 'انتخاب کانال و گپ جدید' : 'انتخاب کانال و گپ', START)
		.primary()
		.row();
	if (active) {
		kb.text('کانال‌های شرکت‌کننده', 'ap:h').primary().row();
		kb.text('خروج از حالت اتحادیه', `admin:alliance:off:${active.revision}`).danger().row();
	}
	if (draft) {
		if (draft.expiresAt > Date.now()) kb.text('ادامهٔ انتخاب', `admin:alliance:resume:${draft.id}`).primary().row();
		kb.text('لغو انتخاب', `admin:alliance:cancel:${draft.id}`).danger().row();
	}
	return kb.text('« پنل مدیریت', 'm:ad').danger();
}

function statusScreen(ctx: Context, active: AllianceTargets | null, draft: AllianceDraft | null = null) {
	const status = active ? `وضعیت: <b>فعال</b>\n${pair(active.channel, active.group)}` : 'وضعیت: <b>غیرفعال</b>';
	return renderScreen(
		ctx,
		`${heading}\n\n${status}\n\nاین تنظیم فقط مقصدهای اتحادیه را مشخص می‌کند. ارسال پیام اتحادیه هنوز اضافه نشده است.`,
		statusKeyboard(active, draft),
	);
}

function sendPicker(ctx: Context, kind: ChatKind, id: number) {
	const name = kind === 'channel' ? 'کانال' : 'گپ';
	return ctx.reply(`از صفحه‌کلید تلگرام ${name} اتحادیه را انتخاب کنید. شدو باید از قبل در آنجا ادمین باشد.`, {
		reply_markup: new Keyboard()
			.requestChat(`انتخاب ${name} اتحادیه`, id, { chat_is_channel: kind === 'channel', bot_is_member: true })
			.resized(),
	});
}

function showReview(ctx: Context, review: Extract<AllianceDraft, { step: 'review' }>) {
	return renderScreen(
		ctx,
		`${heading}\n\nمقصدهای انتخاب‌شده:\n${pair(review.channel, review.group)}\n\nبا تأیید، این دو مقصد جای انتخاب قبلی را می‌گیرند.`,
		new InlineKeyboard()
			.text('تأیید و فعال‌سازی', `admin:alliance:apply:${review.id}`)
			.success()
			.row()
			.text('لغو انتخاب', `admin:alliance:cancel:${review.id}`)
			.danger(),
	);
}

export function allianceFeature(bot: Bot, env: Pick<Env, 'my_database' | 'FOUNDER_TELEGRAM_ID'>): void {
	const db = env.my_database;
	const founderOnly: MiddlewareFn = async (ctx, next) => {
		if (ctx.chat?.type === 'private' && ctx.from?.id === resolveFounderId(env) && ctx.chat.id === ctx.from.id) return next();
		if (ctx.callbackQuery) await toastAlert(ctx, 'این گزینه فقط برای بنیان‌گذار در گفتگوی خصوصی با شدو در دسترس است.');
	};

	const showHome = async (ctx: Context) => {
		const state = await readAlliance(db);
		await statusScreen(ctx, state.active, state.draft?.founderId === ctx.from?.id ? state.draft : null);
	};
	bot.command('alliance', founderOnly, showHome);
	bot.callbackQuery(HOME, founderOnly, showHome);

	bot.callbackQuery(/^admin:alliance:resume:([\da-f-]{36})$/, founderOnly, async (ctx) => {
		const { draft } = await readAlliance(db);
		if (!draft || draft.id !== ctx.match[1] || draft.founderId !== ctx.from.id || draft.expiresAt <= Date.now()) {
			return toastAlert(ctx, 'این انتخاب دیگر معتبر نیست. با /alliance دوباره شروع کنید.');
		}
		if (draft.step === 'review') return showReview(ctx, draft);
		await ctx.answerCallbackQuery();
		await sendPicker(ctx, draft.step, draft.requestId);
	});

	bot.callbackQuery(START, founderOnly, async (ctx) => {
		const state = await readAlliance(db);
		const draft: AllianceDraft = {
			id: crypto.randomUUID(),
			founderId: ctx.from.id,
			expiresAt: Date.now() + TTL_MS,
			step: 'channel',
			requestId: requestId(),
		};
		if (!(await replaceAlliance(db, state, { active: state.active, draft })))
			return toastAlert(ctx, 'تنظیمات تغییر کرده است. دوباره تلاش کنید.');
		await renderScreen(
			ctx,
			`${heading}\n\nابتدا کانال و بعد گپ را انتخاب کنید. فقط پس از تأیید، انتخاب‌ها اعمال می‌شوند.\nبرای انتخاب ۱۰ دقیقه فرصت دارید.`,
			new InlineKeyboard().text('لغو انتخاب', `admin:alliance:cancel:${draft.id}`).danger(),
		);
		await sendPicker(ctx, 'channel', draft.requestId);
	});

	bot.on('message:chat_shared', async (ctx, next) => {
		if (ctx.chat.type !== 'private' || ctx.from.id !== resolveFounderId(env) || ctx.chat.id !== ctx.from.id) return next();
		const state = await readAlliance(db);
		const draft = state.draft;
		const shared = ctx.message.chat_shared;
		if (!draft || draft.founderId !== ctx.from.id || draft.step === 'review' || draft.requestId !== shared.request_id) return next();
		if (draft.expiresAt <= Date.now()) {
			await ctx.reply('مهلت انتخاب تمام شد. با /alliance دوباره شروع کنید.', { reply_markup: REMOVE_PICKER });
			return;
		}
		const target = await verifyTarget(ctx, shared.chat_id, draft.step);
		if (!target) {
			await ctx.reply(
				'این مقصد تأیید نشد. شما و شدو باید در آن ادمین باشید و شدو در کانال اجازهٔ ارسال پست داشته باشد. مقصد دیگری انتخاب کنید.',
			);
			return;
		}
		if (draft.expiresAt <= Date.now()) return;
		if (draft.step === 'channel') {
			const groupRequestId = draft.requestId === 0x7fffffff ? 0 : draft.requestId + 1;
			const next: AllianceDraft = { ...draft, step: 'group', requestId: groupRequestId, channel: target };
			if (await replaceAlliance(db, state, { active: state.active, draft: next })) await sendPicker(ctx, 'group', groupRequestId);
			return;
		}
		if (draft.channel.id === target.id) return;
		const review: AllianceDraft = {
			id: draft.id,
			founderId: draft.founderId,
			expiresAt: draft.expiresAt,
			step: 'review',
			channel: draft.channel,
			group: target,
		};
		if (!(await replaceAlliance(db, state, { active: state.active, draft: review }))) return;
		await ctx.reply('هر دو مقصد انتخاب شدند. برای اعمال تغییر، تأیید کنید.', { reply_markup: REMOVE_PICKER });
		await showReview(ctx, review);
	});

	bot.callbackQuery(/^admin:alliance:apply:([\da-f-]{36})$/, founderOnly, async (ctx) => {
		const state = await readAlliance(db);
		const draft = state.draft;
		if (draft?.step !== 'review' || draft.id !== ctx.match[1] || draft.founderId !== ctx.from.id || draft.expiresAt <= Date.now()) {
			return toastAlert(ctx, 'این انتخاب دیگر معتبر نیست. با /alliance دوباره شروع کنید.');
		}
		const [channel, group] = await Promise.all([
			verifyTarget(ctx, draft.channel.id, 'channel'),
			verifyTarget(ctx, draft.group.id, 'group'),
		]);
		if (!channel || !group) return toastAlert(ctx, 'دسترسی به یکی از مقصدها تأیید نشد. تنظیم فعلی تغییر نکرد.');
		if (draft.expiresAt <= Date.now()) return toastAlert(ctx, 'مهلت انتخاب تمام شد. با /alliance دوباره شروع کنید.');
		const active = { revision: draft.id, channel, group };
		if (!(await replaceAlliance(db, state, { active, draft: null }))) return toastAlert(ctx, 'تنظیمات تغییر کرده است. دوباره بررسی کنید.');
		await statusScreen(ctx, active);
	});

	bot.callbackQuery(/^admin:alliance:(cancel|off):([\da-f-]{36})$/, founderOnly, async (ctx) => {
		const [, action, id] = ctx.match;
		const state = await readAlliance(db);
		const cancel = action === 'cancel';
		if (cancel ? state.draft?.id !== id || state.draft?.founderId !== ctx.from.id : state.active?.revision !== id) {
			return toastAlert(ctx, 'این دکمه دیگر معتبر نیست. تنظیمات را دوباره باز کنید.');
		}
		const active = cancel ? state.active : null;
		if (!(await replaceAlliance(db, state, { active, draft: null }))) return toastAlert(ctx, 'تنظیمات تغییر کرده است. دوباره بررسی کنید.');
		await statusScreen(ctx, active);
		if (state.draft && state.draft.step !== 'review') {
			await ctx.reply('انتخاب مقصدها لغو شد.', { reply_markup: REMOVE_PICKER });
		}
	});
}
