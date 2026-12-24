/**
 * فیچر شطرنج (تلگرام).
 *
 * الگوی callback_data:
 *   cg:h                     → خانه‌ی شطرنج
 *   cg:l:<level>             → شروع بازی جدید (0 = دو نفره، 1..4 = سطح موتور)
 *   cg:resume                → ادامه‌ی بازی فعال
 *   cg:s:<sq>                → انتخاب مهره
 *   cg:m:<from>-<to>         → اجرای حرکت
 *   cg:pr:<from>-<to>-<type> → اجرای حرکت با ترفیع
 *   cg:u                     → بازگشت (undo)
 *   cg:r                     → استعفا
 *   cg:p                     → دریافت PGN
 *   cg:stats                 → آمار
 *   cg:x                     → لغو انتخاب
 *
 * نکته‌ی معماری: هیچ حالت «انتخاب مهره» در سرور ذخیره نمی‌شود؛ `from` و `to`
 * داخل callback_data هستند. پس دو کاربر هم‌زمان (یا دو isolate) با هم تداخل ندارند.
 */

import { InlineKeyboard, InputFile, type Bot, type Context } from 'grammy';
import { groupReplyOptions, groupThread, isGroup, replyInGroup } from '../services/groupInteractions.js';
import { escapeHtml } from '../../core/text/escape.js';
import {
	ENGINE_LEVELS,
	IllegalMoveError,
	applyKnownMove,
	applyUserMove,
	chooseMove,
	finishGame,
	gameState,
	gameToPgn,
	legalMoves,
	replay,
	takeBack,
} from '../../core/chess/index.js';
import type { GameState, GameStatus, Move, MoveOutcome, Position, ReplayResult } from '../../core/chess/index.js';
import { findPlayerDuel } from '../db/groupChess.js';
import { groupChessFeature } from './groupChess.js';
import type { IdleKeyboardEnv } from '../services/idleKeyboards.js';
import { closeGame, getActiveGame, getChessStats, saveGame, startGame } from '../db/chess.js';
import type { StoredGame } from '../db/chess.js';
import { sectionKeyboard } from '../ui/buttonSections.js';
import { renderScreen, toast, toastAlert } from '../ui/render.js';
import {
	boardKeyboard,
	chessHomeKeyboard,
	chessHomeText,
	chessStatsText,
	gameOverText,
	gameText,
	promotionKeyboard,
} from '../ui/chessScreens.js';

/** شناسه‌ی چت و کاربر برای callback و command. */
export function chessContext(ctx: Context) {
	const chat = ctx.chat ?? ctx.callbackQuery?.message?.chat ?? null;
	const user = ctx.from ?? null;
	return {
		chatId: chat?.id ?? user?.id ?? null,
		userId: user?.id ?? null,
		chatType: chat?.type ?? null,
		userName: user?.first_name || user?.username || 'بازیکن',
	};
}

/** نوع چت تلگرام، از خود grammY گرفته شده تا لیست دستی نگه نداریم. */
type TelegramChatType = NonNullable<Context['chat']>['type'];

/** آیا امکان بازی در این چت هست؟ (شطرنج در کانال بی‌معناست) */
export function isPlayableChatType(type: TelegramChatType | null | undefined): boolean {
	return type === 'private' || type === 'group' || type === 'supergroup';
}

/** یک بازی فعال را می‌گیرد و بررسی می‌کند مال همین چت است. */
export async function loadActiveGame(db: D1Database, chatId: number): Promise<StoredGame | null> {
	return (await getActiveGame(db, chatId)) ?? null;
}

/**
 * نوبت موتور را (اگر نوبتش است) بازی می‌کند.
 * انتخاب حرکت **قطعی** است: همان بازی + همان شماره‌ی حرکت = همان پاسخ موتور.
 */
export interface EngineTurnResult {
	row: StoredGame;
	/** نتیجه‌ی حرکت موتور؛ `null` یعنی موتور حرکتی نکرد (نوبت او نبود، بازی تمام بود یا حرکتی نمانده) */
	played: MoveOutcome | null;
}

export function playEngineTurn(row: StoredGame, state?: ReplayResult): EngineTurnResult {
	if (row.mode !== 'engine' || row.game.result) return { row, played: null };

	// اگر فراخوان وضعیت را دارد (مثلاً از `applyUserMove`)، همان را می‌دهیم تا
	// تاریخچه دو بار بازپخش نشود؛ وگرنه یک‌بار این‌جا بازپخش می‌شود.
	const current = state ?? replay(row.game.startFen, row.game.moves);
	if (current.position.turn !== 'b') return { row, played: null };

	const { move } = chooseMove(current.position, row.level, (row.seed + row.game.moves.length * 7919) >>> 0);
	if (!move) return { row, played: null };

	// حرکت از خود همین تخته انتخاب شده، پس قانونی است؛ نیازی به بازپخش و
	// جست‌وجوی دوباره نیست.
	const played = applyKnownMove(row.game, current, move);
	return { row: { ...row, game: played.game }, played };
}

export interface ScreenForOptions {
	selected?: number | null;
	targets?: readonly Move[];
	/** تخته/وضعیت از پیش محاسبه‌شده (با `gameState`) تا دوباره بازپخش نشود */
	state?: { position: Position; status: GameStatus } | null;
}

/**
 * ساخت متن/کیبورد صفحه برای یک ردیف بازی.
 *
 * `state` اختیاری است: اگر فراخوان از قبل تخته و وضعیت را دارد (با `gameState`
 * که یک‌بار بازپخش می‌کند)، دوباره بازپخش نمی‌کنیم.
 */
export function screenFor(row: StoredGame, { selected = null, targets = [], state = null }: ScreenForOptions = {}) {
	const { position, status } = state ?? gameState(row.game);

	if (status.over || row.game.result) {
		return {
			text: gameOverText({ position, game: row.game, mode: row.mode }),
			keyboard: new InlineKeyboard()
				.text('♟ بازی جدید', 'cg:n')
				.success()
				.text('📄 PGN', 'cg:p')
				.primary()
				.row()
				.text('🏠 منو', 'm:h')
				.danger(),
			position,
			status,
		};
	}

	return {
		text: gameText({
			position,
			game: row.game,
			status,
			mode: row.mode,
			level: row.level,
			selected,
			targets,
		}),
		keyboard: boardKeyboard({ position, selected, targets }),
		position,
		status,
	};
}

/** شروع بازی جدید. */
export async function createGame(
	db: D1Database,
	{ chatId, userId, level, topicId }: { chatId: number; userId: number; level: number; topicId?: number },
) {
	/** @type {'engine'|'local'} */
	const mode = level === 0 ? 'local' : 'engine';
	const seed = Math.abs((chatId ^ (userId * 2654435761)) % 1_000_000);
	return startGame(db, { chatId, userId, mode, level, seed, topicId });
}

export interface CommitMoveFailure {
	ok: false;
	code: string;
	message: string;
}

export interface CommitMoveSuccess {
	ok: true;
	row: StoredGame;
	san: string;
	status: GameStatus;
	/** تخته و وضعیت نهایی؛ رندر با همین انجام می‌شود تا دوباره بازپخش نشود */
	state: GameState;
}

/**
 * اجرای حرکت و پاسخ موتور، با ذخیره‌ی اتمیک.
 */
export async function commitMove(
	db: D1Database,
	row: StoredGame,
	from: number,
	to: number,
	promo?: number,
): Promise<CommitMoveSuccess | CommitMoveFailure> {
	let outcome;
	try {
		outcome = applyUserMove(row.game, from, to, promo);
	} catch (err) {
		if (err instanceof IllegalMoveError) {
			return { ok: false, code: err.code, message: err.message };
		}
		throw err;
	}

	const afterUser = { ...row, game: outcome.game };
	// پاسخ موتور روی همان وضعیتی سوار می‌شود که حرکت کاربر ساخت.
	const turn = outcome.status.over ? { row: afterUser, played: null } : playEngineTurn(afterUser, outcome.state);
	const finalRow = turn.row;
	const finalStatus = turn.played?.status ?? outcome.status;
	const finalState = turn.played?.state ?? outcome.state;

	// اگر بازی تمام شد، ردیف باید از «فعال» خارج شود تا بازی بعدی روی آن سوار نشود.
	const saved = outcome.status.over
		? await closeGame(db, row.id, finalRow.game, 'finished', row.game.fen)
		: await saveGame(db, row.id, finalRow.game, row.game.fen);
	if (!saved) {
		// کسی دیگر زودتر این وضعیت را نوشته است (دو کلیک سریع)
		return { ok: false, code: 'stale', message: 'این حرکت ثبت نشد؛ صفحه به‌روز شد.' };
	}

	return { ok: true, row: finalRow, san: outcome.san, status: finalStatus, state: { position: finalState.position, status: finalStatus } };
}

/**
 * جداکردن نتیجه‌ی ناموفق.
 *
 * چرا predicate و نه `if (!result.ok)`؟ چون بدون آن، `ok` در هر دو شاخه‌ی
 * union یک `boolean` است و TypeScript نمی‌تواند فیلدهای اختصاصی `row`/`code`
 * را از هم جدا کند؛ predicate این کار را در یک جا انجام می‌دهد.
 */
function isMoveFailure(result: CommitMoveSuccess | CommitMoveFailure): result is CommitMoveFailure {
	return !result.ok;
}

/** پیام فارسی برای خطاهای حرکت */
export function illegalMoveMessage(code: string | undefined): string {
	switch (code) {
		case 'no-piece':
			return 'مهره‌ای از نوبت شما در این خانه نیست.';
		case 'promotion-required':
			return 'مهره‌ی ترفیع را انتخاب کنید.';
		case 'game-over':
			return 'این بازی تمام شده است.';
		case 'stale':
			return 'این حرکت ثبت نشد؛ صفحه به‌روز شد.';
		default:
			return 'این حرکت مجاز نیست.';
	}
}

/** ثبت فیچر روی بات. */
export function chessFeature(bot: Bot, env: IdleKeyboardEnv): void {
	const db = env.my_database;
	groupChessFeature(bot, env);
	const activeFor = (ctx: Context) => {
		const { chatId, userId } = chessContext(ctx);
		if (!chatId || !userId) return Promise.resolve(null);
		return getActiveGame(db, chatId, isGroup(ctx) ? { userId, topicId: groupThread(ctx) } : undefined);
	};

	const openHome = async (ctx: Context) => {
		const { userId, chatType } = chessContext(ctx);
		if (!isPlayableChatType(chatType)) {
			return renderScreen(ctx, '♟ شطرنج فقط در چت خصوصی یا گروه قابل بازی است.');
		}
		const group = isGroup(ctx);
		const [stats, activeGame, duel] = await Promise.all([
			userId && !group ? getChessStats(db, userId) : null,
			activeFor(ctx),
			group && userId && ctx.chat
				? findPlayerDuel(db, { botId: ctx.me.id, chatId: ctx.chat.id, threadId: groupThread(ctx) }, userId)
				: null,
		]);
		return renderScreen(
			ctx,
			chessHomeText({ stats, activeGame, hasDuel: Boolean(duel), group }),
			chessHomeKeyboard({ hasActiveGame: Boolean(activeGame), hasDuel: Boolean(duel), group, groupStats: ctx.groupManager }),
		);
	};

	bot.command('chess', openHome);
	bot.command('sh', openHome);
	bot.callbackQuery('cg:h', openHome);

	bot.callbackQuery('cg:stats', async (ctx) => {
		const { userId } = chessContext(ctx);
		const stats = userId ? await getChessStats(db, userId) : null;
		if (!stats) return toast(ctx, 'آماری موجود نیست.');
		return renderScreen(ctx, chessStatsText(stats), sectionKeyboard('chessstats').text('🔙 بازگشت', 'cg:h').danger());
	});

	bot.callbackQuery('cg:n', openHome);

	bot.callbackQuery(/^cg:l:(\d)$/, async (ctx) => {
		const { chatId, userId, chatType } = chessContext(ctx);
		if (!chatId || !userId) return toast(ctx, 'شناسه‌ی کاربر پیدا نشد.');
		if (!isPlayableChatType(chatType)) return toast(ctx, 'در این چت نمی‌شود بازی کرد.');

		const level = Number(ctx.match[1]);
		if (level !== 0 && !ENGINE_LEVELS[level]) return toast(ctx, 'سطح نامعتبر است.');

		const row = await createGame(db, { chatId, userId, level, topicId: isGroup(ctx) ? groupThread(ctx) : undefined });
		const screen = screenFor(row);
		return renderScreen(ctx, screen.text, screen.keyboard);
	});

	bot.callbackQuery('cg:resume', async (ctx) => {
		const row = await activeFor(ctx);
		if (!row) return toast(ctx, 'بازی فعالی ندارید.');
		const screen = screenFor(row);
		return renderScreen(ctx, screen.text, screen.keyboard);
	});

	bot.callbackQuery('cg:x', async (ctx) => {
		const row = await activeFor(ctx);
		if (!row) return toast(ctx, 'بازی فعالی ندارید.');
		const screen = screenFor(row);
		return renderScreen(ctx, screen.text, screen.keyboard);
	});

	bot.callbackQuery(/^cg:s:(\d{1,2})$/, async (ctx) => {
		const row = await activeFor(ctx);
		if (!row) return toast(ctx, 'بازی فعالی ندارید؛ یک بازی جدید شروع کنید.');

		const square = Number(ctx.match[1]);
		const state = gameState(row.game);
		const position = state.position;
		const piece = position.board[square]!;
		const mine = piece !== 0 && piece > 0 === (position.turn === 'w');

		if (!mine) return toast(ctx, 'این مهره از نوبت شما نیست.');

		const targets = legalMoves(position).filter((m) => m.from === square);
		if (targets.length === 0) return toast(ctx, 'این مهره حرکت قانونی ندارد.');

		const screen = screenFor(row, { selected: square, targets, state });
		return renderScreen(ctx, screen.text, screen.keyboard);
	});

	const executeMove = async (ctx: Context, from: number, to: number, promo: number | undefined) => {
		const row = await activeFor(ctx);
		if (!row) return toast(ctx, 'بازی فعالی ندارید.');

		const result = await commitMove(db, row, from, to, promo);
		if (isMoveFailure(result)) {
			if (result.code === 'promotion-required') {
				return renderScreen(ctx, '♻️ <b>ترفیع</b>\n\nمهره‌ای که پیاده به آن تبدیل می‌شود را انتخاب کنید.', promotionKeyboard(from, to));
			}
			return toast(ctx, illegalMoveMessage(result.code));
		}

		const screen = screenFor(result.row, { state: result.state });
		return renderScreen(ctx, screen.text, screen.keyboard);
	};

	bot.callbackQuery(/^cg:m:(\d{1,2})-(\d{1,2})$/, async (ctx) => {
		await executeMove(ctx, Number(ctx.match[1]), Number(ctx.match[2]), undefined);
	});

	bot.callbackQuery(/^cg:pr:(\d{1,2})-(\d{1,2})-(\d)$/, async (ctx) => {
		await executeMove(ctx, Number(ctx.match[1]), Number(ctx.match[2]), Number(ctx.match[3]));
	});

	bot.callbackQuery('cg:u', async (ctx) => {
		const row = await activeFor(ctx);
		if (!row) return toast(ctx, 'بازی فعالی ندارید.');
		if (row.game.moves.length === 0) return toast(ctx, 'هنوز حرکتی انجام نشده است.');

		// در حالت موتور، بازگشت باید هر دو نیم‌حرکت (حرکت شما و پاسخ موتور) را برگرداند.
		const plies = row.mode === 'engine' && row.game.moves.length >= 2 ? 2 : 1;
		const rewound = takeBack(row.game, plies);
		const saved = await saveGame(db, row.id, rewound, row.game.fen);
		if (!saved) return toast(ctx, 'بازگشت ثبت نشد؛ صفحه به‌روز شد.');

		const screen = screenFor({ ...row, game: rewound });
		return renderScreen(ctx, screen.text, screen.keyboard);
	});

	bot.callbackQuery('cg:r', async (ctx) => {
		const row = await activeFor(ctx);
		if (!row) return toast(ctx, 'بازی فعالی ندارید.');
		if (row.game.result) return toast(ctx, 'این بازی تمام شده است.');

		const { position } = gameState(row.game);
		// در حالت دو نفره، «استعفا» به معنی تسلیم بازیکنی است که نوبتش است.
		const result: '0-1' | '1-0' = position.turn === 'w' ? '0-1' : '1-0';
		const finished = finishGame(row.game, result, 'resignation');
		await closeGame(db, row.id, finished, 'finished');

		const screen = screenFor({ ...row, game: finished });
		return renderScreen(ctx, screen.text, screen.keyboard);
	});

	bot.callbackQuery('cg:p', async (ctx) => {
		const { userName } = chessContext(ctx);
		const row = await activeFor(ctx);
		if (!row) return toast(ctx, 'بازی فعالی ندارید.');

		const pgn = gameToPgn(row.game, {
			white: row.mode === 'engine' && !isGroup(ctx) ? userName : 'سفید',
			black: row.mode === 'engine' ? `Shadow (${ENGINE_LEVELS[row.level]?.label ?? 'موتور'})` : 'سیاه',
			level: row.level || undefined,
		});

		if (pgn.length <= 3_500) {
			const text = `<pre>${escapeHtml(pgn)}</pre>`;
			const options = { parse_mode: 'HTML' as const, reply_markup: new InlineKeyboard().text('🔙 بازگشت به بازی', 'cg:resume').danger() };
			if (isGroup(ctx)) await replyInGroup(ctx, text, options, 'buttons');
			else await ctx.reply(text, options);
			return toast(ctx, 'PGN ارسال شد.');
		}

		// grammY در Workers می‌تواند Uint8Array را مستقیم به multipart تبدیل کند.
		await ctx.replyWithDocument(new InputFile(new TextEncoder().encode(pgn), 'shadow-chess.pgn'), {
			caption: '📄 PGN این بازی',
			...(isGroup(ctx) ? groupReplyOptions(ctx) : {}),
		});
		return toast(ctx, 'PGN ارسال شد.');
	});

	// گزارش خطای غیرمنتظره به کاربر، بدون شکستن حلقه‌ی بات
	bot.callbackQuery(/^cg:/, async (ctx) => {
		try {
			await toastAlert(ctx, 'این گزینه در دسترس نیست.');
		} catch {
			/* ignore */
		}
	});
}
