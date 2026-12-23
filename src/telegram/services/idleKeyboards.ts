import { Api, GrammyError, type MiddlewareFn } from 'grammy';
import type { Env } from '../../types.js';
import { armKeyboard, claimDueKeyboards, finishKeyboardCleanup, touchKeyboard } from '../db/idleKeyboards.js';

export type IdleKeyboardEnv = Pick<Env, 'my_database' | 'TELEGRAM_BUTTON_IDLE_SECONDS'>;
const DEFAULT_IDLE_SECONDS = 5 * 60;
const CLEANUP_BATCH = 12;
const CLEANUP_CONCURRENCY = 4;
const CLEANUP_LEASE_MS = 60_000;
const CLEANUP_RETRY_MS = 120_000;
const EXPIRED_NOTICE = '⌛ دکمه‌های این پیام منقضی شده‌اند. برای باز کردن دوبارهٔ منو، /start را بفرستید.';
const UNAVAILABLE_NOTICE = 'بررسی اعتبار دکمه ممکن نشد. لطفاً دوباره تلاش کنید.';

export function keyboardIdleMs(env: IdleKeyboardEnv): number {
	const value = env.TELEGRAM_BUTTON_IDLE_SECONDS?.trim() ?? '';
	const seconds = Number(value);
	return (/^\d+$/.test(value) && seconds >= 1 && seconds <= 86_400 ? seconds : DEFAULT_IDLE_SECONDS) * 1000;
}

/** Track every callback keyboard in the Telegram API layer, including direct replies and media previews. */
export function trackIdleKeyboards(api: Api, env: IdleKeyboardEnv): void {
	const db = env.my_database;
	const ttl = keyboardIdleMs(env);
	api.config.use(async (prev, method, payload, signal) => {
		if (!method.startsWith('send') && method !== 'copyMessage' && !method.startsWith('editMessage')) {
			return prev(method, payload, signal);
		}
		const args = payload as {
			chat_id?: string | number;
			message_id?: number;
			reply_markup?: { inline_keyboard?: Array<Array<{ callback_data?: string }>> };
		};
		if (!args.reply_markup?.inline_keyboard?.some((row) => row.some((button) => button.callback_data !== undefined))) {
			return prev(method, payload, signal);
		}
		if (method.startsWith('editMessage') && typeof args.chat_id === 'number' && typeof args.message_id === 'number') {
			const armed = await armKeyboard(db, { chat_id: args.chat_id, message_id: args.message_id }, Date.now(), ttl);
			if (!armed) {
				// Cron owns this expired message. Let existing edit/reply fallbacks open a new message
				// instead of racing a fresh keyboard onto the one being stripped.
				return { ok: false, error_code: 400, description: 'Shadow: expired keyboard is being removed' };
			}
			return prev(method, payload, signal);
		}
		const response = await prev(method, payload, signal);
		if (response.ok && response.result && typeof response.result === 'object' && 'message_id' in response.result) {
			const result = response.result as { chat?: { id: number }; message_id: number };
			const chatId = result.chat?.id ?? args.chat_id;
			if (typeof chatId === 'number' && result.message_id > 0) {
				try {
					await armKeyboard(db, { chat_id: chatId, message_id: result.message_id }, Date.now(), ttl);
				} catch (err) {
					// Telegram already sent the message: never turn this into a duplicate send.
					console.error('[idleKeyboards] could not register sent keyboard:', err);
				}
			}
		}
		return response;
	});
}

export function gateIdleKeyboardCallbacks(env: IdleKeyboardEnv): MiddlewareFn {
	const ttl = keyboardIdleMs(env);
	return async (ctx, next) => {
		if (ctx.callbackQuery?.data === undefined) return next();
		const message = ctx.callbackQuery.message;
		if (!message) return next(); // Shadow does not send inline-mode messages with no chat/message ID.
		let notice = EXPIRED_NOTICE;
		try {
			const active =
				message.date !== 0 &&
				(await touchKeyboard(
					env.my_database,
					{ chat_id: message.chat.id, message_id: message.message_id },
					message.date * 1000,
					Date.now(),
					ttl,
				));
			if (active) return next();
		} catch (err) {
			console.error('[idleKeyboards] could not check callback:', err);
			notice = UNAVAILABLE_NOTICE;
		}
		await ctx.answerCallbackQuery({ text: notice }).catch(() => {});
	};
}

function cannotRemove(err: unknown): boolean {
	return (
		err instanceof GrammyError &&
		[400, 403].includes(err.error_code) &&
		/message is not modified|message to edit not found|message can't be edited|chat not found|bot was blocked|bot was kicked|user is deactivated/i.test(
			err.description,
		)
	);
}

/** The existing minute cron sweeps a bounded batch without holding a Worker open for five minutes. */
export async function removeIdleKeyboards(
	env: Pick<Env, 'my_database' | 'TELEGRAM_TOKEN'>,
	now = Date.now(),
	api?: Pick<Api, 'editMessageReplyMarkup'>,
): Promise<void> {
	if (!env.TELEGRAM_TOKEN) return;
	const client = api ?? new Api(env.TELEGRAM_TOKEN, { timeoutSeconds: 8 });
	const db = env.my_database;
	const claimUntil = now + CLEANUP_LEASE_MS;
	const due = await claimDueKeyboards(db, now, claimUntil, CLEANUP_BATCH);
	for (let offset = 0; offset < due.length; offset += CLEANUP_CONCURRENCY) {
		await Promise.all(
			due.slice(offset, offset + CLEANUP_CONCURRENCY).map(async (message) => {
				let retryAt: number | null = null;
				try {
					await client.editMessageReplyMarkup(message.chat_id, message.message_id, { reply_markup: { inline_keyboard: [] } });
				} catch (err) {
					if (!cannotRemove(err)) {
						const retryAfter = err instanceof GrammyError ? (err.parameters.retry_after ?? 0) * 1000 : 0;
						retryAt = Math.max(now, Date.now()) + Math.max(CLEANUP_RETRY_MS, retryAfter);
						console.warn('[idleKeyboards] keyboard cleanup deferred:', err instanceof GrammyError ? err.error_code : 'network error');
					}
				}
				await finishKeyboardCleanup(db, message, claimUntil, retryAt);
			}),
		);
	}
}
