import { InlineKeyboard, Keyboard, type Bot, type Context } from 'grammy';
import type { ChatAdministratorRights, ChatMember } from 'grammy/types';
import type { Env } from '../../types.js';
import { escapeHtml } from '../../core/text/escape.js';
import { resolveFounderId } from '../config.js';
import { ALLIANCE_PARTICIPATION_START } from '../constants/alliance.js';
import { getAllianceTargets, type AllianceChat, type AllianceTargets } from '../db/alliance.js';
import {
	applyParticipationDraft,
	cancelParticipationDraft,
	findAllianceParticipant,
	listAllianceParticipants,
	readParticipationDraft,
	removeAllianceParticipant,
	selectParticipationChannel,
	startParticipationDraft,
	type ParticipationDraft,
} from '../db/allianceParticipants.js';
import { renderScreen, toastAlert } from '../ui/render.js';

const TTL_MS = 10 * 60_000;
const PAGE_SIZE = 8;
const HEAD = '🤝 <b>مشارکت در اتحادیه</b>';
const CLOSED = 'اتحادیه هنوز فعال نیست.';
const NEED_MEMBERSHIP =
	'برای افزودن کانال باید عضو هر دو، کانال و گپ اتحادیه باشید. اگر عضو هستید ولی بررسی ناموفق بود، دوباره امتحان کنید.';
const NEED_ADMIN = 'شما و شدو باید در این کانال ادمین باشید. برای افزودن، شدو باید اجازهٔ انتشار پست داشته باشد.';
const STALE = 'این انتخاب دیگر معتبر نیست. با /alliance_join دوباره شروع کنید.';
const REMOVE_KEYBOARD = { remove_keyboard: true } as const;
// Filter to administered channels, without requiring ownership, a public username,
// or the user's own posting permission. Do not ask Telegram to grant the bot rights.
const ADMIN_RIGHTS: ChatAdministratorRights = {
	is_anonymous: false,
	can_manage_chat: true,
	can_delete_messages: false,
	can_manage_video_chats: false,
	can_restrict_members: false,
	can_promote_members: false,
	can_change_info: false,
	can_invite_users: false,
	can_post_stories: false,
	can_edit_stories: false,
	can_delete_stories: false,
};
const admin = (member: ChatMember) => member.status === 'administrator' || member.status === 'creator';
const belongs = (member: ChatMember) => admin(member) || member.status === 'member' || (member.status === 'restricted' && member.is_member);
const label = (channel: AllianceChat) => `<b>${escapeHtml(channel.title)}</b>  <code>${channel.id}</code>`;
const status = (ctx: Context, text: string) => (ctx.callbackQuery ? toastAlert(ctx, text) : ctx.reply(text));

export async function verifyAllianceMembership(ctx: Context, targets: AllianceTargets, userId: number): Promise<boolean> {
	try {
		const checks = await Promise.all(
			[targets.channel.id, targets.group.id].map(async (id) => {
				const bot = await ctx.api.getChatMember(id, ctx.me.id);
				return admin(bot) && belongs(await ctx.api.getChatMember(id, userId));
			}),
		);
		return checks.every(Boolean);
	} catch {
		return false;
	}
}

async function verifyChannel(ctx: Context, id: number, userId: number, adding: boolean): Promise<AllianceChat | null> {
	if (!Number.isSafeInteger(id) || id >= 0) return null;
	try {
		const [chat, bot] = await Promise.all([ctx.api.getChat(id), ctx.api.getChatMember(id, ctx.me.id)]);
		if (chat.id !== id || chat.type !== 'channel' || typeof chat.title !== 'string' || bot.status !== 'administrator') return null;
		if (adding && !bot.can_post_messages) return null;
		if (!admin(await ctx.api.getChatMember(id, userId))) return null;
		return { id, title: chat.title };
	} catch {
		return null;
	}
}

export function allianceParticipationFeature(bot: Bot, env: Pick<Env, 'my_database' | 'FOUNDER_TELEGRAM_ID'>) {
	const db = env.my_database;
	const dm = bot.filter((ctx) => ctx.chat?.type === 'private' && ctx.from?.id === ctx.chat.id && !ctx.from.is_bot);
	const founder = resolveFounderId(env);

	async function home(ctx: Context, page = 0, notice = '') {
		const active = await getAllianceTargets(db);
		const kb = new InlineKeyboard();
		if (!active) return renderScreen(ctx, `${HEAD}\n\n${CLOSED}`, kb.text('« منوی اصلی', 'm:h').danger());
		const userId = ctx.from!.id;
		const isFounder = userId === founder;
		const canView = isFounder || (await verifyAllianceMembership(ctx, active, userId));
		if (!canView) {
			kb.text('انصراف یک کانال از اتحادیه', 'ap:pick').danger().row();
			return renderScreen(ctx, `${HEAD}\n\n${notice}${NEED_MEMBERSHIP}`, kb.text('« منوی اصلی', 'm:h').danger());
		}
		const rows = await listAllianceParticipants(db, active.revision, isFounder ? null : userId, PAGE_SIZE + 1, page * PAGE_SIZE);
		const display = rows.slice(0, PAGE_SIZE);
		const title = isFounder ? 'کانال‌های شرکت‌کننده' : 'کانال‌هایی که شما ثبت کرده‌اید';
		const channels = display.map((row, i) => `${i + 1 + page * PAGE_SIZE}. ${label({ id: row.channel_id, title: row.title })}`);
		if (isFounder) {
			for (const [i, row] of display.entries())
				kb.text(`حذف ${i + 1 + page * PAGE_SIZE} از اتحادیه`, `ap:r:${row.id}`)
					.danger()
					.row();
		}
		if (page > 0 || (rows.length > PAGE_SIZE && page < 999999)) {
			if (page > 0) kb.text('صفحهٔ قبل', `ap:p:${page - 1}`).primary();
			if (rows.length > PAGE_SIZE && page < 999999) kb.text('صفحهٔ بعد', `ap:p:${page + 1}`).primary();
			kb.row();
		}
		kb.text('انتخاب کانال برای افزودن یا انصراف', 'ap:pick').success().row().text('« منوی اصلی', 'm:h').danger();
		const list = channels.join('\n') || 'در این صفحه کانالی ثبت نشده است.';
		return renderScreen(ctx, `${HEAD}\n\n${notice}<b>${title}</b>\n${list}\n\nاین بخش هنوز پستی منتشر نمی‌کند.`, kb);
	}

	dm.command('start', (ctx, next) => (ctx.match === ALLIANCE_PARTICIPATION_START ? home(ctx) : next()));
	dm.command('alliance_join', (ctx) => home(ctx));
	dm.callbackQuery('ap:h', (ctx) => home(ctx));
	dm.callbackQuery(/^ap:p:(\d{1,6})$/, (ctx) => home(ctx, Number(ctx.match[1])));
	dm.callbackQuery('ap:pick', async (ctx) => {
		const active = await getAllianceTargets(db);
		if (!active) return status(ctx, CLOSED);
		const now = Date.now();
		const draft: ParticipationDraft = {
			user_id: ctx.from.id,
			id: crypto.randomUUID(),
			revision: active.revision,
			request_id: crypto.getRandomValues(new Uint32Array(1))[0]! | -0x80000000,
			expires_at: now + TTL_MS,
			channel_id: null,
			remove_id: null,
		};
		if (!(await startParticipationDraft(db, draft, now))) return status(ctx, STALE);
		await renderScreen(
			ctx,
			`${HEAD}\n\nتا ۱۰ دقیقه یکی از کانال‌هایی را که در آن ادمین هستید انتخاب کنید. افزودن یا انصراف فقط پس از تأیید انجام می‌شود.`,
			new InlineKeyboard().text('لغو انتخاب', `ap:c:${draft.id}`).danger(),
		);
		await ctx.reply('از فهرست تلگرام یک کانال انتخاب کنید. شدو باید از قبل ادمین کانال باشد.', {
			reply_markup: new Keyboard()
				.requestChat('انتخاب کانال', draft.request_id, {
					chat_is_channel: true,
					user_administrator_rights: ADMIN_RIGHTS,
					bot_is_member: true,
				})
				.resized(),
		});
	});

	dm.on('message:chat_shared', async (ctx, next) => {
		const shared = ctx.message.chat_shared;
		if (shared.request_id >= 0) return next();
		const draft = await readParticipationDraft(db, ctx.from.id);
		if (!draft || draft.request_id !== shared.request_id || draft.channel_id !== null) return next();
		const active = await getAllianceTargets(db);
		if (draft.expires_at <= Date.now() || active?.revision !== draft.revision) {
			if (await cancelParticipationDraft(db, draft)) await ctx.reply(STALE, { reply_markup: REMOVE_KEYBOARD });
			return;
		}
		if (shared.chat_id === active.channel.id) return ctx.reply('کانال اصلی اتحادیه را نمی‌توان به فهرست کانال‌های شرکت‌کننده اضافه کرد.');
		const existing = await findAllianceParticipant(db, active.revision, { channelId: shared.chat_id });
		const target = await verifyChannel(ctx, shared.chat_id, ctx.from.id, !existing);
		if (!target) return ctx.reply(NEED_ADMIN);
		if (!existing && !(await verifyAllianceMembership(ctx, active, ctx.from.id))) return ctx.reply(NEED_MEMBERSHIP);
		if (!(await selectParticipationChannel(db, draft, target.id, existing?.id ?? null, Date.now()))) return;
		await ctx.reply('کانال انتخاب شد. برای اعمال تغییر، تأیید کنید.', { reply_markup: REMOVE_KEYBOARD });
		const prompt = existing
			? 'این کانال از قبل در اتحادیه است. می‌خواهید مشارکت آن را لغو کنید؟'
			: 'می‌خواهید این کانال در اتحادیه شرکت کند؟';
		const kb = new InlineKeyboard()
			.text(existing ? 'تأیید انصراف' : 'تأیید افزودن', `ap:a:${draft.id}`)
			.style(existing ? 'danger' : 'success');
		kb.row().text('لغو انتخاب', `ap:c:${draft.id}`).danger();
		return renderScreen(ctx, `${HEAD}\n\n${label(target)}\n${prompt}`, kb);
	});

	dm.callbackQuery(/^ap:([ac]):([\da-f-]{36})$/, async (ctx) => {
		const [, action, id] = ctx.match;
		const draft = await readParticipationDraft(db, ctx.from.id);
		if (!draft || draft.id !== id) return status(ctx, STALE);
		if (action === 'c') {
			if (!(await cancelParticipationDraft(db, draft))) return status(ctx, STALE);
			if (draft.channel_id === null) await ctx.reply('انتخاب لغو شد.', { reply_markup: REMOVE_KEYBOARD });
			return home(ctx);
		}
		const active = await getAllianceTargets(db);
		if (draft.channel_id === null || draft.expires_at <= Date.now() || active?.revision !== draft.revision) return status(ctx, STALE);
		const [channel, membership] = await Promise.all([
			verifyChannel(ctx, draft.channel_id, ctx.from.id, !draft.remove_id),
			draft.remove_id ? true : verifyAllianceMembership(ctx, active, ctx.from.id),
		]);
		if (!membership) return status(ctx, NEED_MEMBERSHIP);
		if (!channel) return status(ctx, NEED_ADMIN);
		if (!(await applyParticipationDraft(db, draft, channel, Date.now()))) {
			return status(ctx, 'فهرست یا وضعیت اتحادیه تغییر کرده است. دوباره بررسی کنید.');
		}
		return home(ctx, 0, draft.remove_id ? 'مشارکت کانال لغو شد.\n\n' : 'کانال به اتحادیه اضافه شد.\n\n');
	});

	dm.callbackQuery(/^ap:([rd]):([\da-f-]{36})$/, async (ctx) => {
		if (ctx.from.id !== founder) return status(ctx, 'این گزینه فقط برای بنیان‌گذار در دسترس است.');
		const [, action, id] = ctx.match;
		const active = await getAllianceTargets(db);
		if (!active || !id) return status(ctx, STALE);
		if (action === 'd') {
			if (!(await removeAllianceParticipant(db, active.revision, id))) return status(ctx, STALE);
			return home(ctx, 0, 'مشارکت کانال لغو شد.\n\n');
		}
		const row = await findAllianceParticipant(db, active.revision, { id });
		if (!row) return status(ctx, STALE);
		return renderScreen(
			ctx,
			`${HEAD}\n\n${label({ id: row.channel_id, title: row.title })}\nمشارکت این کانال در اتحادیه لغو شود؟`,
			new InlineKeyboard().text('تأیید حذف از اتحادیه', `ap:d:${row.id}`).danger().row().text('« بازگشت', 'ap:h').primary(),
		);
	});
}
