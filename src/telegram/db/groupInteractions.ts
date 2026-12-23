export interface GroupMessage {
	botId: number;
	chatId: number;
	threadId: number;
	messageId: number;
}

export type GroupInteractionKind = 'buttons' | 'echo';

const CREATE_TABLE = `CREATE TABLE IF NOT EXISTS ui_group_interactions (
	bot_id INTEGER NOT NULL,
	chat_id INTEGER NOT NULL,
	thread_id INTEGER NOT NULL,
	message_id INTEGER NOT NULL,
	user_id INTEGER NOT NULL,
	kind TEXT NOT NULL CHECK (kind IN ('buttons', 'echo')),
	expires_at INTEGER NOT NULL,
	PRIMARY KEY (bot_id, chat_id, message_id)
)`;
const CREATE_INDEX = 'CREATE INDEX IF NOT EXISTS idx_ui_group_interactions_expiry ON ui_group_interactions (expires_at)';
const MISSING_TABLE = /no such table: (?:main\.)?ui_group_interactions\b/i;

function key(message: GroupMessage): number[] {
	return [message.botId, message.chatId, message.messageId, message.threadId];
}

export async function bindGroupMessage(db: D1Database, message: GroupMessage, userId: number, kind: GroupInteractionKind, expires: number) {
	const insert = () =>
		db
			.prepare(
				`INSERT INTO ui_group_interactions (bot_id, chat_id, message_id, thread_id, user_id, kind, expires_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(bot_id, chat_id, message_id) DO NOTHING`,
			)
			.bind(...key(message), userId, kind, expires)
			.run();
	try {
		await insert();
	} catch (err) {
		if (!MISSING_TABLE.test(String(err))) throw err;
		await db.batch([db.prepare(CREATE_TABLE), db.prepare(CREATE_INDEX)]);
		await insert();
	}
}

export async function useGroupButtons(
	db: D1Database,
	message: GroupMessage,
	userId: number,
	now: number,
	expires: number,
): Promise<boolean> {
	try {
		return (
			(await db
				.prepare(
					`UPDATE ui_group_interactions SET expires_at = MAX(expires_at, ?)
		 WHERE bot_id = ? AND chat_id = ? AND message_id = ? AND thread_id = ? AND user_id = ? AND kind = 'buttons' AND expires_at > ?
		 RETURNING message_id`,
				)
				.bind(expires, ...key(message), userId, now)
				.first()) !== null
		);
	} catch (err) {
		if (MISSING_TABLE.test(String(err))) return false;
		throw err;
	}
}

export async function consumeGroupEcho(db: D1Database, message: GroupMessage, userId: number, now: number): Promise<boolean> {
	try {
		return (
			(await db
				.prepare(
					`DELETE FROM ui_group_interactions
		 WHERE bot_id = ? AND chat_id = ? AND message_id = ? AND thread_id = ? AND user_id = ? AND kind = 'echo' AND expires_at > ?
		 RETURNING message_id`,
				)
				.bind(...key(message), userId, now)
				.first()) !== null
		);
	} catch (err) {
		if (MISSING_TABLE.test(String(err))) return false;
		throw err;
	}
}

/** Metadata only. The existing idle timer independently clears visible keyboards. */
export async function pruneGroupInteractions(db: D1Database, now = Date.now()): Promise<void> {
	try {
		await db
			.prepare(
				`DELETE FROM ui_group_interactions WHERE rowid IN (
		 SELECT rowid FROM ui_group_interactions WHERE expires_at <= ? ORDER BY expires_at LIMIT 200
		)`,
			)
			.bind(now)
			.run();
	} catch (err) {
		if (!MISSING_TABLE.test(String(err))) throw err;
	}
}
