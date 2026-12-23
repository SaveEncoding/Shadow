import type { InlineKeyboardButton } from 'grammy/types';
import { getSetting } from './settings.js';
import { isButtonDestination, sectionButtons, type ButtonDestination, type ButtonScope, type ButtonSection } from '../ui/buttonSections.js';

const MAX_VISIBLE_CUSTOM_BUTTONS = 8;
const MAX_SAVED_CUSTOM_BUTTONS = 64;

export type ButtonStyle = NonNullable<InlineKeyboardButton['style']>;
export const isButtonStyle = (value: unknown): value is ButtonStyle => value === 'success' || value === 'primary' || value === 'danger';

interface ButtonOverride {
	label?: string;
	hidden?: boolean;
	style?: ButtonStyle;
}

export interface CustomButton {
	id: string;
	label: string;
	destination: ButtonDestination;
	hidden: boolean;
	style?: ButtonStyle;
}

interface ButtonLayout {
	revision: number;
	builtIn: Record<string, ButtonOverride>;
	custom: CustomButton[];
}

interface StoredLayout {
	raw: string | null;
	layout: ButtonLayout;
}

export type ButtonEdit =
	| { type: 'add'; label: string; destination: ButtonDestination }
	| { type: 'rename'; id: string; label: string }
	| { type: 'move'; id: string; destination: ButtonDestination }
	| { type: 'visibility'; id: string; hidden: boolean }
	| { type: 'style'; id: string; style: ButtonStyle | undefined };

// Keep existing saved private layouts; group layouts start from their own defaults.
const key = (scope: ButtonScope, section: ButtonSection) =>
	scope === 'g' ? `button_layout_v1:g:${section}` : `button_layout_v1:${section}`;
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const validRevision = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;

export function validButtonLabel(value: unknown): value is string {
	return (
		typeof value === 'string' && !!value.trim() && [...value].length <= 40 && !/[\p{Cc}\p{Zl}\p{Zp}\u202A-\u202E\u2066-\u2069]/u.test(value)
	);
}

function readLayout(raw: string | null): ButtonLayout {
	if (raw === null) return { revision: 0, builtIn: {}, custom: [] };
	const parsed: unknown = JSON.parse(raw);
	if (!record(parsed) || !validRevision(parsed.revision) || !record(parsed.builtIn) || !Array.isArray(parsed.custom)) {
		throw new Error('Invalid button layout');
	}
	const builtIn = Object.create(null) as Record<string, ButtonOverride>;
	for (const [id, button] of Object.entries(parsed.builtIn)) {
		if (
			!record(button) ||
			(button.label !== undefined && !validButtonLabel(button.label)) ||
			(button.hidden !== undefined && typeof button.hidden !== 'boolean') ||
			(button.style !== undefined && !isButtonStyle(button.style))
		) {
			throw new Error('Invalid built-in button');
		}
		builtIn[id] = { label: button.label, hidden: button.hidden, style: button.style };
	}
	const custom: CustomButton[] = [];
	const seen = new Set<string>();
	for (const button of parsed.custom) {
		if (
			!record(button) ||
			typeof button.id !== 'string' ||
			!/^a[1-9]\d{0,15}$/.test(button.id) ||
			seen.has(button.id) ||
			!validButtonLabel(button.label) ||
			typeof button.destination !== 'string' ||
			!isButtonDestination(button.destination) ||
			typeof button.hidden !== 'boolean' ||
			(button.style !== undefined && !isButtonStyle(button.style))
		)
			throw new Error('Invalid custom button');
		seen.add(button.id);
		custom.push({ id: button.id, label: button.label, destination: button.destination, hidden: button.hidden, style: button.style });
	}
	if (custom.length > MAX_SAVED_CUSTOM_BUTTONS || visibleCount(custom) > MAX_VISIBLE_CUSTOM_BUTTONS) {
		throw new Error('Invalid number of custom buttons');
	}
	return { revision: parsed.revision, builtIn, custom };
}

const visibleCount = (custom: readonly CustomButton[]) => custom.filter((button) => !button.hidden).length;

export const canAddCustomButton = ({ custom }: ButtonLayout): boolean =>
	custom.length < MAX_SAVED_CUSTOM_BUTTONS && visibleCount(custom) < MAX_VISIBLE_CUSTOM_BUTTONS;

export async function getButtonLayout(db: D1Database, scope: ButtonScope, section: ButtonSection): Promise<StoredLayout> {
	const raw = await getSetting(db, key(scope, section));
	return { raw, layout: readLayout(raw) };
}

export async function editButtonLayout(
	db: D1Database,
	scope: ButtonScope,
	section: ButtonSection,
	expectedRevision: number,
	edit: ButtonEdit,
): Promise<'saved' | 'stale' | 'invalid' | 'full'> {
	const { raw, layout } = await getButtonLayout(db, scope, section);
	if (layout.revision !== expectedRevision) return 'stale';
	if (
		('label' in edit && !validButtonLabel(edit.label)) ||
		('destination' in edit && !isButtonDestination(edit.destination)) ||
		(edit.type === 'style' && edit.style !== undefined && !isButtonStyle(edit.style))
	)
		return 'invalid';
	const revision = layout.revision + 1;
	if (!validRevision(revision)) return 'invalid';
	if (edit.type === 'add') {
		if (!canAddCustomButton(layout)) return 'full';
		layout.custom.push({ id: `a${revision}`, label: edit.label, destination: edit.destination, hidden: false });
	} else {
		const custom = layout.custom.find((button) => button.id === edit.id);
		if (custom) {
			if (edit.type === 'rename') custom.label = edit.label;
			else if (edit.type === 'move') custom.destination = edit.destination;
			else if (edit.type === 'style') custom.style = edit.style;
			else {
				if (!edit.hidden && custom.hidden && visibleCount(layout.custom) >= MAX_VISIBLE_CUSTOM_BUTTONS) return 'full';
				custom.hidden = edit.hidden;
			}
		} else {
			if (edit.type === 'move' || !sectionButtons(section, scope).some((button) => button.id === edit.id)) return 'invalid';
			const modifier =
				edit.type === 'rename' ? { label: edit.label } : edit.type === 'style' ? { style: edit.style } : { hidden: edit.hidden };
			layout.builtIn[edit.id] = { ...layout.builtIn[edit.id], ...modifier };
		}
	}
	layout.revision = revision;
	const next = JSON.stringify(layout);
	// The revision protects against stale screens; the single conditional SQL
	// write protects concurrent requests that both read the same revision.
	const storageKey = key(scope, section);
	const change =
		raw === null
			? await db.prepare('INSERT INTO bot_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING').bind(storageKey, next).run()
			: await db
					.prepare('UPDATE bot_settings SET value = ?, updated_at = CURRENT_TIMESTAMP WHERE key = ? AND value = ?')
					.bind(next, storageKey, raw)
					.run();
	return change.meta.changes === 1 ? 'saved' : 'stale';
}
