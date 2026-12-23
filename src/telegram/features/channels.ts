import { replyInContext, isGroup, takeGroupInput } from '../services/groupInteractions.js';
import type { Bot, Context } from 'grammy';
import { registerChannel } from '../db/channels.js';
import { maybeOfferSuffixApply } from './channelSuffix.js';
import type { Env } from '../../types.js';

/** grammY نوع Message/Chat را از ریشه export نمی‌کند؛ از Context مشتق می‌شوند. */
type Message = NonNullable<Context['message']>;
/** چتی که فوروارد از آن آمده می‌تواند کانال هم باشد (نه فقط چت‌های `message.chat`). */
type ForwardOrigin = NonNullable<Message['forward_origin']>;
type Chat = Extract<ForwardOrigin, { type: 'channel' }>['chat'];

/**
 * متن خطای تلگرام را از یک خطای ناشناخته بیرون می‌کشد.
 * `catch` همیشه `unknown` می‌دهد؛ با `in` باریک می‌کنیم تا cast لازم نباشد.
 */
function errorDescription(err: unknown): string {
	if (typeof err !== 'object' || err === null || !('description' in err)) return '';
	const description = err.description;
	return typeof description === 'string' ? description : '';
}

/**
 * If the message is a forwarded post from a channel, it returns that channel's information;
 * otherwise, it returns `null`. A pure function independent of grammY/D1 that is easy to test.
 */
export function getForwardedChannel(message: Message | null | undefined): Chat | null {
	const origin = message?.forward_origin;
	if (origin?.type !== 'channel') {
		return null;
	}
	return origin.chat;
}

/** Resolve a typed channel reference when the Telegram client cannot forward as a reply. */
export async function getGroupChannelReference(ctx: Context): Promise<Chat | null> {
	const forwarded = getForwardedChannel(ctx.message);
	if (forwarded) return forwarded;
	const raw = ctx.message?.text?.trim() ?? '';
	const target = /^@[A-Za-z0-9_]{5,32}$/.test(raw)
		? raw
		: /^-100\d{4,13}$/.test(raw) && Number.isSafeInteger(Number(raw))
			? Number(raw)
			: null;
	if (target === null) return null;
	try {
		const chat = await ctx.api.getChat(target);
		return chat.type === 'channel' ? chat : null;
	} catch {
		return null;
	}
}

/** Does the assigned membership status indicate channel ownership or admin rights? */
export function isChannelOwner(memberStatus: string): boolean {
	return memberStatus === 'administrator' || memberStatus === 'creator';
}

/**
 * Only when the chat is private AND the message is actually a forward from a channel
 * does it return that channel's info. In any group (including a discussion group linked
 * to a channel, which Telegram auto-forwards channel posts into), this always returns
 * null, because channel registration must only happen through a direct chat with the bot.
 */
export function getChannelToRegister(chatType: string | undefined, message: Message | null | undefined): Chat | null {
	if (chatType !== 'private') {
		return null;
	}
	return getForwardedChannel(message);
}

/**
 * When the getChatMember call fails (not because the user is not an admin, but because
 * we couldn't check their status at all), it describes the error based on the Telegram error message.
 */
export function describeChannelAccessError(err: unknown): string {
	const description = errorDescription(err).toLowerCase();

	if (description.includes('chat not found')) {
		return '❌ این کانال شناسایی نشد. لطفاً پست رو دوباره از همون کانال فوروارد کنید.';
	}

	if (description.includes('not a member') || description.includes('member list is inaccessible')) {
		return (
			'🤖 بات هنوز به این کانال اضافه نشده.\n\n' +
			'لطفاً اول بات رو به‌عنوان ادمین به کانال اضافه کنید، بعد همون پست رو دوباره فوروارد کنید.'
		);
	}

	return '⚠️ خطا در بررسی وضعیت کانال. لطفاً کمی بعد دوباره تلاش کنید.';
}

/**
 * When `getChatMember` succeeds but the user is not an admin or owner, it displays a more specific message based on their status
 * (e.g., a regular member versus someone who is not a channel member at all).
 */
export function describeNonOwnerStatus(memberStatus: string): string {
	if (memberStatus === 'left' || memberStatus === 'kicked') {
		return '❌ شما عضو این کانال نیستید.';
	}
	return '❌ فقط ادمین‌ها یا سازنده‌ی کانال می‌تونن اون رو ثبت کنن.';
}

/**
 * Registers a channel from a forward or a group reply with its channel reference, after verifying that
 * the user is indeed the admin/owner of that channel.
 */
export function channelsFeature(bot: Bot, env: Pick<Env, 'my_database' | 'TELEGRAM_TOKEN'>): void {
	// add_channel / my_channels callbacks → features/menu.js

	// This handler must be registered in `FEATURES` before `echo`; for messages that are not channel forwards (in a private chat), `next()` is called so that `echo` can process them as well.
	bot.on('message', async (ctx, next) => {
		const group = isGroup(ctx);
		if (group && ctx.groupInput?.kind !== 'registration') return next();
		if (group && /^\/cancel(?:@\w+)?$/i.test(ctx.message.text ?? '')) {
			if (await takeGroupInput(ctx, 'registration')) await replyInContext(ctx, 'ثبت کانال لغو شد.');
			return;
		}
		const channel = group ? await getGroupChannelReference(ctx) : getChannelToRegister(ctx.chat?.type, ctx.message);
		if (group && !channel)
			return replyInContext(ctx, 'در پاسخ به پیام درخواست، پستی از کانال، نام کاربری عمومی یا شناسهٔ عددی کانال را بفرستید.');
		if (!channel) {
			return next();
		}

		let member;
		try {
			member = await ctx.api.getChatMember(channel.id, ctx.from.id);
		} catch (err) {
			console.error('[channelsFeature] getChatMember failed:', err);
			return replyInContext(ctx, describeChannelAccessError(err));
		}

		if (!isChannelOwner(member.status)) {
			return replyInContext(ctx, describeNonOwnerStatus(member.status));
		}

		if (group && !(await takeGroupInput(ctx, 'registration'))) return;
		const isOwner = member.status === 'creator';
		const { isNewChannel } = await registerChannel(
			env.my_database,
			ctx.from.id,
			{
				id: channel.id,
				title: channel.title,
				username: channel.username ?? null,
			},
			{ isOwner },
		);

		if (isNewChannel) {
			await replyInContext(ctx, `✅ کانال «${channel.title}» با موفقیت ثبت شد.`);
		} else {
			await replyInContext(
				ctx,
				`✅ این کانال قبلاً توسط یکی دیگه از ادمین‌ها ثبت شده بود؛ شما هم به لیست ادمین‌های «${channel.title}» اضافه شدید.`,
			);
		}

		// If an official suffix is configured, offer one-tap apply on this forwarded post.
		await maybeOfferSuffixApply(ctx, env, channel);
	});
}
