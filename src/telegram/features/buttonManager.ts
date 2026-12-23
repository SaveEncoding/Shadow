import { replyInContext, isGroup, groupInputData, sendGroupInput, takeGroupInput } from '../services/groupInteractions.js';
import { InlineKeyboard, type Bot, type Context, type NextFunction } from 'grammy';
import type { Env } from '../../types.js';
import { escapeHtml } from '../../core/text/escape.js';
import { Role } from '../constants/roles.js';
import { canAddCustomButton, editButtonLayout, getButtonLayout, validButtonLabel, type ButtonEdit } from '../db/buttonLayouts.js';
import { getSetting, setSetting } from '../db/settings.js';
import { replyTransient } from '../services/transientReplies.js';
import { requireRole } from '../middleware/requireRole.js';
import { UserService } from '../services/userService.js';
import {
	BUTTON_DESTINATIONS,
	BUTTON_SECTIONS,
	isButtonDestination,
	isButtonSection,
	keyboardSection,
	matchSectionButton,
	sectionButtons,
	type ButtonDestination,
	type ButtonSection,
} from '../ui/buttonSections.js';
import { renderScreen, toastAlert } from '../ui/render.js';

const ROOT = 'bm';
const PROMPT_HEAD = '✏️ مدیریت دکمه‌ها';
const LIST_PAGE_SIZE = 8;
const PROMPT_TTL_MS = 5 * 60_000;
const promptKey = (userId: number) => `button_layout_prompt_v1:${userId}`;

interface Prompt {
	messageId: number;
	expiresAt: number;
	section: ButtonSection;
	revision: number;
	edit: { type: 'add'; destination: ButtonDestination } | { type: 'rename'; id: string };
}

function readPrompt(raw: string | null, messageId: number): Prompt | null {
	if (!raw) return null;
	try {
		const p = JSON.parse(raw) as Prompt;
		if (
			!p ||
			p.messageId !== messageId ||
			!Number.isSafeInteger(p.expiresAt) ||
			p.expiresAt <= Date.now() ||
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

	bot.use(async (ctx, next) => {
		ctx.decorateSectionKeyboard = async (keyboard) => {
			const section = keyboardSection(keyboard);
			if (!section) return keyboard;
			try {
				const { layout } = await getButtonLayout(db, section);
				if (layout.revision === 0) return keyboard;
				const rows = keyboard.inline_keyboard
					.map((row) =>
						row.flatMap((button) => {
							const matched = 'callback_data' in button ? matchSectionButton(section, button.callback_data) : undefined;
							const override = matched && layout.builtIn[matched.id];
							if (override?.hidden) return [];
							if (!override?.label) return [button];
							// Keep state indicators on cron toggles and the live queue size.
							const mark = section === 'cron' ? (button.text.match(/^(✅|⛔) /u)?.[0] ?? '') : '';
							const count = section === 'schedchan' && matched?.id === 'queue' ? (button.text.match(/ \([۰-۹0-9]+\)$/u)?.[0] ?? '') : '';
							return [{ ...button, text: mark + override.label + count }];
						}),
					)
					.filter((row) => row.length);
				const visible = layout.custom.filter((button) => !button.hidden);
				const needsRole = visible.some((button) => BUTTON_DESTINATIONS[button.destination].minRole > Role.NORMAL);
				const role = needsRole && ctx.from ? (ctx.userRole ?? (await users.getEffectiveRole(ctx.from.id, env))) : Role.NORMAL;
				for (const button of visible) {
					const target = BUTTON_DESTINATIONS[button.destination];
					if (role >= target.minRole) rows.push([{ text: button.label, callback_data: target.callback }]);
				}
				return new InlineKeyboard(rows);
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
		const kb = new InlineKeyboard();
		Object.entries(BUTTON_SECTIONS).forEach(([section, config], index) => {
			if (index > 0 && index % 2 === 0) kb.row();
			kb.text(config.label, `${ROOT}:s:${section}`);
		});
		kb.row().text('🏠 منوی اصلی', 'm:h');
		await renderScreen(
			ctx,
			'🎛 <b>مدیریت دکمه‌ها</b>\n\nیک بخش را انتخاب کنید. تغییرها برای همهٔ کاربران در منوهای تازه نمایش داده می‌شوند.',
			kb,
		);
	}

	function entries(section: ButtonSection, layout: Awaited<ReturnType<typeof getButtonLayout>>['layout']) {
		return [
			...sectionButtons(section).map((button) => ({
				id: button.id,
				label: layout.builtIn[button.id]?.label ?? button.label,
				hidden: layout.builtIn[button.id]?.hidden === true,
				destination: undefined,
			})),
			...layout.custom,
		];
	}

	async function sectionView(ctx: Context, section: ButtonSection, hidden = false, notice = '', requestedPage = 0) {
		const { layout } = await getButtonLayout(db, section);
		const kb = new InlineKeyboard();
		const matching = entries(section, layout).filter((button) => button.hidden === hidden);
		const lastPage = Math.max(0, Math.ceil(matching.length / LIST_PAGE_SIZE) - 1);
		const page = Math.min(requestedPage, lastPage);
		for (const button of matching.slice(page * LIST_PAGE_SIZE, (page + 1) * LIST_PAGE_SIZE)) {
			kb.text(button.label, `${ROOT}:b:${section}:${button.id}`).row();
		}
		const list = `${ROOT}:${hidden ? 'h' : 's'}:${section}`;
		if (page > 0) kb.text('صفحهٔ قبل', `${list}:${page - 1}`);
		if (page < lastPage) kb.text('صفحهٔ بعد', `${list}:${page + 1}`);
		if (lastPage > 0) kb.row();
		if (!hidden && canAddCustomButton(layout)) kb.text('➕ افزودن دکمه', `${ROOT}:d:${section}:${layout.revision}:new`).row();
		kb.text(hidden ? '👁 دکمه‌های نمایان' : '🙈 دکمه‌های پنهان', `${ROOT}:${hidden ? 's' : 'h'}:${section}`).row();
		kb.text('« انتخاب بخش', ROOT);
		const heading = hidden ? 'دکمه‌های پنهان' : 'دکمه‌های نمایان';
		await renderScreen(
			ctx,
			`${notice ? `${notice}\n\n` : ''}<b>${heading}: ${BUTTON_SECTIONS[section].label}</b>${matching.length ? '' : '\n\nدکمه‌ای در این فهرست نیست.'}`,
			kb,
		);
	}

	async function itemView(ctx: Context, section: ButtonSection, id: string) {
		const { layout } = await getButtonLayout(db, section);
		const item = entries(section, layout).find((button) => button.id === id);
		if (!item) return sectionView(ctx, section, false, 'دکمه پیدا نشد.');
		const suffix = `${section}:${layout.revision}:${id}`;
		const kb = new InlineKeyboard();
		if (!item.hidden) {
			kb.text('✏️ ویرایش نام', `${ROOT}:n:${suffix}`).row();
			if (item.destination) kb.text('🔗 تغییر مقصد', `${ROOT}:d:${suffix}`).row();
		}
		kb.text(item.hidden ? '↩️ بازگرداندن' : '🙈 پنهان کردن', `${ROOT}:${item.hidden ? 'r' : 'x'}:${suffix}`).row();
		kb.text('« بازگشت به فهرست', `${ROOT}:${item.hidden ? 'h' : 's'}:${section}`);
		const destination = item.destination ? `\nمقصد: ${BUTTON_DESTINATIONS[item.destination].label}` : '';
		await renderScreen(ctx, `<b>${escapeHtml(item.label)}</b>\n${item.hidden ? 'پنهان' : 'نمایان'}${destination}`, kb);
	}

	async function destinations(ctx: Context, section: ButtonSection, revision: number, id: string) {
		const { layout } = await getButtonLayout(db, section);
		const validItem = id === 'new' ? canAddCustomButton(layout) : layout.custom.some((button) => button.id === id && !button.hidden);
		if (!validItem || layout.revision !== revision) return sectionView(ctx, section, false, 'فهرست را به‌روز کنید و دوباره تلاش کنید.');
		const kb = new InlineKeyboard();
		Object.entries(BUTTON_DESTINATIONS).forEach(([target, item], index) => {
			if (index > 0 && index % 2 === 0) kb.row();
			kb.text(item.label, `${ROOT}:t:${section}:${revision}:${id}:${target}`);
		});
		kb.row().text('« بازگشت', `${ROOT}:s:${section}`);
		await renderScreen(ctx, '🔗 مقصد دکمه را از بین بخش‌های موجود ربات انتخاب کنید.', kb);
	}

	async function startLabel(ctx: Context, section: ButtonSection, revision: number, edit: Prompt['edit']) {
		const { layout } = await getButtonLayout(db, section);
		const valid =
			edit.type === 'add' ? canAddCustomButton(layout) : entries(section, layout).some((button) => button.id === edit.id && !button.hidden);
		if (!valid || layout.revision !== revision) return sectionView(ctx, section, false, 'فهرست را به‌روز کنید و دوباره تلاش کنید.');
		await ctx.answerCallbackQuery();
		if (isGroup(ctx))
			return sendGroupInput(
				ctx,
				'button',
				{ section, revision, edit },
				`${PROMPT_HEAD}\nنام دکمه را در پاسخ به همین پیام بفرستید (حداکثر ۴۰ نویسه، تا ۵ دقیقه). اطلاعات محرمانه نفرستید.`,
				PROMPT_TTL_MS,
			);
		const prompt = await replyTransient(
			ctx,
			db,
			`${PROMPT_HEAD}\nنام دکمه را در پاسخ به همین پیام بفرستید (حداکثر ۴۰ نویسه، تا ۵ دقیقه).`,
			{
				reply_markup: { force_reply: true },
			},
		);
		await setSetting(
			db,
			promptKey(ctx.from!.id),
			JSON.stringify({ messageId: prompt.message_id, expiresAt: Date.now() + PROMPT_TTL_MS, section, revision, edit } satisfies Prompt),
		);
	}

	async function save(ctx: Context, section: ButtonSection, revision: number, edit: ButtonEdit) {
		const status = await editButtonLayout(db, section, revision, edit);
		const notice =
			status === 'saved'
				? '✅ تغییر ذخیره شد.'
				: status === 'full'
					? 'ظرفیت دکمه‌های این بخش پر است. برای بازگرداندن یک دکمهٔ سفارشی، اول یکی از دکمه‌های سفارشیِ نمایان را پنهان کنید.'
					: 'تغییر ذخیره نشد. فهرست را به‌روز کنید و دوباره تلاش کنید.';
		return sectionView(ctx, section, edit.type === 'visibility' && !edit.hidden, notice);
	}

	bot.command('buttons', supportedChat, developer, root);
	bot.callbackQuery(ROOT, supportedChat, developer, root);
	bot.callbackQuery(/^bm:(s|h):([a-z]+)(?::(\d{1,2}))?$/, supportedChat, developer, async (ctx) => {
		const [, list, section, page] = ctx.match;
		if (section && isButtonSection(section)) await sectionView(ctx, section, list === 'h', '', Number(page ?? 0));
		else await toastAlert(ctx, 'بخش نامعتبر است.');
	});
	bot.callbackQuery(/^bm:b:([a-z]+):([a-z0-9]{1,17})$/, supportedChat, developer, async (ctx) => {
		const [, section, id] = ctx.match;
		if (section && isButtonSection(section) && id) await itemView(ctx, section, id);
		else await toastAlert(ctx, 'دکمه نامعتبر است.');
	});
	bot.callbackQuery(/^bm:(n|x|r|d|t):([a-z]+):(\d{1,16}):([a-z0-9]{1,17})(?::([a-z]+))?$/, supportedChat, developer, async (ctx) => {
		const [, action, section, rawRevision, id, destination] = ctx.match;
		const revision = Number(rawRevision);
		if (!(section && isButtonSection(section) && id && Number.isSafeInteger(revision))) return toastAlert(ctx, 'دکمه نامعتبر است.');
		if (action === 'd' && !destination) return destinations(ctx, section, revision, id);
		if (action === 't' && destination && isButtonDestination(destination)) {
			if (id === 'new') return startLabel(ctx, section, revision, { type: 'add', destination });
			return save(ctx, section, revision, { type: 'move', id, destination });
		}
		if (destination) return toastAlert(ctx, 'مقصد نامعتبر است.');
		if (action === 'n') return startLabel(ctx, section, revision, { type: 'rename', id });
		if (action === 'x' || action === 'r') return save(ctx, section, revision, { type: 'visibility', id, hidden: action === 'x' });
		return toastAlert(ctx, 'دکمه نامعتبر است.');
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
				const label = ctx.message.text.trim();
				if (/^\/cancel(?:@\w+)?$/i.test(label)) {
					if (await takeGroupInput(ctx, 'button')) await replyInContext(ctx, 'لغو شد؛ چیزی تغییر نکرد.');
					return;
				}
				if (!validButtonLabel(label))
					return void (await replyInContext(ctx, 'نام باید یک خط و حداکثر ۴۰ نویسه باشد. به درخواست اصلی پاسخ دهید.'));
				if (await takeGroupInput(ctx, 'button')) await save(ctx, p.section, p.revision, { ...p.edit, label });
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
			const p = readPrompt(await getSetting(db, promptKey(ctx.from.id)), reply.message_id);
			if (!p) {
				await replyTransient(ctx, db, 'این درخواست منقضی شده است؛ دوباره از /buttons شروع کنید.');
				return;
			}
			const label = ctx.message.text.trim();
			if (!validButtonLabel(label)) {
				await replyTransient(ctx, db, 'نام باید یک خط و حداکثر ۴۰ نویسه باشد. دوباره به پیام درخواست نام پاسخ دهید.');
				return;
			}
			await save(ctx, p.section, p.revision, { ...p.edit, label });
		});
	});
}
