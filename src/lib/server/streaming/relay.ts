/**
 * Streaming chat relay. Drives the upstream chat-completion loop:
 *
 *   for each iteration (up to maxToolLoopIterations):
 *     1. POST /chat/completions with stream=true and (current) messages
 *     2. tee the response into two branches:
 *        - "to-client": parse + normalize + forward as our SSE events
 *        - "to-recorder": parse + normalize + persist the assistant row
 *     3. await both branches to finish
 *     4. if finish_reason !== 'tool_calls' → emit `done`, exit loop
 *     5. otherwise, execute every tool_call, persist results as
 *        role:'tool' children, rebuild the upstream messages array
 *        from the (now-extended) branch, and loop
 *
 * The "to-recorder" branch survives a client disconnect — the
 * ReadableStream's `start()` function continues running and our
 * `sseWriter` swallows enqueue errors on a closed controller, so iOS
 * suspending the PWA mid-turn doesn't lose the assistant row or any
 * pending tool execution. The in-flight registry entry is held for the
 * whole loop: `onGenerationSettled` frees it once generation ends (ahead of
 * the title race), and `onComplete` in the outer `finally` is the backstop.
 */

import { unhandled } from '../../exhaustive';
import type {
	ChatMessage,
	McpUnavailableServer,
	MessagePart,
	ModelKind,
	StreamErrorEvent,
	StreamEvent,
	StreamReasoningEvent,
	StreamStartEvent,
	StreamTextEvent,
	StreamToolCallArgsDeltaEvent,
	StreamToolCallStartEvent,
} from '#lib/types/api.js';
import type { LoadedEndpoint, ProviderQuirk } from '../endpoints/config';
import {
	acquireEndpointSlot,
	type EndpointSlot,
	type SlotPriority,
	type SlotPurpose,
} from '../endpoints/concurrency';
import { DEFAULT_BRANCH, type InFlightEntry } from './in-flight';
import { createLiveTurn } from './live-turn';
import { chatCompletionStream, type ChatCompletionRequest } from '../endpoints/client';
import { appendMessage } from '../db/queries/messages';
import { getConversationMeta } from '../db/queries/conversations';
import { fenceCode, renderMarkdown } from '../markdown/render';
import { notifyConversationComplete } from '../push/notify';
import { withoutCheckInText } from '#lib/texting-check-ins.js';
import { withoutSceneMarkers } from '#lib/scenes.js';
import { isCheckInMessage } from '#lib/check-ins.js';
import type { NotifyModality } from '#lib/types/push.js';
import { startTitleTaskIfFirstExchange } from '../tasks/title-task-runner';
import { parseSSEStream } from './sse-parser';
import { createNormalizer, type NormalizedDelta } from './normalizers';
import { errorMessage, isAbortError, sseWriter, type SseWriter } from './sse-transport';
import { executeToolCalls } from './tool-execution';
import type { Tool } from '../tools/types';
import { CODE_ARG_TOOLS, REACTION_TOOL_NAME, isReactionTool } from '#lib/chat-render.js';
import { catchLeadingReaction, syntheticReactionId } from './leading-reaction';
import { createLogger } from '../log';
import { appendErrorSibling } from './error-sibling';
import { settleGeneration } from './settle-generation';
import { recordModelEvent } from '../stats/model-stats';

const log = createLogger('stream/relay');
const upstreamLog = createLogger('stream/upstream');

// Generous budget because the SSE channel stays open *in the background*
// after `done` has already settled the in-flight UI on the client.
const TITLE_DELIVERY_BUDGET_MS = 20_000;

/** Hard safety bound on tool-loop iterations when the caller doesn't specify
 *  one. Higher than realistic reasoning chains; low enough that a runaway model
 *  can't pin the endpoint. Hit-the-bound surfaces as a user-visible error.
 *  Overridable per turn via RelayParams.maxToolLoopIterations (config-driven in
 *  the route handlers); kept here so the relay has no config dependency. */
const DEFAULT_MAX_TOOL_LOOP_ITERATIONS = 8;

/**
 * Server-side pre-render of a code-shaped tool's primary argument
 * through shiki. CODE_ARG_TOOLS lives in `#lib/chat-render.js` so the
 * streaming view can use the same table to pick out the code for its
 * un-highlighted mid-stream `<pre>` rendering — keeps server and
 * client in sync on which tools have code args and which language to
 * render as.
 */
async function maybeRenderCodeArg(toolName: string, rawArgs: string): Promise<string | null> {
	const meta = CODE_ARG_TOOLS[toolName];
	if (!meta) return null;
	if (!rawArgs) return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(rawArgs);
	} catch {
		// Streaming may have left partial JSON on a stop/error path —
		// fall back to the raw JSON pretty-print in that case.
		return null;
	}
	if (!parsed || typeof parsed !== 'object') return null;
	const code = (parsed as Record<string, unknown>)[meta.codeField];
	if (typeof code !== 'string' || code.length === 0) return null;
	// Wrap in a fenced code block — same path assistant message bodies
	// take, so we inherit the existing shiki setup, theme, and CSS.
	const md = fenceCode(meta.language, code);
	try {
		return await renderMarkdown(md);
	} catch {
		return null;
	}
}

/** Whether the model actually said something this iteration, as opposed to
 *  emitting tool calls and nothing else. Drives the reaction short-circuit:
 *  a reaction is an ADDITION to a reply, never a reply on its own. */
function hasNonEmptyText(message: ChatMessage): boolean {
	return message.parts.some((p) => p.type === 'text' && p.text.trim().length > 0);
}

/** Whether this request lets the model react — the condition for watching its
 *  reply for a typed one. Read off the request itself, so a tool the caller
 *  filtered out of `tools[]` is never synthesized. */
function offersReactions(params: RelayParams, body: ChatCompletionRequest): boolean {
	if ((params.disabledFeatures ?? []).includes('reactions')) return false;
	return body.tools?.some((t) => t.function.name === REACTION_TOOL_NAME) ?? false;
}

/** The iteration's normalizer, with the typed-reaction catch when it applies.
 *  Built the same way for the client branch and the recorder, which must agree. */
function iterationNormalizer(params: RelayParams, reactionCatchId: string | null) {
	const norm = createNormalizer(params.providerQuirk);
	return reactionCatchId ? catchLeadingReaction(norm, reactionCatchId) : norm;
}

function relayModalityFor(kind: ModelKind | null): NotifyModality {
	if (kind === 'image' || kind === 'video' || kind === 'embedding') return kind;
	return 'chat';
}

export interface RelayParams {
	conversationId: string;
	/** Owner of the conversation, for routing push notifications. */
	userId: string;
	/** Conversation title at request time, used as the notification title. */
	conversationTitle: string | null;
	/** Drives the notify payload's `modality` field. */
	modelKind: ModelKind | null;
	endpoint: LoadedEndpoint;
	providerQuirk: ProviderQuirk;
	/** Initial request body for iteration 0. The relay calls
	 *  `rebuildRequestBody` to derive subsequent iterations' bodies. */
	requestBody: ChatCompletionRequest;
	userMessage: ChatMessage;
	storedModelId: string;
	/** Aborts the upstream fetch + cooperative tool execution when
	 *  the user clicks Stop. */
	abortSignal?: AbortSignal;
	/**
	 * Fires once when the whole turn is done (all iterations finished,
	 * all tools executed, message rows persisted). Decoupled from the
	 * client SSE lifetime so iOS-suspending the PWA doesn't leak the
	 * in-flight slot.
	 */
	onComplete: () => void;
	/**
	 * Fires when the GENERATION settles — response persisted, `done` written —
	 * which is strictly earlier than `onComplete`: the stream stays open past
	 * this point for the auto-title race, so `onComplete` can trail by up to
	 * TITLE_DELIVERY_BUDGET_MS. The route frees the in-flight registry entry
	 * here, because "in flight" means a generation is running and by now none
	 * is: there is nothing left for Stop to cancel, and a registry that stays
	 * populated through the title task makes every consumer that reads it
	 * (the sidebar's generating dot, its poll) report a finished turn as still
	 * running. Consumers that need the older, laxer answer already qualify it
	 * themselves (`recoveredInFlight` checks the branch leaf).
	 */
	onGenerationSettled?: () => void;
	/**
	 * This turn's in-flight registry entry. The relay stamps its
	 * `generationStartedAt` the instant the concurrency gate hands over a slot.
	 *
	 * REQUIRED, and taken as the entry rather than a callback, because that
	 * stamp is the whole definition of "queued vs running" for every reader —
	 * the sidebar mark, its poll, the layout seed, fan-out recovery — and an
	 * optional `onStarted` hook makes it a thing each route has to remember: a
	 * route that forgets reports its turns as queued for their entire run while
	 * they hold the GPU. The gate handover happens here, so the stamp belongs
	 * here; a route cannot fail to opt in, because there is nothing to opt into.
	 */
	inFlight: InFlightEntry;
	// Note: chat fan-out is pick-one, so this relay has no regenerate path today
	// (regenerate is UI-gated to media via FanoutColumns' onRegenerate). If chat
	// regenerate is ever enabled it would be additive like the media re-roll —
	// just another sibling under the shared user message, no delete to wire up.
	/**
	 * Called between iterations of the tool loop to build the next
	 * upstream request body — the route handler injects this closure
	 * with access to the conversation context, system prompt, and
	 * media resolver so the relay doesn't have to reach back into
	 * route-handler concerns. When omitted, the relay runs at most
	 * one upstream iteration even if the model emits tool_calls
	 * (tools execute, results persist, the turn ends).
	 *
	 * `activatedToolNames` carries the deferred tools the model has searched
	 * up so far this turn (via `search_tools`); the closure resolves them to
	 * full definitions and appends them to `tools[]` so they're callable on the
	 * next iteration. The relay owns this turn state but NOT tool assembly —
	 * which lives in the route closure alongside the system prompt, per-user
	 * MCP, skills, and category filters — so it passes the set in rather than
	 * rebuilding `tools[]` itself.
	 */
	rebuildRequestBody?: (opts: { activatedToolNames: string[] }) => Promise<ChatCompletionRequest>;
	/**
	 * Predicate forwarded to executeToolCalls so MCP tools the user
	 * hasn't granted "always allow" pause the turn for an explicit
	 * Allow / Allow Always / Reject prompt instead of executing inline.
	 * When the predicate flags any tool, the loop halts (no
	 * rebuildRequestBody call) and the stream ends with `done`; the
	 * resume endpoint takes over once the user posts decisions.
	 */
	needsApproval?: (toolName: string, tool: Tool | undefined) => boolean;
	/** A scheduled run's per-tool allowlist, enforced when a tool is called —
	 *  see `ToolContext.isToolPermitted`. Undefined permits every tool. */
	isToolPermitted?: (toolName: string) => boolean;
	/**
	 * Per-conversation feature-category opt-outs. Forwarded through
	 * `executeToolCalls` into each tool's `ToolContext`, so tools whose
	 * behavior depends on a non-self category (run_python checking
	 * `'web'` to gate its Python network shim) can honor the
	 * conversation's switches at execute time, not just request-build
	 * time.
	 */
	disabledFeatures?: ReadonlyArray<import('#lib/types/api.js').FeatureCategory>;
	/**
	 * Hard cap on tool-loop iterations for this turn. The route handlers pass
	 * the config-driven value (`[tools] max_tool_loop_iterations`); omitted →
	 * `DEFAULT_MAX_TOOL_LOOP_ITERATIONS`. Passed in (not read here) to keep the
	 * relay free of config I/O and tests deterministic.
	 */
	maxToolLoopIterations?: number;
	/**
	 * Override for iteration 0's parent message. For the standard
	 * messages POST this stays undefined and the relay parents the
	 * first assistant message to `userMessage.id`. The approval-resume
	 * endpoint instead passes the current active_leaf (the last tool
	 * message from the halted turn) so the continuation lands as a
	 * child of that tool message rather than a sibling of the prior
	 * assistant — otherwise every resume forks the branch.
	 */
	initialParentMessageId?: string;
	/**
	 * Synthetic skill activations (the `/skill-name` command) already persisted
	 * and folded into `requestBody` before this relay started. Replayed as live
	 * SSE events at the very start of the stream (tool_call_start → executing →
	 * result), so the activation block renders in-flight, in the right place
	 * (before the model's response) — instead of popping in above the response
	 * on the turn's post-stream invalidate. Empty/undefined for normal turns.
	 * Given with them, `initialParentMessageId` is the last of their rows.
	 */
	preActivatedToolEvents?: ReadonlyArray<{
		toolCallId: string;
		toolName: string;
		arguments: string;
		result: string;
		isError: boolean;
	}>;
	/**
	 * Whether the persisted assistant message should advance the
	 * conversation's active_leaf. Default true. A multi-model fan-out branch
	 * passes false so its sibling lands under the shared user message without
	 * stealing the leaf from the other concurrent branches — the leaf stays
	 * pinned at the user message until the user picks a winner.
	 */
	advanceActiveLeaf?: boolean;
	/**
	 * Fan-out branch: its display position in the comparison grid, persisted so
	 * a grid rebuilt from server truth comes back in the order the user enqueued
	 * the models rather than the order the upstreams happened to finish in. Null
	 * on a non-fan-out turn. Stamped on the error sibling too, so a failed column
	 * keeps its place in the grid.
	 */
	fanoutIndex?: number | null;
	/**
	 * Skip the first-exchange title task. Default false. A fan-out fires N
	 * branch relays against one shared first exchange; without this each
	 * would kick off its own title generation. `/prepare` runs the title
	 * task once for the turn instead.
	 */
	suppressTitleTask?: boolean;
	/**
	 * Skip this branch's own completion push notification. Default false. An
	 * initial multi-model fan-out branch passes true so the N branches don't each
	 * notify; the route fires a single aggregate "N ready" notification when the
	 * last branch settles (see notifyFanoutCompleteIfLast). A lone regenerate
	 * leaves this false and notifies like any single generation.
	 */
	suppressNotify?: boolean;
	/**
	 * Per-user MCP servers enabled for this conversation but currently down
	 * (circuit-broken `failed` state). Emitted once as an `mcp_unavailable`
	 * event right after `start`, so the client can show an inline notice that
	 * the turn ran without those servers' tools. Empty/undefined for the
	 * normal case (every enabled server usable, or no per-user MCP at all).
	 */
	unavailableMcpServers?: McpUnavailableServer[];
	/**
	 * How the turn ended, reported once after everything else has run (just
	 * before the stream closes). For a caller with nobody reading the stream —
	 * the scheduled-task runner — this is the only way to learn whether the turn
	 * finished, paused for approval or failed: the relay's other signals are SSE
	 * frames and database rows. Derived from the frames the relay writes, so
	 * every error path that reports to the client reports here too.
	 */
	onOutcome?: (outcome: TurnOutcome) => void;
	/**
	 * The turn's final reply, once it has finished — not halted for approval,
	 * stopped or failed — called just before `done` is written. Unlike
	 * `onOutcome`, which waits out the title race, this runs before the client
	 * reloads on `done`, so what it records is in that reload.
	 */
	onFinalReply?: (assistantMessage: ChatMessage) => void;
	/** What the turn's endpoint slot is for: `chat` unless a scheduled task runs
	 *  it, so the admin endpoint view can tell the two apart. */
	slotPurpose?: Extract<SlotPurpose, 'chat' | 'scheduled'>;
	/** The slot's place in line — `background` yields to people waiting on a
	 *  reply. See `AcquireOptions.priority`. */
	slotPriority?: SlotPriority;
}

export type TurnOutcome =
	| { kind: 'done'; assistantMessageId: string }
	| { kind: 'halted_for_approval'; assistantMessageId: string; pendingToolNames: string[] }
	| { kind: 'error'; message: string }
	/** Stopped by the abort signal, or ended with nothing to report (the
	 *  conversation was deleted mid-turn). */
	| { kind: 'stopped' };

/**
 * Watches the frames a turn writes and turns them into its outcome. The first
 * error wins: a turn can write `done` after one (the tool-loop safety bound
 * persists what it has), and a turn that errored didn't finish.
 */
export function createOutcomeTracker() {
	let error: string | null = null;
	let done: ChatMessage | null = null;
	const pending: string[] = [];
	return {
		observe(event: StreamEvent) {
			if (event.type === 'error') error ??= event.message;
			else if (event.type === 'done') done = event.assistantMessage;
			else if (event.type === 'tool_pending_approval') pending.push(event.toolName);
		},
		result(aborted: boolean): TurnOutcome {
			if (error !== null) return { kind: 'error', message: error };
			if (aborted || !done || done.finishReason === 'cancelled') return { kind: 'stopped' };
			if (pending.length > 0) {
				return {
					kind: 'halted_for_approval',
					assistantMessageId: done.id,
					pendingToolNames: [...pending],
				};
			}
			return { kind: 'done', assistantMessageId: done.id };
		},
	};
}

interface IterationResult {
	assistantMessage: ChatMessage;
	textForPushPreview: string;
	stopped: boolean;
}

export async function startStreamingRelay(
	params: RelayParams,
): Promise<ReadableStream<Uint8Array>> {
	return new ReadableStream({
		async start(controller) {
			const sse = sseWriter(controller);
			const outcome = createOutcomeTracker();
			// A fan-out branch has no follower: a page that picks a comparison up
			// partway rebuilds its grid from the registry instead.
			const live =
				params.inFlight.branchKey === DEFAULT_BRANCH
					? (params.inFlight.live = createLiveTurn())
					: null;
			const replay = activationReplay(params.preActivatedToolEvents ?? []);
			// The activations' rows were saved before the turn began, ending at the
			// row the reply continues from, so a follower holding it already draws
			// them. Recorded and cut now, before the queue wait, so no follower can
			// be listening as they go by: one that joins while the turn waits for a
			// slot would otherwise be sent them live, past any cut.
			if (live && replay.length > 0) {
				for (const event of replay) live.push(event);
				if (params.initialParentMessageId) live.persisted([params.initialParentMessageId]);
			}
			const write: SseWriter['write'] = (event) => {
				outcome.observe(event);
				sse.write(event);
				live?.push(event);
			};
			let slot: EndpointSlot | null = null;
			try {
				// Hold a per-endpoint concurrency slot for the WHOLE turn (all
				// iterations + tool execution + persistence), so a single-GPU
				// backend serializes instead of thrashing VRAM. Emits `queued`
				// when the endpoint is at capacity; the await resolves once a
				// slot frees. Released in the finally alongside onComplete.
				slot = await acquireEndpointSlot(params.endpoint, {
					work: { purpose: params.slotPurpose ?? 'chat', modelId: params.storedModelId },
					priority: params.slotPriority,
					signal: params.abortSignal,
					onQueued: (info) => write({ type: 'queued', ...info }),
					// Not queued — the slot is ours; we're waiting on the endpoint that
					// shares this GPU to unload. Reads as a hang otherwise.
					onReleasing: () =>
						write({ type: 'progress', percent: null, status: 'Freeing GPU memory…' }),
				});
				// Slot acquired → generation begins. Stamping here rather than in the
				// route is what makes the field trustworthy: this is the only line in
				// the streaming path that runs exactly when the gate hands over.
				params.inFlight.generationStartedAt = Date.now();
				// Replay any pre-stream skill activations as live tool events so the
				// block renders in-flight before the response (the rows are already
				// persisted + in requestBody; this is purely the live-render echo).
				// Not through `write`: the live record has them already.
				for (const event of replay) {
					outcome.observe(event);
					sse.write(event);
				}
				// Pass a release hook so the slot is freed the moment generation
				// completes — BEFORE the post-`done` title race — instead of being
				// pinned for up to TITLE_DELIVERY_BUDGET_MS while a title trickles in.
				// On a single-GPU (max_concurrent=1) endpoint that title wait would
				// otherwise block the next generation. The finally's slot?.release()
				// stays as an idempotent backstop for the error / early-return paths.
				await runChatTurn(params, write, () => slot?.release());
			} catch (err) {
				// runChatTurn handles its own upstream errors internally; the
				// only thing that throws out here is the slot acquisition being
				// aborted (user clicked Stop while queued). Nothing ran, so no
				// assistant row — close quietly on abort, surface anything else.
				if (!isAbortError(err)) {
					write({ type: 'error', message: errorMessage(err) });
				}
			} finally {
				// First: nothing below may leave a follower waiting on a turn that's over.
				live?.end();
				slot?.release();
				params.onComplete();
				if (params.onOutcome) {
					try {
						params.onOutcome(outcome.result(params.abortSignal?.aborted ?? false));
					} catch (e) {
						log.warn('onOutcome threw:', errorMessage(e));
					}
				}
				sse.close();
			}
		},
	});
}

/** The tool events that draw `/skill` activations saved before the turn. */
function activationReplay(
	activations: NonNullable<RelayParams['preActivatedToolEvents']>,
): StreamEvent[] {
	return activations.flatMap((ev): StreamEvent[] => [
		{ type: 'tool_call_start', toolCallId: ev.toolCallId, toolName: ev.toolName },
		...(ev.arguments
			? [
					{
						type: 'tool_call_args_delta' as const,
						toolCallId: ev.toolCallId,
						argumentsDelta: ev.arguments,
					},
				]
			: []),
		{ type: 'tool_call_executing', toolCallId: ev.toolCallId },
		{
			type: 'tool_call_result',
			toolCallId: ev.toolCallId,
			result: ev.result,
			isError: ev.isError,
		},
	]);
}

/**
 * Orchestrates the multi-iteration upstream loop. Emits SSE to the
 * client via `write` (which no-ops on a disconnected client). Returns
 * when the turn settles — by `finish_reason !== 'tool_calls'`, by hitting
 * the iteration bound (`params.maxToolLoopIterations`, default
 * `DEFAULT_MAX_TOOL_LOOP_ITERATIONS`), by user abort, or by an upstream
 * failure.
 */
async function runChatTurn(
	params: RelayParams,
	write: SseWriter['write'],
	releaseSlot?: () => void,
): Promise<void> {
	// Tell the client about the user message id immediately so it can
	// reconcile its optimistic render before the assistant text starts.
	const startEvent: StreamStartEvent = {
		type: 'start',
		userMessage: params.userMessage,
		assistantMessageId: '',
	};
	write(startEvent);

	if (params.unavailableMcpServers && params.unavailableMcpServers.length > 0) {
		write({ type: 'mcp_unavailable', servers: params.unavailableMcpServers });
	}

	let titlePromise: Promise<string | null> | null = null;
	let finalAssistantMessage: ChatMessage | null = null;
	let finalTextPreview = '';
	let stoppedFinal = false;
	// Halted for tool approval: the resume's own relay settles (and counts) this
	// turn. Tracked rather than read off the final row's `tool_calls` finish —
	// a reaction-only reply, a Stop during tool execution and the safety bound
	// all END the turn on a `tool_calls` row too.
	let haltedForApproval = false;
	// How many upstream round-trips this turn actually made. Reported on `done`
	// so the client knows whether it's holding the whole turn or just its last
	// row — it can't infer that from the tool-call frames, since a reaction
	// emits none. See StreamDoneEvent.multiIteration.
	let iterationsRun = 0;
	let currentRequestBody = params.requestBody;
	let parentMessageId = params.initialParentMessageId ?? params.userMessage.id;
	const maxIterations = params.maxToolLoopIterations ?? DEFAULT_MAX_TOOL_LOOP_ITERATIONS;
	// Deferred tools the model searches up this turn, accumulated so each
	// rebuild re-includes ALL of them (a tool found in iteration 1 stays in
	// tools[] for iterations 2..N). Persisted on the search_tools result rows
	// too, so the next turn's branch scan seeds them again.
	const activatedTools = new Set<string>();
	// One reaction per turn: once the model has reacted (by the tool, or by a
	// typed emoji the catch turned into one), later iterations aren't watched.
	// Nor is a check-in's: its user message is the reminder, drawn as a divider
	// with nowhere to show a badge, so a typed emoji stays in the reply.
	let reactedThisTurn = isCheckInMessage(params.userMessage);

	try {
		for (let iter = 0; iter < maxIterations; iter++) {
			if (params.abortSignal?.aborted) {
				stoppedFinal = true;
				break;
			}

			const iterationResult = await runOneIteration({
				params,
				requestBody: currentRequestBody,
				parentMessageId,
				write,
				reactionCatchId:
					!reactedThisTurn && offersReactions(params, currentRequestBody)
						? syntheticReactionId()
						: null,
			});
			if (!iterationResult) return; // failed (error already emitted) or conversation deleted mid-turn
			params.inFlight.live?.persisted([iterationResult.assistantMessage.id]);
			if (
				iterationResult.assistantMessage.parts.some(
					(p) => p.type === 'tool_call' && isReactionTool(p.toolName),
				)
			) {
				reactedThisTurn = true;
			}

			iterationsRun++;
			finalAssistantMessage = iterationResult.assistantMessage;
			finalTextPreview = iterationResult.textForPushPreview;
			stoppedFinal = iterationResult.stopped;

			// Title task fires once per conversation, on the FIRST iteration.
			// The helper itself idempotently no-ops on subsequent calls, but
			// capturing the promise here and only racing it at the end keeps
			// the race conditional clean. Fan-out suppresses it entirely — its
			// N concurrent branches would each start a task against the same
			// first exchange, so /prepare owns title generation once instead.
			if (titlePromise === null && !params.suppressTitleTask) {
				titlePromise = startTitleTaskIfFirstExchange(params.conversationId, params.userId);
			}

			const hasToolCalls =
				iterationResult.assistantMessage.finishReason === 'tool_calls' &&
				iterationResult.assistantMessage.parts.some((p) => p.type === 'tool_call');

			if (!hasToolCalls || stoppedFinal) break;

			// A turn whose only tool call is a reaction, made alongside a reply the
			// model has already written, is DONE — there is nothing for another
			// upstream round-trip to produce. Without this the cheapest possible
			// feature (one emoji) would be the most expensive kind of turn: a
			// second full request whose entire output is an empty assistant
			// message. Skipping it is what makes a reaction cost its own tokens
			// and nothing else.
			//
			// Both halves of the condition are load-bearing. If the model reacted
			// and called something real, the real tool still needs its answer. If
			// it reacted and wrote NOTHING, the turn has no reply yet and ending
			// here would leave the user with a bare emoji — so we loop as normal
			// and let it speak. The tool still runs either way; only the follow-up
			// iteration is skipped.
			const reactionOnly =
				iterationResult.assistantMessage.parts.every(
					(p) => p.type !== 'tool_call' || isReactionTool(p.toolName),
				) && hasNonEmptyText(iterationResult.assistantMessage);

			// Execute tools. The persisted role:'tool' children become the
			// new active leaf — that's where the next iteration's upstream
			// call gets parented.
			const { toolMessages, pendingCount, activatedToolNames } = await executeToolCalls({
				assistantMessage: iterationResult.assistantMessage,
				conversationId: params.conversationId,
				userId: params.userId,
				signal: params.abortSignal,
				disabledFeatures: params.disabledFeatures,
				emit: write,
				needsApproval: params.needsApproval,
				isToolPermitted: params.isToolPermitted,
				reactionTargetMessageId: params.userMessage.id,
			});
			for (const name of activatedToolNames) activatedTools.add(name);
			params.inFlight.live?.persisted(toolMessages.map((m) => m.id));
			parentMessageId =
				toolMessages.length > 0
					? toolMessages[toolMessages.length - 1].id
					: iterationResult.assistantMessage.id;

			// Any pending_approval rows mean the turn halts here — the
			// resume endpoint will fill them in and continue with a fresh
			// SSE stream once the user posts decisions.
			if (pendingCount > 0) {
				haltedForApproval = true;
				break;
			}

			// Reaction executed, reply already written: end the turn. The history
			// this leaves — assistant(text + tool_call), tool(result), user(next)
			// — is a valid OpenAI message sequence; an assistant tool_call simply
			// isn't required to be followed by another assistant message.
			if (reactionOnly) break;

			// No `rebuildRequestBody` ⇒ single-iteration mode (the caller
			// opted out of looping). Tools ran, results persisted; turn ends.
			if (!params.rebuildRequestBody) break;

			// Safety: if we've just executed tools on the LAST allowed
			// iteration, surface an error rather than silently truncating
			// the model's response.
			if (iter === maxIterations - 1) {
				write({
					type: 'error',
					message: `Tool loop exceeded the safety bound (${maxIterations} iterations). The model kept emitting tool_calls; results are persisted but the conversation may be incomplete.`,
				});
				break;
			}

			try {
				currentRequestBody = await params.rebuildRequestBody({
					activatedToolNames: [...activatedTools],
				});
			} catch (e) {
				write({
					type: 'error',
					message: `Failed to rebuild request body for next iteration: ${errorMessage(e)}`,
				});
				return;
			}
		}

		// Emit `done` once, with the FINAL assistant message. The chat
		// page invalidates and refetches on `done`, which surfaces all
		// the intermediate role:'tool' rows from the loop.
		if (finalAssistantMessage) {
			if (!haltedForApproval) recordTurnStats(params, finalAssistantMessage, stoppedFinal);
			if (
				params.onFinalReply &&
				!haltedForApproval &&
				!stoppedFinal &&
				finalAssistantMessage.finishReason !== 'cancelled' &&
				finalAssistantMessage.finishReason !== 'error'
			) {
				try {
					params.onFinalReply(finalAssistantMessage);
				} catch (e) {
					log.warn('onFinalReply threw:', errorMessage(e));
				}
			}
			write({
				type: 'done',
				assistantMessage: finalAssistantMessage,
				...(iterationsRun > 1 ? { multiIteration: true } : {}),
			});

			// Fire push notification for the completed turn — never per
			// iteration, and not for a stopped one. A fan-out branch suppresses
			// its own (the route sends one aggregate instead).
			if (
				!params.suppressNotify &&
				!stoppedFinal &&
				finalAssistantMessage.finishReason !== 'cancelled' &&
				finalAssistantMessage.finishReason !== 'error'
			) {
				void notifyConversationComplete({
					userId: params.userId,
					conversationId: params.conversationId,
					assistantMessageId: finalAssistantMessage.id,
					conversationTitle: params.conversationTitle ?? 'New conversation',
					// A check-in marker is the model's note to itself and a scene marker
					// is drawn as a divider; the bubbles hide both as words, and so must
					// the lock screen.
					previewText: withoutSceneMarkers(withoutCheckInText(finalTextPreview)),
					modality: relayModalityFor(params.modelKind),
				}).catch((e) => log.warn('notify failed:', e));
			}
		}

		// Generation + tools + persistence are done: free the slot, settle, then
		// race the title in the background. The order matters; see
		// settleGeneration. The SSE stream stays open until the title arrives or
		// the budget expires.
		await settleGeneration({
			releaseSlot: () => releaseSlot?.(),
			onSettled: params.onGenerationSettled,
			titlePromise,
			titleBudgetMs: TITLE_DELIVERY_BUDGET_MS,
			writeTitle: write,
		});
	} catch (e) {
		const ev: StreamErrorEvent = { type: 'error', message: errorMessage(e) };
		write(ev);
	}
}

/**
 * The turn's conversation was deleted while it streamed, so there is nothing to
 * persist into. Deleting is allowed mid-turn (the conversation delete route
 * aborts in-flight generations, but an aborted recorder still commits its
 * partial text after the rows are gone), so this is an expected end, not a
 * failure: no error event, no error sibling, and no stack trace in the log.
 */
class ConversationGoneError extends Error {
	constructor(conversationId: string, cause: unknown) {
		super(`Conversation ${conversationId} was deleted mid-turn`, { cause });
		this.name = 'ConversationGoneError';
	}
}

/** Whether the turn's conversation is gone. Only consulted after a write has
 *  already failed, so the extra read is off the hot path. User-scoped like
 *  every request-path read. */
function conversationIsGone(params: RelayParams): boolean {
	try {
		return getConversationMeta(params.conversationId, params.userId) === null;
	} catch {
		return false;
	}
}

/**
 * Persist a durable error assistant sibling on a GENUINE (non-abort) upstream
 * failure, so a fan-out branch recovered after a client disconnect (iOS suspend)
 * still shows the failed column instead of silently vanishing — the relay's
 * `finally` clears the in-flight slot, so without a persisted row the branch
 * leaves no trace. Mirrors the media relay's error-sibling. A user Stop persists
 * nothing (matching the recorder's cancelled semantics). `advanceActiveLeaf`
 * follows params: a fan-out branch stays a pinned sibling; a single send advances
 * the leaf so the failure shows in the thread on reload.
 */
function persistTurnErrorSibling(
	params: RelayParams,
	parentMessageId: string,
	message: string,
	err: unknown,
): void {
	if (isAbortError(err) || params.abortSignal?.aborted) return;
	try {
		appendErrorSibling({
			conversationId: params.conversationId,
			parentMessageId,
			message,
			modelUsed: params.storedModelId,
			advanceActiveLeaf: params.advanceActiveLeaf ?? true,
			fanoutIndex: params.fanoutIndex,
		});
		recordModelEvent(params.storedModelId, 'error', { userId: params.userId });
	} catch (e) {
		if (conversationIsGone(params)) return;
		log.warn('failed to persist error sibling:', errorMessage(e));
	}
}

/**
 * Count a settled turn against its model. Keyed off the FINAL row, so a turn
 * counts once however many tool-loop iterations it ran; a turn halted for tool
 * approval isn't passed here at all, and counts when the resume settles it. A
 * failed turn is an `error`, not a `turn`, matching the backfill; a stopped one
 * is still a turn that ran — `stopped` covers a Stop landing between
 * iterations, whose final row is the previous `tool_calls` one, not
 * `cancelled`.
 */
function recordTurnStats(params: RelayParams, final: ChatMessage, stopped: boolean): void {
	const opts = { userId: params.userId };
	if (final.finishReason === 'error') {
		recordModelEvent(params.storedModelId, 'error', opts);
		return;
	}
	recordModelEvent(params.storedModelId, 'turn', { ...opts, sum: final.tokensOut ?? 0 });
	if (stopped || final.finishReason === 'cancelled') {
		recordModelEvent(params.storedModelId, 'cancelled');
	} else if (final.finishReason === 'length') recordModelEvent(params.storedModelId, 'truncated');
}

/**
 * Run one upstream iteration: fetch, tee, drive the recorder (which
 * persists the assistant row) and the client forwarder (which streams
 * SSE events) concurrently, then await both. Returns the persisted
 * assistant message + the text preview used for push notifications.
 *
 * Returns null when the upstream itself failed; the error event is
 * already written to the client in that case.
 */
async function runOneIteration(args: {
	params: RelayParams;
	requestBody: ChatCompletionRequest;
	parentMessageId: string;
	write: SseWriter['write'];
	/** Id for a reaction caught from typed text, or null to not watch for one
	 *  (see leading-reaction.ts). */
	reactionCatchId: string | null;
}): Promise<IterationResult | null> {
	const { params, requestBody, parentMessageId, write, reactionCatchId } = args;
	let upstreamResponse: Response;
	try {
		upstreamResponse = await chatCompletionStream(params.endpoint, requestBody, params.abortSignal);
	} catch (e) {
		// Stopped before the upstream sent its headers (a model still loading):
		// a stop, not an error.
		if (isAbortError(e) || params.abortSignal?.aborted) return null;
		const message = errorMessage(e);
		write({ type: 'error', message });
		persistTurnErrorSibling(params, parentMessageId, message, e);
		return null;
	}

	if (!upstreamResponse.body) {
		const message = `Upstream "${params.endpoint.id}" returned no body`;
		write({ type: 'error', message });
		persistTurnErrorSibling(params, parentMessageId, message, null);
		return null;
	}

	// `tee()` means each frame is UTF-8 decoded, SSE-parsed and JSON.parsed TWICE
	// — once for the client branch, once for the recorder. That looks like the
	// obvious thing to collapse (parse once, fan the normalized deltas out to
	// both), and the recorder's independence is a *lifetime* property rather than
	// a parsing one, so it would be possible.
	//
	// Measured first, and it doesn't earn the risk: one parse+normalize pass runs
	// 1.3-2.7us per chunk, so the duplicated pass costs ~5ms total across a
	// 4000-chunk response — spread over the tens of seconds that response takes
	// to arrive. Collapsing it would restructure the one path that must keep
	// persisting after the client disconnects (the iOS-suspend recovery design)
	// to save single-digit milliseconds. Left alone deliberately; re-measure
	// before revisiting.
	const [forClient, forRecorder] = upstreamResponse.body.tee();

	const recorderPromise = recordAndPersistOneIteration({
		upstream: forRecorder,
		params,
		parentMessageId,
		reactionCatchId,
	}).catch((e) => {
		if (conversationIsGone(params)) {
			log.info(`conversation ${params.conversationId} was deleted mid-turn; dropping the reply`);
			throw new ConversationGoneError(params.conversationId, e);
		}
		log.error('recorder branch failed:', e);
		throw e;
	});
	// Awaited only after the client loop below finishes. If the recorder
	// rejects first (a DB write failing while the client branch is still
	// draining), Node would see an unhandled rejection in between — fatal under
	// its default `--unhandled-rejections=throw`. This marks it handled; the
	// `await` below still receives the rejection.
	recorderPromise.catch(() => {});

	// Drive the client-facing branch to completion (or abort).
	try {
		const norm = iterationNormalizer(params, reactionCatchId);
		// Per-iteration, because tool_call ids are only unique within one
		// upstream response.
		const hiddenToolCallIds = new Set<string>();
		for await (const record of parseSSEStream(forClient)) {
			const result = norm.process(record);
			for (const d of result.deltas) {
				forwardDelta(d, write, hiddenToolCallIds);
			}
			if (result.done) break;
		}
		for (const d of norm.flush().deltas) {
			forwardDelta(d, write, hiddenToolCallIds);
		}
	} catch (e) {
		if (!(isAbortError(e) || params.abortSignal?.aborted)) {
			write({
				type: 'error',
				message: `Upstream stream failed: ${errorMessage(e)}`,
			} satisfies StreamErrorEvent);
		}
	}

	try {
		return await recorderPromise;
	} catch (e) {
		if (e instanceof ConversationGoneError) return null;
		const message = `Persistence failed: ${errorMessage(e)}`;
		write({ type: 'error', message });
		persistTurnErrorSibling(params, parentMessageId, message, e);
		return null;
	}
}

interface RecorderArgs {
	upstream: ReadableStream<Uint8Array>;
	params: RelayParams;
	parentMessageId: string;
	reactionCatchId: string | null;
}

/**
 * Recorder branch for a single iteration. Independently parses + normalizes
 * the upstream stream and persists an assistant message at end-of-stream.
 * Survives client disconnect (the caller's start() function keeps running).
 */
async function recordAndPersistOneIteration(args: RecorderArgs): Promise<IterationResult> {
	const { upstream, params, parentMessageId, reactionCatchId } = args;
	const norm = iterationNormalizer(params, reactionCatchId);
	let textBuf = '';
	let reasoningBuf = '';
	let finishReason: string | null = null;
	let tokensIn: number | null = null;
	let tokensOut: number | null = null;
	let stopped = false;
	// Set when the upstream stream fails for any reason other than a Stop —
	// the idle watchdog on a stalled model, a dropped connection. Whatever
	// arrived before that is kept on the row with this alongside it.
	let streamError: string | null = null;
	// Throughput timing: wall-clock of the first and last content (text or
	// reasoning) delta. We measure first→last rather than request→last so the
	// rate excludes time-to-first-token (prefill/queue latency). Tool-call
	// gaps don't pollute this — each tool-loop iteration persists its own row,
	// so a single message spans one contiguous generation.
	let firstContentAt: number | null = null;
	let lastContentAt: number | null = null;
	// Source-measured generation time, when the upstream reports one (e.g.
	// llama.cpp's timings.predicted_ms). Preferred over the wall-clock span.
	let upstreamGenMs: number | null = null;

	const toolCallAccum = new Map<number, { id: string; name: string; args: string }>();

	try {
		for await (const record of parseSSEStream(upstream)) {
			// Once per streamed record: check first so the default level pays no
			// string build or env read per token.
			if (upstreamLog.enabled('debug')) {
				upstreamLog.debug(`${params.endpoint.id}:`, record.data);
			}
			const result = norm.process(record);
			applyDeltas(result.deltas);
			if (result.finishReason) finishReason = result.finishReason;
			if (result.usage) {
				if (result.usage.promptTokens !== undefined) tokensIn = result.usage.promptTokens;
				if (result.usage.completionTokens !== undefined) tokensOut = result.usage.completionTokens;
			}
			if (result.upstreamGenMs !== undefined) upstreamGenMs = result.upstreamGenMs;
			if (result.done) break;
		}
	} catch (e) {
		if (isAbortError(e) || params.abortSignal?.aborted) {
			stopped = true;
		} else {
			// Same wording as the client branch's frame for the same failure, so
			// the persisted row and the live banner say the same thing.
			streamError = `Upstream stream failed: ${errorMessage(e)}`;
		}
	}
	applyDeltas(norm.flush().deltas);

	// A reaction that will never be honoured must not be PERSISTED either. The
	// tool_call part is the reaction's only durable record, and the renderer reads
	// it back on every load — so a part left here outlives whatever refused it and
	// paints a badge for a reaction that never happened. Two ways that arises, and
	// both are known right here:
	//
	//   - the conversation has reactions switched off. The tool refuses at execute
	//     time, but that refusal lives in a `role:'tool'` row the client doesn't
	//     always fetch, so the badge lands anyway and the toggle looks broken.
	//   - the upstream reported anything other than `tool_calls` as its finish
	//     reason. The relay breaks before `executeToolCalls`, so the tool never
	//     runs at all — the emoji was never validated and never authorized, and
	//     nothing downstream will ever contradict it.
	//
	// Dropping the part is what makes "a reaction part on the row" mean "a
	// reaction actually happened", which is the invariant the renderer relies on.
	// Scoped to reactions on purpose: another tool's unexecuted call still renders
	// as a visible block, and hiding that would lose real information rather than
	// correct a false impression.
	// `stopped` as well as the finish reason: the execute gate below is
	// `!stopped && finishReason === 'tool_calls'`, and the two can disagree — the
	// stream keeps reading past the finish-reason chunk (usage, llama.cpp
	// timings), so an abort landing in that window leaves `finishReason` already
	// `'tool_calls'` while the tools never run.
	const neverExecuted = stopped || streamError !== null || finishReason !== 'tool_calls';
	// Disabled + no text is deliberately NOT dropped here. The tool refuses at
	// execute time, the loop keeps going because there's no reply yet, and the
	// refetch that follows carries the isError result the renderer already knows
	// to drop the badge on. Dropping the part instead would end the turn on an
	// empty assistant row — a blank bubble and no reply at all.
	const refusedWithReply =
		(params.disabledFeatures ?? []).includes('reactions') && textBuf.trim().length > 0;
	const dropUnhonouredReactions = neverExecuted || refusedWithReply;

	const parts: MessagePart[] =
		streamError === null || textBuf.length > 0 ? [{ type: 'text', text: textBuf }] : [];
	// A stream that broke off can't be trusted to have delivered whole tool
	// calls (their arguments arrive in fragments), and they won't run anyway.
	const toolCalls = streamError === null ? [...toolCallAccum.values()] : [];
	for (const tc of toolCalls) {
		if (dropUnhonouredReactions && isReactionTool(tc.name)) continue;
		// The renderer prefers `argsHtml` over the raw JSON args, so a code-shaped
		// argument (run_python's `code`) reads as highlighted code. Any failure
		// leaves the field absent and falls back to the raw JSON args.
		const argsHtml = await maybeRenderCodeArg(tc.name, tc.args);
		parts.push({
			type: 'tool_call',
			toolCallId: tc.id,
			toolName: tc.name,
			arguments: tc.args,
			...(argsHtml ? { argsHtml } : {}),
		});
	}
	const contentHtml = await renderMarkdown(textBuf);
	// Prefer the upstream's own decode-time when it reported one — it's
	// source-measured, excluding the network transit our wall-clock includes.
	// Otherwise fall back to the wall-clock span: only a positive span across
	// ≥2 content deltas yields a meaningful rate; a single-chunk response has
	// no measurable throughput, so leave it null.
	const wallClockGenMs =
		firstContentAt !== null && lastContentAt !== null && lastContentAt > firstContentAt
			? lastContentAt - firstContentAt
			: null;
	const genMs = upstreamGenMs !== null ? Math.round(upstreamGenMs) : wallClockGenMs;
	if (streamError !== null) parts.push({ type: 'error', message: streamError });
	const assistantMessage = appendMessage({
		conversationId: params.conversationId,
		parentMessageId,
		role: 'assistant',
		parts,
		contentHtml,
		reasoningText: reasoningBuf || null,
		finishReason: stopped ? 'cancelled' : streamError !== null ? 'error' : finishReason,
		modelUsed: params.storedModelId,
		tokensIn,
		tokensOut,
		genMs,
		advanceActiveLeaf: params.advanceActiveLeaf ?? true,
		// A stopped turn may have been superseded by a send that already moved
		// the leaf onto its own message; advancing past it would hide that
		// message. A Stop with nothing newer still finds its parent the leaf.
		...(stopped ? { advanceActiveLeafIfCurrent: parentMessageId } : {}),
		fanoutIndex: params.fanoutIndex,
	});
	// Per row, tool-loop steps included: each is its own decode, and only a row
	// with both halves can contribute to a tokens/sec figure.
	if (streamError === null && tokensOut && genMs) {
		recordModelEvent(params.storedModelId, 'speed_tokens', { sum: tokensOut });
		recordModelEvent(params.storedModelId, 'speed_ms', { sum: genMs });
	}

	return { assistantMessage, textForPushPreview: textBuf, stopped };

	function applyDeltas(deltas: NormalizedDelta[]) {
		for (const d of deltas) {
			if (d.type === 'text' || d.type === 'reasoning') {
				const at = Date.now();
				if (firstContentAt === null) firstContentAt = at;
				lastContentAt = at;
			}
			if (d.type === 'text') textBuf += d.text;
			else if (d.type === 'reasoning') reasoningBuf += d.text;
			else if (d.type === 'tool_call_start') {
				toolCallAccum.set(d.index, {
					id: d.toolCallId,
					name: d.toolName,
					args: '',
				});
			} else if (d.type === 'tool_call_args_delta') {
				const entry = toolCallAccum.get(d.index);
				if (entry) entry.args += d.argumentsDelta;
			}
		}
	}
}

/**
 * Forward one normalized delta to the client. Shared by the upstream-streaming
 * loop and the end-of-stream flush so both use exactly the same mapping.
 *
 * `hiddenToolCallIds` accumulates the ids of calls whose tool blocks must never
 * render — today only `react_to_message`, whose entire point is that it appears
 * as an emoji rather than announcing itself. It has to be a SET rather than a
 * name check per event because only `tool_call_start` carries the tool name;
 * the args deltas that follow carry the id alone, so the first frame is what
 * registers the id and every later frame for that call is matched against it.
 * The matching suppression of the `executing` / `result` pair lives in
 * tool-execution.ts, which sees the persisted parts and re-derives it by name.
 */
function forwardDelta(
	d: NormalizedDelta,
	write: SseWriter['write'],
	hiddenToolCallIds: Set<string>,
): void {
	switch (d.type) {
		case 'text': {
			const ev: StreamTextEvent = { type: 'text', chunk: d.text };
			write(ev);
			return;
		}
		case 'reasoning': {
			const ev: StreamReasoningEvent = { type: 'reasoning', chunk: d.text };
			write(ev);
			return;
		}
		case 'tool_call_start': {
			if (isReactionTool(d.toolName)) {
				hiddenToolCallIds.add(d.toolCallId);
				return;
			}
			const ev: StreamToolCallStartEvent = {
				type: 'tool_call_start',
				toolCallId: d.toolCallId,
				toolName: d.toolName,
			};
			write(ev);
			return;
		}
		case 'tool_call_args_delta': {
			if (hiddenToolCallIds.has(d.toolCallId)) return;
			const ev: StreamToolCallArgsDeltaEvent = {
				type: 'tool_call_args_delta',
				toolCallId: d.toolCallId,
				argumentsDelta: d.argumentsDelta,
			};
			write(ev);
			return;
		}
		default:
			unhandled(d);
	}
}
