export interface KeyboardMessage {
	chat_id: number;
	message_id: number;
}

const CREATE_KEYBOARDS = `CREATE TABLE IF NOT EXISTS ui_idle_keyboards (
	chat_id INTEGER NOT NULL,
	message_id INTEGER NOT NULL,
	expires_at INTEGER NOT NULL,
	next_attempt_at INTEGER NOT NULL,
	claim_until INTEGER NOT NULL DEFAULT 0,
	PRIMARY KEY (chat_id, message_id)
)`;
const CREATE_DUE_INDEX = 'CREATE INDEX IF NOT EXISTS idx_ui_idle_keyboards_due ON ui_idle_keyboards (next_attempt_at)';

async function withTable<T>(db: D1Database, work: () => Promise<T>): Promise<T> {
	try {
		return await work();
	} catch (err) {
		if (!/no such table: (?:main\.)?ui_idle_keyboards\b/i.test(String(err))) throw err;
		// Existing deployments don't need a separate schema command for this table.
		await db.batch([db.prepare(CREATE_KEYBOARDS), db.prepare(CREATE_DUE_INDEX)]);
		return work();
	}
}

export async function armKeyboard(db: D1Database, message: KeyboardMessage, now: number, ttl: number): Promise<boolean> {
	const expires = now + ttl;
	const row = await withTable(db, () =>
		db
			.prepare(
				`INSERT INTO ui_idle_keyboards (chat_id, message_id, expires_at, next_attempt_at)
				 VALUES (?, ?, ?, ?)
				 ON CONFLICT(chat_id, message_id) DO UPDATE SET
				   expires_at = MAX(expires_at, excluded.expires_at),
				   next_attempt_at = MAX(expires_at, excluded.expires_at), claim_until = 0
				 WHERE claim_until <= ?
				 RETURNING message_id`,
			)
			.bind(message.chat_id, message.message_id, expires, expires, now)
			.first(),
	);
	return row !== null;
}

/** Reject at the deadline, even before the cron tick. Only a live message can be refreshed by a tap. */
export async function touchKeyboard(
	db: D1Database,
	message: KeyboardMessage,
	originalDate: number,
	now: number,
	ttl: number,
): Promise<boolean> {
	const legacyIsLive = originalDate > 0 && originalDate + ttl > now;
	// Seed untracked messages from their original date, never edit_date (cleanup itself is an edit).
	// For a stale legacy message this also queues the keyboard for removal.
	const expires = legacyIsLive ? now + ttl : now;
	const row = await withTable(db, () =>
		db
			.prepare(
				`INSERT INTO ui_idle_keyboards (chat_id, message_id, expires_at, next_attempt_at)
				 VALUES (?, ?, ?, ?)
				 ON CONFLICT(chat_id, message_id) DO UPDATE SET
				   expires_at = MAX(expires_at, ?), next_attempt_at = MAX(expires_at, ?)
				 WHERE expires_at > ? AND claim_until <= ?
				 RETURNING expires_at`,
			)
			.bind(message.chat_id, message.message_id, expires, expires, now + ttl, now + ttl, now, now)
			.first<{ expires_at: number }>(),
	);
	return row !== null && row.expires_at > now;
}

export async function claimDueKeyboards(db: D1Database, now: number, claimUntil: number, limit: number): Promise<KeyboardMessage[]> {
	const { results } = await withTable(db, () =>
		db
			.prepare(
				`UPDATE ui_idle_keyboards SET claim_until = ?, next_attempt_at = ?
				 WHERE (chat_id, message_id) IN (
				   SELECT chat_id, message_id FROM ui_idle_keyboards
				   WHERE next_attempt_at <= ? AND expires_at <= ? AND claim_until <= ?
				   ORDER BY next_attempt_at LIMIT ?
				 ) RETURNING chat_id, message_id`,
			)
			.bind(claimUntil, claimUntil, now, now, now, limit)
			.all<KeyboardMessage>(),
	);
	return results;
}

export async function finishKeyboardCleanup(
	db: D1Database,
	message: KeyboardMessage,
	claimUntil: number,
	retryAt: number | null,
): Promise<void> {
	const key = [message.chat_id, message.message_id, claimUntil];
	const where = 'WHERE chat_id = ? AND message_id = ? AND claim_until = ?';
	const statement =
		retryAt === null
			? db.prepare(`DELETE FROM ui_idle_keyboards ${where}`).bind(...key)
			: db.prepare(`UPDATE ui_idle_keyboards SET claim_until = 0, next_attempt_at = ? ${where}`).bind(retryAt, ...key);
	await statement.run();
}
