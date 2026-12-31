import { Api, GrammyError } from 'grammy';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	DEFAULT_RETRY_AFTER_MS,
	installRateLimitRetry,
	isRateLimited,
	rateLimitWaitMs,
	retryAfterMs,
} from '../src/telegram/services/apiRateLimit.js';
import { renderScreen } from '../src/telegram/ui/render.js';

const tooMany = (retryAfter) => ({
	ok: false,
	error_code: 429,
	description: `Too Many Requests: retry after ${retryAfter}`,
	parameters: { retry_after: retryAfter },
});
const badRequest = (description) => ({ ok: false, error_code: 400, description });

/** A real `Api` whose network is a list of canned responses; the retry transformer wraps it. */
function recordingApi(responses, options = {}) {
	const api = new Api('123:test');
	const calls = [];
	api.config.use(async (_prev, method) => {
		calls.push(method);
		return responses.shift() ?? { ok: true, result: true };
	});
	installRateLimitRetry(api, { sleep: async () => {}, ...options });
	return { api, calls };
}

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

describe('rate limit retry', () => {
	it('reads retry_after and treats only 429 as a rate limit', () => {
		expect(retryAfterMs({ retry_after: 3 })).toBe(3_000);
		expect(retryAfterMs({ retry_after: 0 })).toBe(0);
		expect(retryAfterMs(undefined)).toBe(DEFAULT_RETRY_AFTER_MS);
		expect(retryAfterMs({ retry_after: Number.NaN })).toBe(DEFAULT_RETRY_AFTER_MS);

		const limited = new GrammyError('429', tooMany(7), 'sendMessage', {});
		expect(isRateLimited(limited)).toBe(true);
		expect(rateLimitWaitMs(limited)).toBe(7_000);
		const refused = new GrammyError('400', badRequest('Bad Request: chat not found'), 'sendMessage', {});
		expect(isRateLimited(refused)).toBe(false);
		expect(rateLimitWaitMs(refused)).toBeNull();
		expect(isRateLimited(new Error('boom'))).toBe(false);
	});

	it('sends the call again after the wait Telegram asked for', async () => {
		const { api, calls } = recordingApi([tooMany(0)]);
		await expect(api.sendMessage(1, 'hi')).resolves.toBe(true);
		expect(calls).toEqual(['sendMessage', 'sendMessage']);
	});

	it('leaves every other failure to the caller', async () => {
		const { api, calls } = recordingApi([badRequest('Bad Request: message is not modified')]);
		await expect(api.editMessageText(1, 2, 'screen')).rejects.toBeInstanceOf(GrammyError);
		expect(calls).toEqual(['editMessageText']);
	});

	it('does not hold an update open when the requested wait is longer than the budget', async () => {
		const { api, calls } = recordingApi([tooMany(60)]);
		await expect(api.sendMessage(1, 'hi')).rejects.toBeInstanceOf(GrammyError);
		expect(calls).toEqual(['sendMessage']);
	});

	it('gives up after the attempt budget instead of retrying forever', async () => {
		const { api, calls } = recordingApi([tooMany(0), tooMany(0), tooMany(0)]);
		await expect(api.sendMessage(1, 'hi')).rejects.toBeInstanceOf(GrammyError);
		expect(calls).toHaveLength(2);
	});
});

/** The smallest group context `renderScreen` needs; the edit is what fails here. */
function groupScreen(editError) {
	const replies = [];
	const answers = [];
	const ctx = {
		chat: { id: -1001, type: 'supergroup', title: 'Group' },
		me: { id: 9, is_bot: true, username: 'shadow_test_bot', first_name: 'Shadow' },
		from: { id: 501, is_bot: false, first_name: 'Alice' },
		callbackQuery: {
			id: 'cb',
			data: 'g:help',
			from: { id: 501, is_bot: false, first_name: 'Alice' },
			message: { message_id: 77, date: 1, chat: { id: -1001, type: 'supergroup' }, from: { id: 9 } },
		},
		groupInteractionDb: {},
		groupVisibility: { help: true },
		groupManager: false,
		answerCallbackQuery: async (arg) => {
			answers.push(arg);
		},
		editMessageText: async () => {
			throw editError;
		},
		reply: async (text, options) => {
			const sent = { message_id: 100 + replies.length, chat: ctx.chat, from: ctx.me, text, ...options };
			replies.push(sent);
			return sent;
		},
		api: { editMessageText: async () => {} },
	};
	return { ctx, replies, answers };
}

describe('rate-limited screens', () => {
	it('keeps the current screen instead of sending a second message', async () => {
		const { ctx, replies } = groupScreen(new GrammyError('429', tooMany(20), 'editMessageText', {}));
		await expect(renderScreen(ctx, 'راهنما')).resolves.toEqual({ edited: false, rateLimited: true });
		expect(replies).toHaveLength(0);
	});

	it('still opens a new message when the old one cannot be edited at all', async () => {
		const { ctx, replies } = groupScreen(
			new GrammyError('400', badRequest('Bad Request: message to edit not found'), 'editMessageText', {}),
		);
		await expect(renderScreen(ctx, 'راهنما')).resolves.toEqual({ edited: false });
		expect(replies).toHaveLength(1);
	});
});
