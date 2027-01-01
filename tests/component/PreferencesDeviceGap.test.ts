/**
 * Component test for the preferences page's per-device notification gap.
 *
 * `notificationsEnabled` is one row per USER; a push subscription belongs to
 * one browser install. The banner exists so a device that renders a checked
 * box but holds no subscription says so. Two of its guards live entirely in
 * async ordering inside `onMount`, which is why they need a real component
 * test: `pnpm check` and a node-env unit test both pass with either broken,
 * since Svelte resolves to the SSR runtime under node and effects never run.
 *
 * `deviceNotificationGap` itself is pure and covered by
 * tests/unit/push-device-gap.test.ts. What's asserted here is the wiring the
 * pure function can't see — which value reaches it, and when.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import type { UserPreferences } from '#lib/types/api.js';

vi.mock('$app/env', () => ({ browser: true, dev: false, building: false, version: 't' }));

import PreferencesPage from '../../src/routes/(app)/settings/preferences/+page.svelte';

// base64url of "test-key": the client decodes it.
const VAPID = 'dGVzdC1rZXk';

function mkPrefs(over: Partial<UserPreferences> = {}): UserPreferences {
	return {
		name: '',
		aboutYou: '',
		customInstructions: '',
		enterBehavior: 'send',
		showGreeting: true,
		theme: 'glyphstream',
		colorScheme: 'system',
		notificationsEnabled: true,
		notificationsShowContent: true,
		notificationsForegroundToast: true,
		favoriteModels: [],
		avatarModelId: null,
		modelSets: [],
		trustedMcpTools: [],
		autoCompactionEnabled: false,
		autoCompactionThreshold: 80,
		timezone: null,
		defaultDisabledFeatures: [],
		...over,
	};
}

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((r) => {
		resolve = r;
	});
	return { promise, resolve };
}

/** A PushSubscription stand-in. `options` carries no applicationServerKey, so
 *  the client assumes that it matches the server's. */
function mkSubscription() {
	return {
		endpoint: 'https://push.example/endpoint-1',
		options: {} as { applicationServerKey?: ArrayBuffer },
		toJSON: () => ({
			endpoint: 'https://push.example/endpoint-1',
			keys: { p256dh: 'p', auth: 'a' },
		}),
		unsubscribe: vi.fn(async () => true),
	};
}

const getSubscription = vi.fn<() => Promise<unknown>>();
const pushSubscribe = vi.fn<() => Promise<unknown>>();
const notification = {
	permission: 'default' as NotificationPermission,
	requestPermission: vi.fn(async () => notification.permission),
};

// Responses keyed by "<METHOD> <pathname>", so a test can swap one route (a
// deferred config, a failing PATCH) without restating the others.
let routes: Record<string, () => Promise<Response>>;

function jsonResponse(body: unknown) {
	return Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
}

beforeEach(() => {
	getSubscription.mockReset();
	pushSubscribe.mockReset();
	notification.permission = 'default';
	notification.requestPermission.mockClear();

	routes = {
		'GET /api/push/config': () => jsonResponse({ enabled: true, vapidPublicKey: VAPID }),
		'POST /api/push/subscribe': () => jsonResponse({ ok: true }),
		'DELETE /api/push/subscribe': () => jsonResponse({ ok: true }),
		'PATCH /api/user/preferences': () => jsonResponse(mkPrefs()),
	};

	const registration = { pushManager: { getSubscription, subscribe: pushSubscribe } };
	Object.defineProperty(navigator, 'serviceWorker', {
		configurable: true,
		value: {
			ready: Promise.resolve(registration),
			getRegistration: async () => registration,
		},
	});
	// pushSupport() only tests `'PushManager' in window`, so presence is all
	// this needs to be.
	Object.defineProperty(window, 'PushManager', { configurable: true, value: class {} });
	Object.defineProperty(window, 'Notification', { configurable: true, value: notification });

	globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
		const url = new URL(String(input instanceof Request ? input.url : input), 'http://localhost');
		const key = `${init?.method ?? (input instanceof Request ? input.method : 'GET')} ${url.pathname}`;
		const route = routes[key];
		if (!route) throw new Error(`unstubbed request: ${key}`);
		return route();
	}) as unknown as typeof fetch;
});

afterEach(() => {
	vi.restoreAllMocks();
});

/** Let the onMount chain (repair → status) run to completion. */
async function settle() {
	await new Promise((r) => setTimeout(r, 20));
}

const bannerText = /This device isn't set up to receive notifications/;

describe('Preferences page — per-device notification gap', () => {
	it('raises the banner when the pref is on but this install never granted permission', async () => {
		// The case the whole feature exists for: deleting and re-adding an iOS
		// PWA resets permission to `default` and drops the subscription, while
		// notificationsEnabled — a per-user row — survives. The repair can't
		// heal it (it must never prompt), so the page has to say so itself.
		notification.permission = 'default';
		getSubscription.mockResolvedValue(null);

		render(PreferencesPage, {
			props: { data: { prefs: mkPrefs({ notificationsEnabled: true }), featureCategories: [] } },
		});
		await settle();

		expect(screen.getByText(bannerText)).toBeInTheDocument();
		expect(screen.getByRole('button', { name: 'Enable on this device' })).toBeInTheDocument();
		// Never prompt from a page load — only the button's click handler may.
		expect(notification.requestPermission).not.toHaveBeenCalled();
	});

	it('stays quiet and confirms the device when a live subscription is present', async () => {
		notification.permission = 'granted';
		getSubscription.mockResolvedValue(mkSubscription());

		render(PreferencesPage, {
			props: { data: { prefs: mkPrefs({ notificationsEnabled: true }), featureCategories: [] } },
		});
		await settle();

		expect(screen.queryByText(bannerText)).not.toBeInTheDocument();
		expect(screen.getByText(/this device is subscribed/)).toBeInTheDocument();
	});

	it('replaces a subscription made with another VAPID key when enabling', async () => {
		notification.permission = 'granted';
		const stale = mkSubscription();
		// A different key than the server advertises: VAPID decodes to 8 bytes.
		stale.options = { applicationServerKey: new Uint8Array([1, 2, 3]).buffer };
		getSubscription.mockResolvedValue(stale);
		pushSubscribe.mockResolvedValue(mkSubscription());

		const user = userEvent.setup();
		render(PreferencesPage, {
			props: { data: { prefs: mkPrefs({ notificationsEnabled: false }), featureCategories: [] } },
		});
		await settle();
		expect(stale.unsubscribe).not.toHaveBeenCalled();

		await user.click(screen.getByRole('checkbox', { name: /Enable notifications/ }));
		await settle();

		expect(stale.unsubscribe).toHaveBeenCalledOnce();
		expect(pushSubscribe).toHaveBeenCalledOnce();
		expect(screen.getByText(/this device is subscribed/)).toBeInTheDocument();
	});

	it('says so when the lapsed subscription could not be restored', async () => {
		notification.permission = 'granted';
		getSubscription.mockResolvedValue(null);
		pushSubscribe.mockRejectedValue(new Error('push service refused'));

		render(PreferencesPage, {
			props: { data: { prefs: mkPrefs({ notificationsEnabled: true }), featureCategories: [] } },
		});
		await settle();

		expect(screen.getByText(bannerText)).toBeInTheDocument();
		expect(screen.getByRole('button', { name: 'Re-subscribe this device' })).toBeInTheDocument();
	});

	it('does not claim a subscription that the server refused', async () => {
		notification.permission = 'granted';
		getSubscription.mockResolvedValue(mkSubscription());
		routes['POST /api/push/subscribe'] = () =>
			Promise.resolve(new Response('refused', { status: 400 }));

		const user = userEvent.setup();
		render(PreferencesPage, {
			props: { data: { prefs: mkPrefs({ notificationsEnabled: true }), featureCategories: [] } },
		});
		await settle();

		expect(screen.queryByText(/this device is subscribed/)).not.toBeInTheDocument();
		await user.click(screen.getByRole('button', { name: 'Re-subscribe this device' }));
		await settle();
		expect(screen.getByText(/Could not register the subscription/)).toBeInTheDocument();
	});

	it('keeps what a click established over a slower answer from page load', async () => {
		// The box is live while the page still asks the server and the browser.
		// That answer must not arrive last and claim a subscription that the click
		// has just removed.
		notification.permission = 'granted';
		const config = deferred<Response>();
		routes['GET /api/push/config'] = () => config.promise.then((res) => res.clone());
		const subscription = mkSubscription();
		getSubscription.mockResolvedValue(subscription);
		subscription.unsubscribe.mockImplementation(async () => {
			getSubscription.mockResolvedValue(null);
			return true;
		});
		// The turn-off PATCH fails, so notificationsEnabled stays true and the
		// gap banner is observable.
		routes['PATCH /api/user/preferences'] = () =>
			Promise.resolve(new Response('nope', { status: 500 }));

		const user = userEvent.setup();
		render(PreferencesPage, {
			props: { data: { prefs: mkPrefs({ notificationsEnabled: true }), featureCategories: [] } },
		});
		const box = screen.getByRole('checkbox', { name: /Enable notifications/ });
		expect(box).not.toBeDisabled();
		await user.click(box);
		await settle();
		// Still asking: nothing is known yet, so nothing is claimed.
		expect(screen.queryByText(bannerText)).not.toBeInTheDocument();

		config.resolve(new Response(JSON.stringify({ enabled: true, vapidPublicKey: VAPID })));
		await settle();

		expect(subscription.unsubscribe).toHaveBeenCalledOnce();
		expect(screen.getByText(bannerText)).toBeInTheDocument();
		expect(screen.queryByText(/this device is subscribed/)).not.toBeInTheDocument();
	});

	it('tells an iPhone browser tab to install the app', async () => {
		Reflect.deleteProperty(window, 'PushManager');
		vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (iPhone; …)');
		render(PreferencesPage, {
			props: { data: { prefs: mkPrefs({ notificationsEnabled: true }), featureCategories: [] } },
		});
		await settle();
		expect(screen.getByText(/to your Home Screen first/)).toBeInTheDocument();
	});
});
