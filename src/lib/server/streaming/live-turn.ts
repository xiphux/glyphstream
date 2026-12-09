/**
 * What a running chat turn has streamed so far, kept so a page that wasn't
 * reading the stream can pick it up: one that reloaded, came back from another
 * conversation or from an iOS suspension, or is a second tab or device. Without
 * it such a page knew only that a turn was running, and showed "Thinking…" and
 * a timer over a reply that had already written half its text.
 *
 * Every event the relay writes is kept, consecutive deltas merged as the SSE
 * writer merges them, so memory grows with what the turn produces (its text,
 * and each tool result whole) rather than with its token count. It lives on the
 * turn's in-flight entry and goes with it.
 *
 * A tool turn saves each step's rows as it finishes, and a page loaded after
 * that already draws them. So the relay marks each save (`persisted`), and a
 * follower names the last row it holds (`follow`): it is sent only what came
 * after the save that row belongs to. A row this turn never saved (the user
 * message, or a row from before a resume) gets everything.
 */

import type { StreamEvent } from '#lib/types/api.js';
import { mergeDelta } from './sse-transport';

export interface LiveTurnListener {
	onEvent(event: StreamEvent): void;
	/** The turn's stream has closed; nothing more will arrive. */
	onEnd(): void;
}

export interface LiveTurnFollow {
	/** What the turn wrote after the follower's last row, in order. */
	backlog: StreamEvent[];
	/** The turn had already ended: the backlog is all there is and the
	 *  listener will not be called. */
	ended: boolean;
	unsubscribe: () => void;
}

export interface LiveTurn {
	push(event: StreamEvent): void;
	/** The relay just saved these rows: a follower holding any of them is
	 *  sent only what comes after this point. */
	persisted(messageIds: readonly string[]): void;
	follow(afterMessageId: string | null, listener: LiveTurnListener): LiveTurnFollow;
	end(): void;
}

export function createLiveTurn(): LiveTurn {
	const events: StreamEvent[] = [];
	/** Row id → index of the first event after the save that wrote it. */
	const cuts = new Map<string, number>();
	/** The latest cut: a delta may not merge back across it. */
	let floor = 0;
	let ended = false;
	const listeners = new Set<LiveTurnListener>();

	return {
		push(event) {
			if (ended) return;
			const last = events.length > floor ? events[events.length - 1] : null;
			const merged = last && mergeDelta(last, event);
			if (merged) events[events.length - 1] = merged;
			else events.push(event);
			for (const l of listeners) l.onEvent(event);
		},
		persisted(messageIds) {
			floor = events.length;
			for (const id of messageIds) cuts.set(id, floor);
		},
		follow(afterMessageId, listener) {
			const from = (afterMessageId !== null && cuts.get(afterMessageId)) || 0;
			const backlog = events.slice(from);
			if (ended) return { backlog, ended: true, unsubscribe: () => {} };
			listeners.add(listener);
			return { backlog, ended: false, unsubscribe: () => listeners.delete(listener) };
		},
		end() {
			if (ended) return;
			ended = true;
			const all = [...listeners];
			listeners.clear();
			for (const l of all) l.onEnd();
		},
	};
}
