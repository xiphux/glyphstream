/**
 * This browser's push subscription, shared by the (app) layout, which repairs
 * it at load, and the settings page. One client, because its calls queue: a
 * repair in progress can't undo a click in the settings.
 */

import { createPushClient } from '@xiphux/pwa-kit/push/browser';
import { pushStore, removeStoredSubscription } from './push-store';

export const push = createPushClient({ ...pushStore, remove: removeStoredSubscription });

/**
 * What, if anything, stops THIS device from receiving notifications while the
 * account-level pref reads "on".
 *
 * `notificationsEnabled` is one row per user, but a subscription is per
 * device+install — so a device can render a checked box and receive nothing.
 * That is the state this reports:
 *
 *  - `none`               — nothing to say. Either the pref is off, the device
 *                           is genuinely subscribed, or `blocked` is set and
 *                           the existing disabled-reason already explains why.
 *  - `needs-permission`   — permission was never granted (or was reset) on this
 *                           install. `push.repair()` deliberately can't fix
 *                           this: healing must never prompt. Deleting and
 *                           re-adding an iOS PWA lands exactly here.
 *  - `needs-subscription` — permission is granted but no working subscription
 *                           exists, i.e. the repair ran and failed (push
 *                           service refused, server refused or unreachable).
 *
 * `blocked` is the caller's existing "master toggle is disabled" condition
 * (unsupported browser, iOS before Home Screen install, permission denied,
 * server push unconfigured). Those already render their own explanation, so
 * reporting a gap on top of one would just stack two warnings.
 */
export type DeviceNotificationGap = 'none' | 'needs-permission' | 'needs-subscription';

export function deviceNotificationGap(input: {
	enabled: boolean;
	blocked: boolean;
	permission: NotificationPermission;
	hasLiveSubscription: boolean;
}): DeviceNotificationGap {
	if (!input.enabled || input.blocked) return 'none';
	if (input.permission !== 'granted') return 'needs-permission';
	if (!input.hasLiveSubscription) return 'needs-subscription';
	return 'none';
}
