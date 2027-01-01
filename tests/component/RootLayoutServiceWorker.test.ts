/**
 * The root layout and its service worker, which are often from different
 * releases: after a deploy the page is new, and the worker stays the old one
 * until the user accepts the update or closes the app. A tapped notification
 * has to open its thread with either.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from '@testing-library/svelte';
import { createRawSnippet } from 'svelte';
import type { createKitStub } from './_helpers/kit-runtime-stub.svelte';

const holder = vi.hoisted(() => ({ current: null as ReturnType<typeof createKitStub> | null }));
const goto = vi.hoisted(() => vi.fn(async (_url: string) => {}));
vi.mock('$app/navigation', () => ({ goto }));
vi.mock('$app/paths', () => ({ resolve: (p: string) => p }));
vi.mock('$app/state', async () => {
	const { createKitStub } = await import('./_helpers/kit-runtime-stub.svelte');
	holder.current = createKitStub('http://localhost:3000/');
	return { page: holder.current.page, navigating: holder.current.navigating };
});
vi.stubGlobal('__APP_VERSION__', '9.9.9');

import RootLayout from '../../src/routes/+layout.svelte';

/** A worker that answers the messages in `answers`, as one release or another does. */
function installWorker(answers: Record<string, () => unknown>) {
	const asked: string[] = [];
	const container = Object.assign(new EventTarget(), {
		getRegistration: async () => registration,
		register: vi.fn(async () => registration),
	});
	const registration = Object.assign(new EventTarget(), {
		active: {
			postMessage: ({ type }: { type: string }, [port]: MessagePort[]) => {
				asked.push(type);
				if (answers[type]) port.postMessage(answers[type]());
			},
		},
		update: vi.fn(async () => {}),
	});
	Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: container });
	const post = (data: unknown) => container.dispatchEvent(new MessageEvent('message', { data }));
	return { asked, container, registration, post };
}

/** Answers once, as a worker that hands out its record does. */
const once = (value: unknown) => {
	let left = value;
	return () => {
		const answer = left;
		left = null;
		return answer;
	};
};

function mountLayout() {
	render(RootLayout, {
		props: { children: createRawSnippet(() => ({ render: () => '<div></div>' })) },
	});
}

const settle = () => new Promise((r) => setTimeout(r, 30));

beforeEach(() => {
	holder.current?.reset();
	goto.mockClear();
});
afterEach(() => {
	vi.unstubAllEnvs();
	Reflect.deleteProperty(navigator, 'serviceWorker');
});

describe('a notification tap from the old worker', () => {
	it('opens the thread, and spends the record that came with it', async () => {
		const record = once(null);
		const worker = installWorker({ CLAIM_PENDING_NAVIGATION: record });
		mountLayout();
		await settle();
		worker.asked.length = 0;

		worker.post({ kind: 'navigate_to_conversation', conversationId: 'conv-1' });
		await settle();

		expect(goto.mock.calls).toEqual([['/chat/conv-1']]);
		expect(worker.asked).toEqual(['CLAIM_PENDING_NAVIGATION']);
	});

	it('opens the thread when the tap launched the app', async () => {
		installWorker({ CLAIM_PENDING_NAVIGATION: once('conv-1') });
		mountLayout();
		await vi.waitFor(() => expect(goto.mock.calls).toEqual([['/chat/conv-1']]));
	});
});

describe('a notification tap from the current worker', () => {
	it('opens the thread once, though it arrives as a message and a record', async () => {
		const tap = { id: 'tap-1', url: '/chat/conv-1' };
		const worker = installWorker({ 'pwa-kit:claim-tap': () => tap });
		mountLayout();
		worker.post({ type: 'pwa-kit:tap', ...tap });
		await settle();
		expect(goto.mock.calls).toEqual([['/chat/conv-1']]);
	});

	it('opens the thread when the tap launched the app', async () => {
		installWorker({ 'pwa-kit:claim-tap': once({ id: 'tap-2', url: '/chat/conv-2' }) });
		mountLayout();
		await vi.waitFor(() => expect(goto.mock.calls).toEqual([['/chat/conv-2']]));
	});
});

// A plain goto to the same address would close the drawer and load nothing.
describe('a notification tap for the thread already open', () => {
	beforeEach(() => {
		history.replaceState(null, '', '/chat/conv-1');
		holder.current?.navigate('http://localhost:3000/chat/conv-1');
	});
	afterEach(() => history.replaceState(null, '', '/'));

	it.each([
		['current', { type: 'pwa-kit:tap', id: 'tap-3', url: '/chat/conv-1' }],
		['old', { kind: 'navigate_to_conversation', conversationId: 'conv-1' }],
	])('reloads it, with the %s worker', async (_, message) => {
		const worker = installWorker({});
		mountLayout();
		worker.post(message);
		await settle();
		expect(goto.mock.calls).toEqual([
			['/chat/conv-1', { replace: true, reset: false, refreshAll: true }],
		]);
	});
});

describe('updates', () => {
	it('registers the worker and looks for a new one on both resume events', async () => {
		vi.stubEnv('PROD', true);
		const { container, registration } = installWorker({});
		mountLayout();
		await vi.waitFor(() => expect(container.register).toHaveBeenCalledOnce());
		expect(container.register).toHaveBeenCalledWith('/service-worker.js', { scope: '/' });
		await settle();

		document.dispatchEvent(new Event('visibilitychange'));
		await vi.waitFor(() => expect(registration.update).toHaveBeenCalledTimes(1));
		await settle();
		// iOS restores a suspended app from the bfcache without a visibilitychange.
		const restored = Object.assign(new Event('pageshow'), { persisted: true });
		window.dispatchEvent(restored);
		await vi.waitFor(() => expect(registration.update).toHaveBeenCalledTimes(2));
	});
});
