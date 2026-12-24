import { ALLIANCE_MODE_KEY, type AllianceChat } from './alliance.js';

export interface AllianceParticipant {
	id: string;
	channel_id: number;
	title: string;
}

export interface ParticipationDraft {
	user_id: number;
	id: string;
	revision: string;
	request_id: number;
	expires_at: number;
	channel_id: number | null;
	remove_id: string | null;
}

const PARTICIPANTS = `CREATE TABLE IF NOT EXISTS alliance_participants (
	id TEXT NOT NULL PRIMARY KEY,
	revision TEXT NOT NULL,
	channel_id INTEGER NOT NULL,
	title TEXT NOT NULL,
	submitter_id INTEGER NOT NULL,
	added_at INTEGER NOT NULL,
	UNIQUE (revision, channel_id)
)`;
const LIST_INDEX = `CREATE INDEX IF NOT EXISTS idx_alliance_participants_list ON alliance_participants (revision, added_at DESC, id)`;
const SUBMITTER_INDEX = `CREATE INDEX IF NOT EXISTS idx_alliance_participants_submitter ON alliance_participants (revision, submitter_id, added_at DESC, id)`;
const DRAFTS = `CREATE TABLE IF NOT EXISTS alliance_participation_drafts (
	user_id INTEGER PRIMARY KEY,
	id TEXT NOT NULL,
	revision TEXT NOT NULL,
	request_id INTEGER NOT NULL,
	expires_at INTEGER NOT NULL,
	channel_id INTEGER,
	remove_id TEXT
)`;
const EXPIRY_INDEX = `CREATE INDEX IF NOT EXISTS idx_alliance_participation_drafts_expiry ON alliance_participation_drafts (expires_at)`;
const ACTIVE = `EXISTS (SELECT 1 FROM bot_settings WHERE key = '${ALLIANCE_MODE_KEY}' AND json_extract(value, '$.active.revision') = ?)`;
const MISSING_SCHEMA = /no such table: (?:main\.)?alliance_(?:participants|participation_drafts)\b/i;

// Existing deployments do not need to apply the full schema manually for this feature.
async function withSchema<T>(db: D1Database, run: () => Promise<T>): Promise<T> {
	try {
		return await run();
	} catch (error) {
		if (!MISSING_SCHEMA.test(String(error))) throw error;
		await db.batch([PARTICIPANTS, LIST_INDEX, SUBMITTER_INDEX, DRAFTS, EXPIRY_INDEX].map((sql) => db.prepare(sql)));
		return run();
	}
}

/** List enrollments only for the active revision. This does not verify live Telegram posting rights. */
export async function listAllianceParticipants(
	db: D1Database,
	revision: string,
	submitterId: number | null,
	limit: number,
	offset: number,
) {
	return withSchema(db, async () => {
		const where = submitterId === null ? '' : ' AND submitter_id = ?';
		const args = submitterId === null ? [revision, revision, limit, offset] : [revision, revision, submitterId, limit, offset];
		const { results } = await db
			.prepare(
				`SELECT id, channel_id, title FROM alliance_participants WHERE revision = ? AND ${ACTIVE}${where}
				ORDER BY added_at DESC, id LIMIT ? OFFSET ?`,
			)
			.bind(...args)
			.all<AllianceParticipant>();
		return results;
	});
}

export function findAllianceParticipant(db: D1Database, revision: string, key: { id: string } | { channelId: number }) {
	return withSchema(db, () =>
		db
			.prepare(
				`SELECT id, channel_id, title FROM alliance_participants WHERE revision = ? AND ${ACTIVE} AND ${'id' in key ? 'id' : 'channel_id'} = ?`,
			)
			.bind(revision, revision, 'id' in key ? key.id : key.channelId)
			.first<AllianceParticipant>(),
	);
}

export function removeAllianceParticipant(db: D1Database, revision: string, id: string) {
	return withSchema(db, async () => {
		const { meta } = await db
			.prepare(`DELETE FROM alliance_participants WHERE revision = ? AND ${ACTIVE} AND id = ?`)
			.bind(revision, revision, id)
			.run();
		return meta.changes === 1;
	});
}

export function startParticipationDraft(db: D1Database, draft: ParticipationDraft, now: number) {
	return withSchema(db, async () => {
		const [, result] = await db.batch([
			db.prepare('DELETE FROM alliance_participation_drafts WHERE expires_at <= ?').bind(now),
			db
				.prepare(
					`INSERT INTO alliance_participation_drafts (user_id, id, revision, request_id, expires_at)
					SELECT ?, ?, ?, ?, ? WHERE ${ACTIVE}
					ON CONFLICT(user_id) DO UPDATE SET id = excluded.id, revision = excluded.revision,
						request_id = excluded.request_id, expires_at = excluded.expires_at, channel_id = NULL, remove_id = NULL`,
				)
				.bind(draft.user_id, draft.id, draft.revision, draft.request_id, draft.expires_at, draft.revision),
		]);
		return result!.meta.changes === 1;
	});
}

export function readParticipationDraft(db: D1Database, userId: number) {
	return withSchema(db, () =>
		db.prepare('SELECT * FROM alliance_participation_drafts WHERE user_id = ?').bind(userId).first<ParticipationDraft>(),
	);
}

export function selectParticipationChannel(
	db: D1Database,
	draft: ParticipationDraft,
	channelId: number,
	removeId: string | null,
	now: number,
) {
	return withSchema(db, async () => {
		const { meta } = await db
			.prepare(
				`UPDATE alliance_participation_drafts SET channel_id = ?, remove_id = ?
				WHERE user_id = ? AND id = ? AND channel_id IS NULL AND expires_at > ? AND ${ACTIVE}`,
			)
			.bind(channelId, removeId, draft.user_id, draft.id, now, draft.revision)
			.run();
		return meta.changes === 1;
	});
}

const deleteDraft = (db: D1Database, draft: ParticipationDraft) =>
	db.prepare('DELETE FROM alliance_participation_drafts WHERE user_id = ? AND id = ?').bind(draft.user_id, draft.id);

export async function cancelParticipationDraft(db: D1Database, draft: ParticipationDraft) {
	return withSchema(db, async () => (await deleteDraft(db, draft).run()).meta.changes === 1);
}

/** Consume the draft with the mutation so duplicate callbacks cannot re-enroll a removed channel. */
export function applyParticipationDraft(db: D1Database, draft: ParticipationDraft, channel: AllianceChat, now: number) {
	return withSchema(db, async () => {
		const validDraft = `EXISTS (SELECT 1 FROM alliance_participation_drafts WHERE user_id = ? AND id = ? AND channel_id = ? AND expires_at > ?)`;
		const args = [draft.user_id, draft.id, channel.id, now, draft.revision];
		const change = draft.remove_id
			? db
					.prepare(`DELETE FROM alliance_participants WHERE id = ? AND revision = ? AND channel_id = ? AND ${validDraft} AND ${ACTIVE}`)
					.bind(draft.remove_id, draft.revision, channel.id, ...args)
			: db
					.prepare(
						`INSERT INTO alliance_participants (id, revision, channel_id, title, submitter_id, added_at)
					SELECT ?, ?, ?, ?, ?, ? WHERE ${validDraft} AND ${ACTIVE}
					ON CONFLICT(revision, channel_id) DO NOTHING`,
					)
					.bind(draft.id, draft.revision, channel.id, channel.title, draft.user_id, now, ...args);
		const [result] = await db.batch([change, deleteDraft(db, draft)]);
		return result!.meta.changes === 1;
	});
}
