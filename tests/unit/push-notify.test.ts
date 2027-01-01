import type { SendResult } from '@xiphux/pwa-kit/push/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb, closeTestDb, type TestDB } from './_helpers/test-db';
import { seedUser } from './_helpers/seed';

const mocks = vi.hoisted(() => ({
	testDb: null as unknown as TestDB,
	sendCalls: [] as Array<{ subscription: unknown; payload: string }>,
	sendResultsByEndpoint: new Map<string, SendResult>(),
	warnings: [] as string[],
}));

vi.mock('#lib/server/push/web-push.js', () => ({
	sendPushNotification: vi.fn(async (subscription: { endpoint: string }, payload: string) => {
		mocks.sendCalls.push({ subscription, payload });
		return (
			mocks.sendResultsByEndpoint.get(subscription.endpoint) ?? { outcome: 'sent', status: 201 }
		);
	}),
}));
vi.mock('#lib/server/log.js', () => ({
	createLogger: () => ({
		debug: () => {},
		info: () => {},
		warn: (...args: unknown[]) => mocks.warnings.push(args.join(' ')),
		error: () => {},
	}),
}));

import { buildPreview, notifyConversationComplete } from '#lib/server/push/notify.js';
import { GENERIC_TITLE } from '#lib/sw/notification-copy.js';
import {
	listPushSubscriptionsForUser,
	upsertPushSubscription,
} from '#lib/server/db/queries/push-subscriptions.js';
import { setUserPreferences } from '#lib/server/db/queries/user-preferences.js';
import { recordPresence, resetPresence } from '#lib/server/push/presence.js';

beforeEach(() => {
	mocks.testDb = createTestDb();
	mocks.sendCalls = [];
	mocks.warnings = [];
	mocks.sendResultsByEndpoint = new Map();
	resetPresence();
});

afterEach(() => {
	closeTestDb();
	resetPresence();
});

const SAMPLE_KEYS = {
	p256dh: 'BNcRdreALRFXTkOOUHK1EtK2wtZ1hcSSnZ2bX5J7ZK_4Q',
	auth: 'tBHItJI5svbpez7KI4CCXg', // gitleaks:allow — sample Web Push subscription key, not a credential
};

describe('buildPreview', () => {
	it('returns empty string for empty input', () => {
		expect(buildPreview('')).toBe('');
	});

	it('strips code fences, inline code, headers, bold/italic, links', () => {
		const md =
			'# Title\n\n**Bold** and *italic* and `code`. See [link](https://x).\n\n```js\nconst x = 1;\n```\nDone.';
		const out = buildPreview(md);
		expect(out).not.toMatch(/[*#`]/);
		expect(out).not.toContain('https://x');
		expect(out).toContain('Title');
		expect(out).toContain('Bold');
		expect(out).toContain('link');
		expect(out).not.toContain('const x');
	});

	it('strips list markers and blockquotes', () => {
		const md = '- one\n- two\n\n> a quote\n\n1. first\n2. second';
		const out = buildPreview(md);
		expect(out).toBe('one two a quote first second');
	});

	it('collapses whitespace to single spaces', () => {
		expect(buildPreview('a\n\n\nb\t\tc')).toBe('a b c');
	});

	it('truncates to maxChars with ellipsis', () => {
		const long = 'a'.repeat(200);
		const out = buildPreview(long, 50);
		expect(out.length).toBe(50);
		expect(out.endsWith('…')).toBe(true);
	});

	it('does not truncate strings already shorter than maxChars', () => {
		expect(buildPreview('short', 50)).toBe('short');
	});
});

describe('notifyConversationComplete', () => {
	function baseInput(userId: string) {
		return {
			userId,
			conversationId: 'conv1',
			assistantMessageId: 'msg1',
			conversationTitle: 'About cats',
			previewText: 'Cats are mysterious **creatures**.',
			modality: 'chat' as const,
		};
	}

	it('bails when notificationsEnabled is false', async () => {
		const u = seedUser();
		upsertPushSubscription({ sessionId: null, userId: u.id, endpoint: 'a', ...SAMPLE_KEYS });
		// Pref defaults notificationsEnabled = false.
		await notifyConversationComplete(baseInput(u.id));
		expect(mocks.sendCalls).toHaveLength(0);
	});

	it('bails when the user has no subscriptions', async () => {
		const u = seedUser();
		setUserPreferences(u.id, { notificationsEnabled: true });
		await notifyConversationComplete(baseInput(u.id));
		expect(mocks.sendCalls).toHaveLength(0);
	});

	it('omits the preview and neutralizes the title when notificationsShowContent is false', async () => {
		const u = seedUser();
		setUserPreferences(u.id, { notificationsEnabled: true });
		upsertPushSubscription({ sessionId: null, userId: u.id, endpoint: 'a', ...SAMPLE_KEYS });
		await notifyConversationComplete(baseInput(u.id));
		expect(mocks.sendCalls).toHaveLength(1);
		const payload = JSON.parse(mocks.sendCalls[0].payload) as {
			preview?: string;
			conversationTitle?: string;
			foregroundToast?: boolean;
		};
		expect(payload).not.toHaveProperty('preview');
		expect(payload.conversationTitle).toBe(GENERIC_TITLE);
		expect(payload).toMatchObject({
			type: 'message_complete',
			conversationId: 'conv1',
			foregroundToast: true,
			modality: 'chat',
		});
	});

	it('still SENDS a conversationTitle key when content is off, for older workers', async () => {
		// A service worker cached from before the content gate does
		// `showNotification(payload.conversationTitle)` with no fallback, and
		// `showNotification(undefined)` renders the literal word "undefined"
		// rather than throwing. Dropping the key would put that on the lock
		// screen of every opted-out user until their worker updated.
		const u = seedUser();
		setUserPreferences(u.id, { notificationsEnabled: true });
		upsertPushSubscription({ sessionId: null, userId: u.id, endpoint: 'a', ...SAMPLE_KEYS });
		await notifyConversationComplete(baseInput(u.id));
		const payload = JSON.parse(mocks.sendCalls[0].payload) as Record<string, unknown>;
		expect(Object.keys(payload)).toContain('conversationTitle');
		expect(typeof payload.conversationTitle).toBe('string');
	});

	it('does not leak the prompt through the title of a media notification', async () => {
		// The regression this file exists to hold: for a fresh thread the title is
		// the user's own first message verbatim (create-user-message.ts), and a
		// media generation sends previewText: ''. So gating only the preview left
		// the whole prompt on the lock screen of a user who had opted out.
		const u = seedUser();
		setUserPreferences(u.id, { notificationsEnabled: true });
		upsertPushSubscription({ sessionId: null, userId: u.id, endpoint: 'a', ...SAMPLE_KEYS });
		await notifyConversationComplete({
			...baseInput(u.id),
			conversationTitle: 'a slow dolly through an abandoned greenhouse at dusk',
			previewText: '',
			modality: 'video',
		});
		expect(mocks.sendCalls[0].payload).not.toContain('greenhouse');
		const payload = JSON.parse(mocks.sendCalls[0].payload) as { conversationTitle?: string };
		expect(payload.conversationTitle).toBe(GENERIC_TITLE);
	});

	it('includes a stripped preview when notificationsShowContent is true', async () => {
		const u = seedUser();
		setUserPreferences(u.id, {
			notificationsEnabled: true,
			notificationsShowContent: true,
		});
		upsertPushSubscription({ sessionId: null, userId: u.id, endpoint: 'a', ...SAMPLE_KEYS });
		await notifyConversationComplete(baseInput(u.id));
		const payload = JSON.parse(mocks.sendCalls[0].payload) as {
			preview?: string;
			conversationTitle?: string;
			foregroundToast?: boolean;
		};
		expect(payload.preview).toBe('Cats are mysterious creatures.');
	});

	it('truncates a long conversation title', async () => {
		const u = seedUser();
		setUserPreferences(u.id, { notificationsEnabled: true, notificationsShowContent: true });
		upsertPushSubscription({ sessionId: null, userId: u.id, endpoint: 'a', ...SAMPLE_KEYS });
		const longTitle = 'x'.repeat(100);
		await notifyConversationComplete({ ...baseInput(u.id), conversationTitle: longTitle });
		const payload = JSON.parse(mocks.sendCalls[0].payload) as {
			preview?: string;
			conversationTitle?: string;
			foregroundToast?: boolean;
		};
		expect(payload.conversationTitle?.length).toBe(60);
		expect(payload.conversationTitle?.endsWith('…')).toBe(true);
	});

	it('fans out to every subscription in parallel', async () => {
		const u = seedUser();
		setUserPreferences(u.id, { notificationsEnabled: true });
		upsertPushSubscription({ sessionId: null, userId: u.id, endpoint: 'a', ...SAMPLE_KEYS });
		upsertPushSubscription({ sessionId: null, userId: u.id, endpoint: 'b', ...SAMPLE_KEYS });
		upsertPushSubscription({ sessionId: null, userId: u.id, endpoint: 'c', ...SAMPLE_KEYS });
		await notifyConversationComplete(baseInput(u.id));
		expect(
			new Set(mocks.sendCalls.map((c) => (c.subscription as { endpoint: string }).endpoint)),
		).toEqual(new Set(['a', 'b', 'c']));
	});

	it('deletes subscriptions that return 410 Gone but keeps healthy ones', async () => {
		const u = seedUser();
		setUserPreferences(u.id, { notificationsEnabled: true });
		upsertPushSubscription({ sessionId: null, userId: u.id, endpoint: 'good', ...SAMPLE_KEYS });
		upsertPushSubscription({ sessionId: null, userId: u.id, endpoint: 'gone', ...SAMPLE_KEYS });
		mocks.sendResultsByEndpoint.set('gone', { outcome: 'gone', status: 410 });
		await notifyConversationComplete(baseInput(u.id));
		const remaining = listPushSubscriptionsForUser(u.id).map((r) => r.endpoint);
		expect(remaining).toEqual(['good']);
	});

	it('deletes on 404 (some push services use it instead of 410)', async () => {
		const u = seedUser();
		setUserPreferences(u.id, { notificationsEnabled: true });
		upsertPushSubscription({ sessionId: null, userId: u.id, endpoint: 'a', ...SAMPLE_KEYS });
		mocks.sendResultsByEndpoint.set('a', { outcome: 'gone', status: 404 });
		await notifyConversationComplete(baseInput(u.id));
		expect(listPushSubscriptionsForUser(u.id)).toHaveLength(0);
	});

	it.each<[string, SendResult]>([
		['the push service is unwell', { outcome: 'retry', status: 503, detail: 'busy' }],
		['the network failed', { outcome: 'retry', detail: 'ECONNRESET' }],
		// A wrong VAPID setup answers this for every device at once.
		['the push is rejected', { outcome: 'rejected', status: 403, detail: 'BadJwtToken' }],
	])('keeps the subscription when %s, and logs only its host', async (_, result) => {
		const u = seedUser();
		const endpoint = 'https://fcm.googleapis.com/fcm/send/device-token';
		setUserPreferences(u.id, { notificationsEnabled: true });
		upsertPushSubscription({ sessionId: null, userId: u.id, endpoint, ...SAMPLE_KEYS });
		mocks.sendResultsByEndpoint.set(endpoint, result);
		await notifyConversationComplete(baseInput(u.id));
		expect(listPushSubscriptionsForUser(u.id)).toHaveLength(1);
		expect(mocks.warnings).toHaveLength(1);
		expect(mocks.warnings[0]).toContain('fcm.googleapis.com');
		expect(mocks.warnings[0]).not.toContain('device-token');
	});

	it('suppresses all pushes when a device is actively viewing the conversation', async () => {
		const u = seedUser();
		setUserPreferences(u.id, { notificationsEnabled: true });
		upsertPushSubscription({ sessionId: null, userId: u.id, endpoint: 'a', ...SAMPLE_KEYS });
		// A window on another device is watching this thread (its live SSE
		// stream already delivers the message) — no device should be pushed.
		recordPresence(u.id, 'conv1', 'viewer-1', true);
		await notifyConversationComplete(baseInput(u.id));
		expect(mocks.sendCalls).toHaveLength(0);
	});

	it('still pushes when the viewed conversation is a DIFFERENT one', async () => {
		const u = seedUser();
		setUserPreferences(u.id, { notificationsEnabled: true });
		upsertPushSubscription({ sessionId: null, userId: u.id, endpoint: 'a', ...SAMPLE_KEYS });
		recordPresence(u.id, 'other-conv', 'viewer-1', true);
		await notifyConversationComplete(baseInput(u.id));
		expect(mocks.sendCalls).toHaveLength(1);
	});

	it('respects notificationsForegroundToast in the payload', async () => {
		const u = seedUser();
		setUserPreferences(u.id, {
			notificationsEnabled: true,
			notificationsForegroundToast: false,
		});
		upsertPushSubscription({ sessionId: null, userId: u.id, endpoint: 'a', ...SAMPLE_KEYS });
		await notifyConversationComplete(baseInput(u.id));
		const payload = JSON.parse(mocks.sendCalls[0].payload) as {
			preview?: string;
			conversationTitle?: string;
			foregroundToast?: boolean;
		};
		expect(payload.foregroundToast).toBe(false);
	});
});
