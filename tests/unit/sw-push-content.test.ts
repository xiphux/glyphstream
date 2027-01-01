/**
 * The service worker's answer to a push, run through pwa-kit's own worker code
 * on a fake worker scope: what is shown, what the windows hear, and where a tap
 * on a notification leads, including one that an older worker showed.
 */
import { installPush } from '@xiphux/pwa-kit/push/worker';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { FALLBACK, notificationFor, tapUrl } from '#lib/sw/push-content.js';
import type { ActiveConversationReport, NotifyPushPayload } from '#lib/types/push.js';

const ORIGIN = 'https://chat.example.test';
const PAYLOAD: NotifyPushPayload = {
	type: 'message_complete',
	conversationId: 'conv-1',
	assistantMessageId: 'msg-1',
	conversationTitle: 'About cats',
	preview: 'Cats are mysterious.',
	modality: 'chat',
	foregroundToast: true,
};

/** A window that answers the worker's question with `report`, or never if null. */
function fakeWindow(report: ActiveConversationReport | null) {
	const messages: Array<Record<string, unknown>> = [];
	return {
		url: `${ORIGIN}/`,
		messages,
		focus: vi.fn(async () => {}),
		postMessage(message: Record<string, unknown>, transfer?: MessagePort[]) {
			messages.push(message);
			if (report) transfer?.[0]?.postMessage(report);
		},
	};
}

let windows: Array<ReturnType<typeof fakeWindow>>;
let endpoint: string;
let shown: Array<{ title: string; options: NotificationOptions & { renotify?: boolean } }>;
let trayChanges: string[];
let fire: (type: string, event: object) => Promise<void>;
const openWindow = vi.fn(async () => null);

beforeEach(() => {
	windows = [];
	endpoint = 'https://fcm.googleapis.com/x';
	shown = [];
	trayChanges = [];
	openWindow.mockClear();
	const listeners = new Map<string, (event: object) => void>();
	const scope = {
		addEventListener: (type: string, listener: (event: object) => void) =>
			listeners.set(type, listener),
		caches: { open: async () => ({ put: async () => {} }) },
		clients: { matchAll: async () => windows, openWindow },
		registration: {
			scope: `${ORIGIN}/`,
			pushManager: { getSubscription: async () => ({ endpoint }) },
			showNotification: async (title: string, options: NotificationOptions) => {
				shown.push({ title, options });
			},
			getNotifications: async () => [],
		},
	};
	installPush(scope as unknown as Parameters<typeof installPush>[0], {
		fallback: FALLBACK,
		notification: (payload, context) => notificationFor(payload, context.windows),
		tapUrl,
		onTrayChange: (change) => void trayChanges.push(change),
	});
	fire = async (type, event) => {
		let work: Promise<unknown> | undefined;
		listeners.get(type)?.({ ...event, waitUntil: (p: Promise<unknown>) => (work = p) });
		await work;
	};
});

const push = (text: string) =>
	fire('push', { data: { json: () => JSON.parse(text) as unknown, text: () => text } });
const tap = (data: unknown) =>
	fire('notificationclick', { notification: { data, close: () => {} } });

describe('a push', () => {
	it('shows a notification for the thread when no window is visible', async () => {
		windows = [fakeWindow({ conversationId: 'conv-1', visible: false })];
		await push(JSON.stringify(PAYLOAD));
		expect(shown).toMatchObject([
			{
				title: 'About cats',
				options: {
					body: 'Cats are mysterious.',
					tag: 'conv-1',
					renotify: true,
					data: { conversationId: 'conv-1' },
				},
			},
		]);
		expect(trayChanges).toEqual(['shown']);
	});

	it('treats a window that does not answer as absent', async () => {
		windows = [fakeWindow(null)];
		await push(JSON.stringify(PAYLOAD));
		expect(shown).toHaveLength(1);
	});

	it('is a toast in the visible windows only, when they show something else', async () => {
		const visible = fakeWindow({ conversationId: null, visible: true });
		const hidden = fakeWindow({ conversationId: null, visible: false });
		windows = [visible, hidden];
		await push(JSON.stringify(PAYLOAD));
		expect(visible.messages.at(-1)).toEqual({ kind: 'message_complete_toast', payload: PAYLOAD });
		expect(hidden.messages).toHaveLength(1);
		expect(shown).toEqual([]);
		expect(trayChanges).toEqual([]);
	});

	it.each([
		['the thread is on screen', 'conv-1'],
		['a toast is shown', 'conv-2'],
	])('still shows a silent notification on Apple devices when %s', async (_, conversationId) => {
		endpoint = 'https://web.push.apple.com/x';
		windows = [fakeWindow({ conversationId, visible: true })];
		await push(JSON.stringify(PAYLOAD));
		expect(shown).toMatchObject([
			{ title: 'About cats', options: { body: 'Cats are mysterious.', silent: true } },
		]);
		// Not the thread's tag, or closing it would take an unread one along.
		expect(shown[0].options.tag).not.toBe('conv-1');
		expect(trayChanges).toEqual([]);
	});

	it.each([
		['text that is not JSON', 'nonsense'],
		['a type this worker does not know', '{"type":"something_new"}'],
		['no conversation', '{"type":"message_complete"}'],
		['null', 'null'],
	])('shows the fallback for %s', async (_, text) => {
		await push(text);
		expect(shown.map((n) => n.title)).toEqual(['New message']);
	});
});

describe('a tap', () => {
	it('opens the thread of a notification that an older worker showed', async () => {
		await tap({ conversationId: 'conv-1' });
		expect(openWindow).toHaveBeenCalledWith(`${ORIGIN}/chat/conv-1`);
	});

	it('tells an open window the thread before bringing it forward', async () => {
		const open = fakeWindow(null);
		windows = [open];
		await tap({ conversationId: 'conv-1' });
		expect(open.messages).toMatchObject([{ url: '/chat/conv-1' }]);
		expect(open.focus).toHaveBeenCalledOnce();
		expect(openWindow).not.toHaveBeenCalled();
	});

	it('only brings the app forward for the fallback, which has no thread', async () => {
		await tap(null);
		expect(openWindow).toHaveBeenCalledWith(`${ORIGIN}/`);
	});
});
