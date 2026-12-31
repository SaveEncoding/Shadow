import { GrammyError, InlineKeyboard, InputFile, type Bot, type Context } from 'grammy';
import { IllegalMoveError, applyUserMove, finishGame, gameState, gameToPgn, legalMoves } from '../../core/chess/index.js';
import { escapeHtml } from '../../core/text/escape.js';
import { GROUP_DUEL_ACTION, GROUP_DUEL_RESUME, GROUP_DUEL_START } from '../constants/groupChess.js';
import {
	anchorDuel,
	cancelDuel,
	discardMissingDuel,
	findDuel,
	findPlayerDuel,
	joinDuel,
	reserveDuel,
	saveDuel,
	type GroupDuel,
} from '../db/groupChess.js';
import { rateLimitWaitMs } from '../services/apiRateLimit.js';
import { groupReplyOptions, groupThread, isGroup, replyInGroup } from '../services/groupInteractions.js';
import { keyboardIdleMs, type IdleKeyboardEnv } from '../services/idleKeyboards.js';
import { boardKeyboard, chessPlayerLine, gameOverText, gameText, promotionKeyboard } from '../ui/chessScreens.js';
import { prepareKeyboard, toast } from '../ui/render.js';

const MAX_INVITE_MS = 5 * 60_000;
const RESUME_NOTICE = 'برای باز کردن دوبارهٔ تخته، /chess را بفرستید و «ادامهٔ بازی دونفره» را بزنید.';
const STALE_NOTICE = 'این دکمه قدیمی است. ' + RESUME_NOTICE;
/** The board is the only shared state; a rate limit means "try again", not "start over". */
const rateLimitNotice = (waitMs: number) =>
	`⏳ تلگرام ${Math.max(1, Math.ceil(waitMs / 1000))} ثانیه محدودیت نرخ گذاشته. بعد از آن دوباره بزنید تا تخته به‌روز شود.`;
const player = (from: NonNullable<Context['from']>) => ({
	id: from.id,
	name: from.first_name.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, ' ').trim() || from.username || 'بازیکن',
});
const topic = (ctx: Context) => ({ botId: ctx.me.id, chatId: ctx.chat!.id, threadId: groupThread(ctx) });

function invitationText(name: string): string {
	return [
		'♟ <b>دعوت به شطرنج دونفره</b>',
		'',
		`⚪ سفید: <b>${escapeHtml(name)}</b>`,
		'⚫ منتظر بازیکن سیاه…',
		'یک نفر دیگر در همین موضوع باید «پیوستن به بازی» را بزند. دعوت حداکثر ۵ دقیقه باز می‌ماند.',
	].join('\n');
}

export function groupDuelScreen(duel: GroupDuel) {
	const prefix = `cg:d:${duel.revision}`;
	if (!duel.black) {
		return {
			text: invitationText(duel.white.name),
			keyboard: new InlineKeyboard().text('➕ پیوستن به بازی', `${prefix}:j`).success().text('✖️ لغو دعوت', `${prefix}:c`).danger(),
		};
	}
	const players = { white: duel.white.name, black: duel.black.name };
	const { position, status } = gameState(duel.game);
	if (status.over) {
		return {
			text: gameOverText({ position, game: duel.game, mode: 'local', players }),
			keyboard: new InlineKeyboard().text('📄 PGN', `${prefix}:p`).primary(),
		};
	}
	if (duel.selected !== null && duel.promotion !== null) {
		return {
			text: `♻️ <b>ترفیع پیاده</b>\n${chessPlayerLine(players)}\n\nنوبت ${position.turn === 'w' ? 'سفید' : 'سیاه'}: مهرهٔ ترفیع را انتخاب کنید.`,
			keyboard: promotionKeyboard(duel.selected, duel.promotion, prefix)
				.row()
				.text('🔙 بازگشت به تخته', `${prefix}:x`)
				.danger()
				.text('🏳 استعفا', `${prefix}:r`)
				.danger(),
		};
	}
	const selected = duel.selected;
	const targets = selected === null ? [] : legalMoves(position).filter((move) => move.from === selected);
	return {
		text: gameText({ position, status, game: duel.game, mode: 'local', level: 0, players, selected, targets }),
		keyboard: boardKeyboard({ position, selected, targets, sharedPrefix: prefix }),
	};
}

export type BoardEditResult =
	| { status: 'edited' }
	| { status: 'missing' }
	/** Telegram's per-chat rate limit is still in place; the board was not touched. */
	| { status: 'busy'; waitMs: number }
	| { status: 'retry' };

async function editBoard(ctx: Context, messageId: number, text: string, keyboard?: InlineKeyboard): Promise<BoardEditResult> {
	// Never use the normal edit-or-reply fallback: the shared permission belongs to one message only.
	try {
		await ctx.api.editMessageText(ctx.chat!.id, messageId, text, {
			parse_mode: 'HTML',
			reply_markup: keyboard ? await prepareKeyboard(ctx, keyboard) : { inline_keyboard: [] },
		});
		return { status: 'edited' };
	} catch (err) {
		if (err instanceof GrammyError && err.error_code === 400) {
			if (/message is not modified/i.test(err.description)) return { status: 'edited' };
			if (/message to edit not found/i.test(err.description)) return { status: 'missing' };
		}
		const waitMs = rateLimitWaitMs(err);
		if (waitMs !== null) {
			console.warn('[groupChess] rate limited while updating the shared board');
			return { status: 'busy', waitMs };
		}
		console.warn('[groupChess] could not edit shared board');
		return { status: 'retry' };
	}
}

async function showDuel(ctx: Context, db: D1Database, duel: GroupDuel) {
	const screen = groupDuelScreen(duel);
	const result = await editBoard(ctx, duel.message.messageId, screen.text, screen.keyboard);
	if (result.status === 'missing' && duel.status === 'active') {
		const discarded = await discardMissingDuel(db, duel);
		return toast(ctx, discarded ? 'پیام بازی در دسترس نیست. می‌توانید یک بازی جدید بسازید.' : RESUME_NOTICE);
	}
	if (result.status === 'edited') return void (await ctx.answerCallbackQuery().catch(() => {}));
	// The move is already saved; only the board is stale, so ask for another tap instead of a new game.
	if (result.status === 'busy') return toast(ctx, rateLimitNotice(result.waitMs));
	return toast(ctx, RESUME_NOTICE);
}

async function sendPgn(ctx: Context, duel: GroupDuel) {
	const pgn = gameToPgn(duel.game, { white: duel.white.name, black: duel.black!.name });
	if (pgn.length <= 3500) {
		await replyInGroup(ctx, `<pre>${escapeHtml(pgn)}</pre>`, { parse_mode: 'HTML' });
	} else {
		await ctx.replyWithDocument(new InputFile(new TextEncoder().encode(pgn), 'shadow-chess.pgn'), groupReplyOptions(ctx));
	}
	return toast(ctx, 'PGN ارسال شد.');
}

export function groupChessFeature(bot: Bot, env: IdleKeyboardEnv): void {
	const db = env.my_database;
	const group = bot.filter(isGroup);
	group.callbackQuery(GROUP_DUEL_START, async (ctx) => {
		const location = topic(ctx);
		const white = player(ctx.from);
		const now = Date.now();
		const expires = now + Math.min(MAX_INVITE_MS, keyboardIdleMs(env));
		const id = await reserveDuel(db, location, white, now, expires);
		if (!id) return toast(ctx, 'در این موضوع از قبل یک دعوت یا بازی دونفره دارید.');

		let ready = false;
		try {
			// Publish the controls only once the new message has its own persistent scope.
			const sent = await replyInGroup(ctx, '♟ در حال آماده کردن دعوت شطرنج…');
			if (
				sent.from?.id === location.botId &&
				sent.chat.id === location.chatId &&
				sent.message_id > 0 &&
				(sent.is_topic_message ? (sent.message_thread_id ?? 0) : 0) === location.threadId
			) {
				const duel = await anchorDuel(db, id, { ...location, messageId: sent.message_id });
				if (duel) {
					const screen = groupDuelScreen(duel);
					ready = (await editBoard(ctx, sent.message_id, screen.text, screen.keyboard)).status === 'edited';
					if (!ready) await editBoard(ctx, sent.message_id, 'دعوت شطرنج باز نشد. برای تلاش دوباره، /chess را بفرستید.');
				}
			}
		} finally {
			if (!ready) await cancelDuel(db, id, white.id);
		}
		return toast(ctx, ready ? 'دعوت شطرنج در همین موضوع فرستاده شد.' : 'دعوت باز نشد. دوباره تلاش کنید.');
	});

	group.callbackQuery(GROUP_DUEL_RESUME, async (ctx) => {
		const duel = await findPlayerDuel(db, topic(ctx), ctx.from.id);
		if (!duel) return toast(ctx, 'در این موضوع بازی دونفرهٔ فعالی ندارید.');
		// The last real board can be re-armed even after the generic idle cleanup removed its buttons.
		await showDuel(ctx, db, duel);
		const latest = await findDuel(db, duel.message);
		if (latest && latest.revision !== duel.revision) {
			const screen = groupDuelScreen(latest);
			await editBoard(ctx, latest.message.messageId, screen.text, screen.keyboard);
		}
	});

	group.callbackQuery(GROUP_DUEL_ACTION, async (ctx) => {
		const duel = ctx.groupDuel;
		if (!duel) return toast(ctx, 'این بازی در دسترس نیست.');
		const userId = ctx.from.id;
		const action = ctx.match[2]!;
		if (duel.status === 'waiting') {
			if (action === 'j') {
				const joined = await joinDuel(db, duel, player(ctx.from), Date.now());
				return joined ? showDuel(ctx, db, joined) : toast(ctx, 'این دعوت در دسترس نیست یا یکی از شما در این موضوع بازی فعالی دارد.');
			}
			if (action !== 'c' || !(await cancelDuel(db, duel.id, userId))) return toast(ctx, STALE_NOTICE);
			await editBoard(ctx, duel.message.messageId, '✖️ دعوت شطرنج لغو شد.');
			return toast(ctx, 'دعوت لغو شد.');
		}
		if (!duel.black || (userId !== duel.white.id && userId !== duel.black.id)) return toast(ctx, 'شما بازیکن این مسابقه نیستید.');
		if (action === 'p') return sendPgn(ctx, duel);
		if (duel.status !== 'active') return toast(ctx, 'این بازی تمام شده است.');

		const side = userId === duel.white.id ? 'w' : 'b';
		const update = async (next?: Parameters<typeof saveDuel>[2]) => {
			const saved = await saveDuel(db, duel, next);
			return saved ? showDuel(ctx, db, saved) : toast(ctx, STALE_NOTICE);
		};
		if (action === 'r') return update({ game: finishGame(duel.game, side === 'w' ? '0-1' : '1-0', 'resignation') });

		const { position } = gameState(duel.game);
		if (position.turn !== side) return toast(ctx, 'الان نوبت شما نیست.');
		if (action === 'x') return update();
		const [kind, coords] = action.split(':');
		if (!coords) return toast(ctx, STALE_NOTICE);
		const [from, to, promo] = coords.split('-').map(Number);
		if (kind === 's') {
			if (!legalMoves(position).some((move) => move.from === from)) return toast(ctx, 'این مهره حرکت قانونی ندارد.');
			return update({ selected: from });
		}
		if (
			from === undefined ||
			to === undefined ||
			from !== duel.selected ||
			(kind === 'pr' ? duel.promotion !== to : duel.promotion !== null)
		) {
			return toast(ctx, STALE_NOTICE);
		}
		try {
			const next = applyUserMove(duel.game, from, to, promo);
			return update({ game: next.game });
		} catch (err) {
			if (!(err instanceof IllegalMoveError)) throw err;
			if (err.code === 'promotion-required') return update({ selected: from, promotion: to });
			return toast(ctx, 'این حرکت مجاز نیست.');
		}
	});
}
