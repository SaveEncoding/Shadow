import type { Context } from 'grammy';

/** Only a new, human-authored text message containing the name alone. */
export function isShadowNameCall(ctx: Context): boolean {
	const message = ctx.message;
	if (!message?.from || message.from.is_bot || message.sender_chat || message.forward_origin || message.is_automatic_forward) return false;
	const text = message.text?.trim().toLowerCase();
	return text === 'shadow' || text === 'شدو';
}
