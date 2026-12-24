import { newGame, type GameRecord } from '../../core/chess/index.js';
import type { GroupMessage } from './groupInteractions.js';

type Topic = Omit<GroupMessage, 'messageId'>;
type Player = { id: number; name: string };

interface DuelRow {
	id: number;
	bot_id: number;
	chat_id: number;
	thread_id: number;
	message_id: number | null;
	white_id: number;
	white_name: string;
	black_id: number | null;
	black_name: string | null;
	status: 'waiting' | 'active' | 'finished';
	expires_at: number;
	revision: number;
	game_json: string;
	selected: number | null;
	promotion: number | null;
}

export interface GroupDuel {
	id: number;
	message: GroupMessage;
	white: Player;
	black: Player | null;
	status: DuelRow['status'];
	expiresAt: number;
	revision: number;
	game: GameRecord;
	selected: number | null;
	promotion: number | null;
}

const CREATE_TABLE = `CREATE TABLE IF NOT EXISTS chess_group_duels (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	bot_id INTEGER NOT NULL,
	chat_id INTEGER NOT NULL,
	thread_id INTEGER NOT NULL,
	message_id INTEGER,
	white_id INTEGER NOT NULL,
	white_name TEXT NOT NULL,
	black_id INTEGER,
	black_name TEXT,
	status TEXT NOT NULL CHECK (status IN ('waiting', 'active', 'finished')),
	expires_at INTEGER NOT NULL,
	revision INTEGER NOT NULL DEFAULT 0,
	game_json TEXT NOT NULL,
	selected INTEGER,
	promotion INTEGER,
	UNIQUE (bot_id, chat_id, message_id),
	CHECK (black_id IS NULL OR black_id != white_id)
)`;
const CREATE_SCOPE = `CREATE INDEX IF NOT EXISTS idx_chess_group_duels_scope
	ON chess_group_duels (bot_id, chat_id, thread_id, status)`;
const CREATE_EXPIRY = `CREATE INDEX IF NOT EXISTS idx_chess_group_duels_expiry
	ON chess_group_duels (expires_at) WHERE status = 'waiting'`;
const MISSING_TABLE = /no such table: (?:main\.)?chess_group_duels\b/i;

function fromRow(row: DuelRow | null): GroupDuel | null {
	if (!row || row.message_id === null) return null;
	return {
		id: row.id,
		message: { botId: row.bot_id, chatId: row.chat_id, threadId: row.thread_id, messageId: row.message_id },
		white: { id: row.white_id, name: row.white_name },
		black: row.black_id === null ? null : { id: row.black_id, name: row.black_name! },
		status: row.status,
		expiresAt: row.expires_at,
		revision: row.revision,
		game: JSON.parse(row.game_json) as GameRecord,
		selected: row.selected,
		promotion: row.promotion,
	};
}

const TOPIC = 'bot_id = ? AND chat_id = ? AND thread_id = ?';
const PLAYING = "status = 'active' AND (white_id = ? OR black_id = ?)";
const scope = ({ botId, chatId, threadId }: Topic) => [botId, chatId, threadId];

export async function reserveDuel(db: D1Database, topic: Topic, white: Player, now: number, expiresAt: number) {
	const insert = () =>
		db
			.prepare(
				`INSERT INTO chess_group_duels (bot_id, chat_id, thread_id, white_id, white_name, status, expires_at, game_json)
			 SELECT ?, ?, ?, ?, ?, 'waiting', ?, ? WHERE NOT EXISTS (
			 SELECT 1 FROM chess_group_duels WHERE ${TOPIC} AND
			 ((${PLAYING}) OR (status = 'waiting' AND white_id = ? AND expires_at > ?))) RETURNING id`,
			)
			.bind(...scope(topic), white.id, white.name, expiresAt, JSON.stringify(newGame()), ...scope(topic), white.id, white.id, white.id, now)
			.first<number>('id');
	try {
		return await insert();
	} catch (err) {
		if (!MISSING_TABLE.test(String(err))) throw err;
		await db.batch([db.prepare(CREATE_TABLE), db.prepare(CREATE_SCOPE), db.prepare(CREATE_EXPIRY)]);
		return insert();
	}
}

export async function anchorDuel(db: D1Database, id: number, message: GroupMessage): Promise<GroupDuel | null> {
	return fromRow(
		await db
			.prepare(
				`UPDATE chess_group_duels SET message_id = ? WHERE id = ? AND ${TOPIC}
			 AND status = 'waiting' AND message_id IS NULL RETURNING *`,
			)
			.bind(message.messageId, id, ...scope(message))
			.first<DuelRow>(),
	);
}

export async function findDuel(db: D1Database, message: GroupMessage): Promise<GroupDuel | null> {
	try {
		return fromRow(
			await db
				.prepare(`SELECT * FROM chess_group_duels WHERE ${TOPIC} AND message_id = ?`)
				.bind(...scope(message), message.messageId)
				.first<DuelRow>(),
		);
	} catch (err) {
		if (!MISSING_TABLE.test(String(err))) throw err;
		return null;
	}
}

export async function findPlayerDuel(db: D1Database, topic: Topic, playerId: number): Promise<GroupDuel | null> {
	try {
		return fromRow(
			await db
				.prepare(`SELECT * FROM chess_group_duels WHERE ${TOPIC} AND ${PLAYING} LIMIT 1`)
				.bind(...scope(topic), playerId, playerId)
				.first<DuelRow>(),
		);
	} catch (err) {
		if (!MISSING_TABLE.test(String(err))) throw err;
		return null;
	}
}

/** One conditional D1 write claims Black, even if people click at the same time or across two invites. */
export async function joinDuel(db: D1Database, duel: GroupDuel, black: Player, now: number): Promise<GroupDuel | null> {
	return fromRow(
		await db
			.prepare(
				`UPDATE chess_group_duels SET black_id = ?, black_name = ?, status = 'active', revision = revision + 1
			 WHERE id = ? AND status = 'waiting' AND white_id != ? AND expires_at > ? AND NOT EXISTS (
			 SELECT 1 FROM chess_group_duels WHERE ${TOPIC} AND status = 'active'
			 AND (white_id IN (?, ?) OR black_id IN (?, ?))) RETURNING *`,
			)
			.bind(black.id, black.name, duel.id, black.id, now, ...scope(duel.message), duel.white.id, black.id, duel.white.id, black.id)
			.first<DuelRow>(),
	);
}

export async function cancelDuel(db: D1Database, id: number, playerId: number): Promise<boolean> {
	const row = await db
		.prepare("DELETE FROM chess_group_duels WHERE id = ? AND white_id = ? AND status = 'waiting' RETURNING id")
		.bind(id, playerId)
		.first();
	return row !== null;
}

/** A revision orders both the board and temporary selection screens, not just the committed moves. */
export async function saveDuel(
	db: D1Database,
	duel: GroupDuel,
	{ game = duel.game, selected = null, promotion = null }: { game?: GameRecord; selected?: number | null; promotion?: number | null } = {},
): Promise<GroupDuel | null> {
	return fromRow(
		await db
			.prepare(
				`UPDATE chess_group_duels SET game_json = ?, status = ?, selected = ?, promotion = ?, revision = revision + 1
			 WHERE id = ? AND status = 'active' AND revision = ? RETURNING *`,
			)
			.bind(JSON.stringify(game), game.result ? 'finished' : 'active', selected, promotion, duel.id, duel.revision)
			.first<DuelRow>(),
	);
}

export async function pruneGroupChessInvites(db: D1Database, now = Date.now()): Promise<void> {
	try {
		await db
			.prepare(
				`DELETE FROM chess_group_duels WHERE id IN (SELECT id FROM chess_group_duels
			 WHERE status = 'waiting' AND expires_at <= ? ORDER BY expires_at LIMIT 200)`,
			)
			.bind(now)
			.run();
	} catch (err) {
		if (!MISSING_TABLE.test(String(err))) throw err;
	}
}

/** If Telegram confirms the board is gone, don't leave both players stuck in an active game. */
export async function discardMissingDuel(db: D1Database, duel: GroupDuel): Promise<boolean> {
	return (
		(await db
			.prepare("DELETE FROM chess_group_duels WHERE id = ? AND status = 'active' AND revision = ? RETURNING id")
			.bind(duel.id, duel.revision)
			.first()) !== null
	);
}
