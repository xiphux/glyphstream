/**
 * POST /api/push/subscribe: what it accepts, including the body that a page
 * from before pwa-kit still posts, and what it refuses.
 */
import type { RequestEvent } from '@sveltejs/kit';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { browserKeys } from './_helpers/push-keys';
import { seedUser } from './_helpers/seed';
import { closeTestDb, createTestDb, type TestDB } from './_helpers/test-db';

const mocks = vi.hoisted(() => ({ testDb: null as unknown as TestDB }));
vi.mock('#lib/server/push/web-push.js', async (importOriginal) => ({
	...(await importOriginal<typeof import('#lib/server/push/web-push.js')>()),
	getVapidPublicKey: () => 'test-vapid-public-key',
}));

import { createSession, validateSessionToken } from '#lib/server/auth/session.js';
import { listPushSubscriptionsForUser } from '#lib/server/db/queries/push-subscriptions.js';
import { POST } from '../../src/routes/api/push/subscribe/+server';

const at = (name: string) => `https://web.push.apple.com/${name}`;
let user: ReturnType<typeof seedUser>;
let sessionId: string;

beforeEach(() => {
	mocks.testDb = createTestDb();
	user = seedUser();
	sessionId = signIn();
});
afterEach(() => closeTestDb());

const signIn = () => validateSessionToken(createSession(user.id, 'phone').token)!.sessionId;

async function post(body: unknown): Promise<number> {
	const event = {
		locals: { user, sessionId, appLock: null },
		request: new Request('https://chat.example.test/api/push/subscribe', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(body),
		}),
	} as unknown as RequestEvent;
	try {
		return (await (POST as (e: RequestEvent) => Promise<Response>)(event)).status;
	} catch (e) {
		if (e && typeof e === 'object' && 'status' in e) return Number(e.status);
		throw e;
	}
}

describe('POST /api/push/subscribe', () => {
	it('stores what an older page posts, with its user agent', async () => {
		const keys = browserKeys();
		expect(await post({ endpoint: at('a'), keys, userAgent: 'iPhone' })).toBe(201);
		expect(listPushSubscriptionsForUser(user.id)).toMatchObject([
			{ endpoint: at('a'), ...keys, userAgent: 'iPhone', sessionId },
		]);
	});

	it('drops the subscription that the new one replaces', async () => {
		await post({ endpoint: at('a'), keys: browserKeys() });
		sessionId = signIn();
		await post({ endpoint: at('b'), keys: browserKeys(), replaces: at('a') });
		expect(listPushSubscriptionsForUser(user.id).map((r) => r.endpoint)).toEqual([at('b')]);
	});

	it.each([
		['an internal address', 'https://169.254.169.254/latest'],
		['a public host that is no push service', 'https://example.com/push'],
		['plain http', 'http://web.push.apple.com/a'],
		['no URL', 'nope'],
	])('refuses %s', async (_, endpoint) => {
		expect(await post({ endpoint, keys: browserKeys() })).toBe(400);
		expect(listPushSubscriptionsForUser(user.id)).toEqual([]);
	});

	it('logs which push service it refused, and nothing secret', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		await post({ endpoint: 'https://push.example.org/secret-token', keys: browserKeys() });
		expect(warn).toHaveBeenCalledOnce();
		const line = warn.mock.calls[0]!.join(' ');
		expect(line).toContain('push.example.org');
		expect(line).not.toContain('secret-token');
		warn.mockRestore();
	});

	it('refuses keys that nothing could be encrypted with', async () => {
		expect(await post({ endpoint: at('a'), keys: { p256dh: 'p', auth: 'a' } })).toBe(400);
	});
});
