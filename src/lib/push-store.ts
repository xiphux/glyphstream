/**
 * What the server knows about this browser's push subscription, as the
 * callbacks pwa-kit asks for. The page and the service worker both use it, so
 * it has to stay free of anything only one of them has.
 */

import type { SubscriptionStore } from '@xiphux/pwa-kit/push/browser';

const SUBSCRIPTION_PATH = '/api/push/subscribe';

export interface PushConfigResponse {
	enabled: boolean;
	vapidPublicKey: string | null;
}

/** Rejects when the server can't be asked, which is not the same as "disabled". */
export async function fetchPushConfig(): Promise<PushConfigResponse> {
	const res = await fetch('/api/push/config', { credentials: 'same-origin' });
	if (!res.ok) throw new Error(`Push config request failed: ${res.status}`);
	return (await res.json()) as PushConfigResponse;
}

async function sendSubscription(method: 'POST' | 'DELETE', body: object): Promise<void> {
	const res = await fetch(SUBSCRIPTION_PATH, {
		method,
		credentials: 'same-origin',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify(body),
	});
	if (!res.ok) throw new Error(`Push subscription request failed: ${res.status}`);
}

export const pushStore: SubscriptionStore = {
	publicKey: async () => (await fetchPushConfig()).vapidPublicKey,
	save: (subscription, { replaces }) =>
		sendSubscription('POST', { ...subscription, replaces, userAgent: navigator.userAgent }),
};

export const removeStoredSubscription = (endpoint: string): Promise<void> =>
	sendSubscription('DELETE', { endpoint });
