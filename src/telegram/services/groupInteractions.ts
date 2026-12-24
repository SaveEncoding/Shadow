import { findManualAlbum } from '../db/postQueue.js';
import type { Context, MiddlewareFn } from 'grammy';
import type { Env } from '../../types.js';
import { ALLIANCE_GROUP_ACTION } from '../constants/alliance.js';
import { getAllianceTargets } from '../db/alliance.js';
import { GROUP_DUEL_ACTION, GROUP_DUEL_RESUME, GROUP_DUEL_START } from '../constants/groupChess.js';
import { findDuel, type GroupDuel } from '../db/groupChess.js';
import { Role } from '../constants/roles.js';
import { UserService } from './userService.js';
import { isShadowNameCall } from '../utils/shadowName.js';
import {
	consumeGroupInput,
	findGroupInput,
	saveGroupInput,
	type GroupInput,
	type GroupInputKind,
	type GroupInputRef,
} from '../db/groupInputs.js';
import { getGroupVisibility, type GroupFeature, type GroupVisibility } from '../db/groupVisibility.js';
import { bindGroupMessage, consumeGroupEcho, useGroupButtons, type GroupInteractionKind } from '../db/groupInteractions.js';

const BINDING_TTL_MS = 48 * 60 * 60_000; // Longer than the maximum idle keyboard timer (24h).
const PROMPT_TTL_MS = 5 * 60_000;
const PRIVATE_NOTICE = '🔒 این بخش در گروه برای مدیران Shadow در دسترس است. اطلاعات محرمانه را در گروه نفرستید.';
const OWNER_NOTICE = 'این دکمه فقط برای کسی است که منو را باز کرده. برای منوی خودتان /start را بفرستید.';
const GROUP_CALLBACK =
	/^(?:g:(?:home|help|echo)|m:(?:h|hp)|help|home|cg:(?:h|n|resume|x|u|r|p|l:[0-4]|s:\d{1,2}|m:\d{1,2}-\d{1,2}|pr:\d{1,2}-\d{1,2}-\d))$/;
const GROUP_UNAVAILABLE = 'این گزینه در گروه در دسترس نیست. برای دیدن منوی فعلی /start را بفرستید.';
const PROTECTED_CALLBACK =
	/^(?:m:(?:a|l|st|se|sp|ad|(?:c|cs|sk|soon):.+)|ps:[a-z]+(?::.+)?|admin:[a-z_]+(?::.+)?|bm(?::.+)?|asfx:-?\d+:\d+:[tc]|cg:stats)$/;
const GROUP_COMMANDS = new Map<string, GroupFeature | null>([
	['start', null],
	['help', 'help'],
	['chess', 'chess'],
	['sh', 'chess'],
	['echo', 'echo'],
]);

function callbackFeature(data: string): GroupFeature | null {
	if (data.startsWith('cg:')) return 'chess';
	if (data === 'g:echo') return 'echo';
	if (['g:help', 'm:hp', 'help'].includes(data)) return 'help';
	return null; // group navigation and separately protected management actions
}
export function groupCallbackVisible(ctx: Context, data: string): boolean {
	const feature = callbackFeature(data);
	return (
		(GROUP_CALLBACK.test(data) ||
			ALLIANCE_GROUP_ACTION.test(data) ||
			GROUP_DUEL_ACTION.test(data) ||
			data === GROUP_DUEL_START ||
			data === GROUP_DUEL_RESUME ||
			Boolean(ctx.groupManager && PROTECTED_CALLBACK.test(data))) &&
		Boolean(!feature || ctx.groupVisibility?.[feature])
	);
}

// These paths still run the underlying Shadow role and channel-access checks.
const PROTECTED_COMMANDS = new Set([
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
		groupVisibility?: GroupVisibility;
		groupManager?: boolean;
		groupInput?: GroupInput;
		groupDuel?: GroupDuel;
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

export async function replyInGroup(ctx: Context, text: string, opts?: ReplyOptions, kind?: GroupInteractionKind) {
	const db = ctx.groupInteractionDb;
	const user = ctx.from;
	const chat = ctx.chat;
	if (!db || !user || !chat || !isGroup(ctx)) throw new Error('Group reply requires a group context');
	const threadId = groupThread(ctx);
	const sent = await ctx.reply(text, { ...groupReplyOptions(ctx), ...opts });
	if (!kind || sent.chat.id !== chat.id || sent.from?.id !== ctx.me.id || sent.message_id <= 0 || threadOf(sent) !== threadId) return sent;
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
	return sent;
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
	return replyInGroup(ctx, text, { link_preview_options: { is_disabled: true } }).then(() => {});
}

async function loadGroupVisibility(ctx: Context, db: D1Database): Promise<GroupVisibility | undefined> {
	try {
		return (ctx.groupVisibility = await getGroupVisibility(db));
	} catch {
		// A failed read is not the same as a successful read with no saved preferences.
		console.error('[groupInteractions] could not load group visibility');
	}
}

/** Block group input before it reaches idle timers, role lookups or private feature handlers. */
export function gateGroupInteractions(env: Pick<Env, 'my_database' | 'FOUNDER_TELEGRAM_ID'>): MiddlewareFn {
	const db = env.my_database;
	const users = new UserService(db);
	const checkManager = async (ctx: Context) => {
		try {
			const role = await users.getEffectiveRole(ctx.from!.id, env);
			return (ctx.groupManager = role === Role.FOUNDER || role === Role.DEVELOPER);
		} catch {
			console.error('[groupInteractions] could not verify group manager');
			return false;
		}
	};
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
			const protectedAction = Boolean(data && PROTECTED_CALLBACK.test(data));
			const allianceAction = Boolean(data && ALLIANCE_GROUP_ACTION.test(data));
			const duelAction = data?.match(GROUP_DUEL_ACTION);
			const duelMenu = data === GROUP_DUEL_START || data === GROUP_DUEL_RESUME;
			if (data && !protectedAction && !allianceAction && !duelAction && !duelMenu && !GROUP_CALLBACK.test(data)) {
				return void (await ctx.answerCallbackQuery({ text: PRIVATE_NOTICE }).catch(() => {}));
			}
			if (!message || message.date === 0 || message.from?.id !== ctx.me.id || !data) {
				return void (await ctx.answerCallbackQuery({ text: OWNER_NOTICE }).catch(() => {}));
			}
			// Sensitive group actions must be on the actual keyboard Telegram supplied.
			if (
				(protectedAction || allianceAction || duelAction || duelMenu) &&
				!message.reply_markup?.inline_keyboard.some((row) =>
					row.some((button) => 'callback_data' in button && button.callback_data === data),
				)
			) {
				return void (await ctx.answerCallbackQuery({ text: GROUP_UNAVAILABLE }).catch(() => {}));
			}
			const feature = callbackFeature(data);
			const visibility = await loadGroupVisibility(ctx, db);
			if (!visibility || (feature && !visibility[feature])) {
				return void (await ctx.answerCallbackQuery({ text: GROUP_UNAVAILABLE }).catch(() => {}));
			}
			if (protectedAction && !(await checkManager(ctx))) {
				return void (await ctx.answerCallbackQuery({ text: PRIVATE_NOTICE }).catch(() => {}));
			}
			const key = { botId: ctx.me.id, chatId: chat.id, threadId, messageId: message.message_id };
			// This exception never grants ownership of the menu or any other feature.
			if (duelAction) {
				let duel: GroupDuel | null = null;
				try {
					duel = await findDuel(db, key);
				} catch {
					console.error('[groupInteractions] could not check the shared chess board');
					return void (await ctx.answerCallbackQuery({ text: GROUP_UNAVAILABLE }).catch(() => {}));
				}
				const reject = async (text: string) => void (await ctx.answerCallbackQuery({ text }).catch(() => {}));
				const action = duelAction[2];
				if (!duel || (duel.status === 'waiting' && duel.expiresAt <= Date.now())) {
					return reject('این دعوت دیگر فعال نیست. برای بازی جدید /chess را بفرستید.');
				}
				if (action === 'j' && duel.white.id === user.id) return reject('برای شروع بازی، یک نفر دیگر باید بپیوندد.');
				if (action === 'j' && duel.status !== 'waiting') return reject('بازیکن دوم قبلاً پیوسته است.');
				if (action !== 'j' && user.id !== duel.white.id && user.id !== duel.black?.id) {
					return reject('فقط بازیکنان این مسابقه می‌توانند از این دکمه استفاده کنند.');
				}
				if (Number(duelAction[1]) !== duel.revision) return reject('این دکمه قدیمی است. برای ادامه /chess را بفرستید.');
				ctx.groupDuel = duel;
				return next();
			}
			let allowed = false;
			try {
				const now = Date.now();
				allowed = await useGroupButtons(db, key, user.id, now, now + BINDING_TTL_MS);
			} catch {
				console.error('[groupInteractions] could not check button ownership');
			}
			if (allowed) {
				if (!protectedAction && (feature === 'chess' || ['g:home', 'm:h', 'home'].includes(data))) await checkManager(ctx);
				return next();
			}
			return void (await ctx.answerCallbackQuery({ text: OWNER_NOTICE }).catch(() => {}));
		}

		const message = ctx.message;
		if (!message || message.sender_chat || message.is_automatic_forward) return;
		const parent = message.reply_to_message;
		const command = addressedCommand(ctx);
		const callsShadow = isShadowNameCall(ctx);
		const hasCommand = message.entities?.some((entity) => entity.offset === 0 && entity.type === 'bot_command');
		const resumeAlbum = async () => {
			if (!message.media_group_id) return false;
			const album = await findManualAlbum(db, user.id, groupAlbumId(ctx, message.media_group_id));
			return Boolean(album && (await checkManager(ctx)));
		};
		if (parent?.from?.id === ctx.me.id) {
			if (threadOf(parent) !== threadId || parent.chat.id !== chat.id) return;
			if (hasCommand && command !== 'cancel') {
				// An addressed /start reply may open the active alliance menu; it is not prompt input.
				if (command !== 'start' || message.forward_origin) return;
				try {
					if ((await getAllianceTargets(db))?.group.id === chat.id && (await loadGroupVisibility(ctx, db))) {
						await checkManager(ctx);
						return next();
					}
				} catch {
					console.error('[groupInteractions] could not load the active alliance');
				}
				return;
			}
			const key = { botId: ctx.me.id, chatId: chat.id, threadId, messageId: parent.message_id };
			try {
				const prompt = await findGroupInput(db, key, user.id, Date.now());
				if (prompt) {
					if (!(await checkManager(ctx))) return;
					// A forwarded message can only enter a workflow that explicitly accepts content.
					if (message.forward_origin && prompt.kind !== 'capture' && prompt.kind !== 'registration') return;
					ctx.groupInput = prompt;
					await loadGroupVisibility(ctx, db);
					return next();
				}
				if (await resumeAlbum()) return next();
				const text = !hasCommand && !message.forward_origin && textOnly(message.text);
				if (!text) return;
				const visibility = await loadGroupVisibility(ctx, db);
				if (!visibility) return;
				if (visibility.echo && (await consumeGroupEcho(db, key, user.id, Date.now()))) return await sendGroupEcho(ctx, text);
				// Telegram also delivers direct replies under Group Privacy. An active, owned prompt gets first use of the text.
				if (callsShadow) {
					await checkManager(ctx);
					return next();
				}
			} catch {
				console.error('[groupInteractions] could not check reply ownership');
			}
			return;
		}
		if (message.media_group_id) {
			// Only resume an album already anchored by an accepted owner-bound reply.
			// Telegram may omit reply metadata on later items in a media group.
			if (await resumeAlbum()) return next();
			return;
		}
		if (message.forward_origin) return;
		if (command === 'seterrorlog') return next(); // Separate, restricted logging setup, not a public feature.
		const publicCommand = callsShadow ? 'start' : command;
		const feature = publicCommand ? GROUP_COMMANDS.get(publicCommand) : undefined;
		if (feature !== undefined) {
			const visibility = await loadGroupVisibility(ctx, db);
			if (visibility && (!feature || visibility[feature])) {
				if (publicCommand === 'start' || feature === 'chess') await checkManager(ctx);
				return next();
			}
			return;
		}
		if (command && PROTECTED_COMMANDS.has(command)) {
			if (await checkManager(ctx)) {
				await loadGroupVisibility(ctx, db);
				return next();
			}
			await replyInGroup(ctx, `${PRIVATE_NOTICE}\n<a href="${privateUrl(ctx)}">باز کردن گفت‌وگوی خصوصی</a>`, {
				parse_mode: 'HTML',
				link_preview_options: { is_disabled: true },
			});
		}
	};
}

/** Replies from feature handlers retain the topic and any new keyboard is owned by the opener. */
export function replyInContext(ctx: Context, text: string, opts?: ReplyOptions) {
	if (!isGroup(ctx)) return ctx.reply(text, opts);
	const markup = opts?.reply_markup;
	const buttons =
		markup && 'inline_keyboard' in markup && markup.inline_keyboard.some((row) => row.some((button) => 'callback_data' in button));
	return buttons ? replyInGroup(ctx, text, opts, 'buttons') : ctx.reply(text, { ...groupReplyOptions(ctx), ...opts });
}

export async function sendGroupInput(ctx: Context, kind: GroupInputKind, data: unknown, text: string, ttlMs: number, opts?: ReplyOptions) {
	const db = ctx.groupInteractionDb;
	const user = ctx.from;
	const chat = ctx.chat;
	if (!db || !user || !chat || !ctx.groupManager || !isGroup(ctx)) throw new Error('Group prompt requires a manager');
	const current = ctx.msg;
	const addressed =
		current?.from?.id === user.id ? current : current && 'reply_to_message' in current ? current.reply_to_message : undefined;
	const parent =
		addressed?.from?.id === user.id && addressed.chat.id === chat.id && threadOf(addressed) === groupThread(ctx) ? addressed : undefined;
	const sent = await replyInGroup(ctx, text, {
		...opts,
		reply_parameters: parent ? { message_id: parent.message_id, allow_sending_without_reply: true } : undefined,
		reply_markup: { force_reply: true, selective: true },
	});
	if (sent.chat.id !== chat.id || sent.from?.id !== ctx.me.id || sent.message_id <= 0 || threadOf(sent) !== groupThread(ctx)) return;
	await saveGroupInput(
		db,
		{ botId: ctx.me.id, chatId: chat.id, threadId: groupThread(ctx), messageId: sent.message_id },
		user.id,
		kind,
		data,
		Date.now() + ttlMs,
	);
}

export function groupInputData<T>(ctx: Context, kind: GroupInputKind): T | null {
	if (ctx.groupInput?.kind !== kind) return null;
	return JSON.parse(ctx.groupInput.payload) as T;
}

export function groupAlbumId(ctx: Context, mediaGroupId: string): string {
	return isGroup(ctx) ? `g:${ctx.me.id}:${ctx.chat!.id}:${groupThread(ctx)}:${mediaGroupId}` : mediaGroupId;
}

export function groupInputRef(ctx: Context, kind: GroupInputKind): GroupInputRef | undefined {
	const parent = ctx.message?.reply_to_message;
	if (!ctx.groupInput || ctx.groupInput.kind !== kind || !ctx.from || !ctx.chat || !parent || !ctx.groupManager) return;
	return {
		message: { botId: ctx.me.id, chatId: ctx.chat.id, threadId: groupThread(ctx), messageId: parent.message_id },
		userId: ctx.from.id,
		input: ctx.groupInput,
	};
}

export async function takeGroupInput(ctx: Context, kind: GroupInputKind): Promise<boolean> {
	const ref = groupInputRef(ctx, kind);
	return Boolean(
		ref && ctx.groupInteractionDb && (await consumeGroupInput(ctx.groupInteractionDb, ref.message, ref.userId, ref.input, Date.now())),
	);
}
