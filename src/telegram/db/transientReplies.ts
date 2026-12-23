export interface TransientReply {
	chat_id: number;
	message_id: number;
	sent_at: number;
}

const CREATE_REPLIES = `CREATE TABLE IF NOT EXISTS ui_transient_replies (
	bot_id INTEGER NOT NULL,
	chat_id INTEGER NOT NULL,
	message_id INTEGER NOT NULL,
	sent_at INTEGER NOT NULL,
	next_attempt_at INTEGER NOT NULL,
	claim_until INTEGER NOT NULL DEFAULT 0,
	PRIMARY KEY (bot_id, chat_id, message_id)
)`;
const CREATE_DUE_INDEX = 'CREATE INDEX IF NOT EXISTS idx_ui_transient_replies_due ON ui_transient_replies (bot_id, next_attempt_at)';

function missingTable(err: unknown): boolean {
	return /no such table: (?:main\.)?ui_transient_replies\b/i.test(String(err));
}

export async function queueTransientReply(db: D1Database, botId: number, reply: TransientReply, deleteAt: number): Promise<void> {
	const insert = () =>
		db
			.prepare('INSERT OR IGNORE INTO ui_transient_replies (bot_id, chat_id, message_id, sent_at, next_attempt_at) VALUES (?, ?, ?, ?, ?)')
			.bind(botId, reply.chat_id, reply.message_id, reply.sent_at, deleteAt)
			.run();
	try {
		await insert();
	} catch (err) {
		if (!missingTable(err)) throw err;
		await db.batch([db.prepare(CREATE_REPLIES), db.prepare(CREATE_DUE_INDEX)]);
		await insert();
	}
}

export async function claimTransientReplies(
	db: D1Database,
	botId: number,
	now: number,
	claimUntil: number,
	limit: number,
): Promise<TransientReply[]> {
	try {
		const { results } = await db
			.prepare(
				`UPDATE ui_transient_replies SET claim_until = ?1, next_attempt_at = ?1
				 WHERE bot_id = ?2 AND (chat_id, message_id) IN (
				   SELECT chat_id, message_id FROM ui_transient_replies
				   WHERE bot_id = ?2 AND next_attempt_at <= ?3 AND claim_until <= ?3
				   ORDER BY next_attempt_at, chat_id, message_id LIMIT ?4
				 ) RETURNING chat_id, message_id, sent_at`,
			)
			.bind(claimUntil, botId, now, limit)
			.all<TransientReply>();
		return results;
	} catch (err) {
		// An existing installation may not have sent any disposable replies since rollout.
		if (missingTable(err)) return [];
		throw err;
	}
}

export async function finishTransientReplies(
	db: D1Database,
	botId: number,
	claimUntil: number,
	outcomes: { reply: TransientReply; retryAt: number | null }[],
): Promise<void> {
	const where = 'WHERE bot_id = ? AND chat_id = ? AND message_id = ? AND claim_until = ?';
	if (!outcomes.length) return;
	await db.batch(
		outcomes.map(({ reply, retryAt }) => {
			const key = [botId, reply.chat_id, reply.message_id, claimUntil];
			return retryAt === null
				? db.prepare(`DELETE FROM ui_transient_replies ${where}`).bind(...key)
				: db.prepare(`UPDATE ui_transient_replies SET claim_until = 0, next_attempt_at = ? ${where}`).bind(retryAt, ...key);
		}),
	);
}
