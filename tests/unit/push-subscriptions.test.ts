import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb, closeTestDb, type TestDB } from './_helpers/test-db';
import { seedUser } from './_helpers/seed';

const mocks = vi.hoisted(() => ({ testDb: null as unknown as TestDB }));

import { eq } from 'drizzle-orm';
import {
	upsertPushSubscription,
	listPushSubscriptionsForUser,
	deletePushSubscriptionByEndpoint,
	deletePushSubscriptionsByEndpoints,
} from '#lib/server/db/queries/push-subscriptions.js';
import { createSession, validateSessionToken } from '#lib/server/auth/session.js';
import { users } from '#lib/server/db/schema.js';

beforeEach(() => {
	mocks.testDb = createTestDb();
});

afterEach(() => {
	closeTestDb();
});

const SAMPLE = {
	endpoint: 'https://fcm.googleapis.com/fcm/send/abc123',
	p256dh: 'BNcRdreALRFXTkOOUHK1EtK2wtZ1hcSSnZ2bX5J7ZK_4Q',
	auth: 'tBHItJI5svbpez7KI4CCXg', // gitleaks:allow — sample Web Push subscription key, not a credential
	userAgent: 'Mozilla/5.0 Chrome',
};

describe('upsertPushSubscription', () => {
	it('inserts a new row for a fresh endpoint', () => {
		const u = seedUser();
		const row = upsertPushSubscription({ sessionId: null, userId: u.id, ...SAMPLE });
		expect(row).toMatchObject({
			userId: u.id,
			endpoint: SAMPLE.endpoint,
			p256dh: SAMPLE.p256dh,
			auth: SAMPLE.auth,
			userAgent: SAMPLE.userAgent,
		});
		expect(row.createdAt).toBe(row.lastSeenAt);
	});

	it('updates last_seen_at + key material but preserves created_at on conflict', async () => {
		const u = seedUser();
		const first = upsertPushSubscription({ sessionId: null, userId: u.id, ...SAMPLE });
		// Force a measurable time gap.
		await new Promise((r) => setTimeout(r, 5));
		const second = upsertPushSubscription({
			sessionId: null,
			userId: u.id,
			...SAMPLE,
			p256dh: 'newKey',
			auth: 'newAuth',
		});
		expect(second.createdAt).toBe(first.createdAt);
		expect(second.lastSeenAt).toBeGreaterThan(first.lastSeenAt);
		expect(second.p256dh).toBe('newKey');
		expect(second.auth).toBe('newAuth');
		expect(listPushSubscriptionsForUser(u.id)).toHaveLength(1);
	});

	it('replaces rather than adopts a row owned by another user', () => {
		// Shared-browser account switch: the second user gets a clean row, and
		// the first no longer has one. An upsert that SETs user_id on the
		// existing row would mutate a row without proving the caller owned it —
		// anyone who knew another user's endpoint URL could re-point that
		// device at their own notifications, titles and previews included.
		const a = seedUser();
		const b = seedUser();
		const aRow = upsertPushSubscription({ sessionId: null, userId: a.id, ...SAMPLE });
		const bRow = upsertPushSubscription({ sessionId: null, userId: b.id, ...SAMPLE });
		expect(listPushSubscriptionsForUser(a.id)).toHaveLength(0);
		expect(listPushSubscriptionsForUser(b.id)).toHaveLength(1);
		// A fresh row, not a's with the owner swapped: b's "first subscribed"
		// is when b subscribed, and none of a's history carries over.
		expect(bRow.id).not.toBe(aRow.id);
		expect(bRow.userId).toBe(b.id);
	});

	it('still preserves created_at when the SAME user resubscribes', () => {
		// The replace path must not fire for the owner — re-subscribing your
		// own device shouldn't reset when you first subscribed.
		const u = seedUser();
		const first = upsertPushSubscription({ sessionId: null, userId: u.id, ...SAMPLE });
		const second = upsertPushSubscription({
			sessionId: null,
			userId: u.id,
			...SAMPLE,
			p256dh: 'rotated',
		});
		expect(second.id).toBe(first.id);
		expect(second.createdAt).toBe(first.createdAt);
		expect(second.p256dh).toBe('rotated');
	});
});

describe('one subscription per session', () => {
	const at = (name: string) => `https://web.push.apple.com/${name}`;
	const signIn = (userId: string) =>
		validateSessionToken(createSession(userId, 'device').token)!.sessionId;
	const endpoints = (userId: string) =>
		listPushSubscriptionsForUser(userId)
			.map((r) => r.endpoint)
			.sort();

	it("replaces the session's earlier subscription and leaves other sessions alone", () => {
		const u = seedUser();
		const phone = signIn(u.id);
		const laptop = signIn(u.id);
		for (const [sessionId, name] of [
			[laptop, 'laptop'],
			[phone, 'phone-1'],
			[phone, 'phone-2'],
		] as const) {
			upsertPushSubscription({ ...SAMPLE, userId: u.id, sessionId, endpoint: at(name) });
		}
		expect(endpoints(u.id)).toEqual([at('laptop'), at('phone-2')]);
	});

	it('removes the endpoint it replaces from an earlier session', () => {
		const u = seedUser();
		upsertPushSubscription({ ...SAMPLE, userId: u.id, sessionId: null, endpoint: at('old') });
		upsertPushSubscription({
			...SAMPLE,
			userId: u.id,
			sessionId: signIn(u.id),
			endpoint: at('new'),
			replaces: at('old'),
		});
		expect(endpoints(u.id)).toEqual([at('new')]);
	});

	it("never removes another user's subscription through `replaces`", () => {
		const victim = seedUser();
		const u = seedUser();
		upsertPushSubscription({ ...SAMPLE, userId: victim.id, sessionId: null, endpoint: at('v') });
		upsertPushSubscription({
			...SAMPLE,
			userId: u.id,
			sessionId: null,
			endpoint: at('mine'),
			replaces: at('v'),
		});
		expect(endpoints(victim.id)).toEqual([at('v')]);
	});
});

describe('listPushSubscriptionsForUser', () => {
	it('returns only the requested user’s subscriptions', () => {
		const a = seedUser();
		const b = seedUser();
		upsertPushSubscription({
			sessionId: null,
			userId: a.id,
			...SAMPLE,
			endpoint: 'https://push.example/a1',
		});
		upsertPushSubscription({
			sessionId: null,
			userId: a.id,
			...SAMPLE,
			endpoint: 'https://push.example/a2',
		});
		upsertPushSubscription({
			sessionId: null,
			userId: b.id,
			...SAMPLE,
			endpoint: 'https://push.example/b1',
		});
		expect(
			listPushSubscriptionsForUser(a.id)
				.map((r) => r.endpoint)
				.sort(),
		).toEqual(['https://push.example/a1', 'https://push.example/a2']);
	});

	it('returns empty array when the user has no subscriptions', () => {
		const u = seedUser();
		expect(listPushSubscriptionsForUser(u.id)).toEqual([]);
	});
});

describe('deletePushSubscriptionByEndpoint', () => {
	it('deletes only when the endpoint is owned by the user', () => {
		const a = seedUser();
		const b = seedUser();
		upsertPushSubscription({ sessionId: null, userId: a.id, ...SAMPLE });
		// Wrong owner — must not delete, returns false.
		expect(deletePushSubscriptionByEndpoint(SAMPLE.endpoint, b.id)).toBe(false);
		expect(listPushSubscriptionsForUser(a.id)).toHaveLength(1);
		// Right owner — deletes, returns true.
		expect(deletePushSubscriptionByEndpoint(SAMPLE.endpoint, a.id)).toBe(true);
		expect(listPushSubscriptionsForUser(a.id)).toHaveLength(0);
	});

	it('returns false for an unknown endpoint', () => {
		const u = seedUser();
		expect(deletePushSubscriptionByEndpoint('https://nope', u.id)).toBe(false);
	});
});

describe('deletePushSubscriptionsByEndpoints (stale cleanup)', () => {
	it('removes only the listed endpoints', () => {
		const u = seedUser();
		upsertPushSubscription({ sessionId: null, userId: u.id, ...SAMPLE, endpoint: 'a' });
		upsertPushSubscription({ sessionId: null, userId: u.id, ...SAMPLE, endpoint: 'b' });
		upsertPushSubscription({ sessionId: null, userId: u.id, ...SAMPLE, endpoint: 'c' });
		expect(deletePushSubscriptionsByEndpoints(['a', 'c'])).toBe(2);
		expect(listPushSubscriptionsForUser(u.id).map((r) => r.endpoint)).toEqual(['b']);
	});

	it('is a no-op for an empty list', () => {
		const u = seedUser();
		upsertPushSubscription({ sessionId: null, userId: u.id, ...SAMPLE });
		expect(deletePushSubscriptionsByEndpoints([])).toBe(0);
		expect(listPushSubscriptionsForUser(u.id)).toHaveLength(1);
	});
});

describe('FK cascade', () => {
	it('deleting a user cascades to their push_subscriptions rows', () => {
		const u = seedUser();
		upsertPushSubscription({ sessionId: null, userId: u.id, ...SAMPLE });
		expect(listPushSubscriptionsForUser(u.id)).toHaveLength(1);
		mocks.testDb.delete(users).where(eq(users.id, u.id)).run();
		expect(listPushSubscriptionsForUser(u.id)).toHaveLength(0);
	});
});
