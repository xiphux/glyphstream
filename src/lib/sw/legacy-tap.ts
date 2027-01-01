/**
 * Notification taps from a service worker of v0.55.0 or earlier.
 *
 * A page is always the current build, but the worker beside it stays the old
 * one until the user accepts the update or closes the app completely. Until
 * then a tap arrives as that worker sends it: a `navigate_to_conversation`
 * message, and a record the page claims for a tap it was still loading through.
 *
 * TODO: delete this file, its callers and their tests once no installed worker is
 * that old. All a leftover one would lose is the thread to open on a tap.
 */

/** The cache in which the old worker keeps its record. */
export const LEGACY_TAP_CACHE = 'glyphstream-pending-nav';
/** Answered over the message's port with a conversation id, or null. */
export const LEGACY_CLAIM = 'CLAIM_PENDING_NAVIGATION';
const CLAIM_TIMEOUT_MS = 1500;

/** Call `open` with the path of the thread whose notification was tapped. */
export function onLegacyNotificationTap(open: (path: string) => void): void {
	const workers = navigator.serviceWorker;
	workers.addEventListener('message', ({ data }: MessageEvent<unknown>) => {
		const message = data as { kind?: unknown; conversationId?: unknown } | null | undefined;
		if (message?.kind !== 'navigate_to_conversation') return;
		if (typeof message.conversationId !== 'string') return;
		open(`/chat/${message.conversationId}`);
		// The worker recorded this tap too. Left there, the record would take the
		// next page load, such as the update's reload, to this thread again.
		void claim(workers);
	});
	void claim(workers).then((id) => {
		if (id && location.pathname !== `/chat/${id}`) open(`/chat/${id}`);
	});
}

/** Take the old worker's record. A newer worker doesn't answer, which is null too. */
async function claim(workers: ServiceWorkerContainer): Promise<string | null> {
	const registration = await workers.getRegistration().catch(() => undefined);
	const worker = registration?.active;
	if (!worker) return null;
	return new Promise((resolve) => {
		const { port1, port2 } = new MessageChannel();
		const finish = (answer: unknown) => {
			clearTimeout(timer);
			port1.close();
			resolve(typeof answer === 'string' ? answer : null);
		};
		const timer = setTimeout(() => finish(null), CLAIM_TIMEOUT_MS);
		port1.onmessage = (event: MessageEvent<unknown>) => finish(event.data);
		try {
			worker.postMessage({ type: LEGACY_CLAIM }, [port2]);
		} catch {
			finish(null);
		}
	});
}

/** Drop an unclaimed record, at sign-out. Never rejects. */
export async function forgetLegacyNotificationTap(): Promise<void> {
	if (typeof caches === 'undefined') return;
	await caches.delete(LEGACY_TAP_CACHE).catch(() => false);
}
