import { setSetting } from './settings.js';

export const GROUP_FEATURES = ['chess', 'echo', 'help'] as const;
export type GroupFeature = (typeof GROUP_FEATURES)[number];
export type GroupVisibility = Record<GroupFeature, boolean>;

export function isGroupFeature(value: string | undefined): value is GroupFeature {
	return GROUP_FEATURES.some((feature) => feature === value);
}

const keyFor = (feature: GroupFeature) => `group_visible_${feature}`;

/** Missing settings default to visible. Unexpected stored values don't enable a feature. */
export async function getGroupVisibility(db: D1Database): Promise<GroupVisibility> {
	const keys = GROUP_FEATURES.map(keyFor);
	const { results } = await db
		.prepare('SELECT key, value FROM bot_settings WHERE key IN (?, ?, ?)')
		.bind(...keys)
		.all<{ key: string; value: string }>();
	const saved = new Map(results.map(({ key, value }) => [key, value]));
	const visible = (feature: GroupFeature) => !saved.has(keyFor(feature)) || saved.get(keyFor(feature)) === '1';
	return { chess: visible('chess'), echo: visible('echo'), help: visible('help') };
}

/** Write only the chosen feature; changes to two switches cannot overwrite each other. */
export function setGroupVisibility(db: D1Database, feature: GroupFeature, visible: boolean): Promise<void> {
	return setSetting(db, keyFor(feature), visible ? '1' : '0');
}
