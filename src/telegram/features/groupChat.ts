import { GrammyError, InlineKeyboard, type Bot, type Context } from 'grammy';
import { isGroup, privateUrl, replyInGroup, sendGroupEcho } from '../services/groupInteractions.js';
import { isShadowNameCall } from '../utils/shadowName.js';
import { renderScreen, toast, toastAlert } from '../ui/render.js';
import { sectionKeyboard } from '../ui/buttonSections.js';
import { groupHomeKeyboard } from '../ui/screens.js';
import type { Env } from '../../types.js';
import { ALLIANCE_GROUP_ACTION, ALLIANCE_PARTICIPATION_START } from '../constants/alliance.js';
import { getAllianceTargets } from '../db/alliance.js';
import { verifyAllianceMembership } from './allianceParticipation.js';

export function renderGroupHome(ctx: Context) {
	const visibility = ctx.groupVisibility;
	if (!visibility) return;
	const publicFeatures = visibility.chess || visibility.echo || visibility.help;
	const hasFeatures = publicFeatures || ctx.groupManager;
	const groupWarning = ctx.groupManager
		? 'همهٔ اعضای گروه خروجی‌های شدو، از جمله اطلاعات کانال و پیش‌نویس‌هایی را که باز می‌کنید، می‌بینند.'
		: 'همهٔ اعضای گروه می‌توانند خروجی‌های شدو را ببینند.';
	const introduction = hasFeatures
		? 'یکی از گزینه‌ها را انتخاب کنید. دکمه‌ها فقط برای کسی کار می‌کنند که منو را باز کرده.'
		: 'در حال حاضر هیچ قابلیتی در گروه فعال نیست.';
	return renderScreen(
		ctx,
		`🏠 <b>Shadow در گروه</b>\n\n${introduction}\n\n${groupWarning} برای اطلاعات محرمانه، <a href="${privateUrl(ctx)}">گفت‌وگوی خصوصی</a> را باز کنید.`,
		hasFeatures ? groupHomeKeyboard(visibility, Boolean(ctx.groupManager)) : null,
	);
}

function help(ctx: Context) {
	const visibility = ctx.groupVisibility;
	if (!visibility) return;
	const instructions = [
		visibility.chess &&
			'با /chess بازی خودتان را باز کنید. در حالت دونفرهٔ گروهی، بازیکن دوم هم می‌تواند از دکمه‌های همان تخته استفاده کند.',
		visibility.echo &&
			'با /echo به‌همراه متن، آن را در همین گروه بازگو کنید؛ یا /echo را بدون متن بفرستید و به پیام درخواست خودتان پاسخ دهید.',
	].filter(Boolean);
	return renderScreen(
		ctx,
		[
			'ℹ️ <b>راهنمای Shadow در گروه</b>',
			...instructions,
			'فقط شما می‌توانید از دکمه‌های منوی خودتان استفاده کنید. همهٔ اعضای گروه می‌توانند پیام‌های گروه را ببینند.',
			`برای فرستادن اطلاعات محرمانه، به Shadow <a href="${privateUrl(ctx)}">پیام خصوصی</a> بدهید.`,
		].join('\n\n'),
		sectionKeyboard('help').text('🏠 منوی گروه', 'g:home').danger(),
	);
}

function echoPrompt(ctx: Context, replyTo = ctx.message?.message_id) {
	return replyInGroup(
		ctx,
		'متن عمومی را در پاسخ به همین پیام بفرستید (تا ۵ دقیقه). اطلاعات محرمانه نفرستید؛ همهٔ اعضای گروه پاسخ شما را می‌بینند.',
		{ reply_markup: { force_reply: true, selective: true }, reply_parameters: replyTo ? { message_id: replyTo } : undefined },
		'echo',
	);
}

export function groupChatFeature(bot: Bot, env: Pick<Env, 'my_database'>): void {
	const db = env.my_database;
	const group = bot.filter(isGroup);
	async function start(ctx: Context) {
		const active = await getAllianceTargets(db).catch(() => {
			console.error('[groupChat] could not load the active alliance');
			return null;
		});
		if (!active || active.group.id !== ctx.chat?.id) return renderGroupHome(ctx);
		return renderScreen(
			ctx,
			'🤝 <b>حالت اتحادیه</b>\n\nدر همین گپ می‌توانید عضویت خود را بررسی کنید؛ نتیجه فقط به خودتان نشان داده می‌شود.\n\nبرای افزودن یا خارج کردن کانال، به بخش مشارکت در گفت‌وگوی خصوصی بروید. فقط کسی که این منو را باز کرده می‌تواند از دکمه‌هایش استفاده کند.',
			new InlineKeyboard()
				.text('بررسی عضویت من', `ag:check:${active.revision}`)
				.primary()
				.row()
				.text('مشارکت کانال در گفت‌وگوی خصوصی', `ag:join:${active.revision}`)
				.success()
				.row()
				.text('« منوی عادی گروه', 'g:home')
				.danger(),
		);
	}
	group.command('start', start);
	group.on('message:text').filter((ctx) => !ctx.groupInput && isShadowNameCall(ctx), start);
	group.callbackQuery(ALLIANCE_GROUP_ACTION, async (ctx) => {
		const [, action, revision] = ctx.match;
		const current = async () => {
			const active = await getAllianceTargets(db);
			return active?.group.id === ctx.chat?.id && active?.revision === revision ? active : null;
		};
		const stale = 'این منوی اتحادیه دیگر معتبر نیست. برای باز کردن منوی فعلی /start را بفرستید.';
		const active = await current();
		if (!active) return toastAlert(ctx, stale);
		if (action === 'join') {
			// Keep the handoff behind the owner check instead of using an unrestricted URL button.
			await ctx.answerCallbackQuery({ url: `${privateUrl(ctx)}?start=${ALLIANCE_PARTICIPATION_START}` });
			return;
		}
		const eligible = await verifyAllianceMembership(ctx, active, ctx.from.id);
		if (!(await current())) return toastAlert(ctx, stale);
		return toastAlert(
			ctx,
			eligible
				? 'عضویت شما در هر دو مقصد اتحادیه تأیید شد.'
				: 'عضویت شما در هر دو مقصد اتحادیه تأیید نشد. عضویت خود را بررسی کنید یا دوباره امتحان کنید.',
		);
	});
	group.command('help', help);
	group.command('echo', async (ctx) => {
		const text = ctx.match.trim();
		if (!text) return echoPrompt(ctx);
		if (text.length > 4000) return replyInGroup(ctx, 'متن طولانی است. حداکثر ۴۰۰۰ نویسه بفرستید.');
		await sendGroupEcho(ctx, text);
	});
	group.callbackQuery(['g:home', 'm:h', 'home'], renderGroupHome);
	group.callbackQuery(['g:help', 'm:hp', 'help'], help);
	group.callbackQuery('g:echo', async (ctx) => {
		await toast(ctx, 'به پیام درخواست در گروه پاسخ دهید.');
		// Selective ForceReply only targets the owner if we can address their original message.
		const board = ctx.callbackQuery.message;
		const original = board && 'reply_to_message' in board ? board.reply_to_message : undefined;
		if (original?.from?.id === ctx.from.id && original.chat.id === ctx.chat?.id) {
			try {
				return await echoPrompt(ctx, original.message_id);
			} catch (err) {
				if (!(err instanceof GrammyError) || !/message to be replied not found/i.test(err.description)) throw err;
			}
		}
		await replyInGroup(ctx, `برای بازگویی، /echo@${ctx.me.username} را با متن یا بدون متن بفرستید.`);
	});
}
