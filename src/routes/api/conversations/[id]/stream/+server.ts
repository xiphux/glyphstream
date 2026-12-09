/**
 * GET /api/conversations/:id/stream?after=<messageId>
 *
 * Follow the conversation's running chat turn from a page that isn't the one
 * reading its stream: what the turn has written since `after` (the last row
 * the page holds — see `LiveTurn` for how that skips saved tool-turn steps),
 * then everything it writes until it ends, as the same SSE events the send
 * itself streams.
 *
 * 204 when there's nothing to follow: no turn running, one whose relay hasn't
 * started yet, or one that keeps no record (a media generation, a fan-out).
 * The caller tries again later.
 */

import { requireFound, requireUser } from '#lib/server/auth/guard.js';
import { getConversationMeta } from '#lib/server/db/queries/conversations.js';
import { DEFAULT_BRANCH, getInFlightEntries } from '#lib/server/streaming/in-flight.js';
import { sseResponse, sseWriter } from '#lib/server/streaming/sse-transport.js';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = ({ locals, params, url }) => {
	requireUser(locals);
	requireFound(getConversationMeta(params.id, locals.user.id), 'Conversation not found');

	const live = getInFlightEntries(params.id).find((e) => e.branchKey === DEFAULT_BRANCH)?.live;
	if (!live) return new Response(null, { status: 204 });

	const after = url.searchParams.get('after');
	let unsubscribe = () => {};
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			const sse = sseWriter(controller);
			const follow = live.follow(after, { onEvent: sse.write, onEnd: sse.close });
			unsubscribe = follow.unsubscribe;
			for (const event of follow.backlog) sse.write(event);
			if (follow.ended) sse.close();
		},
		cancel() {
			unsubscribe();
		},
	});
	return sseResponse(stream);
};
