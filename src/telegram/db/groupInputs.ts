import type { GroupMessage } from './groupInteractions.js';

const CREATE = `CREATE TABLE IF NOT EXISTS ui_group_inputs (
	bot_id INTEGER NOT NULL, chat_id INTEGER NOT NULL, thread_id INTEGER NOT NULL,
	message_id INTEGER NOT NULL, user_id INTEGER NOT NULL,
	kind TEXT NOT NULL, payload TEXT NOT NULL, expires_at INTEGER NOT NULL,
	PRIMARY KEY (bot_id, chat_id, message_id)
)`;
const INDEX = 'CREATE INDEX IF NOT EXISTS idx_ui_group_inputs_expiry ON ui_group_inputs (expires_at)';
const MISSING = /no such table: (?:main\.)?ui_group_inputs\b/i;
export const GROUP_INPUT_KINDS = ['registration', 'suffix', 'button', 'capture', 'delay', 'draft'] as const;
export type GroupInputKind = (typeof GROUP_INPUT_KINDS)[number];
export type GroupInput = { kind: GroupInputKind; payload: string };
export type GroupInputRef = { message: GroupMessage; userId: number; input: GroupInput };
export const groupInputKey = (message: GroupMessage, userId: number) => [
	message.botId,
	message.chatId,
	message.threadId,
	message.messageId,
	userId,
];
export const groupInputWhere = 'bot_id = ? AND chat_id = ? AND thread_id = ? AND message_id = ? AND user_id = ? AND expires_at > ?';

export async function saveGroupInput(
	db: D1Database,
	message: GroupMessage,
	userId: number,
	kind: GroupInputKind,
	data: unknown,
	expires: number,
) {
	const insert = () =>
		db.batch([
			db
				.prepare(
					'DELETE FROM ui_group_inputs WHERE bot_id = ? AND chat_id = ? AND thread_id = ? AND user_id = ? AND kind = ? AND message_id < ?',
				)
				.bind(message.botId, message.chatId, message.threadId, userId, kind, message.messageId),
			db
				.prepare(
					`INSERT INTO ui_group_inputs (bot_id, chat_id, thread_id, message_id, user_id, kind, payload, expires_at)
		SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM ui_group_inputs WHERE bot_id = ? AND chat_id = ? AND thread_id = ? AND user_id = ? AND kind = ? AND message_id > ?) ON CONFLICT(bot_id, chat_id, message_id) DO NOTHING`,
				)
				.bind(
					...groupInputKey(message, userId),
					kind,
					JSON.stringify(data),
					expires,
					message.botId,
					message.chatId,
					message.threadId,
					userId,
					kind,
					message.messageId,
				),
		]);
	try {
		await insert();
	} catch (err) {
		if (!MISSING.test(String(err))) throw err;
		await db.batch([db.prepare(CREATE), db.prepare(INDEX)]);
		await insert();
	}
}

export async function findGroupInput(db: D1Database, message: GroupMessage, userId: number, now: number): Promise<GroupInput | null> {
	try {
		return await db
			.prepare(`SELECT kind, payload FROM ui_group_inputs WHERE ${groupInputWhere}`)
			.bind(...groupInputKey(message, userId), now)
			.first<GroupInput>();
	} catch (err) {
		if (MISSING.test(String(err))) return null;
		throw err;
	}
}

export async function consumeGroupInput(
	db: D1Database,
	message: GroupMessage,
	userId: number,
	input: GroupInput,
	now: number,
): Promise<boolean> {
	const row = await db
		.prepare(`DELETE FROM ui_group_inputs WHERE ${groupInputWhere} AND kind = ? AND payload = ? RETURNING message_id`)
		.bind(...groupInputKey(message, userId), now, input.kind, input.payload)
		.first();
	return row !== null;
}

/** Exit only cancels the label prompt belonging to this owner, topic and editor message. */
export async function cancelGroupButtonPrompt(db: D1Database, menu: GroupMessage, userId: number): Promise<void> {
	try {
		await db
			.prepare(
				`DELETE FROM ui_group_inputs
				 WHERE bot_id = ? AND chat_id = ? AND thread_id = ? AND user_id = ? AND kind = 'button'
				 AND json_extract(CASE WHEN json_valid(payload) THEN payload ELSE '{}' END, '$.menuMessageId') = ?`,
			)
			.bind(menu.botId, menu.chatId, menu.threadId, userId, menu.messageId)
			.run();
	} catch (err) {
		if (!MISSING.test(String(err))) throw err;
	}
}

export async function pruneGroupInputs(db: D1Database, now = Date.now()) {
	try {
		await db
			.prepare(
				'DELETE FROM ui_group_inputs WHERE rowid IN (SELECT rowid FROM ui_group_inputs WHERE expires_at <= ? ORDER BY expires_at LIMIT 200)',
			)
			.bind(now)
			.run();
	} catch (err) {
		if (!MISSING.test(String(err))) throw err;
	}
}
