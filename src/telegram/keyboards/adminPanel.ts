import { InlineKeyboard } from 'grammy';
import { Role, ASSIGNABLE_ROLES, roleLabel } from '../constants/roles.js';

export function adminPanelKeyboard(viewerRole: number): InlineKeyboard {
	const kb = new InlineKeyboard()
		.text('📈 آمار نقش‌ها', 'stats')
		.primary()
		.text('📋 کاربران ویژه', 'admin:list_privileged')
		.primary()
		.row()
		.text('⚙️ تنظیمات', 'settings')
		.success();

	if (viewerRole >= Role.FOUNDER) {
		kb.row().text('👥 مدیریت نقش‌ها', 'admin:roles').success();
	}

	kb.row().text('🏠 منوی اصلی', 'm:h').danger();
	return kb;
}

export function rolePickerKeyboard(targetId: number): InlineKeyboard {
	const kb = new InlineKeyboard();
	for (const r of ASSIGNABLE_ROLES) {
		kb.text(roleLabel(r), `admin:setrole:${targetId}:${r}`).success().row();
	}
	return kb;
}

export function userRoleActionsKeyboard(targetId: number, currentRole: number): InlineKeyboard {
	const kb = new InlineKeyboard();
	for (const r of ASSIGNABLE_ROLES) {
		const mark = r === currentRole ? '✓ ' : '';
		kb.text(`${mark}${roleLabel(r)}`, `admin:setrole:${targetId}:${r}`).success();
		if (r % 2 === 1) kb.row();
	}
	kb.row().text('« بازگشت', 'admin:roles').danger();
	return kb;
}
