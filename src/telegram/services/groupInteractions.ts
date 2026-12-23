import type { Context, MiddlewareFn } from 'grammy';
import { bindGroupMessage, consumeGroupEcho, useGroupButtons, type GroupInteractionKind } from '../db/groupInteractions.js';

const BINDING_TTL_MS = 48 * 60 * 60_000; // Longer than the maximum idle keyboard timer (24h).
const PROMPT_TTL_MS = 5 * 60_000;
const PRIVATE_NOTICE = '🔒 این کار فقط در چت خصوصی با Shadow انجام می‌شود. اطلاعات محرمانه را در گروه نفرستید.';
const OWNER_NOTICE = 'این دکمه فقط برای کسی است که منو را باز کرده. برای منوی خودتان /start را بفرستید.';
const GROUP_CALLBACK = /^(?:g:(?:home|help|echo)|m:h|cg:(?:h|n|resume|x|u|r|p|l:[0-4]|s:\d{1,2}|m:\d{1,2}-\d{1,2}|pr:\d{1,2}-\d{1,2}-\d))$/;
const GROUP_COMMANDS = new Set(['start', 'help', 'chess', 'sh', 'echo', 'seterrorlog']);
const PRIVATE_COMMANDS = new Set([
	'buttons',
	'setrole',
	'whoami',
	'getrole',
	'geterrorlog',
	'schedule',
	'post',
	'setsuffix',
	'getsuffix',
	'setsuffixskip',
]);

declare module 'grammy' {
	interface Context {
		groupInteractionDb?: D1Database;
	}
}

export function isGroup(ctx: Context): boolean {
	return ctx.chat?.type === 'group' || ctx.chat?.type === 'supergroup';
}

function threadOf(message: Context['msg']): number {
	return message && 'is_topic_message' in message && message.is_topic_message ? (message.message_thread_id ?? 0) : 0;
}

export function groupThread(ctx: Context): number {
	return threadOf(ctx.msg);
}

export function privateUrl(ctx: Context): string {
	return `https://t.me/${ctx.me.username}`;
}

type ReplyOptions = NonNullable<Parameters<Context['reply']>[1]>;

export function groupReplyOptions(ctx: Context): Pick<ReplyOptions, 'message_thread_id' | 'reply_parameters'> {
	const parentId = ctx.msg?.message_id;
	return {
		message_thread_id: groupThread(ctx) || undefined,
		reply_parameters: parentId ? { message_id: parentId, allow_sending_without_reply: true } : undefined,
	};
}

export async function replyInGroup(ctx: Context, text: string, opts?: ReplyOptions, kind?: GroupInteractionKind): Promise<void> {
	const db = ctx.groupInteractionDb;
	const user = ctx.from;
	const chat = ctx.chat;
	if (!db || !user || !chat || !isGroup(ctx)) return;
	const threadId = groupThread(ctx);
	const sent = await ctx.reply(text, { ...groupReplyOptions(ctx), ...opts });
	if (!kind || sent.chat.id !== chat.id || sent.from?.id !== ctx.me.id || sent.message_id <= 0 || threadOf(sent) !== threadId) return;
	try {
		await bindGroupMessage(
			db,
			{ botId: ctx.me.id, chatId: chat.id, threadId, messageId: sent.message_id },
			user.id,
			kind,
			Date.now() + (kind === 'echo' ? PROMPT_TTL_MS : BINDING_TTL_MS),
		);
	} catch {
		// Telegram accepted the send. Never duplicate it or allow an unbound interaction.
		console.error('[groupInteractions] could not bind a sent group message');
	}
}

function addressedCommand(ctx: Context): string | null {
	const message = ctx.message;
	const entity = message?.entities?.find((e) => e.type === 'bot_command' && e.offset === 0);
	if (!message?.text || !entity) return null;
	const [command, username] = message.text.slice(1, entity.length).toLowerCase().split('@');
	return command && (!username || username === ctx.me.username.toLowerCase()) ? command : null;
}

const textOnly = (text?: string): string | undefined => (text && text.trim() && text.length <= 4000 ? text : undefined);

export function sendGroupEcho(ctx: Context, text: string): Promise<void> {
	return replyInGroup(ctx, text, { link_preview_options: { is_disabled: true } });
}

/** Block group input before it reaches idle timers, role lookups or private feature handlers. */
export function gateGroupInteractions(db: D1Database): MiddlewareFn {
	return async (ctx, next) => {
		if (ctx.callbackQuery && (!ctx.callbackQuery.message || ctx.chat?.type === 'channel')) return; // Shadow has no inline-mode or channel-message actions.
		if (!isGroup(ctx)) return next();
		const user = ctx.from;
		const chat = ctx.chat;
		if (!user || user.is_bot || !chat) return;
		const threadId = groupThread(ctx);
		ctx.groupInteractionDb = db;

		if (ctx.callbackQuery) {
			const message = ctx.callbackQuery.message;
			const data = ctx.callbackQuery.data;
			if (data && !GROUP_CALLBACK.test(data)) {
				return void (await ctx.answerCallbackQuery({ text: PRIVATE_NOTICE }).catch(() => {}));
			}
			if (!message || message.date === 0 || message.from?.id !== ctx.me.id || !data) {
				return void (await ctx.answerCallbackQuery({ text: OWNER_NOTICE }).catch(() => {}));
			}
			let allowed = false;
			try {
				const now = Date.now();
				allowed = await useGroupButtons(
					db,
					{ botId: ctx.me.id, chatId: chat.id, threadId, messageId: message.message_id },
					user.id,
					now,
					now + BINDING_TTL_MS,
				);
			} catch {
				console.error('[groupInteractions] could not check button ownership');
			}
			if (allowed) return next();
			return void (await ctx.answerCallbackQuery({ text: OWNER_NOTICE }).catch(() => {}));
		}

		const message = ctx.message;
		if (!message || message.sender_chat || message.forward_origin) return;
		const parent = message.reply_to_message;
		const command = addressedCommand(ctx);
		if (parent?.from?.id === ctx.me.id) {
			// Only deliberately opened ForceReply prompts accept group text. A reply to
			// anyone's ordinary bot output does not become a new command or trigger echo.
			const text = !message.entities?.some((entity) => entity.offset === 0 && entity.type === 'bot_command') && textOnly(message.text);
			if (!text || threadOf(parent) !== threadId || parent.chat.id !== chat.id) return;
			let consumed = false;
			try {
				consumed = await consumeGroupEcho(
					db,
					{ botId: ctx.me.id, chatId: chat.id, threadId, messageId: parent.message_id },
					user.id,
					Date.now(),
				);
			} catch {
				console.error('[groupInteractions] could not check reply ownership');
			}
			if (consumed) await sendGroupEcho(ctx, text);
			return;
		}
		if (command && GROUP_COMMANDS.has(command)) return next();
		if (command && PRIVATE_COMMANDS.has(command)) {
			await replyInGroup(ctx, `${PRIVATE_NOTICE}\n<a href="${privateUrl(ctx)}">باز کردن گفت‌وگوی خصوصی</a>`, {
				parse_mode: 'HTML',
				link_preview_options: { is_disabled: true },
			});
		}
	};
}
