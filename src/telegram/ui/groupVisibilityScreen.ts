import { InlineKeyboard } from 'grammy';
import { GROUP_FEATURES, type GroupFeature, type GroupVisibility } from '../db/groupVisibility.js';

const LABELS: Record<GroupFeature, string> = { chess: 'شطرنج', echo: 'بازگویی متن', help: 'راهنمای گروه' };

export function groupVisibilityText(): string {
	return [
		'👥 <b>قابلیت‌های عمومی گروه</b>',
		'این تنظیم برای همهٔ گروه‌های Shadow است. هر سه قابلیت به‌صورت پیش‌فرض روشن‌اند.',
		'وقتی قابلیتی را خاموش کنید، از منوهای جدید حذف می‌شود و دستورها، دکمه‌ها و درخواست‌های قبلی آن دیگر در گروه کار نمی‌کنند. پیام‌های قبلی پاک نمی‌شوند.',
		'این سه کلید روی چت خصوصی و دسترسی مدیران به بخش‌های مدیریتی اثر ندارند. خروجی گروه برای همهٔ اعضا قابل دیدن است؛ اطلاعات محرمانه را فقط در چت خصوصی بفرستید.',
	].join('\n\n');
}

export function groupVisibilityKeyboard(visibility: GroupVisibility): InlineKeyboard {
	const keyboard = new InlineKeyboard();
	for (const feature of GROUP_FEATURES) {
		const visible = visibility[feature];
		keyboard
			.text(`${visible ? '✅ روشن' : '⛔ خاموش'}: ${LABELS[feature]}`, `admin:groups:set:${feature}:${visible ? '0' : '1'}`)
			.style(visible ? 'danger' : 'success')
			.row();
	}
	return keyboard.text('« پنل مدیریت', 'm:ad').danger().text('🏠 منوی اصلی', 'm:h').danger();
}
