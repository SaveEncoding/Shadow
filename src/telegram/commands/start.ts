import type { Bot, Context } from 'grammy';
import { UserService } from '../services/userService.js';
import { Role } from '../constants/roles.js';
import { homeText, homeKeyboard } from '../ui/screens.js';
import { isShadowNameCall } from '../utils/shadowName.js';
import { renderScreen } from '../ui/render.js';
import type { Env } from '../../types.js';

type StartEnv = Pick<Env, 'my_database' | 'FOUNDER_TELEGRAM_ID'>;

/** Sends a single home-screen message (navigation continues via editMessage). */
function showHome(env: StartEnv) {
	return async (ctx: Context) => {
		let role = Role.NORMAL;
		try {
			if (ctx.from?.id) {
				const userService = new UserService(env.my_database);
				role = await userService.getEffectiveRole(ctx.from.id, env);
			}
		} catch (err) {
			console.error('[startCommand] role lookup failed:', err);
		}

		await renderScreen(ctx, homeText(role), homeKeyboard(role));
	};
}

export function startCommand(bot: Bot, env: StartEnv): void {
	bot.command('start', showHome(env));
}

export function privateStartName(bot: Bot, env: StartEnv): void {
	bot.on('message:text').filter((ctx) => ctx.chat.type === 'private' && isShadowNameCall(ctx), showHome(env));
}
