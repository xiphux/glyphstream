/**
 * The Web Push transport, for real: `sendPushNotification` driving pwa-kit
 * with only the network replaced. push-notify.test.ts mocks this module.
 *
 * A change to the payload encryption (RFC 8291) or the VAPID JWT (RFC 8292)
 * would break every notification silently: the push service accepts the request
 * and the browser discards what it can't decrypt. So the stub decrypts the body
 * with the subscriber's private key and verifies the JWT with the VAPID public
 * key, both independently of pwa-kit.
 */
import {
	createECDH,
	createHmac,
	createDecipheriv,
	createPublicKey,
	randomBytes,
	verify,
} from 'node:crypto';
import { generateVapidKeys } from '@xiphux/pwa-kit/push/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LoadedNotificationsConfig } from '#lib/server/endpoints/config.js';

const vapid = generateVapidKeys();

const mocks = vi.hoisted(() => ({
	config: null as LoadedNotificationsConfig | null,
	warnings: [] as string[],
}));
vi.mock('#lib/server/endpoints/config.js', () => ({
	loadNotificationsConfig: () => mocks.config,
}));
vi.mock('#lib/server/log.js', () => ({
	createLogger: () => ({ warn: (...args: unknown[]) => mocks.warnings.push(args.join(' ')) }),
}));

import {
	getVapidPublicKey,
	parsePushSubscription,
	sendPushNotification,
} from '#lib/server/push/web-push.js';
import { resetConfigCachesForTests } from '#lib/server/util/config-cache.js';

const ORIGIN = 'https://fcm.googleapis.com';

let received: Array<{ url: string; init: RequestInit }> = [];
let answer: () => Promise<Response>;

// The subscriber (browser) side: a P-256 key pair and a 16-byte auth secret.
const ua = createECDH('prime256v1');
ua.generateKeys();
const authSecret = randomBytes(16);

function subscription(path = '/push/sub-1') {
	return {
		endpoint: `${ORIGIN}${path}`,
		keys: { p256dh: ua.getPublicKey('base64url'), auth: authSecret.toString('base64url') },
	};
}

const hmac = (key: Buffer, data: Buffer) => createHmac('sha256', key).update(data).digest();

/** RFC 8291 + RFC 8188 single-record aes128gcm decryption, written from the spec. */
function decryptAes128gcm(body: Buffer): string {
	const salt = body.subarray(0, 16);
	const idlen = body[20];
	const asPublic = body.subarray(21, 21 + idlen);
	const ciphertext = body.subarray(21 + idlen);

	const ecdhSecret = ua.computeSecret(asPublic);
	const keyInfo = Buffer.concat([
		Buffer.from('WebPush: info\0'),
		ua.getPublicKey(),
		asPublic,
		Buffer.from([1]),
	]);
	const ikm = hmac(hmac(authSecret, ecdhSecret), keyInfo);
	const prk = hmac(salt, ikm);
	const cek = hmac(prk, Buffer.from('Content-Encoding: aes128gcm\0\x01')).subarray(0, 16);
	const nonce = hmac(prk, Buffer.from('Content-Encoding: nonce\0\x01')).subarray(0, 12);

	const decipher = createDecipheriv('aes-128-gcm', cek, nonce);
	decipher.setAuthTag(ciphertext.subarray(-16));
	const padded = Buffer.concat([decipher.update(ciphertext.subarray(0, -16)), decipher.final()]);
	// Last record: plaintext, then a 0x02 delimiter, then zero padding.
	const end = padded.lastIndexOf(2);
	return padded.subarray(0, end).toString('utf8');
}

/** Verify a `vapid t=<jwt>, k=<key>` header (RFC 8292) and return the JWT claims. */
function verifyVapid(header: string): Record<string, unknown> {
	const match = /^vapid t=([^,]+),\s*k=(.+)$/.exec(header);
	if (!match) throw new Error(`not a vapid authorization header: ${header}`);
	const [, jwt, k] = match;
	expect(k).toBe(vapid.publicKey);

	const [h, p, s] = jwt.split('.');
	const raw = Buffer.from(vapid.publicKey, 'base64url'); // 0x04 || x || y
	const key = createPublicKey({
		key: {
			kty: 'EC',
			crv: 'P-256',
			x: raw.subarray(1, 33).toString('base64url'),
			y: raw.subarray(33, 65).toString('base64url'),
		},
		format: 'jwk',
	});
	const ok = verify(
		'sha256',
		Buffer.from(`${h}.${p}`),
		{ key, dsaEncoding: 'ieee-p1363' },
		Buffer.from(s, 'base64url'),
	);
	expect(ok).toBe(true);
	expect(JSON.parse(Buffer.from(h, 'base64url').toString())).toMatchObject({ alg: 'ES256' });
	return JSON.parse(Buffer.from(p, 'base64url').toString()) as Record<string, unknown>;
}

beforeEach(() => {
	resetConfigCachesForTests();
	mocks.config = {
		vapidPublic: vapid.publicKey,
		vapidPrivate: vapid.privateKey,
		vapidSubject: 'mailto:push-test@example.com',
		extraPushHosts: [],
	};
	mocks.warnings = [];
	received = [];
	answer = async () => new Response(null, { status: 201 });
	vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
		received.push({ url, init });
		return answer();
	});
});
afterEach(() => vi.unstubAllGlobals());

describe('sendPushNotification (real pwa-kit)', () => {
	it('delivers a payload the subscriber can decrypt, signed with the VAPID key', async () => {
		const payload = JSON.stringify({ title: 'Reply ready', conversationId: 'c1' });
		await expect(sendPushNotification(subscription(), payload)).resolves.toEqual({
			outcome: 'sent',
			status: 201,
		});

		expect(received).toHaveLength(1);
		const [{ url, init }] = received;
		const headers = new Headers(init.headers);
		const body = Buffer.from(init.body as Uint8Array);
		expect(init.method).toBe('POST');
		expect(url).toBe(`${ORIGIN}/push/sub-1`);
		// High urgency, or an idle iPhone holds the push back for hours; a TTL in
		// hours, so a held push is late rather than dropped.
		expect(headers.get('urgency')).toBe('high');
		expect(headers.get('ttl')).toBe(String(4 * 60 * 60));
		expect(headers.get('content-encoding')).toBe('aes128gcm');
		expect(body.includes(Buffer.from('Reply ready'))).toBe(false);
		expect(decryptAes128gcm(body)).toBe(payload);

		const claims = verifyVapid(String(headers.get('authorization')));
		expect(claims.aud).toBe(ORIGIN);
		expect(claims.sub).toBe('mailto:push-test@example.com');
		expect(Number(claims.exp)).toBeGreaterThan(Date.now() / 1000);
	});

	it.each([
		[404, 'gone'],
		[410, 'gone'],
		[403, 'rejected'],
		[503, 'retry'],
	])('reports a %i as %s', async (status, outcome) => {
		answer = async () => new Response(null, { status });
		await expect(sendPushNotification(subscription(), 'x')).resolves.toMatchObject({
			outcome,
			status,
		});
	});

	it('never throws on a network failure', async () => {
		answer = () => Promise.reject(new TypeError('fetch failed'));
		const result = await sendPushNotification(subscription(), 'x');
		expect(result?.outcome).toBe('retry');
	});
});

describe('config', () => {
	it('accepts an operator’s own push service, for storing and for sending', async () => {
		const own = { ...subscription(), endpoint: 'https://push.example.org/device' };
		expect(parsePushSubscription(own)).toEqual({ ok: false, reason: 'unknown-push-service' });
		expect((await sendPushNotification(own, 'x'))?.outcome).toBe('rejected');
		expect(received).toHaveLength(0);

		mocks.config!.extraPushHosts = ['push.example.org'];
		resetConfigCachesForTests();
		expect(parsePushSubscription(own).ok).toBe(true);
		expect((await sendPushNotification(own, 'x'))?.outcome).toBe('sent');
	});

	it.each<[string, Partial<LoadedNotificationsConfig>]>([
		['a key that is not one', { vapidPublic: 'nonsense' }],
		['keys that are not a pair', { vapidPrivate: generateVapidKeys().privateKey }],
		['a URL as an extra host', { extraPushHosts: ['https://push.example.org'] }],
	])('only disables push, with one warning, for %s', async (_, change) => {
		Object.assign(mocks.config!, change);
		expect(getVapidPublicKey()).toBeNull();
		await expect(sendPushNotification(subscription(), 'x')).resolves.toBeNull();
		expect(mocks.warnings).toHaveLength(1);
		expect(mocks.warnings[0]).not.toContain(vapid.privateKey);
	});

	it('is silent when push is not configured', () => {
		mocks.config = null;
		expect(getVapidPublicKey()).toBeNull();
		expect(mocks.warnings).toEqual([]);
	});
});
