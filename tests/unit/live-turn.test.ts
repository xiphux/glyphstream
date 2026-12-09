import { describe, expect, it, vi } from 'vitest';
import { createLiveTurn } from '#lib/server/streaming/live-turn.js';
import type { StreamEvent } from '#lib/types/api.js';

const text = (chunk: string): StreamEvent => ({ type: 'text', chunk });
const reasoning = (chunk: string): StreamEvent => ({ type: 'reasoning', chunk });

describe('createLiveTurn', () => {
	it('keeps a run of deltas as one event, in order with the rest', () => {
		const live = createLiveTurn();
		for (const e of [reasoning('hm'), reasoning('m'), text('Hi'), text(' there')]) live.push(e);
		expect(live.follow(null, { onEvent() {}, onEnd() {} }).backlog).toEqual([
			reasoning('hmm'),
			text('Hi there'),
		]);
	});

	it('never merges a delta back across a save', () => {
		const live = createLiveTurn();
		live.push(text('one'));
		live.persisted(['a1']);
		live.push(text('two'));
		const noop = { onEvent() {}, onEnd() {} };
		expect(live.follow('a1', noop).backlog).toEqual([text('two')]);
		expect(live.follow(null, noop).backlog).toEqual([text('one'), text('two')]);
	});

	it('replays everything to a row it never saved', () => {
		const live = createLiveTurn();
		live.push(text('one'));
		live.persisted(['a1']);
		expect(live.follow('someone-else', { onEvent() {}, onEnd() {} }).backlog).toEqual([
			text('one'),
		]);
	});

	it('streams what follows to a listener until the turn ends', () => {
		const live = createLiveTurn();
		live.push(text('a'));
		const onEvent = vi.fn();
		const onEnd = vi.fn();
		const follow = live.follow(null, { onEvent, onEnd });
		expect(follow.ended).toBe(false);
		live.push(text('b'));
		live.end();
		live.push(text('c'));
		expect(onEvent.mock.calls).toEqual([[text('b')]]);
		expect(onEnd).toHaveBeenCalledOnce();
	});

	it('stops calling a listener that unsubscribed', () => {
		const live = createLiveTurn();
		const onEvent = vi.fn();
		live.follow(null, { onEvent, onEnd() {} }).unsubscribe();
		live.push(text('a'));
		expect(onEvent).not.toHaveBeenCalled();
	});

	it('tells a follower that arrives after the end that there is no more', () => {
		const live = createLiveTurn();
		live.push(text('a'));
		live.end();
		const onEnd = vi.fn();
		const follow = live.follow(null, { onEvent() {}, onEnd });
		expect(follow).toMatchObject({ ended: true, backlog: [text('a')] });
		expect(onEnd).not.toHaveBeenCalled();
	});
});
