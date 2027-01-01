/**
 * Web Push transport: the `[notifications]` config turned into a pwa-kit
 * sender. Without that section, or with an invalid one, push is disabled and
 * the app runs as usual; the UI surfaces a hint instead.
 */

import {
	createPushSender,
	parseSubscription,
	type ParsedSubscription,
	type PushSender,
	type SendResult,
	type SubscriptionJson,
} from '@xiphux/pwa-kit/push/server';
import { loadNotificationsConfig } from '../endpoints/config';
import { createLogger } from '../log';
import { memoizeConfig } from '../util/config-cache';

const log = createLogger('push');

interface Push {
	sender: PushSender;
	/** Push services to accept beyond the ones pwa-kit knows. */
	extraHosts: readonly string[];
}

/** Null when push is disabled. Warns once if that is because of a bad config. */
const loadPush = memoizeConfig((): Push | null => {
	try {
		const config = loadNotificationsConfig();
		if (!config) return null;
		const { extraPushHosts: extraHosts } = config;
		const sender = createPushSender({
			vapid: {
				publicKey: config.vapidPublic,
				privateKey: config.vapidPrivate,
				subject: config.vapidSubject,
			},
			extraHosts,
		});
		return { sender, extraHosts };
	} catch (e) {
		const msg = e instanceof Error ? e.message : String(e);
		log.warn('notifications config invalid; push disabled:', msg);
		return null;
	}
});

/** The key that pages subscribe with, or null when push is disabled. */
export function getVapidPublicKey(): string | null {
	return loadPush()?.sender.publicKey ?? null;
}

/**
 * Check a subscription that a client posted, before storing it. The server
 * later posts to its endpoint, so only known push services are accepted.
 */
export function parsePushSubscription(value: unknown): ParsedSubscription {
	return parseSubscription(value, { extraHosts: loadPush()?.extraHosts });
}

/** Make one attempt to send. Never rejects; null when push is disabled. */
export async function sendPushNotification(
	subscription: SubscriptionJson,
	payload: string,
): Promise<SendResult | null> {
	return (await loadPush()?.sender.send(subscription, payload)) ?? null;
}
