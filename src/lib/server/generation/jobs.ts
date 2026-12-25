/**
 * Durable image / video generations.
 *
 * A generation that exists only inside the HTTP request that submitted it — the
 * relay in that request's response stream, its inputs in the closure, its place
 * in the queue a promise parked on the endpoint gate, and an in-flight registry
 * just as ephemeral — is dropped without a trace by any restart (an upgrade, a
 * crash, a host reboot). On a single-GPU box with a stack of multi-model grids
 * in line, that is a lot of work to lose.
 *
 * So a generation is a row (`generation_jobs`) the server owns:
 *
 *  - SUBMIT inserts the row, registers it in flight, starts running it, and
 *    hands back a response stream carrying the relay's own events — the
 *    client, including an old cached one, can't tell.
 *  - RUN is the media relay, driven with callbacks that checkpoint
 *    the job as it goes: `running` when the slot is granted, the enhanced
 *    prompt once written, the bridge's video job id once created.
 *  - COMMIT deletes the row in the same transaction that appends the result
 *    (or the durable error sibling). A crash either side of it therefore either
 *    re-runs the job or doesn't — never both, and never neither.
 *  - RESUME, once per process, re-registers every leftover row: the ones
 *    that were running first (they held the endpoint), then the queue in
 *    submission order. (That is the order they rejoin in; a job that must
 *    first redo prompt enhancement or load a source image can still be
 *    overtaken on the way to the endpoint gate by one that needn't, as at
 *    submit time.) A video that was rendering is REATTACHED — the bridge kept
 *    rendering it, so the runner resumes polling the same bridge job. Anything
 *    else that was running is re-run once, and failed as a normal error column
 *    if it is interrupted again; a reattached video whose bridge job was lost
 *    starts over under the same rule.
 *
 * Because resumed jobs go back into the same in-flight registry, everything
 * that reads it — the recovered grid and bubble, the sidebar dots, Stop, the
 * aggregate notification — works after a restart with no changes of its own.
 * What a resumed job does NOT have is a listener: its events go nowhere until
 * the client's recovery poll picks the result up, as it does for a generation
 * whose tab was closed.
 */

import type { Buffer } from 'node:buffer';
import { generateId } from '../util/id';
import { getEndpoint, getRegistry } from '../endpoints/registry';
import { parseModelId } from '../endpoints/model-id';
import { videoCancel } from '../endpoints/client';
import type { LoadedEndpoint } from '../endpoints/config';
import { getConversationMeta, setConversationAvatar } from '../db/queries/conversations';
import { getMessage } from '../db/queries/messages';
import { getDisabledAt } from '../db/queries/users';
import {
	consumeGenerationJob,
	deleteGenerationJob,
	insertGenerationJob,
	listGenerationJobs,
	markGenerationJobRunning,
	recordGenerationJobInterruption,
	requeueGenerationJob,
	setGenerationJobPrepared,
	setGenerationJobUpstreamId,
	type GenerationJobRow,
} from '../db/queries/generation-jobs';
import { loadMediaBytes } from '../media/data-url';
import { MediaNotAvailableError } from '../media/errors';
import { notifyFanoutCompleteIfLast } from '../messages/fanout-notify';
import {
	PHOTO_BRANCH_PREFIX,
	clearInFlight,
	DEFAULT_BRANCH,
	registerInFlight,
	type InFlightEntry,
} from '../streaming/in-flight';
import { runImageRelay } from '../streaming/image-relay';
import { runVideoRelay } from '../streaming/video-relay';
import {
	GenerationDiscardedError,
	type MediaRelayParams,
	type MediaRelaySink,
	type PreparedPrompt,
} from '../streaming/media-relay';
import { errorMessage, sseWriter, CANCELLED_MESSAGE } from '../streaming/sse-transport';
import type { PhotoOrigin, StreamErrorEvent } from '#lib/types/api.js';
import { createLogger } from '../log';
import { appendErrorSibling } from '../streaming/error-sibling';
import { recordModelEvent } from '../stats/model-stats';
import { getDb, type Tx } from '../db/client';
import {
	countComparisonResults,
	hasShownImage,
	insertMessageImage,
} from '../db/queries/message-images';
import { notifyConversationComplete } from '../push/notify';

const log = createLogger('generation-jobs');
const avatarLog = createLogger('avatar');

/** Whether a job draws a picture onto a reply (`message_images`) rather than
 *  into the thread. */
const drawsOntoReply = (o: JobOrigin) => o === 'photo' || o === 'portrait';

/**
 * What a generation is for. Decides everything the submitting route would
 * otherwise decide with closures, so a resumed job behaves exactly as it would
 * have:
 *
 *  - `send`: an ordinary single-model turn. Advances the leaf, runs the
 *    first-exchange title task, notifies on its own.
 *  - `fanout`: one branch of a multi-model grid. A pinned sibling; the grid's
 *    single "N ready" notification fires when the last branch settles.
 *  - `photo`: a texting photo, developed from one of a reply's `[photo: …]`.
 *    It lands ON the reply as a version (`message_images`), not as a message,
 *    so the thread never changes: no leaf to advance, nothing to supersede.
 *    Each is its own side errand, so several can draw at once — a comparison
 *    is just several, and notifies once, when the last one settles.
 *  - `portrait`: an avatar portrait, drawn from the reply that describes the
 *    assistant. Lands on that reply exactly as a photo does (with no marker),
 *    and a version that goes on show becomes the conversation's avatar.
 */
export type JobOrigin = GenerationJobRow['origin'];

/**
 * The inputs a job needs beyond its row's own columns. Resolved once, at
 * submit, and stored — so a job resumed after a restart runs with what the
 * user asked for then, not with whatever the model catalogue says now.
 *
 * A PERSISTED format that crosses versions: a job queued before an upgrade is
 * resumed by the new release. Add fields as optional; don't rename or repurpose
 * one without handling rows the previous release wrote.
 */
export interface GenerationJobParams {
	prompt: string;
	/** Input images for an edit / animation, by media id. */
	dispatchMediaIds: string[];
	/** Split-attachments provenance — see `MediaRelayParams.sourceMediaId`. */
	sourceMediaId: string | null;
	aspectRatio?: string;
	enhancementEnabled: boolean;
	promptStyle: string | null;
	promptHint: string | null;
	/** Persist as display-only (photos and portraits) — see the image relay. */
	displayOnly?: boolean;
	/** The texting photo this draws: the reply (also the job's anchor) and
	 *  which of its markers. */
	photo?: PhotoOrigin;
	/** One of a comparison's draws, by the id they share: they notify once,
	 *  together, and the pick counts their models (see `comparison_id`). */
	compareId?: string;
	/**
	 * Legacy, and read by nothing: the leaf a photo or portrait draw advanced
	 * from back when each was a message of its own. Kept because the field is
	 * persisted; the migrations turned those jobs into draws onto the reply.
	 */
	expectLeafMessageId?: string;
	/** The client's dispatched grid size, for the aggregate notification. */
	fanoutSize?: number;
}

export interface SubmitGenerationJob {
	userId: string;
	conversationId: string;
	anchorMessageId: string;
	kind: 'image' | 'video';
	origin: JobOrigin;
	modelId: string;
	fanoutIndex: number | null;
	params: GenerationJobParams;
}

/** How many times a job may be interrupted by a restart and still be re-run.
 *  One: a generation that dies twice is more likely the cause than a victim. */
const MAX_INTERRUPTIONS = 1;

/**
 * Before this, the leftover queue is re-registered from the first signed-in
 * request, whichever comes first. Matches the media purger's first sweep: late
 * enough that nothing opens the database at boot (see `adminBootstrapChecked`
 * in hooks.server.ts), early enough that an idle server picks its queue back up
 * without waiting for someone to open the app.
 */
const RESUME_DELAY_MS = 10_000;

const isFanoutOrigin = (o: JobOrigin) => o === 'fanout';

/** A sink with no listener — a resumed job's events go nowhere. */
const NO_LISTENER: MediaRelaySink = { write: () => {}, close: () => {} };

/**
 * Queue a generation and start running it. Returns the response stream the
 * submitting request serves: the relay's own event sequence, so nothing
 * downstream of the route can tell a job from a direct relay.
 *
 * The caller is responsible for any admission checks (the fan-out cap, a
 * parked comparison) — they must run synchronously right before this, because
 * this is where the job registers in flight, and it does so before returning.
 */
export function submitGenerationJob(input: SubmitGenerationJob): ReadableStream<Uint8Array> {
	// Resume BEFORE queueing anything new, so the leftover queue re-registers
	// ahead of work submitted after the restart (modulo the async pre-slot steps
	// noted in the header). A no-op once it has run.
	resumeGenerationJobs();

	const row: GenerationJobRow = {
		id: generateId(),
		userId: input.userId,
		conversationId: input.conversationId,
		anchorMessageId: input.anchorMessageId,
		kind: input.kind,
		origin: input.origin,
		modelId: input.modelId,
		fanoutIndex: input.fanoutIndex,
		state: 'queued',
		attempts: 0,
		paramsJson: JSON.stringify(input.params),
		preparedJson: null,
		upstreamJobId: null,
		createdAt: Date.now(),
		startedAt: null,
	};
	// The route resolved this endpoint moments ago; its absence here would be a
	// caller bug, not a state to recover from.
	const endpoint = endpointFor(row);
	if (!endpoint) throw new Error(`No endpoint for model "${row.modelId}"`);
	insertGenerationJob(row);
	const entry = register(row, endpoint);
	return new ReadableStream({
		start(controller) {
			return runJob(row, entry, sseWriter(controller));
		},
	});
}

/**
 * Whether this PROCESS has taken its leftover queue back — kept on `globalThis`
 * rather than in a module variable because it describes the process, not this
 * module instance. Under `pnpm dev` an edit re-evaluates this module; a fresh
 * `false` would then have the next resume read the rows of generations still
 * running in the old instance as leftovers, re-register them (aborting the
 * live ones, which share their registry keys) and run them again.
 */
const RESUMED = Symbol.for('glyphstream.generationJobs.resumed');
const processState = globalThis as typeof globalThis & { [RESUMED]?: boolean };

let resumeTimer: ReturnType<typeof setTimeout> | null = null;
/** Set by the shutdown hook: a draining process arms no new fallback timer. */
let shuttingDown = false;

/**
 * Re-register every job left over from a previous process. Idempotent: the
 * first call does the work, every later one returns immediately. Never throws —
 * a failure here must not take down the request that happened to trigger it.
 */
export function resumeGenerationJobs(): void {
	if (processState[RESUMED]) return;
	if (resumeTimer) clearTimeout(resumeTimer);
	resumeTimer = null;

	let rows: GenerationJobRow[];
	try {
		rows = listGenerationJobs();
		// Every row is resolved against the endpoint registry below. If config
		// can't be loaded right now, each per-row resolve would throw and be
		// logged as "could not resume" — with the queue marked resumed, so the
		// jobs would sit untouched until the next restart. Load it here instead, where
		// a failure takes the same not-resumed, retry-later path as a failed read.
		if (rows.length > 0) getRegistry();
	} catch (e) {
		// NOT marked resumed: the queue is still in the table and this process
		// hasn't taken it back. A transient failure (a busy database at boot, a
		// config file being edited) must not strand it until the next restart —
		// the fallback timer retries, as does the next submit.
		log.error('could not read the queue to resume it:', errorMessage(e));
		scheduleGenerationJobResume();
		return;
	}
	// Set once the read succeeded, and before anything below can re-enter.
	processState[RESUMED] = true;
	if (rows.length > 0) log.info(`resuming ${rows.length} generation(s)`);

	// Failed AFTER everything resumable is registered: a grid branch failing here
	// asks "am I the last of my grid?" of the registry, and must not find it empty
	// only because its siblings haven't been re-registered yet.
	const failures: Array<{ row: GenerationJobRow; message: string }> = [];
	// Interrupted jobs first: they held the endpoint when the process stopped, so
	// they go back to the front of the line rather than behind everything queued
	// after them. Stable, so submission order holds within each group.
	const ordered = [
		...rows.filter((r) => r.state === 'running'),
		...rows.filter((r) => r.state !== 'running'),
	];
	for (const found of ordered) {
		let row = found;
		try {
			// Disabling an account drops its queue; a row left over from before
			// a restart is dropped here instead.
			if (getDisabledAt(row.userId) !== null) {
				deleteGenerationJob(row.id);
				continue;
			}
			const endpoint = endpointFor(row);
			if (!endpoint) {
				failures.push({ row, message: `Model "${row.modelId}" is no longer configured` });
				continue;
			}
			// A video that was rendering on the bridge kept rendering while this
			// process was down: it is picked up where it is (see `runJob`), not
			// re-run, so it costs no interruption. Its row is left exactly as it was.
			if (row.state === 'running' && !isReattachable(row)) {
				// It was generating when the process died, and there is nothing
				// upstream to pick back up — an image is one blocking call, and a video
				// with no recorded job id never got as far as creating one.
				const attempts = row.attempts + 1;
				if (attempts > MAX_INTERRUPTIONS) {
					failures.push({ row, message: 'Generation was interrupted by a server restart' });
					continue;
				}
				requeueGenerationJob(row.id, attempts);
				row = { ...row, state: 'queued', attempts, startedAt: null, upstreamJobId: null };
			}
			const entry = register(row, endpoint);
			// The queue wait counts from when the user asked, not from the restart.
			entry.startedAt = row.createdAt;
			// `runJob` is built not to reject, but nothing awaits this run: a
			// rejection that slipped through would be unhandled, which is fatal.
			runJob(row, entry, NO_LISTENER).catch((e: unknown) =>
				log.error(`resumed job ${row.id} failed:`, errorMessage(e)),
			);
		} catch (e) {
			log.error(`could not resume job ${row.id}:`, errorMessage(e));
		}
	}
	for (const { row, message } of failures) {
		try {
			failAtResume(row, message);
		} catch (e) {
			log.error(`could not fail job ${row.id}:`, errorMessage(e));
		}
	}
}

/** Arm the fallback resume for a server nobody visits. Called once at boot. */
export function scheduleGenerationJobResume(): void {
	if (processState[RESUMED] || resumeTimer || shuttingDown) return;
	resumeTimer = setTimeout(resumeGenerationJobs, RESUME_DELAY_MS);
	// Must not hold a shutting-down process open on its own.
	resumeTimer.unref?.();
}

/** Disarm the fallback resume for good — the shutdown hook. A failed read
 *  during the drain won't re-arm it. Queued rows stay put. */
export function stopGenerationJobResume(): void {
	shuttingDown = true;
	if (resumeTimer) clearTimeout(resumeTimer);
	resumeTimer = null;
}

/** Test-only: forget that this process has resumed. */
export function resetGenerationJobsForTests(): void {
	stopGenerationJobResume();
	comparing.clear();
	closedComparisons.clear();
	shuttingDown = false;
	processState[RESUMED] = false;
}

function register(row: GenerationJobRow, endpoint: LoadedEndpoint): InFlightEntry {
	const entry = registerInFlight(
		row.conversationId,
		endpoint,
		// A single send takes the conversation's default slot, superseding its
		// predecessor. Grid branches and pictures drawn onto a reply coexist, so
		// each is keyed by its job.
		row.origin === 'send'
			? DEFAULT_BRANCH
			: drawsOntoReply(row.origin)
				? `${PHOTO_BRANCH_PREFIX}${row.id}`
				: row.id,
		row.kind,
		row.modelId,
		parseParams(row).sourceMediaId,
		// A photo or portrait isn't part of the conversation's turn:
		// recovery, the grid and the aggregate notification must not count it.
		!isBackgroundDraw(row.origin),
	);
	const key = comparisonKey(row, parseParams(row));
	if (key) comparing.set(key, (comparing.get(key) ?? 0) + 1);
	// A reattached video is rendering on the bridge from the moment it's back in
	// flight — not only once it regains its slot, which is when the relay would
	// otherwise report the id. Stop and conversation delete cancel the bridge job
	// by this field, so without it a Stop while the job waits in line (a paused
	// endpoint, say) would leave the render running with nothing to collect it.
	if (isReattachable(row)) entry.videoJobId = row.upstreamJobId!;
	return entry;
}

/** Best-effort cancel of the bridge job a reattachable row was rendering — for
 *  the exits that end the job without the relay ever reaching it. */
function releaseUpstreamJob(row: GenerationJobRow): void {
	const endpoint = endpointFor(row);
	if (!endpoint || !isReattachable(row)) return;
	void videoCancel(endpoint, row.upstreamJobId!).catch(() => {});
}

/** A video that was rendering on the bridge when the process stopped, whose
 *  bridge job can be asked for again rather than re-run. */
function isReattachable(row: GenerationJobRow): boolean {
	return row.state === 'running' && row.kind === 'video' && row.upstreamJobId !== null;
}

function endpointFor(row: GenerationJobRow): LoadedEndpoint | undefined {
	const parsed = parseModelId(row.modelId);
	return parsed ? getEndpoint(parsed.endpointId) : undefined;
}

/**
 * A draw the user backgrounds rather than waits on — a texting photo or an
 * avatar portrait. Never killed by a chat send, and not a turn: recovery, the
 * grid and the aggregate notification must not count it. Each takes its own
 * slot, so several draw at once and none supersedes another.
 */
function isBackgroundDraw(origin: JobOrigin): boolean {
	return drawsOntoReply(origin);
}

/** Where a photo or portrait lands: as a version on its reply (of its marker,
 *  for a photo), or — for a failure — as the failed attempt shown until the
 *  next one. A single draw goes on show; a comparison's only takes the stage if
 *  nothing holds it. Returns whether it went on show. */
function landOnReply(
	tx: Tx,
	row: GenerationJobRow,
	params: GenerationJobParams,
	outcome: { mediaId: string } | { error: string },
): boolean {
	const markerIndex = params.photo?.index ?? null;
	const messageId = row.anchorMessageId;
	const now = Date.now();
	const landed = 'mediaId' in outcome;
	const key = comparisonKey(row, params);
	const closed = !!key && closedComparisons.has(key);
	// A comparison already picked from: what lands is a plain version, not a
	// contender — and a failure is nothing to keep, being neither a result to
	// compare nor news about the picture the user chose.
	if (closed && !landed) return false;
	const compareId = key && !closed ? params.compareId! : null;
	const shown = landed && (!key || (!!compareId && !hasShownImage(tx, messageId, markerIndex)));
	insertMessageImage(tx, {
		id: generateId(),
		userId: row.userId,
		conversationId: row.conversationId,
		messageId,
		kind: row.origin === 'portrait' ? 'portrait' : 'photo',
		markerIndex,
		mediaId: landed ? outcome.mediaId : null,
		modelId: row.modelId,
		error: landed ? null : outcome.error,
		shownAt: shown ? now : null,
		// On a failure too, so the comparison's other results don't clear it.
		comparisonId: compareId,
		createdAt: now,
	});
	return shown;
}

function parseParams(row: GenerationJobRow): GenerationJobParams {
	return JSON.parse(row.paramsJson) as GenerationJobParams;
}

/**
 * Run one job to completion. Never rejects: every outcome — success, failure,
 * Stop, a vanished anchor — ends with the row gone and the registry cleared.
 */
async function runJob(
	row: GenerationJobRow,
	entry: InFlightEntry,
	sink: MediaRelaySink,
): Promise<void> {
	let settled = false;
	const params = parseParams(row);
	// Set by the landing, read once the media has persisted (see `onMediaPersisted`).
	let faceOnLand = false;
	// Clears the registry and, for a grid branch, lets the last one to settle fire
	// the aggregate "N ready". Idempotent, because the relay calls it from its own
	// `finally` and this function calls it again from its own.
	//
	// Guarded: it runs from `finally` blocks, and the notification reads the DB.
	// A throw there would reject a run nobody awaits (a resumed job's), which
	// Node treats as fatal — a lost notification is not worth the process.
	const settle = () => {
		if (settled) return;
		settled = true;
		try {
			clearInFlight(row.conversationId, entry);
			if (drawsOntoReply(row.origin)) notifyComparisonIfLast(row, params);
			if (isFanoutOrigin(row.origin)) {
				notifyFanoutCompleteIfLast({
					conversationId: row.conversationId,
					userId: row.userId,
					userMessageId: row.anchorMessageId,
					conversationTitle: getConversationMeta(row.conversationId, row.userId)?.title ?? null,
					modality: row.kind,
					fanoutSize: params.fanoutSize,
				});
			}
		} catch (e) {
			log.error(`could not settle job ${row.id}:`, errorMessage(e));
		}
	};

	try {
		const meta = getConversationMeta(row.conversationId, row.userId);
		const anchor = meta ? getMessage(row.conversationId, row.anchorMessageId) : null;
		// Its conversation or anchor is gone. The FK cascade normally takes the row
		// with it; this is the window where the delete landed after the read.
		if (!meta || !anchor) {
			// Nothing will collect a bridge job this row was still rendering.
			releaseUpstreamJob(row);
			sink.write({ type: 'error', message: CANCELLED_MESSAGE } satisfies StreamErrorEvent);
			sink.close();
			return;
		}
		const endpoint = endpointFor(row);
		const parsed = parseModelId(row.modelId);
		if (!endpoint || !parsed) {
			failBeforeRun(row, params, `Model "${row.modelId}" is no longer configured`, sink);
			return;
		}

		const common: MediaRelayParams = {
			conversationId: row.conversationId,
			userId: row.userId,
			conversationTitle: meta.title,
			endpoint,
			storedModelId: row.modelId,
			userMessage: anchor,
			sourceMediaId: params.sourceMediaId,
			abortSignal: entry.controller.signal,
			advanceActiveLeaf: !isFanoutOrigin(row.origin),
			fanoutIndex: row.fanoutIndex,
			// A grid runs the title task once, from /prepare; a photo or portrait is
			// a side errand in a conversation that already has a title.
			suppressTitleTask: row.origin !== 'send',
			// A grid fires one aggregate notification instead of one per branch,
			// and so does a photo or portrait comparison.
			suppressNotify: isFanoutOrigin(row.origin) || !!params.compareId,
			inFlight: entry,
			preparedPrompt: row.preparedJson
				? (JSON.parse(row.preparedJson) as PreparedPrompt)
				: // A reattached job is already rendering: its prompt was decided before
					// the restart, so don't run enhancement again for a job it can't
					// change. (Enhancement that did change it was checkpointed above.)
					isReattachable(row)
					? { effectivePrompt: params.prompt, originalPrompt: null }
					: undefined,
			onPromptPrepared: (prepared) => setGenerationJobPrepared(row.id, JSON.stringify(prepared)),
			onGenerationStarted: () => {
				// The row is gone: its branch or conversation was deleted while it
				// waited in line. Don't spend the GPU on a result with nowhere to go.
				if (!markGenerationJobRunning(row.id, Date.now())) entry.controller.abort();
			},
			persistWith: (tx) => {
				if (!consumeGenerationJob(tx, row.id)) throw new GenerationDiscardedError();
			},
			landOn: drawsOntoReply(row.origin)
				? (tx, outcome) => {
						// A comparison's portrait may take the stage on its reply but
						// never the face: that's the pick's to set (the photos PATCH).
						faceOnLand =
							landOnReply(tx, row, params, outcome) &&
							row.origin === 'portrait' &&
							!params.compareId;
					}
				: undefined,
			// A single portrait that went on show is the conversation's face —
			// after the commit, so a face never points at a version that rolled
			// back.
			onMediaPersisted:
				row.origin === 'portrait'
					? (mediaId) => {
							if (!faceOnLand) return;
							const result = setConversationAvatar(row.conversationId, row.userId, mediaId);
							// Both reasons are races (the conversation deleted, or the media
							// reaped, between persist and now) — worth a log line, not a
							// failure of a generation that otherwise worked.
							if (!result.ok) {
								avatarLog.warn(
									`could not apply portrait to ${row.conversationId}: ${result.reason}`,
								);
							}
						}
					: undefined,
			onGenerationSettled: () => clearInFlight(row.conversationId, entry),
			onComplete: settle,
		};

		if (row.kind === 'image') {
			await runImageRelay(
				{
					...common,
					upstreamModelId: parsed.upstreamId,
					prompt: params.prompt,
					dispatchMediaIds: params.dispatchMediaIds,
					sourceMediaId: params.sourceMediaId,
					promptStyle: params.promptStyle,
					promptHint: params.promptHint,
					enhancementEnabled: params.enhancementEnabled,
					aspectRatio: params.aspectRatio,
					displayOnly: params.displayOnly,
				},
				sink,
			);
			return;
		}

		// I2V: the reference frame is loaded here, at run time, rather than by the
		// route — a resumed job has no route. Only one reference is honored: the
		// /v1/videos spec is single-reference.
		//
		// Not for a reattached job: its bridge job already has the reference, and
		// loading it up front would only delay it rejoining the line (letting later
		// jobs overtake a video that is ALREADY rendering) — or, if the image has
		// since been deleted, throw away a nearly finished render. It's loaded
		// lazily instead, if the job has to start over.
		const referenceId = params.dispatchMediaIds[0];
		const reattaching = isReattachable(row);
		let inputReference: { bytes: Buffer; contentType: string } | undefined;
		if (referenceId !== undefined && !reattaching) {
			try {
				const loaded = await loadMediaBytes(params.dispatchMediaIds[0], row.userId);
				inputReference = { bytes: loaded.bytes, contentType: loaded.contentType };
			} catch (e) {
				if (!(e instanceof MediaNotAvailableError)) throw e;
				failBeforeRun(row, params, 'The source image was deleted and is no longer available', sink);
				return;
			}
		}
		await runVideoRelay(
			{
				...common,
				prompt: params.prompt,
				inputReference,
				loadInputReference:
					referenceId !== undefined && reattaching
						? async () => {
								const loaded = await loadMediaBytes(referenceId, row.userId);
								return { bytes: loaded.bytes, contentType: loaded.contentType };
							}
						: undefined,
				promptStyle: params.promptStyle,
				promptHint: params.promptHint,
				enhancementEnabled: params.enhancementEnabled,
				aspectRatio: params.aspectRatio,
				// Recorded so Stop can DELETE the bridge job, and so a restart can pick
				// it back up (see resume).
				onJobId: (jobId) => {
					entry.videoJobId = jobId;
					setGenerationJobUpstreamId(row.id, jobId);
				},
				reattach: isReattachable(row)
					? {
							upstreamJobId: row.upstreamJobId!,
							// The bridge lost it (it restarted too): starting over IS a re-run,
							// so it spends the job's one interruption — or fails it.
							onLost: () => {
								const attempts = row.attempts + 1;
								if (attempts > MAX_INTERRUPTIONS) return false;
								recordGenerationJobInterruption(row.id, attempts);
								return true;
							},
						}
					: undefined,
			},
			sink,
		);
		// A reattached job that ended without ever regaining its slot — superseded
		// by a newer send while it waited, or a failed acquire — never reached the
		// relay's own cancel, and superseding aborts without one. The bridge is
		// still rendering it for nobody.
		if (entry.generationStartedAt === null) releaseUpstreamJob(row);
	} catch (e) {
		// The relay turns every generation failure into an event; reaching here
		// means something outside it broke (a DB error, a malformed row).
		log.error(`job ${row.id} failed:`, errorMessage(e));
		// Whatever bridge job this run held — reattached, or created here — has
		// nobody left to collect it once the row is deleted below.
		const endpoint = endpointFor(row);
		if (endpoint && entry.videoJobId) {
			void videoCancel(endpoint, entry.videoJobId).catch(() => {});
		}
		// Leave a durable error column, as the relay and failBeforeRun do. An SSE
		// frame alone reaches only a client still listening — a resumed job has
		// none, and a fan-out grid rebuilt from the database would just lose the
		// column. A no-op (undefined) if the relay already committed an outcome.
		const message = errorMessage(e);
		const messageId = persistFailure(row, params, message);
		sink.write({ type: 'error', message, messageId } satisfies StreamErrorEvent);
		sink.close();
	} finally {
		// Every exit that didn't commit an outcome — Stop, a discarded result, a
		// crash out of the relay — still owes the row its deletion. A no-op after a
		// commit, which already consumed it.
		try {
			deleteGenerationJob(row.id);
		} catch (e) {
			log.error(`could not delete job ${row.id}:`, errorMessage(e));
		}
		settle();
	}
}

/** Fail a job before the relay ran: a durable error column, like any failure. */
function failBeforeRun(
	row: GenerationJobRow,
	params: GenerationJobParams,
	message: string,
	sink: MediaRelaySink,
): void {
	const messageId = persistFailure(row, params, message);
	sink.write({ type: 'error', message, messageId } satisfies StreamErrorEvent);
	sink.close();
}

/** A leftover job that can't be resumed — failed as an error column instead. */
function failAtResume(row: GenerationJobRow, message: string): void {
	persistFailure(row, parseParams(row), message);
	// A grid branch failing here may be the last of its grid.
	if (isFanoutOrigin(row.origin)) {
		notifyFanoutCompleteIfLast({
			conversationId: row.conversationId,
			userId: row.userId,
			userMessageId: row.anchorMessageId,
			conversationTitle: getConversationMeta(row.conversationId, row.userId)?.title ?? null,
			modality: row.kind,
			fanoutSize: parseParams(row).fanoutSize,
		});
	}
}

/**
 * Append the durable error sibling for a job that failed outside the relay,
 * consuming the job in the same transaction. Returns the row's id, or undefined
 * when the job was already gone (its anchor deleted) and nothing was written.
 */
function persistFailure(
	row: GenerationJobRow,
	params: GenerationJobParams,
	message: string,
): string | undefined {
	try {
		if (drawsOntoReply(row.origin)) {
			getDb().transaction((tx) => {
				if (!consumeGenerationJob(tx, row.id)) throw new GenerationDiscardedError();
				landOnReply(tx, row, params, { error: message });
				recordModelEvent(row.modelId, 'failed', { userId: row.userId, tx });
			});
			return undefined;
		}
		return appendErrorSibling({
			conversationId: row.conversationId,
			parentMessageId: row.anchorMessageId,
			message,
			sourceMediaId: params.sourceMediaId,
			modelUsed: row.modelId,
			advanceActiveLeaf: !isFanoutOrigin(row.origin),
			fanoutIndex: row.fanoutIndex,
			inTransaction: (tx) => {
				if (!consumeGenerationJob(tx, row.id)) throw new GenerationDiscardedError();
				recordModelEvent(row.modelId, 'failed', { userId: row.userId, tx });
			},
		});
	} catch (e) {
		if (!(e instanceof GenerationDiscardedError)) {
			log.warn(`could not persist failure for ${row.id}:`, errorMessage(e));
		}
		deleteGenerationJob(row.id);
		return undefined;
	}
}

/**
 * The draws of each photo comparison still to settle, by `reply:comparison` — so
 * the last one to settle sends the comparison's one notification. In memory
 * and synchronous: a draw counts itself in when it registers (at submit or at
 * resume) and out when it settles, so two finishing together can't both
 * believe they were last, as reading the job table after the fact would.
 */
const comparing = new Map<string, number>();

/**
 * Comparisons picked from while some of their draws were still out. Those
 * land afterwards as plain versions — off the stage the pick set, out of the
 * closed comparison (a later pick must not count it again), and without a
 * "ready" notification for a comparison the user has already resolved.
 * Cleared when the last of them settles.
 */
const closedComparisons = new Set<string>();

function comparisonKey(row: GenerationJobRow, params: GenerationJobParams): string | null {
	return params.compareId && drawsOntoReply(row.origin)
		? `${row.anchorMessageId}:${params.compareId}`
		: null;
}

/** A photo or portrait comparison was picked from (see `closedComparisons`). */
export function closePhotoComparison(messageId: string, compareId: string): void {
	const key = `${messageId}:${compareId}`;
	if (comparing.has(key)) closedComparisons.add(key);
}

/**
 * The one notification for a photo or portrait comparison, from whichever of
 * its draws settles last. Says nothing if none of them produced a picture.
 */
function notifyComparisonIfLast(row: GenerationJobRow, params: GenerationJobParams): void {
	const key = comparisonKey(row, params);
	if (!key) return;
	const left = (comparing.get(key) ?? 1) - 1;
	if (left > 0) {
		comparing.set(key, left);
		return;
	}
	comparing.delete(key);
	// Picked from already: the user has what they came for.
	if (closedComparisons.delete(key)) return;
	const sourceMessageId = row.anchorMessageId;
	// The comparison's own results, by its id — not by timing, which a re-roll
	// started after others had landed would get wrong.
	const developed = countComparisonResults(row.userId, sourceMessageId, params.compareId!);
	if (developed === 0) return;
	const noun = row.origin === 'portrait' ? 'portrait' : 'photo';
	void notifyConversationComplete({
		userId: row.userId,
		conversationId: row.conversationId,
		assistantMessageId: sourceMessageId,
		conversationTitle:
			getConversationMeta(row.conversationId, row.userId)?.title ?? 'New conversation',
		previewText: '',
		modality: 'image',
		summary: developed === 1 ? `1 ${noun} ready` : `${developed} ${noun}s ready`,
	}).catch((e: unknown) => log.warn('notify failed:', errorMessage(e)));
}
