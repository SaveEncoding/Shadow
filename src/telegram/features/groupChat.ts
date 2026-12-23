import { GrammyError, InlineKeyboard, type Bot, type Context } from 'grammy';
import { isGroup, privateUrl, replyInGroup, sendGroupEcho } from '../services/groupInteractions.js';
import { renderScreen, toast } from '../ui/render.js';

function home(ctx: Context) {
	return renderScreen(
		ctx,
		`🏠 <b>Shadow در گروه</b>\n\nشطرنج، بازگویی متن و راهنما اینجا در دسترس‌اند. دکمه‌های منو فقط برای کسی کار می‌کنند که آن را باز کرده.\n\nهمهٔ اعضای گروه می‌توانند پیام‌های اینجا را ببینند. برای کانال‌ها، زمان‌بندی و تنظیمات،  <a href="${privateUrl(ctx)}">گفت‌وگوی خصوصی</a> را باز کنید.`,
		new InlineKeyboard().text('♟ شطرنج', 'cg:h').text('🔁 بازگویی متن', 'g:echo').row().text('ℹ️ راهنمای گروه', 'g:help'),
	);
}

function help(ctx: Context) {
	return renderScreen(
		ctx,
		`ℹ️ <b>راهنمای Shadow در گروه</b>\n\nبا /chess بازی خودتان را باز کنید. با /echo به‌همراه متن، آن را در همین گروه بازگو کنید؛ یا /echo را بدون متن بفرستید و به پیام درخواست پاسخ دهید. فقط شما می‌توانید از منوی خودتان استفاده کنید یا به درخواست خودتان پاسخ دهید.\n\nبرای اطلاعات غیرعمومی یا مدیریت کانال و صف، به Shadow <a href="${privateUrl(ctx)}">پیام خصوصی</a> بدهید.`,
		new InlineKeyboard().text('🏠 منوی گروه', 'g:home'),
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
	group.command('start', home);
	group.command('help', help);
	group.command('echo', async (ctx) => {
		const text = ctx.match.trim();
		if (!text) return echoPrompt(ctx);
		if (text.length > 4000) return replyInGroup(ctx, 'متن طولانی است. حداکثر ۴۰۰۰ نویسه بفرستید.');
		await sendGroupEcho(ctx, text);
	});
	group.callbackQuery(['g:home', 'm:h'], home);
	group.callbackQuery('g:help', help);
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
