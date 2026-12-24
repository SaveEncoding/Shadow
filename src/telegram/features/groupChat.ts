import { GrammyError, type Bot, type Context } from 'grammy';
import { isGroup, privateUrl, replyInGroup, sendGroupEcho } from '../services/groupInteractions.js';
import { isShadowNameCall } from '../utils/shadowName.js';
import { renderScreen, toast } from '../ui/render.js';
import { sectionKeyboard } from '../ui/buttonSections.js';
import { groupHomeKeyboard } from '../ui/screens.js';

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

export function groupChatFeature(bot: Bot): void {
	const group = bot.filter(isGroup);
	group.command('start', renderGroupHome);
	group.on('message:text').filter((ctx) => !ctx.groupInput && isShadowNameCall(ctx), renderGroupHome);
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
