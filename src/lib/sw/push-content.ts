/**
 * What the service worker shows for a push, and where a tap on it goes.
 * pwa-kit does the showing; the choice between silence, a toast and an OS
 * notification is the arbiter's (./arbiter.ts). Here is the glue between them.
 */

import type { NotificationContent, PushNotification } from '@xiphux/pwa-kit/push/worker';
import type {
	ActiveConversationReport,
	NotifyPushPayload,
	SwClientMessage,
} from '#lib/types/push.js';
import { pickAction } from './arbiter';
import { notificationBody, notificationTitle } from './notification-copy';

/** The part of a WindowClient used here, which a page's types don't know. */
interface AppWindow {
	postMessage(message: SwClientMessage, transfer?: Transferable[]): void;
}

/** Longer than a live window needs, and well within pwa-kit's 3 s for the answer. */
const REPORT_TIMEOUT_MS = 500;

/** Shown for a push this worker can't read. */
export const FALLBACK: NotificationContent = { title: 'New message' };

/** Throws for a payload it doesn't know, for which pwa-kit shows FALLBACK. */
export async function notificationFor(
	payload: unknown,
	windows: readonly AppWindow[],
): Promise<PushNotification> {
	if (!isNotifyPayload(payload)) throw new TypeError('Unknown push payload');

	// Ask each window to self-report its route + visibility. WindowClient.url
	// doesn't reliably reflect SvelteKit client-side (pushState) navigation,
	// so the window itself is the authority on which conversation it shows.
	const probed = await Promise.all(
		windows.map(async (client) => ({ client, report: await queryClient(client) })),
	);
	const reports = probed.flatMap(({ report }) => report ?? []);
	const action = pickAction(reports, payload);

	if (action === 'toast') {
		for (const { client, report } of probed) {
			if (report?.visible) client.postMessage({ kind: 'message_complete_toast', payload });
		}
	}

	return {
		title: notificationTitle(payload),
		options: {
			body: notificationBody(payload),
			// One notification per thread; the badge and dismissal count on it.
			tag: payload.conversationId,
			renotify: true,
			data: { conversationId: payload.conversationId },
		},
		// An iPhone shows a silent banner even so, hence the content above.
		handled: action !== 'os',
	};
}

/**
 * The thread a notification belongs to, including one that an older worker
 * showed: every version stores the conversation's id this way.
 */
export function tapUrl({ data }: Pick<Notification, 'data'>): string | null {
	const id = (data as { conversationId?: unknown } | null | undefined)?.conversationId;
	return typeof id === 'string' && id ? `/chat/${id}` : null;
}

function isNotifyPayload(payload: unknown): payload is NotifyPushPayload {
	const { type, conversationId } = (payload ?? {}) as Partial<NotifyPushPayload>;
	return type === 'message_complete' && typeof conversationId === 'string';
}

/**
 * Ask one window which conversation it's showing and whether it's visible.
 * Null if it doesn't answer in time: a suspended or unresponsive window can't
 * be "actively viewing" anything, so the arbiter treats it as absent.
 */
function queryClient(client: AppWindow): Promise<ActiveConversationReport | null> {
	return new Promise((resolve) => {
		const { port1, port2 } = new MessageChannel();
		const finish = (report: ActiveConversationReport | null) => {
			clearTimeout(timer);
			port1.close();
			resolve(report);
		};
		const timer = setTimeout(() => finish(null), REPORT_TIMEOUT_MS);
		port1.onmessage = (ev: MessageEvent) => {
			const data = ev.data as Partial<ActiveConversationReport> | undefined;
			finish(
				typeof data?.visible === 'boolean'
					? { conversationId: data.conversationId ?? null, visible: data.visible }
					: null,
			);
		};
		try {
			client.postMessage({ kind: 'query_active_conversation' }, [port2]);
		} catch {
			finish(null);
		}
	});
}
