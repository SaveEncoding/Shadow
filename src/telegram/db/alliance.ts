import { getSetting } from './settings.js';

export const ALLIANCE_MODE_KEY = 'alliance_mode';
export type AllianceChat = { id: number; title: string };
export type AllianceTargets = { revision: string; channel: AllianceChat; group: AllianceChat };
type DraftBase = { id: string; founderId: number; expiresAt: number };
export type AllianceDraft = DraftBase &
	(
		| { step: 'channel'; requestId: number }
		| { step: 'group'; requestId: number; channel: AllianceChat }
		| { step: 'review'; channel: AllianceChat; group: AllianceChat }
	);
type AllianceState = { active: AllianceTargets | null; draft: AllianceDraft | null };
type Snapshot = AllianceState & { raw: string | null };

export async function readAlliance(db: D1Database): Promise<Snapshot> {
	const raw = await getSetting(db, ALLIANCE_MODE_KEY);
	const state: AllianceState = raw === null ? { active: null, draft: null } : JSON.parse(raw);
	return { ...state, raw };
}

// Compare and replace the singleton in one statement. A stale review, exit, or
// picker result must not overwrite a newer selection (even across isolates).
export async function replaceAlliance(db: D1Database, previous: Snapshot, next: AllianceState): Promise<boolean> {
	const value = JSON.stringify(next);
	const query =
		previous.raw === null
			? db.prepare('INSERT INTO bot_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING').bind(ALLIANCE_MODE_KEY, value)
			: db
					.prepare('UPDATE bot_settings SET value = ?, updated_at = CURRENT_TIMESTAMP WHERE key = ? AND value = ?')
					.bind(value, ALLIANCE_MODE_KEY, previous.raw);
	return (await query.run()).meta.changes === 1;
}

/** Alliance publishers should read this at send time, and do nothing when off. */
export async function getAllianceTargets(db: D1Database): Promise<AllianceTargets | null> {
	return (await readAlliance(db)).active;
}
