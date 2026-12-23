import { replyInContext, isGroup, groupThread, groupInputData, sendGroupInput, takeGroupInput } from '../services/groupInteractions.js';
import { InlineKeyboard, type Bot, type Context, type NextFunction } from 'grammy';
import type { Env } from '../../types.js';
import { escapeHtml } from '../../core/text/escape.js';
import { Role } from '../constants/roles.js';
import {
	canAddCustomButton,
	editButtonLayout,
	getButtonLayout,
	isButtonStyle,
	validButtonLabel,
	type ButtonEdit,
	type ButtonStyle,
} from '../db/buttonLayouts.js';
import { cancelGroupButtonPrompt } from '../db/groupInputs.js';
import { consumeSetting, getSetting, setSetting } from '../db/settings.js';
import { replyTransient } from '../services/transientReplies.js';
import { requireRole } from '../middleware/requireRole.js';
import { UserService } from '../services/userService.js';
import {
	BUTTON_DESTINATIONS,
	BUTTON_SECTIONS,
	isButtonDestination,
	isButtonSection,
	isButtonScope,
	keyboardSection,
	matchSectionButton,
	sectionButtons,
	type ButtonDestination,
	type ButtonSection,
	type ButtonScope,
} from '../ui/buttonSections.js';
import { EXIT_BUTTON, layoutPreviewKeyboard, layoutTemplate, previewCallback } from '../ui/buttonLayoutPreview.js';
import { homeKeyboard, homeText } from '../ui/screens.js';
import { renderGroupHome } from './groupChat.js';
import { renderScreen, toast, toastAlert } from '../ui/render.js';

const ROOT = 'bm';
const SCOPE_LABELS = { p: '👤 چت خصوصی', g: '👥 گپ گروهی' } satisfies Record<ButtonScope, string>;
const STYLE_LABELS = { success: 'سبز', primary: 'آبی', danger: 'قرمز' } satisfies Record<ButtonStyle, string>;
const automaticStyleLabel = (style: ButtonStyle) => `رنگ خودکار (${STYLE_LABELS[style]})`;
const PROMPT_HEAD = '✏️ مدیریت دکمه‌ها';
const LIST_PAGE_SIZE = 8;
const PROMPT_TTL_MS = 5 * 60_000;
const promptKey = (userId: number) => `button_layout_prompt_v1:${userId}`;

interface Prompt {
	messageId: number;
	expiresAt: number;
	scope: ButtonScope;
	section: ButtonSection;
	menuMessageId?: number;
	revision: number;
	edit: { type: 'add'; destination: ButtonDestination } | { type: 'rename'; id: string };
}

function readPrompt(raw: string | null, messageId?: number): Prompt | null {
	if (!raw) return null;
	try {
		const p = JSON.parse(raw) as Prompt;
		if (
			!p ||
			(messageId !== undefined && p.messageId !== messageId) ||
			(p.menuMessageId !== undefined && (!Number.isSafeInteger(p.menuMessageId) || p.menuMessageId < 1)) ||
			!Number.isSafeInteger(p.expiresAt) ||
			p.expiresAt <= Date.now() ||
			!isButtonScope(p.scope) ||
			!isButtonSection(p.section) ||
			!Number.isSafeInteger(p.revision)
		)
			return null;
		if (p.edit?.type === 'add' && isButtonDestination(p.edit.destination)) return p;
		if (p.edit?.type === 'rename' && typeof p.edit.id === 'string' && /^[a-z0-9]{1,17}$/.test(p.edit.id)) return p;
	} catch {
		// A broken or missing prompt can be reopened from the editor.
	}
	return null;
}

export function buttonManagerFeature(bot: Bot, env: Pick<Env, 'my_database' | 'FOUNDER_TELEGRAM_ID'>): void {
	const db = env.my_database;
	const users = new UserService(db);
	const needDeveloper = requireRole(Role.DEVELOPER, env);
	const developer = (ctx: Context, next: NextFunction) =>
		needDeveloper(ctx, async () => {
			if (ctx.userRole === Role.FOUNDER || ctx.userRole === Role.DEVELOPER) return next();
			if (ctx.callbackQuery) return toastAlert(ctx, '⛔ دسترسی کافی ندارید.');
			await replyInContext(ctx, '⛔ دسترسی کافی ندارید.');
		});

	async function applyLayout(
		keyboard: InlineKeyboard,
		scope: ButtonScope,
		section: ButtonSection,
		layout: Awaited<ReturnType<typeof getButtonLayout>>['layout'],
		roleOf: () => Promise<number>,
	) {
		if (layout.revision === 0) return keyboard;
		const rows = keyboard.inline_keyboard
			.map((row) =>
				row.flatMap((button) => {
					const matched = 'callback_data' in button ? matchSectionButton(section, scope, button.callback_data) : undefined;
					const override = matched && layout.builtIn[matched.id];
					if (override?.hidden) return [];
					if (!override?.label) return [override?.style ? { ...button, style: override.style } : button];
					// Keep state indicators on cron toggles and the live queue size.
					const mark = section === 'cron' ? (button.text.match(/^(✅|⛔) /u)?.[0] ?? '') : '';
					const count = section === 'schedchan' && matched?.id === 'queue' ? (button.text.match(/ \([۰-۹0-9]+\)$/u)?.[0] ?? '') : '';
					return [{ ...button, text: mark + override.label + count, ...(override.style ? { style: override.style } : {}) }];
				}),
			)
			.filter((row) => row.length);
		const visible = layout.custom.filter((button) => !button.hidden);
		const role = visible.some((button) => BUTTON_DESTINATIONS[button.destination].minRole > Role.NORMAL) ? await roleOf() : Role.NORMAL;
		for (const button of visible) {
			const target = BUTTON_DESTINATIONS[button.destination];
			if (role >= target.minRole)
				rows.push([{ text: button.label, callback_data: target.callback, style: button.style ?? target.defaultStyle }]);
		}
		return new InlineKeyboard(rows);
	}

	bot.use(async (ctx, next) => {
		ctx.decorateSectionKeyboard = async (keyboard) => {
			if (ctx.chat?.type !== 'private' && !isGroup(ctx)) return keyboard;
			const scope = isGroup(ctx) ? 'g' : 'p';
			const section = keyboardSection(keyboard);
			if (!section) return keyboard;
			try {
				const { layout } = await getButtonLayout(db, scope, section);
				return await applyLayout(keyboard, scope, section, layout, async () =>
					ctx.from ? (ctx.userRole ?? (await users.getEffectiveRole(ctx.from.id, env))) : Role.NORMAL,
				);
			} catch {
				// A temporary settings read failure must not strand users without navigation.
				return keyboard;
			}
		};
		await next();
	});

	const supportedChat = async (ctx: Context, next: NextFunction) => {
		if (ctx.chat?.type === 'private' || (isGroup(ctx) && ctx.groupManager)) return next();
		if (ctx.callbackQuery) return toastAlert(ctx, 'مدیریت دکمه‌ها فقط در گفت‌وگوی خصوصی با ربات در دسترس است.');
		await replyInContext(ctx, 'برای مدیریت دکمه‌ها، /buttons را در گفت‌وگوی خصوصی با ربات بفرستید.');
	};

	async function root(ctx: Context) {
		const kb = new InlineKeyboard()
			.text(SCOPE_LABELS.p, `${ROOT}:p`)
			.primary()
			.text(SCOPE_LABELS.g, `${ROOT}:g`)
			.primary()
			.row()
			.text(EXIT_BUTTON, `${ROOT}:e`)
			.danger();
		await renderScreen(ctx, '🎛 <b>مدیریت دکمه‌ها</b>\n\nچیدمان کدام محیط را می‌خواهید تغییر دهید؟', kb);
	}

	async function preview(ctx: Context, scope: ButtonScope, section: ButtonSection) {
		const { layout } = await getButtonLayout(db, scope, section);
		const template = layoutTemplate(scope, section);
		const customized = await applyLayout(template, scope, section, layout, async () => Role.FOUNDER);
		const help =
			section === 'home'
				? '\n\nمثل منوی شدو به بخش دلخواه بروید و «تغییر دکمه» را بزنید. این پیش‌نمایش نمونه است؛ بعضی دکمه‌ها بسته به نقش یا تنظیمات در منوی واقعی دیده نمی‌شوند.' +
					(scope === 'g'
						? '\nتغییرها روی منوهای تازهٔ همهٔ گروه‌ها اعمال می‌شوند.'
						: '\nتغییرها روی منوهای تازهٔ همهٔ چت‌های خصوصی اعمال می‌شوند.')
				: '\n\nبرای ویرایش دکمه‌های همین بخش، «تغییر دکمه» را بزنید.';
		await renderScreen(
			ctx,
			`🎛 <b>حالت ویرایش دکمه‌ها</b>\n${SCOPE_LABELS[scope]} › <b>${BUTTON_SECTIONS[section].label}</b>${help}`,
			layoutPreviewKeyboard(scope, section, template, customized, layout.builtIn),
		);
	}

	async function exit(ctx: Context) {
		const menuMessageId = ctx.callbackQuery?.message?.message_id;
		if (menuMessageId && ctx.from && ctx.chat) {
			if (isGroup(ctx)) {
				await cancelGroupButtonPrompt(
					db,
					{ botId: ctx.me.id, chatId: ctx.chat.id, threadId: groupThread(ctx), messageId: menuMessageId },
					ctx.from.id,
				);
			} else {
				const key = promptKey(ctx.from.id);
				const raw = await getSetting(db, key);
				if (raw && readPrompt(raw)?.menuMessageId === menuMessageId) await consumeSetting(db, key, raw);
			}
		}
		if (isGroup(ctx)) return renderGroupHome(ctx);
		const role = ctx.userRole ?? Role.NORMAL;
		return renderScreen(ctx, homeText(role), homeKeyboard(role));
	}

	function entries(scope: ButtonScope, section: ButtonSection, layout: Awaited<ReturnType<typeof getButtonLayout>>['layout']) {
		// Match the real keyboard's colors, including controls with shared callbacks.
		const defaults = new Map<string, ButtonStyle>();
		for (const button of layoutTemplate(scope, section).inline_keyboard.flat()) {
			if (!('callback_data' in button) || !button.style) continue;
			const item = matchSectionButton(section, scope, button.callback_data);
			if (item) defaults.set(item.id, button.style);
		}
		return [
			...sectionButtons(section, scope).map((button) => ({
				id: button.id,
				label: layout.builtIn[button.id]?.label ?? button.label,
				hidden: layout.builtIn[button.id]?.hidden === true,
				destination: undefined,
				style: layout.builtIn[button.id]?.style,
				defaultStyle: defaults.get(button.id) ?? 'primary',
			})),
			...layout.custom.map((button) => ({ ...button, defaultStyle: BUTTON_DESTINATIONS[button.destination].defaultStyle })),
		];
	}

	async function sectionView(
		ctx: Context,
		scope: ButtonScope,
		section: ButtonSection,
		hidden = false,
		notice = '',
		requestedPage = 0,
		menuMessageId?: number,
	) {
		const { layout } = await getButtonLayout(db, scope, section);
		const kb = new InlineKeyboard();
		const matching = entries(scope, section, layout).filter((button) => button.hidden === hidden);
		const lastPage = Math.max(0, Math.ceil(matching.length / LIST_PAGE_SIZE) - 1);
		const page = Math.min(requestedPage, lastPage);
		for (const button of matching.slice(page * LIST_PAGE_SIZE, (page + 1) * LIST_PAGE_SIZE)) {
			kb.add({
				text: button.label,
				callback_data: `${ROOT}:b:${scope}:${section}:${button.id}`,
				style: button.style ?? button.defaultStyle,
			}).row();
		}
		const list = `${ROOT}:${hidden ? 'h' : 's'}:${scope}:${section}`;
		if (page > 0) kb.text('صفحهٔ قبل', `${list}:${page - 1}`).danger();
		if (page < lastPage) kb.text('صفحهٔ بعد', `${list}:${page + 1}`).primary();
		if (lastPage > 0) kb.row();
		if (!hidden && canAddCustomButton(layout))
			kb.text('➕ افزودن دکمه', `${ROOT}:d:${scope}:${section}:${layout.revision}:new`).success().row();
		kb.text(hidden ? '👁 دکمه‌های نمایان' : '🙈 دکمه‌های پنهان', `${ROOT}:${hidden ? 's' : 'h'}:${scope}:${section}`)
			.primary()
			.row();
		kb.text('« بازگشت به بخش', previewCallback(scope, section)).danger().text(EXIT_BUTTON, `${ROOT}:e`).danger();
		const heading = hidden ? 'دکمه‌های پنهان' : 'دکمه‌های نمایان';
		await renderScreen(
			ctx,
			`${notice ? `${notice}\n\n` : ''}<b>${SCOPE_LABELS[scope]} • ${heading}: ${BUTTON_SECTIONS[section].label}</b>${matching.length ? '' : '\n\nدکمه‌ای در این فهرست نیست.'}`,
			kb,
			menuMessageId,
		);
	}

	async function itemView(ctx: Context, scope: ButtonScope, section: ButtonSection, id: string) {
		const { layout } = await getButtonLayout(db, scope, section);
		const item = entries(scope, section, layout).find((button) => button.id === id);
		if (!item) return sectionView(ctx, scope, section, false, 'دکمه پیدا نشد.');
		const suffix = `${scope}:${section}:${layout.revision}:${id}`;
		const kb = new InlineKeyboard();
		if (!item.hidden) {
			kb.text('✏️ ویرایش نام', `${ROOT}:n:${suffix}`).success().row();
			if (item.destination) kb.text('🔗 تغییر مقصد', `${ROOT}:d:${suffix}`).success().row();
		}
		kb.text('🎨 تغییر رنگ', `${ROOT}:c:${suffix}`).success().row();
		kb.text(item.hidden ? '↩️ بازگرداندن' : '🙈 پنهان کردن', `${ROOT}:${item.hidden ? 'r' : 'x'}:${suffix}`)
			.danger()
			.row();
		kb.text('« بازگشت به فهرست', `${ROOT}:${item.hidden ? 'h' : 's'}:${scope}:${section}`)
			.danger()
			.text(EXIT_BUTTON, `${ROOT}:e`)
			.danger();
		const destination = item.destination ? `\nمقصد: ${BUTTON_DESTINATIONS[item.destination].label}` : '';
		await renderScreen(
			ctx,
			`<b>${escapeHtml(item.label)}</b>\n${item.hidden ? 'پنهان' : 'نمایان'}${destination}\n${item.style ? `رنگ: ${STYLE_LABELS[item.style]}` : automaticStyleLabel(item.defaultStyle)}\n${SCOPE_LABELS[scope]} › ${BUTTON_SECTIONS[section].label}`,
			kb,
		);
	}

	async function colors(ctx: Context, scope: ButtonScope, section: ButtonSection, revision: number, id: string) {
		const { layout } = await getButtonLayout(db, scope, section);
		const item = entries(scope, section, layout).find((button) => button.id === id);
		if (!item || layout.revision !== revision) return sectionView(ctx, scope, section, false, 'فهرست را به‌روز کنید و دوباره تلاش کنید.');
		const suffix = `${scope}:${section}:${revision}:${id}`;
		const kb = new InlineKeyboard();
		for (const style of ['success', 'primary', 'danger'] as const) {
			kb.text(`${item.style === style ? '✓ ' : ''}${STYLE_LABELS[style]}`, `${ROOT}:y:${suffix}:${style}`).style(style);
		}
		kb.row()
			.text(`${item.style ? '' : '✓ '}${automaticStyleLabel(item.defaultStyle)}`, `${ROOT}:y:${suffix}:default`)
			.style(item.defaultStyle);
		kb.row().text('« بازگشت', `${ROOT}:b:${scope}:${section}:${id}`).danger().text(EXIT_BUTTON, `${ROOT}:e`).danger();
		await renderScreen(
			ctx,
			`🎨 <b>${SCOPE_LABELS[scope]} › ${BUTTON_SECTIONS[section].label}</b>\n\nرنگ دکمهٔ «${escapeHtml(item.label)}» را انتخاب کنید.`,
			kb,
		);
	}

	async function destinations(ctx: Context, scope: ButtonScope, section: ButtonSection, revision: number, id: string) {
		const { layout } = await getButtonLayout(db, scope, section);
		const validItem = id === 'new' ? canAddCustomButton(layout) : layout.custom.some((button) => button.id === id && !button.hidden);
		if (!validItem || layout.revision !== revision)
			return sectionView(ctx, scope, section, false, 'فهرست را به‌روز کنید و دوباره تلاش کنید.');
		const kb = new InlineKeyboard();
		Object.entries(BUTTON_DESTINATIONS).forEach(([target, item], index) => {
			if (index > 0 && index % 2 === 0) kb.row();
			kb.text(item.label, `${ROOT}:t:${scope}:${section}:${revision}:${id}:${target}`).success();
		});
		kb.row().text('« بازگشت', `${ROOT}:s:${scope}:${section}`).danger().text(EXIT_BUTTON, `${ROOT}:e`).danger();
		await renderScreen(
			ctx,
			`🔗 <b>${SCOPE_LABELS[scope]} › ${BUTTON_SECTIONS[section].label}</b>\n\nمقصد دکمه را از بین بخش‌های موجود ربات انتخاب کنید.`,
			kb,
		);
	}

	async function startLabel(ctx: Context, scope: ButtonScope, section: ButtonSection, revision: number, edit: Prompt['edit']) {
		const { layout } = await getButtonLayout(db, scope, section);
		const valid =
			edit.type === 'add'
				? canAddCustomButton(layout)
				: entries(scope, section, layout).some((button) => button.id === edit.id && !button.hidden);
		if (!valid || layout.revision !== revision) return sectionView(ctx, scope, section, false, 'فهرست را به‌روز کنید و دوباره تلاش کنید.');
		const menuMessageId = ctx.callbackQuery?.message?.message_id;
		await ctx.answerCallbackQuery();
		if (isGroup(ctx))
			return sendGroupInput(
				ctx,
				'button',
				{ scope, section, revision, edit, menuMessageId },
				`${PROMPT_HEAD}\n${SCOPE_LABELS[scope]} › ${BUTTON_SECTIONS[section].label}\nنام دکمه را در پاسخ به همین پیام بفرستید (حداکثر ۴۰ نویسه، تا ۵ دقیقه). اطلاعات محرمانه نفرستید.`,
				PROMPT_TTL_MS,
			);
		const prompt = await replyTransient(
			ctx,
			db,
			`${PROMPT_HEAD}\n${SCOPE_LABELS[scope]} › ${BUTTON_SECTIONS[section].label}\nنام دکمه را در پاسخ به همین پیام بفرستید (حداکثر ۴۰ نویسه، تا ۵ دقیقه).`,
			{
				reply_markup: { force_reply: true },
			},
		);
		await setSetting(
			db,
			promptKey(ctx.from!.id),
			JSON.stringify({
				messageId: prompt.message_id,
				menuMessageId,
				expiresAt: Date.now() + PROMPT_TTL_MS,
				scope,
				section,
				revision,
				edit,
			} satisfies Prompt),
		);
	}

	async function save(
		ctx: Context,
		scope: ButtonScope,
		section: ButtonSection,
		revision: number,
		edit: ButtonEdit,
		menuMessageId?: number,
	) {
		const status = await editButtonLayout(db, scope, section, revision, edit);
		const notice =
			status === 'saved'
				? '✅ تغییر ذخیره شد.'
				: status === 'full'
					? 'ظرفیت دکمه‌های این بخش پر است. برای بازگرداندن یک دکمهٔ سفارشی، اول یکی از دکمه‌های سفارشیِ نمایان را پنهان کنید.'
					: 'تغییر ذخیره نشد. فهرست را به‌روز کنید و دوباره تلاش کنید.';
		if (status === 'saved' && edit.type === 'style') return itemView(ctx, scope, section, edit.id);
		return sectionView(ctx, scope, section, edit.type === 'visibility' && !edit.hidden, notice, 0, menuMessageId);
	}

	bot.command('buttons', supportedChat, developer, root);
	bot.callbackQuery(ROOT, supportedChat, developer, root);
	bot.callbackQuery(/^bm:(p|g)$/, supportedChat, developer, async (ctx) => {
		const scope = ctx.match[1];
		if (isButtonScope(scope)) await preview(ctx, scope, 'home');
	});
	bot.callbackQuery(`${ROOT}:e`, supportedChat, developer, exit);
	bot.callbackQuery(`${ROOT}:i`, supportedChat, developer, (ctx) => toast(ctx, 'این گزینه در پیش‌نمایش اجرا نمی‌شود.'));
	bot.callbackQuery(/^bm:v:(p|g):([a-z]+)$/, supportedChat, developer, async (ctx) => {
		const [, scope, section] = ctx.match;
		if (isButtonScope(scope) && section && isButtonSection(section)) await preview(ctx, scope, section);
		else await toastAlert(ctx, 'بخش نامعتبر است.');
	});
	bot.callbackQuery(/^bm:(s|h):(p|g):([a-z]+)(?::(\d{1,2}))?$/, supportedChat, developer, async (ctx) => {
		const [, list, scope, section, page] = ctx.match;
		if (isButtonScope(scope) && section && isButtonSection(section))
			await sectionView(ctx, scope, section, list === 'h', '', Number(page ?? 0));
		else await toastAlert(ctx, 'بخش نامعتبر است.');
	});
	bot.callbackQuery(/^bm:b:(p|g):([a-z]+):([a-z0-9]{1,17})$/, supportedChat, developer, async (ctx) => {
		const [, scope, section, id] = ctx.match;
		if (isButtonScope(scope) && section && isButtonSection(section) && id) await itemView(ctx, scope, section, id);
		else await toastAlert(ctx, 'دکمه نامعتبر است.');
	});
	bot.callbackQuery(
		/^bm:(n|x|r|d|t|c|y):(p|g):([a-z]+):(\d{1,16}):([a-z0-9]{1,17})(?::([a-z]+))?$/,
		supportedChat,
		developer,
		async (ctx) => {
			const [, action, scope, section, rawRevision, id, value] = ctx.match;
			const revision = Number(rawRevision);
			if (!(isButtonScope(scope) && section && isButtonSection(section) && id && Number.isSafeInteger(revision)))
				return toastAlert(ctx, 'دکمه نامعتبر است.');
			if (action === 'd' && !value) return destinations(ctx, scope, section, revision, id);
			if (action === 'c' && !value) return colors(ctx, scope, section, revision, id);
			if (action === 'y' && (value === 'default' || isButtonStyle(value)))
				return save(ctx, scope, section, revision, { type: 'style', id, style: value === 'default' ? undefined : value });
			if (action === 't' && value && isButtonDestination(value)) {
				if (id === 'new') return startLabel(ctx, scope, section, revision, { type: 'add', destination: value });
				return save(ctx, scope, section, revision, { type: 'move', id, destination: value });
			}
			if (action === 't') return toastAlert(ctx, 'مقصد نامعتبر است.');
			if (value) return toastAlert(ctx, 'دکمه نامعتبر است.');
			if (action === 'n') return startLabel(ctx, scope, section, revision, { type: 'rename', id });
			if (action === 'x' || action === 'r') return save(ctx, scope, section, revision, { type: 'visibility', id, hidden: action === 'x' });
			return toastAlert(ctx, 'دکمه نامعتبر است.');
		},
	);
	bot.callbackQuery(/^bm:/, supportedChat, developer, async (ctx) => {
		await toastAlert(ctx, 'این دکمه معتبر نیست یا قدیمی است. دوباره از /buttons شروع کنید.');
	});

	// Intercept only a reply to our own recorded ForceReply message, before the
	// suffix and scheduler input handlers. Other chat messages pass through.
	bot.on('message:text', async (ctx, next) => {
		const reply = ctx.message.reply_to_message;
		const group = isGroup(ctx);
		if (group) {
			const p = groupInputData<Prompt>(ctx, 'button');
			if (!p) return next();
			return developer(ctx, async () => {
				if (!isButtonScope(p.scope)) {
					if (await takeGroupInput(ctx, 'button')) await replyInContext(ctx, 'این درخواست قدیمی است؛ دوباره از /buttons شروع کنید.');
					return;
				}
				const label = ctx.message.text.trim();
				if (/^\/cancel(?:@\w+)?$/i.test(label)) {
					if (await takeGroupInput(ctx, 'button')) await replyInContext(ctx, 'لغو شد؛ چیزی تغییر نکرد.');
					return;
				}
				if (!validButtonLabel(label))
					return void (await replyInContext(ctx, 'نام باید یک خط و حداکثر ۴۰ نویسه باشد. به درخواست اصلی پاسخ دهید.'));
				if (await takeGroupInput(ctx, 'button')) await save(ctx, p.scope, p.section, p.revision, { ...p.edit, label }, p.menuMessageId);
			});
		}
		if (
			ctx.chat.type !== 'private' ||
			reply?.from?.id !== ctx.me.id ||
			!reply.text?.startsWith(`${PROMPT_HEAD}\n`) ||
			ctx.message.text.trimStart().startsWith('/')
		)
			return next();
		return developer(ctx, async () => {
			const key = promptKey(ctx.from.id);
			const raw = await getSetting(db, key);
			const p = readPrompt(raw, reply.message_id);
			if (!raw || !p) {
				await replyTransient(ctx, db, 'این درخواست منقضی شده است؛ دوباره از /buttons شروع کنید.');
				return;
			}
			const label = ctx.message.text.trim();
			if (!validButtonLabel(label)) {
				await replyTransient(ctx, db, 'نام باید یک خط و حداکثر ۴۰ نویسه باشد. دوباره به پیام درخواست نام پاسخ دهید.');
				return;
			}
			if (await consumeSetting(db, key, raw)) await save(ctx, p.scope, p.section, p.revision, { ...p.edit, label }, p.menuMessageId);
		});
	});
}
