/**
 * POST /api/push/subscribe    — register or refresh a push subscription
 *                                for the caller's account.
 * DELETE /api/push/subscribe  — remove a specific endpoint from the
 *                                caller's account.
 *
 * Both methods take the same `endpoint` identity: the URL the push
 * service hands to the browser at `pushManager.subscribe()` time.
 * POST is idempotent — the same endpoint posted twice is one row.
 * DELETE is scoped: it only removes the row if the endpoint is owned
 * by the calling user, so one user can't unsubscribe another's device.
 */

import { error } from '@sveltejs/kit';
import { requireUser } from '#lib/server/auth/guard.js';
import { parseJsonBody } from '#lib/server/http.js';
import {
	deletePushSubscriptionByEndpoint,
	upsertPushSubscription,
} from '#lib/server/db/queries/push-subscriptions.js';
import { getVapidPublicKey, parsePushSubscription } from '#lib/server/push/web-push.js';
import { createLogger } from '#lib/server/log.js';
import type { RequestHandler } from './$types';

const log = createLogger('push');

/** A `SubscriptionJson` with two fields beside it. */
interface SubscribeBody {
	endpoint?: unknown;
	keys?: unknown;
	userAgent?: unknown;
	/** An endpoint of this user's that the new one supersedes. */
	replaces?: unknown;
}

function requireString(v: unknown, field: string): string {
	if (typeof v !== 'string' || v.length === 0) {
		error(400, `Field "${field}" must be a non-empty string`);
	}
	return v;
}

export const POST: RequestHandler = async ({ locals, request }) => {
	requireUser(locals);
	// Soft 503 when the operator hasn't configured VAPID keys: the
	// subscription would be unusable since we couldn't sign push payloads
	// to it. Better to refuse the subscription than to silently store a
	// row we'd never use.
	if (getVapidPublicKey() === null) {
		error(503, 'Push notifications are not configured on this server');
	}

	const body = await parseJsonBody<SubscribeBody>(request);

	const parsed = parsePushSubscription(body);
	if (!parsed.ok) {
		if (parsed.reason === 'unknown-push-service') {
			// The host only: the rest of an endpoint is a secret.
			const host = URL.parse(String(body.endpoint))?.host ?? 'invalid endpoint';
			log.warn(`refused a subscription from push service ${host} (see extra_push_hosts)`);
		}
		error(400, `Push subscription refused: ${parsed.reason}`);
	}
	const { endpoint, keys } = parsed.subscription;
	const userAgent = typeof body.userAgent === 'string' ? body.userAgent : null;

	const row = upsertPushSubscription({
		userId: locals.user.id,
		sessionId: locals.sessionId,
		endpoint,
		...keys,
		userAgent,
		replaces: typeof body.replaces === 'string' ? body.replaces : null,
	});
	return Response.json({ id: row.id, endpoint: row.endpoint }, { status: 201 });
};

export const DELETE: RequestHandler = async ({ locals, request }) => {
	requireUser(locals);

	const body = await parseJsonBody<{ endpoint?: unknown }>(request);
	const endpoint = requireString(body.endpoint, 'endpoint');

	const removed = deletePushSubscriptionByEndpoint(endpoint, locals.user.id);
	if (!removed) error(404, 'No matching subscription');
	return Response.json({ ok: true });
};
