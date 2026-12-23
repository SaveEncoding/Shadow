import { Api, GrammyError, type Context } from 'grammy';
import { replyInContext } from './groupInteractions.js';
import type { Env } from '../../types.js';
import { claimTransientReplies, finishTransientReplies, queueTransientReply } from '../db/transientReplies.js';

// Longer than the longest typed-input window (15 minutes). Expiry does not change that window.
export const TRANSIENT_REPLY_TTL_MS = 20 * 60_000;
const BATCH_SIZE = 6;
const CONCURRENCY = 2;
const LEASE_MS = 60_000;
const RETRY_MS = 120_000;
// Telegram only supports deleting messages younger than 48 hours. Leave room for clock skew.
const MAX_DELETE_AGE_MS = 47 * 60 * 60_000;

type ReplyOptions = Pick<NonNullable<Parameters<Context['reply']>[1]>, 'parse_mode'> & {
	reply_markup?: { force_reply: true };
};

/** Only for new, standalone text replies that will never be edited into results or referenced by other flows. */
export async function replyTransient(ctx: Context, db: D1Database, text: string, options?: ReplyOptions) {
	const sent = await replyInContext(ctx, text, options);
	const chatId = ctx.chat?.id;
	const botId = ctx.me.id;
	if (
		ctx.chat?.type === 'private' &&
		chatId !== undefined &&
		sent.chat?.id === chatId &&
		sent.chat.type === 'private' &&
		!sent.reply_markup?.inline_keyboard &&
		Number.isSafeInteger(botId) &&
		botId > 0 &&
		Number.isSafeInteger(sent.message_id) &&
		sent.message_id > 0
	) {
		const now = Date.now();
		try {
			await queueTransientReply(db, botId, { chat_id: chatId, message_id: sent.message_id, sent_at: now }, now + TRANSIENT_REPLY_TTL_MS);
		} catch (err) {
			// Telegram already accepted the send. Prefer leaving the prompt visible to failing or sending it again.
			console.error('[transientReplies] could not register sent reply:', err);
		}
	}
	return sent;
}

function cannotDelete(err: unknown): boolean {
	return (
		err instanceof GrammyError &&
		[400, 403].includes(err.error_code) &&
		/message to delete not found|message (?:can['’]t|cannot) be deleted|chat not found|bot was blocked|bot was kicked|user is deactivated/i.test(
			err.description,
		)
	);
}

export async function removeTransientReplies(
	env: Pick<Env, 'my_database' | 'TELEGRAM_TOKEN'>,
	now = Date.now(),
	api?: Pick<Api, 'deleteMessage'>,
): Promise<void> {
	const token = env.TELEGRAM_TOKEN;
	const botId = Number(token?.match(/^(\d+):/)?.[1]);
	// A shared D1 binding or changed token must never pick up another bot's deletions.
	if (!token || !Number.isSafeInteger(botId) || botId <= 0) return;
	const db = env.my_database;
	const client = api ?? new Api(token, { timeoutSeconds: 8 });
	const claimUntil = now + LEASE_MS;
	const due = await claimTransientReplies(db, botId, now, claimUntil, BATCH_SIZE);
	const outcomes = [];
	for (let offset = 0; offset < due.length; offset += CONCURRENCY) {
		outcomes.push(
			...(await Promise.all(
				due.slice(offset, offset + CONCURRENCY).map(async (reply) => {
					const deadline = reply.sent_at + MAX_DELETE_AGE_MS;
					let retryAt: number | null = null;
					if (Math.max(now, Date.now()) < deadline) {
						try {
							await client.deleteMessage(reply.chat_id, reply.message_id);
						} catch (err) {
							if (!cannotDelete(err)) {
								const retryAfter = err instanceof GrammyError ? (err.parameters.retry_after ?? 0) * 1000 : 0;
								retryAt = Math.min(deadline, Math.max(now, Date.now()) + Math.max(RETRY_MS, retryAfter));
								console.warn('[transientReplies] deletion deferred:', err instanceof GrammyError ? err.error_code : 'network error');
							}
						}
					}
					return { reply, retryAt };
				}),
			)),
		);
	}
	await finishTransientReplies(db, botId, claimUntil, outcomes);
}
