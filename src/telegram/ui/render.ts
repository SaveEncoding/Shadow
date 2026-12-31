/**
 * In-place menu rendering: prefer editing the callback message so the chat
 * stays clean. Falls back to reply only when there is nothing to edit.
 */

import { InlineKeyboard, type Context } from 'grammy';
import { isRateLimited } from '../services/apiRateLimit.js';
import { groupCallbackVisible, isGroup, replyInGroup } from '../services/groupInteractions.js';
import { errorText } from '../utils/errorInfo.js';
declare module 'grammy' {
	interface Context {
		decorateSectionKeyboard?: (keyboard: InlineKeyboard) => Promise<InlineKeyboard>;
	}
}

export async function prepareKeyboard(ctx: Context, keyboard: InlineKeyboard): Promise<InlineKeyboard> {
	const group = isGroup(ctx);
	const customized = ctx.decorateSectionKeyboard ? await ctx.decorateSectionKeyboard(keyboard) : keyboard;
	if (!group) return customized;
	const rows = customized.inline_keyboard
		.map((row) => row.filter((button) => !('callback_data' in button) || groupCallbackVisible(ctx, button.callback_data)))
		.filter((row) => row.length);
	return new InlineKeyboard(rows);
}

/** همان گزینه‌هایی که هر دو مسیر edit/reply نیاز دارند */
function screenOptions(keyboard: InlineKeyboard | null) {
	return {
		parse_mode: 'HTML' as const,
		reply_markup: keyboard ?? undefined,
		link_preview_options: { is_disabled: true },
	};
}

export async function renderScreen(
	ctx: Context,
	text: string,
	keyboard: InlineKeyboard | null = null,
	targetMessageId?: number,
): Promise<{ edited: boolean; unchanged?: boolean; rateLimited?: boolean }> {
	const opts = screenOptions(keyboard ? await prepareKeyboard(ctx, keyboard) : null);

	if (ctx.callbackQuery) {
		try {
			await ctx.answerCallbackQuery();
		} catch {
			/* already answered */
		}
	}

	if (ctx.callbackQuery?.message || (targetMessageId && ctx.chat)) {
		try {
			// Explicitly clear the old group menu when no public features are enabled.
			const editOpts = !keyboard && isGroup(ctx) ? { ...opts, reply_markup: { inline_keyboard: [] } } : opts;
			if (ctx.callbackQuery?.message) await ctx.editMessageText(text, editOpts);
			else await ctx.api.editMessageText(ctx.chat!.id, targetMessageId!, text, editOpts);
			return { edited: true };
		} catch (err) {
			const desc = errorText(err, '');
			// Identical content — treat as success (no spam).
			if (desc.includes('message is not modified')) {
				return { edited: true, unchanged: true };
			}
			// A rate-limited edit must not turn into a second message: that extra send is
			// what made one 429 into two and threw out of the handler on 27 Dec 2026.
			// Leave the screen as it is; the next tap re-renders it.
			if (isRateLimited(err)) {
				console.warn('[renderScreen] rate limited, keeping the current screen:', desc);
				return { edited: false, rateLimited: true };
			}
			// Fall through to reply for rare cases (e.g. message too old).
			console.warn('[renderScreen] edit failed, falling back to reply:', desc);
		}
	}

	if (isGroup(ctx)) await replyInGroup(ctx, text, opts, keyboard ? 'buttons' : undefined);
	else await ctx.reply(text, opts);
	return { edited: false };
}

/** Toast-only answer for dead/soon buttons without changing the screen. */
export async function toast(ctx: Context, text: string): Promise<void> {
	try {
		await ctx.answerCallbackQuery({ text, show_alert: false });
	} catch {
		/* ignore */
	}
}

export async function toastAlert(ctx: Context, text: string): Promise<void> {
	try {
		await ctx.answerCallbackQuery({ text, show_alert: true });
	} catch {
		/* ignore */
	}
}
