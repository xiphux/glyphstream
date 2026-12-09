/**
 * A recovered turn's follower (the stream that draws a reply this page isn't
 * driving) reconnects only when the branch gains a row, not whenever the
 * message list is reassigned. Each reconnect blanks the bubble and replays the
 * reply from the start, and the list is reassigned for reasons that add no row:
 * a reload that finds nothing new, a page of older history loaded above.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from '@testing-library/svelte';
import { flushSync } from 'svelte';
import type { createKitStub } from './_helpers/kit-runtime-stub.svelte';

const holder = vi.hoisted(() => ({ current: null as ReturnType<typeof createKitStub> | null }));
function stub() {
	if (!holder.current) throw new Error('no kit stub');
	return holder.current;
}

vi.mock('$app/env', () => ({ browser: true, dev: false, building: false, version: 't' }));
vi.mock('$app/navigation', () => ({
	goto: vi.fn(async () => {}),
	invalidate: vi.fn(async () => {}),
	refreshAll: vi.fn(async () => {}),
	afterNavigate: (cb: Parameters<ReturnType<typeof createKitStub>['afterNavigate']>[0]) =>
		stub().afterNavigate(cb),
	beforeNavigate: vi.fn(),
	pushState: vi.fn(),
	preloadData: vi.fn(async () => ({})),
}));
vi.mock('$app/state', async () => {
	const { createKitStub } = await import('./_helpers/kit-runtime-stub.svelte');
	holder.current = createKitStub('http://localhost:3000/chat/conv-A');
	return { page: holder.current.page, navigating: holder.current.navigating };
});

import Harness from './_helpers/ChatPageHarness.svelte';
import { conversation, fetchUrl, pageData, row, sseStream } from './_helpers/chat-page-fixtures';

const store = new Map<string, string>();
vi.stubGlobal('localStorage', {
	getItem: (k: string) => store.get(k) ?? null,
	setItem: (k: string, v: string) => void store.set(k, v),
	removeItem: (k: string) => void store.delete(k),
	clear: () => store.clear(),
});

beforeEach(() => {
	stub().reset();
	store.clear();
});

/** Page data for conv-A with a turn running on the server. */
function recovered(messages: unknown[]) {
	return { ...pageData(conversation('conv-A', false, messages)), inFlightSince: 1000 };
}

describe('chat page — following a recovered turn', () => {
	it('reconnects for a new row, not for a reload that adds none', async () => {
		const follows: string[] = [];
		vi.stubGlobal(
			'fetch',
			vi.fn(async (input: RequestInfo | URL) => {
				const url = fetchUrl(input);
				if (url.includes('/stream')) {
					follows.push(url);
					// Held open: the turn is still being written.
					return { ok: true, status: 200, body: sseStream().body } as unknown as Response;
				}
				return new Response('{}', { status: 200 });
			}),
		);
		const base = [
			row('u0', 'user', 'first'),
			row('a0', 'assistant', 'answer'),
			row('u1', 'user', 'go'),
		];
		const { rerender } = render(Harness, { props: { data: recovered(base) } });
		stub().enter();
		flushSync();
		await vi.waitFor(() => expect(follows).toHaveLength(1));
		expect(follows[0]).toContain('after=u1');

		// Same rows, fresh objects: what a reload that found nothing new hands over.
		await rerender({ data: recovered(base.map((m) => ({ ...m }))) });
		flushSync();
		await new Promise((r) => setTimeout(r, 20));
		expect(follows).toHaveLength(1);

		// The turn saved a step: the follower must replay from after it instead.
		const step = {
			...row('a1', 'assistant', ''),
			parts: [{ type: 'tool_call', toolCallId: 'c1', toolName: 'fetch_url', arguments: '{}' }],
			finishReason: 'tool_calls',
		};
		await rerender({ data: recovered([...base, step]) });
		flushSync();
		await vi.waitFor(() => expect(follows).toHaveLength(2));
		expect(follows[1]).toContain('after=a1');
	});
});
