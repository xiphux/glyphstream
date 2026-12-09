/**
 * Single-turn chat orchestration — the client-side state machine for the
 * ordinary (non-fan-out) turn lifecycle: send / edit / retry streaming, the
 * untrusted-tool approval-resume, and server-truth recovery of a generation
 * whose local fetch died (iOS suspend / network drop). The four flows mutate the
 * same shared render state, so they live behind one object with injected deps,
 * unit-testable in isolation, rather than inline in the page coordinated by
 * ad-hoc `convId === turnConvId` / `activeAbort === abort` conventions.
 * Mirrors fanout-controller.svelte.ts (a `$state` class the page hosts); the
 * two share the interruption flags (this controller owns them, the fan-out
 * reads them through `interrupted`).
 *
 * Owns: the in-flight bubble state (segments + open/progress/status/queued/
 * mcp-unavailable), the per-turn `busy`/`activeAbort`, the just-streamed message
 * id, the approval-resume latch, and the suspend/offline flags. Reaches shared
 * page state (the message list, the per-turn model, the title, the canvas pane,
 * the scroll bindings, the server in-flight marker, the fan-out's comparing
 * state) through the injected `ChatTurnDeps` rather than importing the page.
 * `#runChatStream` is the private SSE binding both the send and the resume path
 * drive.
 */

import { tick } from 'svelte';
import { invalidate, refreshAll } from '$app/navigation';
import { isAbortError } from './abort';
import type { ApprovalDecision } from './approval-workflow';
import { runApprovalResume } from './approval-workflow';
import {
	appendReasoning,
	appendText,
	inFlightToBlocks,
	isReactionTool,
	markToolCallPendingApproval,
	pushToolCall,
	updateToolCallArgs,
	updateToolCallResult,
	type InFlightSegment,
} from './chat-render';
import { buildSendRequestBody, type SendOptions } from './chat-send-body';
import { consumeChatStream, type ConsumeChatStreamCallbacks } from './consume-chat-stream';
import { randomUUID } from './uuid';
import { errorMessageFromResponse } from './fetch-error';
import { clearTitlePending, markTitlePending } from './title-pending.svelte';
import type {
	CanvasVersion,
	ChatMessage,
	McpUnavailableServer,
	MessagePart,
	ModelKind,
} from './types/api';

/**
 * Does the branch's last row look like a turn that has finished?
 *
 * "Last row is the assistant" is the obvious reading and the wrong one during a
 * tool loop. The relay persists each iteration's assistant row with
 * `advanceActiveLeaf`, so the leaf becomes that row the moment the tool-call
 * iteration stops streaming — and only moves on once the tools have run and
 * their `role:'tool'` rows land. For the whole tool round-trip (an MCP call, a
 * search, a Python run — seconds to tens of seconds, per iteration) the leaf is
 * therefore an assistant row while the generation is very much alive. An
 * assistant row carrying a `tool_call` is a turn mid-flight, not a settled one.
 *
 * Only `recoveredInFlight` needs this: it reads the page's already-loaded
 * message list, so the check is free there. The recovery poll deliberately does
 * NOT re-derive it — asking the server for the branch every 4s just to inspect
 * its last row is what made that poll expensive; it gates on the in-flight
 * registry instead, which `onGenerationSettled` clears promptly.
 */
function turnLooksSettled(messages: ChatMessage[]): boolean {
	// The LITERAL last row, deliberately — not the reply a trailing reaction tool
	// row hangs off. This predicate asks "is the server still working?", and that
	// tool row is evidence about exactly that: the relay only short-circuits when
	// the reaction came WITH text, so a textless reaction leaves the tool row as
	// the tip while a second upstream call is genuinely in flight. Looking past it
	// discards the evidence being asked for, and reports a running turn as done —
	// which drops the recovery bubble, re-enables the composer, and leaves the
	// reply that eventually lands unreachable in that tab.
	//
	// `resolveReplyLeaf` / `lastReplyMessage` answer the DIFFERENT question "has
	// the branch moved on past this reply?", where skipping bookkeeping is right.
	// Don't reuse them here; the conditions only coincide by accident, and the
	// relay owns the one this would have to track.
	const last = messages[messages.length - 1];
	if (last?.role !== 'assistant') return false;
	// A reaction is still excluded at the PARTS level. When the turn short-circuits
	// the client takes the cheap path and appends the assistant row without ever
	// fetching its tool row, so a trailing assistant whose only call is a reaction
	// is a finished turn, not a pending one.
	return !last.parts?.some((p) => p.type === 'tool_call' && !isReactionTool(p.toolName));
}

/** How long `#follow` waits before trying again, doubling per attempt that
 *  gets no stream, up to the max; ms. */
const FOLLOW_RETRY_MIN_MS = 2000;
const FOLLOW_RETRY_MAX_MS = 30_000;

/** Resolves `ms` from now, once the page is visible; at once on abort. */
async function whenVisibleAgain(signal: AbortSignal, ms: number): Promise<void> {
	do {
		await new Promise<void>((resolve) => {
			const done = () => {
				clearTimeout(timer);
				signal.removeEventListener('abort', done);
				resolve();
			};
			const timer = setTimeout(done, ms);
			signal.addEventListener('abort', done);
		});
	} while (!signal.aborted && globalThis.document?.visibilityState === 'hidden');
}

/** Everything the controller needs from the host page. Getters for reactive
 *  reads; setters/callbacks for the shared state it must mutate. */
export interface ChatTurnDeps {
	/** Current conversation id — snapshotted per turn for the abandon-on-switch
	 *  guards and read fresh for fetch URLs. */
	convId(): string;
	/** The rendered message list (read to trim/append optimistically). */
	getMessages(): ChatMessage[];
	/** Replace the rendered message list. */
	setMessages(next: ChatMessage[]): void;
	/** The per-turn model + kind, for the wire body + the optimistic bubble. */
	modelId(): string;
	modelKind(): ModelKind | null;
	/** The composer's error banner. */
	setError(message: string | null): void;
	/** The approval-resume's error. The chat page currently routes this to the
	 *  same composer banner as `setError` — a resume covers the whole batch of
	 *  decisions, so there's no single tool block to pin it to. Kept as its own
	 *  hook so a future inline surface can render it without touching the
	 *  controller; don't collapse it into `setError` on the assumption they're
	 *  duplicates. */
	setApprovalError(message: string | null): void;
	/** Drop the user's per-tool approval selections after a resume commits. */
	clearApprovalDecisions(): void;
	/** Task-model auto-title arrived ahead of `done` — update the header now. */
	setTitle(title: string): void;
	/** A create_canvas / update_canvas edit landed mid-stream. */
	applyCanvas(canvas: CanvasVersion): void;
	/** Whether the viewport is near the bottom (gates streaming auto-scroll). */
	isNearBottom(): boolean;
	scrollToBottom(): void;
	/** Server's in-flight registry start time for this conversation (unix ms),
	 *  or null — mirrored from the load function, drives `recoveredInFlight`. */
	serverInFlightSince(): number | null;
	/** When that server-side turn acquired its endpoint slot (unix ms), or null
	 *  while it's still queued behind the gate. Mirrored from the load function
	 *  and refreshed by the recovery poll through `setServerGeneratingSince`. */
	serverGeneratingSince(): number | null;
	setServerGeneratingSince(since: number | null): void;
	/** True while a fan-out comparison owns the in-flight display (its columns),
	 *  so the single recovered bubble stays suppressed. */
	fanoutComparing(): boolean;
}

export class ChatTurnController {
	#deps: ChatTurnDeps;

	/** In-flight assistant render state. While streaming we show a transient
	 *  "assistant" bubble that isn't yet a row in the messages array; on `done`
	 *  we splice the canonical persisted ChatMessage into messages. Content is a
	 *  single ordered list of segments — reasoning, text, and tool_call
	 *  interleaved in arrival order. */
	// Deep `$state`, NOT `$state.raw`. The stream hooks below only ever reassign
	// (appendText, pushToolCall, ... all return a new array), which makes this
	// look like a `.raw` candidate — but the chat page's rAF markdown pump
	// deliberately mutates `s.html` / `s.htmlFromText` IN PLACE and relies on the
	// element proxies to publish that write (see the comment on the rAF effect in
	// chat/[id]/+page.svelte). Under `.raw` those writes signal nothing, so
	// `inFlightBlocks` only recomputes on the next SSE event and the streaming
	// bubble renders a chunk behind — with the newest text invisible, since
	// `inFlightToBlocks` stops falling back to plain text once `seg.html` is set.
	// Covered by tests/component/InFlightSegmentsReactivity.test.ts.
	inFlightSegments = $state<InFlightSegment[]>([]);
	inFlightOpen = $state(false);
	/** The stream has ended, though the bubble may stay up a moment longer (a
	 *  tool turn waits on `refreshAll` for its rows). Nothing is still being
	 *  written, so a texting reply stops showing its last text as typing. */
	inFlightDone = $state(false);
	inFlightProgress = $state<number | null>(null);
	inFlightStatus = $state<string | null>(null);
	/** Set when the server emits a `queued` event (the endpoint's max_concurrent
	 *  was full); drives the "Queued…" placeholder in the in-flight bubble. */
	inFlightQueued = $state<{ ahead: number; paused?: boolean } | null>(null);
	/**
	 * When this turn ACQUIRED its endpoint slot — set from `start`, which both
	 * relays emit strictly after `acquireEndpointSlot` resolves, and as a
	 * backstop from the first content frame (see the `??=` in `onText` below).
	 * Null while the turn is still waiting on the gate (or doing pre-slot work).
	 *
	 * The positive signal for "this is on the GPU", and not the same question as
	 * `!inFlightQueued`: the absence of a queue notice also covers the phases
	 * that run BEFORE the gate — prompt enhancement and a handover eviction —
	 * both of which arrive as `progress` events that clear `inFlightQueued`
	 * without a slot having been granted. The sidebar's generating-vs-queued mark
	 * reads this; the fan-out grid has the same field per column (`startedAt`)
	 * for the same reason.
	 */
	inFlightStartedAt = $state<number | null>(null);
	/** Set when the server emits an `mcp_unavailable` event (a conversation-
	 *  enabled per-user MCP server is down and its tools were skipped). */
	// `.raw` — only ever assigned whole (cleared, or set from a stream event).
	inFlightMcpUnavailable = $state.raw<McpUnavailableServer[]>([]);
	/** The reaction this turn landed, before the persisted row carrying it is in
	 *  `messages`. Read by the page as a fallback behind the derived
	 *  `reactionsByMessageId`, so the badge appears while the reply is still
	 *  streaming instead of at `done`. Cleared with the rest of the in-flight
	 *  state — by then the assistant row is spliced in and the derived map has
	 *  it, so there's no gap. */
	// `.raw` — only ever assigned whole (cleared, or set from a stream event).
	liveReaction = $state.raw<{ messageId: string; emoji: string } | null>(null);

	/** The per-turn busy flag: a local generation this client is driving. */
	busy = $state(false);
	/** AbortController for the in-flight fetch. Stop / a newer turn / a
	 *  conversation switch call .abort() on it. */
	activeAbort = $state<AbortController | null>(null);
	/** The assistant message id that just finished streaming / generating — its
	 *  content was already on screen as the in-flight bubble, so the persisted
	 *  row suppresses its arrival fade when it mounts. */
	streamedMessageId = $state<string | null>(null);
	/** An approval-resume request is streaming (the composer disables + Send
	 *  flips to Stop while the resumed iteration runs). */
	approvalSubmitting = $state(false);

	/** Monotonic latch owner for `approvalSubmitting`. A resume's `finally`
	 *  clears the flag only if it still owns this token — so a stale resume from
	 *  a conversation we've since left can't clear the flag out from under a NEW
	 *  resume that has since started on the destination thread. Same ownership
	 *  convention as `activeAbort === abort`. */
	#approvalSubmitToken = 0;

	/** Tracks whether the page got backgrounded / went offline while a fetch was
	 *  in flight. iOS suspends PWAs after a few seconds backgrounded, and a
	 *  wifi↔cellular handoff drops in-flight TCP — both kill the request and
	 *  surface as a generic "Load failed" TypeError, indistinguishable from a real
	 *  failure. The page's visibility/online listeners flip these so the catch
	 *  blocks treat the interruption like an abort (silent invalidate, no
	 *  misleading toast). Reset at the top of each send. */
	#wasHiddenDuringFetch = false;
	#wasOfflineDuringFetch = false;

	inFlightBlocks = $derived(inFlightToBlocks(this.inFlightSegments));

	constructor(deps: ChatTurnDeps) {
		this.#deps = deps;
	}

	/** True when either interruption flag is set (a suspend or a connectivity
	 *  drop happened during this turn). Read by the fan-out controller too. */
	get interrupted(): boolean {
		return this.#wasHiddenDuringFetch || this.#wasOfflineDuringFetch;
	}
	/** Read by the page's visibility handler to decide whether to re-sync on
	 *  return to foreground. */
	get wasHiddenDuringFetch(): boolean {
		return this.#wasHiddenDuringFetch;
	}
	/** Read by the page's online handler to decide whether to re-sync. */
	get wasOfflineDuringFetch(): boolean {
		return this.#wasOfflineDuringFetch;
	}
	/** The page went hidden mid-turn (visibilitychange). */
	markHidden(): void {
		this.#wasHiddenDuringFetch = true;
	}
	/** The page went offline mid-turn (the `offline` event). */
	markOffline(): void {
		this.#wasOfflineDuringFetch = true;
	}
	/** Clear both interruption flags (turn start + recovery handoff). */
	clearInterruptedFlags(): void {
		this.#wasHiddenDuringFetch = false;
		this.#wasOfflineDuringFetch = false;
	}

	/**
	 * Server-reported truth: a generation is running for this conversation but
	 * this client isn't driving it — its fetch died (iOS suspended the PWA, the
	 * network dropped). The leaf check is belt-and-braces: `onGenerationSettled`
	 * frees the registry entry as soon as the assistant row is persisted, ahead
	 * of the post-`done` title race, so `serverInFlightSince` shouldn't normally
	 * outlive the turn on any relay path — but a path that skips that hook, or a
	 * load snapshot read a moment before it fired, still shouldn't draw a bubble
	 * over a finished turn. A live/parked fan-out owns the in-flight display via
	 * its columns, so don't also surface the single recovered bubble while it's
	 * comparing.
	 */
	get recoveredInFlight(): boolean {
		return (
			this.#deps.serverInFlightSince() !== null &&
			!this.inFlightOpen &&
			!this.#deps.fanoutComparing() &&
			!turnLooksSettled(this.#deps.getMessages())
		);
	}

	/**
	 * A recovered turn that hasn't been granted its endpoint slot yet — the
	 * server-truth counterpart of a live turn's `inFlightQueued`. Without it a
	 * recovered bubble can't tell waiting from working: it read "Generating" and
	 * counted up from registration for the whole time it sat behind the gate.
	 */
	get recoveredQueued(): boolean {
		return this.recoveredInFlight && this.#deps.serverGeneratingSince() === null;
	}

	#resetInFlightSegments(): void {
		this.inFlightSegments = [];
		this.inFlightQueued = null;
		// Cleared with the rest of the turn's in-flight state: a stale start time
		// would report the NEXT turn as already on the GPU while it queues.
		this.inFlightStartedAt = null;
		this.inFlightMcpUnavailable = [];
		this.liveReaction = null;
		this.inFlightDone = false;
	}

	/**
	 * Build a placeholder user message rendered optimistically so the bubble
	 * appears the moment the user hits Send, before the upstream call (seconds
	 * for chat, minutes for image/video) comes back. The canonical persisted
	 * message replaces it on the SSE 'start' event. The temp id is prefixed
	 * `optimistic-` so id-comparing code can recognize it.
	 */
	#buildOptimisticUserMessage(text: string, attachedMediaIds: string[]): ChatMessage {
		const parts: MessagePart[] = [];
		if (text) parts.push({ type: 'text', text });
		for (const mediaId of attachedMediaIds) {
			parts.push({ type: 'image', mediaId });
		}
		return {
			id: `optimistic-${randomUUID()}`,
			role: 'user',
			parts,
			contentHtml: null,
			reasoningText: null,
			finishReason: null,
			modelUsed: null,
			tokensIn: null,
			tokensOut: null,
			genMs: null,
			createdAt: Date.now(),
		};
	}

	/**
	 * The stream handlers that build the in-flight bubble, shared by the turn
	 * this page is sending and one it follows (`#follow`).
	 */
	#contentHandlers(): ConsumeChatStreamCallbacks {
		return {
			onQueued: (ahead, paused) => {
				this.inFlightQueued = { ahead, paused };
				// Past the (pre-slot) enhancement phase — drop its transient status.
				this.inFlightStatus = null;
			},
			onMcpUnavailable: (servers) => {
				this.inFlightMcpUnavailable = servers;
			},
			// NOTE: none of the per-chunk hooks scroll. The chat page has an $effect
			// on `inFlightSegments` that scrolls after `tick()`, which is both the
			// correct moment and the only one that works: scrolling synchronously
			// here read `scrollHeight` BEFORE the new token rendered, so it targeted
			// the previous bottom and the post-tick effect had to correct it anyway.
			// Two forced layouts per streamed token, one of them measuring stale
			// geometry.
			//
			// Content implies a slot: nothing upstream produces output before the
			// gate grants one. `??=` so a real `start` keeps its own timestamp —
			// this only backstops a stream that somehow reaches content without
			// one. The sidebar's mark reads `inFlightStartedAt`, so a missed `start`
			// would leave a live generation wearing the QUEUED ring for its whole run.
			onText: (chunk) => {
				this.inFlightQueued = null;
				this.inFlightStartedAt ??= Date.now();
				this.inFlightSegments = appendText(this.inFlightSegments, chunk);
			},
			onReasoning: (chunk) => {
				this.inFlightQueued = null;
				this.inFlightStartedAt ??= Date.now();
				this.inFlightSegments = appendReasoning(this.inFlightSegments, chunk);
			},
			onToolCallStart: (toolCallId, toolName) => {
				this.inFlightQueued = null;
				this.inFlightStartedAt ??= Date.now();
				this.inFlightSegments = pushToolCall(this.inFlightSegments, toolCallId, toolName);
			},
			onToolCallArgsDelta: (toolCallId, argumentsDelta) => {
				this.inFlightSegments = updateToolCallArgs(
					this.inFlightSegments,
					toolCallId,
					argumentsDelta,
				);
			},
			onToolCallResult: (toolCallId, result, isError) => {
				this.inFlightSegments = updateToolCallResult(
					this.inFlightSegments,
					toolCallId,
					result,
					isError,
				);
			},
			onReaction: (messageId, emoji) => {
				// Content, so it implies a slot — same `??=` backstop as `onText` and
				// `onToolCallStart` above. A reaction can't be the first frame in
				// practice (it comes out of the tool loop, well past `start`), but the
				// rule the sidebar's mark rests on is "output means the gate opened",
				// and leaving one output frame out of it is how that rule stops being
				// true.
				this.inFlightStartedAt ??= Date.now();
				this.liveReaction = { messageId, emoji };
			},
			onCanvasVersion: (c) => {
				this.#deps.applyCanvas(c);
			},
			onToolPendingApproval: (toolCallId, toolName, args) => {
				// Untrusted MCP tool — the relay halted before executing. Flip the
				// in-flight segment to pending_approval so the Allow/Always/Reject
				// buttons appear right where the tool call rendered, without waiting
				// for the post-stream invalidate.
				this.inFlightSegments = markToolCallPendingApproval(
					this.inFlightSegments,
					toolCallId,
					toolName,
					args,
				);
				if (this.#deps.isNearBottom()) this.#deps.scrollToBottom();
			},
			onProgress: (percent, status) => {
				this.inFlightQueued = null;
				this.inFlightProgress = percent;
				this.inFlightStatus = status;
			},
			onTitle: (newTitle) => {
				// The sidebar picks the title up from the post-stream refresh.
				this.#deps.setTitle(newTitle);
			},
		};
	}

	/**
	 * Drive the SSE consumer (extracted to consume-chat-stream so its event-loop
	 * semantics are unit-tested) with the chat-page UI bindings. Used by the send
	 * / edit / retry path (`send`) AND the approval-resume path
	 * (`#runApprovalStream`) — both want identical handling, including
	 * `tool_pending_approval` flipping the in-flight tool segment to render the
	 * inline Allow/Always/Reject buttons live.
	 *
	 * Returns whether the stream included tool calls so the caller can decide
	 * between keeping the in-flight bubble visible until invalidate lands the
	 * canonical intermediate rows, or clearing it immediately.
	 */
	#runChatStream(
		body: ReadableStream<Uint8Array>,
		ctx: {
			turnConvId: string;
			optimisticId: string | null;
			/** Fired when `start` arrives: the server has accepted the turn. */
			onStart?: () => void;
			/** Fired when `done` arrives so the caller can flip its busy flag
			 *  mid-stream (background title delivery keeps the SSE open past done). */
			onDone?: () => void;
		},
	): Promise<{ sawToolCalls: boolean }> {
		return consumeChatStream(body, {
			// Abandoned mid-stream by a conversation switch — stop touching shared
			// render state; it belongs to a different conversation now.
			shouldContinue: () => this.#deps.convId() === ctx.turnConvId,
			...this.#contentHandlers(),
			onStart: async (userMessage) => {
				ctx.onStart?.();
				this.inFlightQueued = null;
				this.inFlightStatus = null;
				// The gate granted this turn a slot — both relays emit `start` only
				// after `acquireEndpointSlot` resolves.
				this.inFlightStartedAt = Date.now();
				// Send / edit: replace the optimistic placeholder with the canonical
				// persisted user message. Retry + resume: no optimistic id (their
				// start event carries the prior user message we already render), so
				// this branch is a no-op. The user row is persisted before `start`,
				// which waits on the endpoint gate, so a page reload while queued may
				// already have swapped the placeholder for it: appending it again
				// would duplicate a keyed row and wedge the message list.
				if (ctx.optimisticId) {
					const cur = this.#deps.getMessages();
					if (cur.some((m) => m.id === ctx.optimisticId)) {
						this.#deps.setMessages(cur.map((m) => (m.id === ctx.optimisticId ? userMessage : m)));
					} else if (!cur.some((m) => m.id === userMessage.id)) {
						this.#deps.setMessages([...cur, userMessage]);
					}
					await tick();
					this.#deps.scrollToBottom();
				}
			},
			onDone: ({ assistantMessage, sawToolCalls }) => {
				// Single-iteration turn: optimistically append the final assistant
				// message and clear in-flight — snappy because `done`'s message is the
				// only new server-side row.
				//
				// Multi-iteration turn (sawToolCalls): `done` carries only the FINAL
				// iteration's row; the intermediate assistant + role:'tool' rows live
				// in the DB and come back via refreshAll once the stream closes.
				// Keep the in-flight bubble visible until then so the user doesn't
				// stare at a blank gap.
				this.streamedMessageId = assistantMessage.id;
				this.inFlightDone = true;
				if (!sawToolCalls) {
					this.#deps.setMessages([...this.#deps.getMessages(), assistantMessage]);
					this.inFlightOpen = false;
					this.#resetInFlightSegments();
				}
				this.inFlightProgress = null;
				this.inFlightStatus = null;
				ctx.onDone?.();
			},
			onError: (message) => {
				this.#deps.setError(message);
				this.inFlightOpen = false;
				this.inFlightProgress = null;
				this.inFlightStatus = null;
				this.#resetInFlightSegments();
			},
		});
	}

	/**
	 * Shared catch-side reconciliation for the send path.
	 *
	 * AbortError from clicking Stop is expected — don't surface it. The
	 * interruption flags are the "client connection died, server still has the
	 * generation" cases (iOS suspend / network handoff): the fetch error is a
	 * connectivity artifact, not a server failure, so re-sync against the
	 * conversation instead of a misleading toast. All of this is render state for
	 * `turnConvId`'s thread — skip it if the user has since navigated away.
	 *
	 * `untrimmed` is the thread as it was before a retry / edit trimmed it, when
	 * the turn failed before `start`; the trimmed rows go back rather than
	 * staying gone until a reload. `refused` says the server answered with an
	 * HTTP error, so nothing changed server-side. Any other failure (a dropped
	 * connection while the turn was queued) may come after the server saved
	 * the new message, so the thread is also re-read. If the server can't be
	 * reached, that re-read fails like any other and lands on the error page,
	 * which reconnects by itself.
	 */
	#handleSendError(
		e: unknown,
		turnConvId: string,
		untrimmed: ChatMessage[] | null,
		refused: boolean,
	): void {
		if (this.#deps.convId() !== turnConvId) return;
		if (isAbortError(e) || this.interrupted) {
			void refreshAll();
		} else {
			if (untrimmed) {
				this.#deps.setMessages(untrimmed);
				if (!refused) void refreshAll();
			}
			this.#deps.setError(e instanceof Error ? e.message : String(e));
		}
		this.inFlightOpen = false;
	}

	/**
	 * Send / edit / retry — stream one assistant turn over SSE (chat tokens,
	 * image/video progress, the per-endpoint queue + start/done). Renders an
	 * optimistic user bubble for send/edit; for retry trims the retried subtree
	 * so the in-flight bubble takes its slot. The higher-level orchestration
	 * (skill stripping, fan-out vs single-send decision, auto-compaction,
	 * composer clearing) stays on the page — this drives the wire + the bubble.
	 */
	async send(
		text: string,
		attachedMediaIds: string[] = [],
		options: SendOptions = {},
	): Promise<void> {
		// The conversation this turn belongs to. The chat-page component is reused
		// across conversation navigations, so by the time an await below resolves
		// the user may be looking at a different conversation — every post-await
		// mutation of shared render state is guarded against `convId` moving on.
		const turnConvId = this.#deps.convId();
		// First exchange ⇒ the server runs the auto-title task once the response
		// lands; drives the sidebar's title spinner.
		const isFirstExchange = this.#deps.getMessages().length === 0;
		this.busy = true;
		this.#deps.setError(null);
		this.clearInterruptedFlags();
		this.#resetInFlightSegments();
		this.inFlightProgress = null;
		this.inFlightStatus = null;

		// For send / edit: render an optimistic user bubble. For retry: the user
		// message already exists, so skip — but DO trim the retry target (and any
		// descendants on the active branch) out of the visible list so the
		// in-flight bubble visually takes the retried message's slot. Otherwise
		// the user briefly sees the old response above the streaming new one until
		// refreshAll runs after 'done'.
		const isRetry = !!options.retryFromMessageId;
		let optimisticId: string | null = null;
		let sawToolCalls: boolean;
		const untrimmed = isRetry || options.editedMessageId ? this.#deps.getMessages() : null;
		let started = false;
		/** The server answered with an HTTP error status. */
		let refused = false;
		if (isRetry) {
			// Trim the retry target AND everything in its multi-iteration tool chain
			// — walk back from the target through preceding assistant/tool rows until
			// the user message that started the turn. Server-side retry re-anchors at
			// that user message (same logic, see the messages +server.ts).
			const msgs = this.#deps.getMessages();
			const retryIdx = msgs.findIndex((m) => m.id === options.retryFromMessageId);
			if (retryIdx >= 0) {
				let cutIdx = retryIdx;
				while (cutIdx > 0 && msgs[cutIdx - 1].role !== 'user') {
					cutIdx--;
				}
				this.#deps.setMessages(msgs.slice(0, cutIdx));
			}
		} else {
			// Edit case: trim everything from the edited message onward so the new
			// optimistic bubble visually replaces it. Without this the old branch's
			// tail would still render above the in-flight bubble, making it look like
			// a new message at the end instead of a sibling replacing the edited one.
			if (options.editedMessageId) {
				const msgs = this.#deps.getMessages();
				const editIdx = msgs.findIndex((m) => m.id === options.editedMessageId);
				if (editIdx >= 0) this.#deps.setMessages(msgs.slice(0, editIdx));
			}
			const opt = this.#buildOptimisticUserMessage(text, attachedMediaIds);
			this.#deps.setMessages([...this.#deps.getMessages(), opt]);
			optimisticId = opt.id;
		}
		// Flip the in-flight bubble on BEFORE the tick+scroll so the
		// "Thinking…/Generating…" row is in the DOM when we measure — otherwise
		// scrollToBottom lands with the optimistic user message at the viewport
		// bottom and the in-flight bubble renders one row below it, off-screen.
		this.inFlightDone = false;
		this.inFlightOpen = true;
		if (!isRetry) {
			await tick();
			this.#deps.scrollToBottom();
		}

		// First message of a conversation ⇒ the server auto-titles it once the
		// response lands. Flag the sidebar spinner now, at submit time, so the
		// title slot reads as "a title is coming". `clearTitlePending` in the
		// `finally` removes it once the title task has run.
		if (isFirstExchange) markTitlePending(turnConvId);

		const abort = new AbortController();
		this.activeAbort = abort;
		const requestBody = buildSendRequestBody({
			text,
			attachedMediaIds,
			modelId: this.#deps.modelId(),
			modelKind: this.#deps.modelKind(),
			options,
		});
		try {
			const res = await fetch(`/api/conversations/${turnConvId}/messages?stream=1`, {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					Accept: 'text/event-stream',
				},
				body: JSON.stringify(requestBody),
				signal: abort.signal,
			});
			if (!res.ok) {
				refused = true;
				throw new Error(await errorMessageFromResponse(res));
			}
			if (!res.body) throw new Error('Server returned no body');

			const consumed = await this.#runChatStream(res.body, {
				turnConvId,
				optimisticId,
				onStart: () => {
					started = true;
				},
				onDone: () => {
					// Release the composer now — `done` means the response is complete.
					// The relay keeps the SSE stream open past this point so the
					// background auto-title task can still deliver a `title` event
					// (first exchange only); the for-await loop keeps reading for it.
					// But the user must not be blocked from sending a follow-up while a
					// cosmetic title generates, so `busy` releases here rather than in
					// `finally` (which only runs once the stream actually closes).
					this.busy = false;
				},
			});
			sawToolCalls = consumed.sawToolCalls;
			if (this.#deps.convId() === turnConvId) {
				// A plain append is the only shape the optimistic path fully
				// reconciles. Edit / retry / an explicit parent override all branch
				// the tree — the new row becomes a *sibling*, so the message it
				// branched from gains navigation arrows and a sibling count that
				// only the server knows. Those still need the full reload.
				const branched = !!(
					options.editedMessageId ||
					options.retryFromMessageId ||
					options.parentMessageId
				);
				if (sawToolCalls || branched) {
					// Await the reload so the in-flight bubble (still visible for
					// multi-iteration tool turns — see the `done` handler) only clears
					// once the canonical message rows are in `messages`.
					await refreshAll();
				} else {
					// Plain single-iteration append: both new rows are already canonical
					// in `messages` — `onStart` swapped the optimistic user bubble for
					// the persisted row, `onDone` appended the assistant row — so
					// re-reading the conversation would re-download its loaded window,
					// `content_html` and all, to learn nothing. Refresh just the sidebar,
					// which still needs the generated title and the updated_at re-sort.
					await invalidate('app:conversations');
				}
				// A newer turn may have started during the reload; its bubble is not
				// ours to close.
				if (sawToolCalls && this.activeAbort === abort) {
					this.inFlightOpen = false;
					this.#resetInFlightSegments();
					this.inFlightProgress = null;
					this.inFlightStatus = null;
				}
			}
		} catch (e) {
			this.#handleSendError(e, turnConvId, started ? null : untrimmed, refused);
		} finally {
			// The stream has closed — the title task (if any) has delivered or timed
			// out. Drop the sidebar spinner. Gated on isFirstExchange so a fast
			// follow-up turn can't clear a spinner it didn't set.
			if (isFirstExchange) clearTitlePending(turnConvId);
			// Only the turn that still owns the controller clears it — a conversation
			// switch (or a newer turn) may have replaced it. The in-flight transients
			// live here (not in the 'done' / 'error' cases) so a stream that closes
			// without either event — or a success/catch path that early-returned on a
			// convId mismatch — still leaves the bubble closed.
			if (this.activeAbort === abort) {
				this.inFlightOpen = false;
				this.#resetInFlightSegments();
				this.inFlightProgress = null;
				this.inFlightStatus = null;
				this.busy = false;
				this.activeAbort = null;
				// The turn is over and its catch has already read these. Left set,
				// every later return to the tab (or back online) re-ran the full
				// branch reload the flags exist to trigger once.
				this.clearInterruptedFlags();
			}
		}
	}

	/**
	 * Submit the user's per-tool approval decisions to the resume endpoint and
	 * stream the resumed iteration into the in-flight bubble. The page owns the
	 * decision map + the auto-submit effect; this owns the latch + the resume
	 * stream. `decisions` is the snapshot the page built from the merged
	 * live+persisted pending-id set.
	 */
	async submitApproval(decisions: ApprovalDecision[]): Promise<void> {
		if (this.approvalSubmitting) return;
		const token = ++this.#approvalSubmitToken;
		this.approvalSubmitting = true;
		this.#deps.setApprovalError(null);
		try {
			const refreshed = await this.#runApprovalStream(this.#deps.convId(), decisions);
			this.#deps.clearApprovalDecisions();
			// The resume already reloaded the page when it was still on screen; a
			// second reload re-sent the whole message window for nothing. Only a
			// resume that settled after a switch to another conversation skipped it,
			// and the sidebar still wants that turn's new state.
			if (!refreshed) await refreshAll();
		} catch (e) {
			// AbortError from clicking Stop mid-resume is expected and shouldn't
			// surface as a red banner — same convention as the initial-send path.
			// The server-side recorder will have committed whatever partial text it
			// had; refreshAll on the way out picks that up.
			if (!isAbortError(e)) {
				this.#deps.setApprovalError(e instanceof Error ? e.message : String(e));
			}
			// Either way the decisions go. The page auto-submits as soon as every
			// pending call has one and no submit is running; if this resume left
			// the calls pending, keeping them re-posted the same approval (and
			// another refreshAll) the moment the latch released — forever on a
			// failure, and straight past the user's Stop on an abort.
			this.#deps.clearApprovalDecisions();
			await refreshAll();
		} finally {
			// Only clear if we still own the latch — a thread switch (teardown) or a
			// newer resume may have taken it while we were parked on refreshAll().
			if (this.#approvalSubmitToken === token) this.approvalSubmitting = false;
		}
	}

	/** Resolves true when it reloaded the page itself (the turn's conversation
	 *  was still the one on screen). */
	async #runApprovalStream(convId: string, decisions: ApprovalDecision[]): Promise<boolean> {
		const turnConvId = convId;
		// Open the in-flight bubble so the user sees text + tool calls streaming in
		// live instead of staring at "Resuming…" for the duration of the response.
		this.#resetInFlightSegments();
		this.inFlightProgress = null;
		this.inFlightStatus = null;
		this.inFlightDone = false;
		this.inFlightOpen = true;
		// Reuse the same Stop wiring the send path uses — the in-flight registry on
		// the server keys by conversation id, so stop()'s POST to /cancel reaches
		// the resumed upstream call, and aborting `activeAbort` here tears down our
		// local fetch. Without this the user has no way to halt a runaway resumed
		// generation (small models in a thinking loop, etc.).
		const abort = new AbortController();
		this.activeAbort = abort;
		try {
			const { sawToolCalls } = await runApprovalResume(convId, decisions, abort.signal, (body) =>
				this.#runChatStream(body, {
					turnConvId,
					optimisticId: null,
					// onDone omitted — approvalSubmitting clears in the caller's finally
					// so the inline buttons stay disabled until the invalidate completes
					// and the persisted rows surface.
				}),
			);
			if (this.#deps.convId() === turnConvId) {
				await refreshAll();
				if (sawToolCalls) {
					this.inFlightOpen = false;
					this.#resetInFlightSegments();
					this.inFlightProgress = null;
					this.inFlightStatus = null;
				}
				return true;
			}
			return false;
		} finally {
			if (this.activeAbort === abort) this.activeAbort = null;
		}
	}

	/**
	 * Stop a streaming single-turn / resumed generation: tell the server to tear
	 * down upstream first (so the bridge stops generating instead of running to
	 * completion), then abort the local fetch. A recovered bubble has no local
	 * fetch to abort, but the server generation is still registered — /cancel
	 * reaches it by conversation id all the same, and a re-sync lands the
	 * cancelled state. Fan-out streaming has its own per-branch stop, handled by
	 * the page's dispatcher before it reaches here.
	 */
	async stop(): Promise<void> {
		const abort = this.activeAbort;
		if (!abort && !this.recoveredInFlight) return;
		try {
			await fetch(`/api/conversations/${this.#deps.convId()}/cancel`, { method: 'POST' });
		} catch {
			// Best-effort — even if the cancel POST fails, aborting locally still
			// gives the user the "stopped" UX.
		}
		if (abort) {
			abort.abort();
		} else {
			// Recovered case: nothing local to abort. Re-sync so the cancelled state
			// lands; the recovery poll backstops this if the server hasn't finished
			// tearing down yet.
			void refreshAll();
		}
	}

	/**
	 * While a generation runs server-side that this client isn't driving (a
	 * recovered bubble — the local fetch died to an iOS suspension or dropped
	 * connection), poll so the "Generating…" bubble resolves the moment the
	 * generation finishes — even if the user just stays in the app.
	 * refreshAll() is too heavy to poll (it re-fetches every endpoint's model
	 * list). Also starts `#follow`, which draws the turn as it's written. Returns
	 * a cleanup fn for the caller's $effect, which stops both and clears the
	 * followed segments.
	 *
	 * Rides the `?fanout=1` variant, which returns `inFlightSince` without
	 * walking the active branch. The default GET would serialize every message on
	 * the branch — `content_html` included, 5-20x the source for code blocks — on
	 * every tick, to answer a yes/no question; a recovered tool-using turn can run
	 * for minutes, so that's the whole thread re-serialized dozens of times and
	 * discarded. (`fanout` comes along unused; the fan-out grid has its own
	 * reader.)
	 */
	startRecoveryPoll(): () => void {
		const id = this.#deps.convId();
		let stopped = false;
		const following = new AbortController();
		void this.#follow(id, following.signal);
		const interval = setInterval(async () => {
			// Skipped while hidden — nothing is drawn; the next tick catches up.
			if (globalThis.document?.visibilityState === 'hidden') return;
			try {
				const res = await fetch(`/api/conversations/${id}?fanout=1`);
				if (stopped || !res.ok) return;
				const body = (await res.json()) as {
					inFlightSince: number | null;
					inFlightGeneratingSince: number | null;
				};
				if (stopped) return;
				// A recovered turn that was queued when the page loaded gets its slot
				// while the user watches; this is how the bubble finds out, flipping
				// from Queued to generating and starting its timer at the gate's
				// handover rather than at load. Up to one tick late, but the timestamp
				// is the server's, so the timer is right from the moment it appears.
				//
				// Only while the turn is still registered. The terminating tick reads
				// both fields null, and `serverInFlightSince` (+ the message list) stay
				// as they were until the `refreshAll` below lands — so nulling this
				// one early makes `recoveredQueued` true for that whole reload, flashing
				// a finishing turn back to "Queued" with its timer gone. The re-seed
				// clears all of them together instead. Nothing is hidden by skipping
				// it: a slot, once granted, is never un-granted mid-turn.
				if (body.inFlightSince !== null) {
					this.#deps.setServerGeneratingSince(body.inFlightGeneratingSince);
				}
				// The registry alone is the signal: `onGenerationSettled` frees the
				// entry as soon as the response is persisted, ahead of the title race.
				// Not also checking the branch leaf is what lets the poll skip the
				// message walk entirely — and avoids the trap that mid-tool-loop the
				// leaf IS an assistant row, which a naive "assistant row landed ⇒ done"
				// read would call finished while the server still had iterations to run.
				if (body.inFlightSince === null && !stopped) {
					stopped = true;
					clearInterval(interval);
					// One full reload to pull in the finished message, the AI title, and
					// the now-cleared in-flight state.
					await refreshAll();
				}
			} catch {
				// Transient — the next tick retries.
			}
		}, 4000);
		return () => {
			stopped = true;
			clearInterval(interval);
			following.abort();
			// The bubble closes with the turn. Left behind, a followed reply's
			// segments would draw into the next turn's bubble, and one halted for
			// approval would keep the composer locked on a pending call that is
			// now a saved row.
			if (!this.inFlightOpen) this.#resetInFlightSegments();
		};
	}

	/**
	 * Draw a recovered turn as it is written, rather than as "Thinking…" and a
	 * timer: replay what it has streamed since the last row this page holds, then
	 * follow it (`GET /api/conversations/:id/stream`). Fills the same in-flight
	 * segments a sent turn does, without opening the bubble as this page's own
	 * turn — it stays a recovered one, so Stop, the composer lock and the
	 * recovery poll's finish all work as before, and nothing here is needed for
	 * the turn to land.
	 *
	 * A dropped connection (the PWA suspended again) is retried once the page is
	 * visible, replaying from scratch, and so is a turn with nothing to follow
	 * yet (204). Until something arrives the bubble stays as it was.
	 */
	async #follow(id: string, signal: AbortSignal): Promise<void> {
		const current = () => !signal.aborted && this.#deps.convId() === id;
		let wait = FOLLOW_RETRY_MIN_MS;
		for (; current(); wait = Math.min(wait * 2, FOLLOW_RETRY_MAX_MS)) {
			const after = this.#deps.getMessages().at(-1)?.id;
			try {
				const res = await fetch(
					`/api/conversations/${id}/stream${after ? `?after=${encodeURIComponent(after)}` : ''}`,
					{ signal },
				);
				if (!current()) return;
				// Nothing to follow yet: the turn is registered before its relay starts,
				// and setting up its tools can take a while. Or it's a turn that keeps no
				// record (a media generation), which the poll sees out all the same.
				if (res.status === 204) {
					await whenVisibleAgain(signal, wait);
					continue;
				}
				if (!res.ok || !res.body) return;
				wait = FOLLOW_RETRY_MIN_MS;
				this.#resetInFlightSegments();
				let ended = false;
				await consumeChatStream(res.body, {
					shouldContinue: current,
					...this.#contentHandlers(),
					onStart: () => {
						this.inFlightQueued = null;
						this.inFlightStatus = null;
						// The poll will bring the server's stamp; until then the bubble
						// would read "Queued", with no timer, over a turn that's running.
						if (this.#deps.serverGeneratingSince() === null) {
							this.#deps.setServerGeneratingSince(Date.now());
						}
					},
					onDone: () => {
						ended = true;
						this.inFlightDone = true;
						this.inFlightProgress = null;
						this.inFlightStatus = null;
						void refreshAll();
					},
					onError: (message) => {
						ended = true;
						this.#deps.setError(message);
						void refreshAll();
					},
				});
				if (ended) return;
				// Closed with no `done`. A proxy timing out an idle stream (a long tool
				// step) looks the same as a turn that ended without a reply (stopped
				// while queued, its conversation deleted); following again tells them
				// apart, and the poll sees an ended turn out.
			} catch (e) {
				if (isAbortError(e) || !current()) return;
			}
			await whenVisibleAgain(signal, wait);
		}
	}

	/**
	 * Abandon the in-flight turn on a conversation switch. The chat-page component
	 * is reused across /chat/[id] → /chat/[id] navigations, so a send fired in
	 * conversation A keeps its fetch + closure alive after the user switches to B.
	 * Without this reset B inherits A's open bubble and A's completion handler
	 * would graft A's messages onto B's list. Aborting the fetch is safe: the
	 * server keeps generating regardless of the client connection and fires its
	 * push notification when done. Also clears the approval-resume latch (a resume
	 * streams under `approvalSubmitting`, not `busy`, and registers its abort in
	 * `activeAbort`).
	 */
	teardown(): void {
		this.activeAbort?.abort();
		this.activeAbort = null;
		this.busy = false;
		this.approvalSubmitting = false;
		this.inFlightOpen = false;
		this.#resetInFlightSegments();
		this.inFlightProgress = null;
		this.inFlightStatus = null;
	}
}
