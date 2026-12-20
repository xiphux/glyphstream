/**
 * Durable media generation jobs — `server/generation/jobs.ts`.
 *
 * The property the whole module exists for: a generation that was queued or
 * running when GlyphStream stopped comes back when it starts again, exactly
 * once. "After a restart" here is what a new process sees: a fresh gate, an
 * empty in-flight registry and a runner that hasn't resumed, with rows a
 * previous process left in the database (see `leftover`).
 *
 * Real in-memory DB, real gate, real relay; the upstream client, the persister
 * and the media link are mocked, as in image-relay.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { Buffer } from 'node:buffer';
import { Readable } from 'node:stream';
import { setDbForTests } from '#lib/server/db/client.js';
import { createTestDb, closeTestDb, type TestDB } from './_helpers/test-db';
import { seedUser } from './_helpers/seed';

const mocks = vi.hoisted(() => ({
	testDb: null as unknown as TestDB,
	imageGeneration: vi.fn(),
	videoCreate: vi.fn(),
	videoStatus: vi.fn(),
	videoFetchContent: vi.fn(),
	videoCancel: vi.fn(),
	persistGeneratedImage: vi.fn(),
	/** Set to make loadMediaBytes fail the way an unreadable store would. */
	loadMediaBytesError: null as Error | null,
	/** Set to make the endpoint registry fail the way a broken config.toml does. */
	configError: null as Error | null,
	persistGeneratedVideo: vi.fn(),
	linkMessageMedia: vi.fn(),
	notify: vi.fn(async () => {}),
	getImageEnhancerModel: vi.fn(),
	enhancePrompt: vi.fn(),
	notifyFanout: vi.fn(),
	unlinkMediaFiles: vi.fn(async () => {}),
	endpoint: null as unknown as import('#lib/server/endpoints/config.js').LoadedEndpoint | undefined,
}));

vi.mock('#lib/server/endpoints/client.js', async (orig) => ({
	...(await orig<typeof import('#lib/server/endpoints/client.js')>()),
	imageGeneration: mocks.imageGeneration,
	videoCreate: mocks.videoCreate,
	videoStatus: mocks.videoStatus,
	videoFetchContent: mocks.videoFetchContent,
	videoCancel: mocks.videoCancel,
}));
vi.mock('#lib/server/endpoints/registry.js', () => ({
	getEndpoint: (id: string) => {
		if (mocks.configError) throw mocks.configError;
		return mocks.endpoint?.id === id ? mocks.endpoint : undefined;
	},
	getRegistry: () => {
		if (mocks.configError) throw mocks.configError;
		return new Map(mocks.endpoint ? [[mocks.endpoint.id, mocks.endpoint]] : []);
	},
}));
vi.mock('#lib/server/media/persister.js', () => ({
	persistGeneratedImage: mocks.persistGeneratedImage,
	persistGeneratedVideo: mocks.persistGeneratedVideo,
}));
vi.mock('#lib/server/db/queries/media.js', async (orig) => ({
	...(await orig<typeof import('#lib/server/db/queries/media.js')>()),
	linkMessageMedia: mocks.linkMessageMedia,
}));
vi.mock('#lib/server/push/notify.js', () => ({ notifyConversationComplete: mocks.notify }));
vi.mock('#lib/server/media/data-url.js', async (orig) => {
	const real = await orig<typeof import('#lib/server/media/data-url.js')>();
	return {
		...real,
		loadMediaBytes: (...args: Parameters<typeof real.loadMediaBytes>) =>
			mocks.loadMediaBytesError
				? Promise.reject(mocks.loadMediaBytesError)
				: real.loadMediaBytes(...args),
	};
});
vi.mock('#lib/server/media/disk-store.js', () => ({ unlinkMediaFiles: mocks.unlinkMediaFiles }));
vi.mock('#lib/server/messages/fanout-notify.js', () => ({
	notifyFanoutCompleteIfLast: mocks.notifyFanout,
}));
vi.mock('#lib/server/tasks/title-task-runner.js', () => ({
	startTitleTaskIfFirstExchange: vi.fn(() => Promise.resolve(null)),
	raceTitle: vi.fn(async (p: Promise<string | null>) => p),
}));
vi.mock('#lib/server/tasks/image-enhancer-model.js', () => ({
	getImageEnhancerModel: mocks.getImageEnhancerModel,
}));
vi.mock('#lib/server/streaming/prompt-enhancer.js', () => ({
	enhancePrompt: mocks.enhancePrompt,
}));

import {
	createConversation,
	deleteConversation,
	setFanoutParent,
} from '#lib/server/db/queries/conversations.js';
import { getFanoutRecoveryState } from '#lib/server/messages/fanout-recovery.js';
import { appendMessage, getSiblingAssistants } from '#lib/server/db/queries/messages.js';
import {
	conversations,
	generationJobs,
	media,
	messageImages,
	messages,
} from '#lib/server/db/schema.js';
import { insertMedia } from '#lib/server/db/queries/media.js';
import { insertGenerationJob } from '#lib/server/db/queries/generation-jobs.js';
import { setUserDisabled } from '#lib/server/db/queries/users.js';
import {
	listImagesForMessages,
	resolveComparison,
	showMessageImage,
} from '#lib/server/db/queries/message-images.js';
import {
	resetEndpointGatesForTests,
	setResourceGroupPaused,
} from '#lib/server/endpoints/concurrency.js';
import type { LoadedEndpoint } from '#lib/server/endpoints/config.js';
import {
	closePhotoComparison,
	resetGenerationJobsForTests,
	resumeGenerationJobs,
	scheduleGenerationJobResume,
	stopGenerationJobResume,
	submitGenerationJob,
	type SubmitGenerationJob,
} from '#lib/server/generation/jobs.js';
import { cancelInFlightGenerations } from '#lib/server/streaming/cancel.js';
import {
	registerInFlight,
	getInFlightEntries,
	getInFlightGeneratingSince,
	photoDrawsInFlight,
	getInFlightSince,
	resetInFlight,
} from '#lib/server/streaming/in-flight.js';
import { UpstreamError } from '#lib/server/endpoints/client.js';
import type { StreamEvent } from '#lib/types/api.js';

function endpoint(maxConcurrent = 1): LoadedEndpoint {
	return {
		id: 'bridge',
		resourceGroup: 'bridge',
		resourceGroupMaxConcurrent: maxConcurrent,
		release: null,
		displayName: 'Bridge',
		baseUrl: 'http://localhost/v1',
		apiKey: null,
		requestTimeoutSeconds: 120,
		providerQuirk: 'passthrough',
		groupBy: 'endpoint',
		supportsTools: false,
		maxConcurrent,
		contextWindow: null,
		modelContextWindows: {},
		modelPromptStyles: {},
		modelPromptHints: {},
	};
}

beforeEach(() => {
	mocks.testDb = createTestDb();
	mocks.endpoint = endpoint();
	mocks.imageGeneration.mockReset().mockResolvedValue({ data: [{ url: 'http://img/out.png' }] });
	mocks.persistGeneratedImage.mockReset().mockResolvedValue({ id: 'media-out', dimensions: null });
	// A job that is already done when first asked, so no test waits on the poll
	// loop's real backoff.
	mocks.videoCreate
		.mockReset()
		.mockResolvedValue({ id: 'fresh-job', status: 'completed', progress: 100 });
	mocks.videoStatus
		.mockReset()
		.mockResolvedValue({ id: 'bridge-1', status: 'completed', progress: 100 });
	mocks.videoFetchContent.mockReset().mockImplementation(async () => ({
		stream: Readable.from(Buffer.from([0, 1, 2])),
		contentType: 'video/mp4',
	}));
	mocks.videoCancel.mockReset().mockResolvedValue(undefined);
	mocks.persistGeneratedVideo.mockReset().mockResolvedValue('vid-out');
	mocks.linkMessageMedia.mockReset();
	mocks.notify.mockReset().mockResolvedValue(undefined);
	mocks.getImageEnhancerModel.mockReset().mockReturnValue(null);
	mocks.enhancePrompt.mockReset();
	mocks.notifyFanout.mockReset();
	mocks.unlinkMediaFiles.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
	resetGenerationJobsForTests();
	resetEndpointGatesForTests();
	resetInFlight();
	closeTestDb();
});

let leftoverSeq = 0;
/**
 * A row a previous process left behind. Written directly rather than by
 * submitting and "restarting": a submitted job's run is still alive in THIS
 * process, and a real restart has no such survivor to race the resumed copy.
 */
function leftover(
	s: ReturnType<typeof seed>,
	over: Partial<typeof generationJobs.$inferInsert> & { prompt?: string } = {},
) {
	const { prompt, ...cols } = over;
	insertGenerationJob({
		id: `left-${++leftoverSeq}`,
		userId: s.user.id,
		conversationId: s.conv.id,
		anchorMessageId: s.userMessage.id,
		kind: 'image',
		origin: 'send',
		modelId: 'bridge::sdxl',
		fanoutIndex: null,
		paramsJson: JSON.stringify({ ...job(s).params, prompt: prompt ?? 'a cat' }),
		createdAt: Date.now(),
		...cols,
	});
}

function seed(prompt = 'a cat') {
	const user = seedUser();
	const conv = createConversation({
		userId: user.id,
		endpointId: 'bridge',
		modelId: 'bridge::sdxl',
		modelKind: 'image',
	});
	const userMessage = appendMessage({
		conversationId: conv.id,
		parentMessageId: null,
		role: 'user',
		parts: [{ type: 'text', text: prompt }],
	});
	return { user, conv, userMessage };
}

function job(
	s: ReturnType<typeof seed>,
	over: Partial<SubmitGenerationJob> = {},
): SubmitGenerationJob {
	return {
		userId: s.user.id,
		conversationId: s.conv.id,
		anchorMessageId: s.userMessage.id,
		kind: 'image',
		origin: 'send',
		modelId: 'bridge::sdxl',
		fanoutIndex: null,
		params: {
			prompt: 'a cat',
			dispatchMediaIds: [],
			sourceMediaId: null,
			enhancementEnabled: false,
			promptStyle: null,
			promptHint: null,
		},
		...over,
	};
}

function jobRows() {
	return mocks.testDb.select().from(generationJobs).all();
}

async function drain(stream: ReadableStream<Uint8Array>): Promise<StreamEvent[]> {
	const events: StreamEvent[] = [];
	const reader = stream.getReader();
	const dec = new TextDecoder();
	let buf = '';
	for (;;) {
		const { value, done } = await reader.read();
		if (done) break;
		buf += dec.decode(value, { stream: true });
		let idx: number;
		while ((idx = buf.indexOf('\n\n')) !== -1) {
			const line = buf
				.slice(0, idx)
				.split('\n')
				.find((l) => l.startsWith('data: '));
			buf = buf.slice(idx + 2);
			if (line) events.push(JSON.parse(line.slice(6)) as StreamEvent);
		}
	}
	return events;
}

async function until(cond: () => boolean, what: string, timeoutMs = 1000) {
	for (let i = 0; i < timeoutMs / 5; i++) {
		if (cond()) return;
		await new Promise((r) => setTimeout(r, 5));
	}
	throw new Error(`timed out waiting for ${what}`);
}

describe('a submitted job', () => {
	it('streams the relay events, lands the result, and leaves no row behind', async () => {
		const s = seed();
		const events = await drain(submitGenerationJob(job(s)));
		expect(events.map((e) => e.type)).toEqual(['start', 'done']);
		const [result] = getSiblingAssistants(s.conv.id, s.userMessage.id);
		expect(result.parts).toEqual([{ type: 'image', mediaId: 'media-out' }]);
		expect(jobRows()).toEqual([]);
		expect(getInFlightSince(s.conv.id)).toBeNull();
	});

	it('persists a failure as an error column, and leaves no row behind', async () => {
		const s = seed();
		mocks.imageGeneration.mockRejectedValue(new Error('upstream exploded'));
		const events = await drain(submitGenerationJob(job(s)));
		expect(events.at(-1)).toMatchObject({ type: 'error', message: 'upstream exploded' });
		const [result] = getSiblingAssistants(s.conv.id, s.userMessage.id);
		expect(result.parts[0]).toMatchObject({ type: 'error', message: 'upstream exploded' });
		expect(jobRows()).toEqual([]);
	});

	it('persists an error column when the job fails outside the relay', async () => {
		// The relay turns generation failures into events and error rows; a failure
		// before it runs (here: the image-to-video source can't be read for a
		// reason other than having been deleted) needs a row too. With only an SSE
		// frame, a client that wasn't listening — a resumed job, a fan-out branch
		// whose grid is rebuilt from the database — finds the column simply gone.
		const s = seed();
		mocks.loadMediaBytesError = new Error('store unreadable');
		const events = await drain(
			submitGenerationJob(
				job(s, {
					kind: 'video',
					modelId: 'bridge::wan',
					params: { ...job(s).params, dispatchMediaIds: ['src-1'] },
				}),
			),
		);
		mocks.loadMediaBytesError = null;
		const [result] = getSiblingAssistants(s.conv.id, s.userMessage.id);
		expect(result?.parts[0]).toMatchObject({ type: 'error', message: 'store unreadable' });
		expect(events.at(-1)).toMatchObject({ type: 'error', messageId: result.id });
		expect(jobRows()).toEqual([]);
	});

	it('is a row while it waits, and Stop removes it', async () => {
		const s = seed();
		setResourceGroupPaused(endpoint(), true);
		const stream = submitGenerationJob(job(s));
		expect(jobRows()).toHaveLength(1);
		expect(jobRows()[0].state).toBe('queued');

		getInFlightEntries(s.conv.id)[0].controller.abort();
		const events = await drain(stream);
		expect(events.at(-1)).toMatchObject({ type: 'error', message: 'Cancelled' });
		expect(jobRows()).toEqual([]);
		expect(getSiblingAssistants(s.conv.id, s.userMessage.id)).toEqual([]);
	});

	it('is marked running once its slot is granted', async () => {
		const s = seed();
		let release!: () => void;
		mocks.imageGeneration.mockReturnValue(
			new Promise((r) => {
				release = () => r({ data: [{ url: 'http://img/out.png' }] });
			}),
		);
		const stream = submitGenerationJob(job(s));
		await until(() => jobRows()[0]?.state === 'running', 'the job to start');
		expect(jobRows()[0].startedAt).not.toBeNull();
		release();
		await drain(stream);
	});

	it('checkpoints the enhanced prompt so a resumed run needn’t redo it', async () => {
		const s = seed();
		setResourceGroupPaused(endpoint(), true);
		// On its own endpoint — the image endpoint is paused.
		mocks.getImageEnhancerModel.mockReturnValue({
			endpoint: { ...endpoint(), id: 'utility', resourceGroup: 'utility' },
			upstreamId: 'gemma',
		});
		mocks.enhancePrompt.mockResolvedValue({ enhanced: 'a regal cat, oil painting', changed: true });
		void submitGenerationJob(job(s, { params: { ...job(s).params, enhancementEnabled: true } }));
		await until(() => jobRows()[0]?.preparedJson !== null, 'the enhancement checkpoint');
		expect(JSON.parse(jobRows()[0].preparedJson!)).toEqual({
			effectivePrompt: 'a regal cat, oil painting',
			originalPrompt: 'a cat',
		});
	});
});

describe('after a restart', () => {
	it('resumes a queued job and completes it', async () => {
		const s = seed();
		leftover(s);

		resumeGenerationJobs();
		// Back in flight straight away, so a page load sees it as queued.
		expect(getInFlightSince(s.conv.id)).not.toBeNull();
		await until(() => jobRows().length === 0, 'the resumed job to finish');
		const [result] = getSiblingAssistants(s.conv.id, s.userMessage.id);
		expect(result.parts).toEqual([{ type: 'image', mediaId: 'media-out' }]);
		expect(mocks.imageGeneration).toHaveBeenCalledOnce();
	});

	it("drops a disabled account's job instead of running it", () => {
		const s = seed();
		leftover(s);
		setUserDisabled(s.user.id, true);

		resumeGenerationJobs();
		expect(getInFlightSince(s.conv.id)).toBeNull();
		expect(jobRows()).toEqual([]);
		expect(getSiblingAssistants(s.conv.id, s.userMessage.id)).toEqual([]);
		expect(mocks.imageGeneration).not.toHaveBeenCalled();
	});

	it('resumes jobs in the order they were submitted', async () => {
		const a = seed('first');
		const b = seed('second');
		// Same millisecond, as a grid's branches can be: rowid breaks the tie.
		leftover(a, { prompt: 'first', createdAt: 1000 });
		leftover(b, { prompt: 'second', createdAt: 1000 });

		resumeGenerationJobs();
		await until(() => jobRows().length === 0, 'both jobs to finish');
		const prompts = mocks.imageGeneration.mock.calls.map(
			(c) => (c[1] as { prompt: string }).prompt,
		);
		expect(prompts).toEqual(['first', 'second']);
	});

	it('uses the checkpointed prompt instead of enhancing again', async () => {
		const s = seed();
		leftover(s, {
			preparedJson: JSON.stringify({ effectivePrompt: 'enhanced', originalPrompt: 'a cat' }),
			paramsJson: JSON.stringify({ ...job(s).params, enhancementEnabled: true }),
		});
		mocks.getImageEnhancerModel.mockReturnValue({ endpoint: endpoint(), upstreamId: 'gemma' });

		resumeGenerationJobs();
		await until(() => jobRows().length === 0, 'the resumed job to finish');
		expect(mocks.enhancePrompt).not.toHaveBeenCalled();
		expect(mocks.imageGeneration.mock.calls[0][1]).toMatchObject({ prompt: 'enhanced' });
	});

	it('re-runs a job interrupted mid-generation once', async () => {
		const s = seed();
		// The process died after the slot was granted.
		leftover(s, { state: 'running', startedAt: 1 });
		setResourceGroupPaused(endpoint(), true);

		resumeGenerationJobs();
		expect(jobRows()[0]).toMatchObject({ state: 'queued', attempts: 1, startedAt: null });
		setResourceGroupPaused(endpoint(), false);
		await until(() => jobRows().length === 0, 'the re-run to finish');
		expect(getSiblingAssistants(s.conv.id, s.userMessage.id)[0].parts[0]).toMatchObject({
			type: 'image',
		});
	});

	it('puts interrupted jobs back ahead of the queue', async () => {
		const a = seed('queued');
		const b = seed('interrupted');
		leftover(a, { prompt: 'queued', createdAt: 1000 });
		leftover(b, { prompt: 'interrupted', createdAt: 2000, state: 'running', startedAt: 2001 });

		resumeGenerationJobs();
		await until(() => jobRows().length === 0, 'both jobs to finish');
		const prompts = mocks.imageGeneration.mock.calls.map(
			(c) => (c[1] as { prompt: string }).prompt,
		);
		expect(prompts).toEqual(['interrupted', 'queued']);
	});

	it('fails a job interrupted a second time instead of running it again', async () => {
		const s = seed();
		leftover(s, { state: 'running', attempts: 1 });

		resumeGenerationJobs();
		await until(() => jobRows().length === 0, 'the job to be failed');
		expect(mocks.imageGeneration).not.toHaveBeenCalled();
		expect(getSiblingAssistants(s.conv.id, s.userMessage.id)[0].parts[0]).toMatchObject({
			type: 'error',
			message: 'Generation was interrupted by a server restart',
		});
	});

	it('fails a job whose model is no longer configured', async () => {
		const s = seed();
		leftover(s);
		mocks.endpoint = undefined;

		resumeGenerationJobs();
		expect(jobRows()).toEqual([]);
		expect(getSiblingAssistants(s.conv.id, s.userMessage.id)[0].parts[0]).toMatchObject({
			type: 'error',
			message: 'Model "bridge::sdxl" is no longer configured',
		});
	});

	it('tries again when reading the queue fails', () => {
		const s = seed();
		leftover(s);
		setResourceGroupPaused(endpoint(), true);
		const real = mocks.testDb;
		setDbForTests({
			select: () => {
				throw new Error('database is locked');
			},
		} as unknown as TestDB);
		const err = vi.spyOn(console, 'error').mockImplementation(() => {});
		resumeGenerationJobs();
		expect(getInFlightEntries(s.conv.id)).toEqual([]);
		err.mockRestore();

		// A transient failure must not have marked the queue as taken back.
		setDbForTests(real);
		resumeGenerationJobs();
		expect(getInFlightEntries(s.conv.id)).toHaveLength(1);
	});

	it('tries again when the config cannot be loaded, instead of stranding the queue', () => {
		// Every row is resolved against the endpoint registry. With config.toml
		// unreadable at boot, that fails per row; if the queue were already marked
		// resumed, the jobs would sit untouched until the next restart.
		const s = seed();
		leftover(s);
		setResourceGroupPaused(endpoint(), true);
		mocks.configError = new Error('config.toml: unexpected token');
		const err = vi.spyOn(console, 'error').mockImplementation(() => {});
		resumeGenerationJobs();
		expect(getInFlightEntries(s.conv.id)).toEqual([]);
		err.mockRestore();

		mocks.configError = null;
		resumeGenerationJobs();
		expect(getInFlightEntries(s.conv.id)).toHaveLength(1);
	});

	it('does not re-arm the retry once shutdown has begun', () => {
		const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
		stopGenerationJobResume();
		const real = mocks.testDb;
		setDbForTests({
			select: () => {
				throw new Error('database is locked');
			},
		} as unknown as TestDB);
		const err = vi.spyOn(console, 'error').mockImplementation(() => {});
		resumeGenerationJobs();
		setDbForTests(real);
		err.mockRestore();
		expect(setTimeoutSpy).not.toHaveBeenCalled();
		setTimeoutSpy.mockRestore();
	});

	it('resumes on its own after the boot delay, with no request to trigger it', async () => {
		vi.useFakeTimers();
		try {
			const s = seed();
			leftover(s);
			setResourceGroupPaused(endpoint(), true);
			scheduleGenerationJobResume();
			vi.advanceTimersByTime(9_999);
			expect(getInFlightEntries(s.conv.id)).toEqual([]);
			vi.advanceTimersByTime(1);
			expect(getInFlightEntries(s.conv.id)).toHaveLength(1);
		} finally {
			vi.useRealTimers();
		}
	});

	it('only resumes once per process', async () => {
		const s = seed();
		leftover(s);
		setResourceGroupPaused(endpoint(), true);

		resumeGenerationJobs();
		const [first] = getInFlightEntries(s.conv.id);
		resumeGenerationJobs();
		// The same entry, still live. A second resume registers the job again under
		// the same key, so a count alone stays at 1 whether or not the guard held.
		expect(getInFlightEntries(s.conv.id)).toHaveLength(1);
		expect(getInFlightEntries(s.conv.id)[0]).toBe(first);
		expect(first.controller.signal.aborted).toBe(false);
	});

	it('does not resume again when the module is re-evaluated (a dev hot reload)', async () => {
		const s = seed();
		leftover(s);
		setResourceGroupPaused(endpoint(), true);
		resumeGenerationJobs();

		vi.resetModules();
		// The fresh modules bring a fresh db/client with no test DB installed;
		// without this the second resume would fail to read the queue and register
		// nothing, passing whether or not the guard held.
		const freshClient = await import('#lib/server/db/client.js');
		freshClient.setDbForTests(mocks.testDb);
		const fresh = await import('#lib/server/generation/jobs.js');
		const freshInFlight = await import('#lib/server/streaming/in-flight.js');
		fresh.resumeGenerationJobs();
		// The job is still this process's live one — not taken back a second time.
		expect(freshInFlight.getInFlightEntries(s.conv.id)).toEqual([]);
		expect(getInFlightEntries(s.conv.id)[0].controller.signal.aborted).toBe(false);
		// closeTestDb() only reaches the client imported before the reset.
		freshClient.setDbForTests(null);
	});

	it('keeps the leftover queue ahead of work submitted after the restart', async () => {
		const old = seed('leftover');
		leftover(old, { prompt: 'leftover' });

		// No explicit resume: the first submit after a restart triggers it.
		const fresh = seed('fresh');
		await drain(
			submitGenerationJob(job(fresh, { params: { ...job(fresh).params, prompt: 'fresh' } })),
		);
		await until(() => jobRows().length === 0, 'both jobs to finish');
		const prompts = mocks.imageGeneration.mock.calls.map(
			(c) => (c[1] as { prompt: string }).prompt,
		);
		expect(prompts).toEqual(['leftover', 'fresh']);
	});
});

describe('a video that was rendering on the bridge', () => {
	function rendering(s: ReturnType<typeof seed>, over: Parameters<typeof leftover>[1] = {}) {
		leftover(s, {
			kind: 'video',
			modelId: 'bridge::wan',
			state: 'running',
			startedAt: 1,
			upstreamJobId: 'bridge-1',
			...over,
		});
	}

	it('is picked back up where it is — not re-created, cancelled or counted', async () => {
		const s = seed();
		rendering(s);
		resumeGenerationJobs();
		// Still the same job, with no interruption charged against it.
		expect(jobRows()[0]).toMatchObject({ upstreamJobId: 'bridge-1', attempts: 0 });

		await until(() => jobRows().length === 0, 'the video to land');
		expect(mocks.videoStatus).toHaveBeenCalledWith(expect.anything(), 'bridge-1');
		expect(mocks.videoCreate).not.toHaveBeenCalled();
		expect(mocks.videoCancel).not.toHaveBeenCalled();
		expect(getSiblingAssistants(s.conv.id, s.userMessage.id)[0].parts).toEqual([
			{ type: 'video', mediaId: 'vid-out' },
		]);
	});

	it('starts over, spending its one interruption, when the bridge lost it', async () => {
		const s = seed();
		rendering(s);
		mocks.videoStatus.mockRejectedValue(new UpstreamError('not found', 404, null));
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		// Held open so the row can be inspected mid-run.
		let finish!: () => void;
		mocks.videoFetchContent.mockReturnValue(
			new Promise((r) => {
				finish = () => r({ stream: Readable.from(Buffer.from([0])), contentType: 'video/mp4' });
			}),
		);

		resumeGenerationJobs();
		await until(() => mocks.videoCreate.mock.calls.length === 1, 'a fresh bridge job');
		// Let go of the old id first, in case the bridge does still hold it.
		expect(mocks.videoCancel).toHaveBeenCalledWith(expect.anything(), 'bridge-1');
		await until(() => jobRows()[0]?.upstreamJobId === 'fresh-job', 'the new job id');
		expect(jobRows()[0].attempts).toBe(1);
		finish();
		await until(() => jobRows().length === 0, 'the video to land');
		warn.mockRestore();
	});

	it('fails if the bridge lost it and it was already interrupted once', async () => {
		const s = seed();
		rendering(s, { attempts: 1 });
		mocks.videoStatus.mockRejectedValue(new UpstreamError('not found', 404, null));
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

		resumeGenerationJobs();
		await until(() => jobRows().length === 0, 'the job to fail');
		expect(mocks.videoCreate).not.toHaveBeenCalled();
		expect(getSiblingAssistants(s.conv.id, s.userMessage.id)[0].parts[0]).toMatchObject({
			type: 'error',
			message: 'The video job was lost on the bridge (it restarted or discarded the job)',
		});
		warn.mockRestore();
	});

	it('starts over when the bridge was down at reattach and came back without it', async () => {
		// Both containers restarted: the bridge is still booting when GlyphStream
		// resumes (connection refused), then answers — without the job.
		const s = seed();
		rendering(s);
		mocks.videoStatus
			.mockRejectedValueOnce(new UpstreamError('connect ECONNREFUSED', null, null))
			.mockRejectedValueOnce(new UpstreamError('not found', 404, null));
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

		resumeGenerationJobs();
		await until(() => jobRows().length === 0, 'the video to land', 3000);
		expect(mocks.videoCreate).toHaveBeenCalledOnce();
		expect(getSiblingAssistants(s.conv.id, s.userMessage.id)[0].parts[0]).toMatchObject({
			type: 'video',
		});
		warn.mockRestore();
	});

	it('finishes an image-to-video render whose source image has since been deleted', async () => {
		// The bridge job already has its reference frame; needing it again only
		// matters if the job has to start over.
		const s = seed();
		rendering(s, {
			paramsJson: JSON.stringify({ ...job(s).params, dispatchMediaIds: ['vanished-media'] }),
		});

		resumeGenerationJobs();
		await until(() => jobRows().length === 0, 'the video to land');
		expect(getSiblingAssistants(s.conv.id, s.userMessage.id)[0].parts[0]).toMatchObject({
			type: 'video',
		});
	});

	it('treats a status timeout at reattach as a blip, not a Stop', async () => {
		// A hung or rebooting bridge host: the request times out, and the error's
		// message says "aborted". It must not read as the user pressing Stop.
		const s = seed();
		rendering(s);
		mocks.videoStatus
			.mockRejectedValueOnce(
				new UpstreamError(
					'Network error polling endpoint "bridge": The operation was aborted due to timeout',
					null,
					null,
				),
			)
			.mockResolvedValue({ id: 'bridge-1', status: 'completed', progress: 100 });
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

		resumeGenerationJobs();
		await until(() => jobRows().length === 0, 'the video to land', 3000);
		expect(mocks.videoCancel).not.toHaveBeenCalled();
		expect(getSiblingAssistants(s.conv.id, s.userMessage.id)[0].parts[0]).toMatchObject({
			type: 'video',
		});
		warn.mockRestore();
	});

	it('keeps polling through a blip reaching the bridge', async () => {
		const s = seed();
		rendering(s);
		mocks.videoStatus
			.mockRejectedValueOnce(new UpstreamError('bad gateway', 502, null))
			.mockResolvedValue({ id: 'bridge-1', status: 'completed', progress: 100 });
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

		resumeGenerationJobs();
		// One real poll interval (1.5s) before it asks again.
		await until(() => jobRows().length === 0, 'the video to land', 3000);
		expect(mocks.videoCreate).not.toHaveBeenCalled();
		expect(getSiblingAssistants(s.conv.id, s.userMessage.id)[0].parts[0]).toMatchObject({
			type: 'video',
		});
		warn.mockRestore();
	});

	it('cancels the bridge job on Stop while it still waits for its slot', async () => {
		// The endpoint is paused (a pause survives the restart): the reattached
		// job sits in line, never reaching the relay — but the bridge IS rendering.
		const s = seed();
		rendering(s);
		setResourceGroupPaused(endpoint(), true);
		resumeGenerationJobs();

		await cancelInFlightGenerations(s.conv.id);
		expect(mocks.videoCancel).toHaveBeenCalledWith(expect.anything(), 'bridge-1');
		await until(() => jobRows().length === 0, 'the job to stop');
		expect(mocks.videoStatus).not.toHaveBeenCalled();
	});

	it('lets go of the bridge job when superseded before regaining its slot', async () => {
		// A newer send in the same conversation takes the default slot: the
		// registry aborts the reattached one, which never reached the relay.
		const s = seed();
		rendering(s);
		setResourceGroupPaused(endpoint(), true);
		resumeGenerationJobs();

		registerInFlight(s.conv.id, endpoint());
		await until(() => jobRows().length === 0, 'the superseded job to end');
		expect(mocks.videoCancel).toHaveBeenCalledWith(expect.anything(), 'bridge-1');
		expect(mocks.videoStatus).not.toHaveBeenCalled();
	});

	it('lets go of the bridge job when the runner itself fails', async () => {
		// Something outside the relay broke — here a corrupt checkpoint — so the
		// row is about to be deleted with the render still going.
		const s = seed();
		rendering(s, { preparedJson: '{not json' });
		const err = vi.spyOn(console, 'error').mockImplementation(() => {});

		resumeGenerationJobs();
		await until(() => jobRows().length === 0, 'the job to be cleaned up');
		expect(mocks.videoCancel).toHaveBeenCalledWith(expect.anything(), 'bridge-1');
		err.mockRestore();
	});

	it('cancels the bridge job on Stop', async () => {
		const s = seed();
		rendering(s);
		// Still rendering, so the poll loop is where Stop lands.
		mocks.videoStatus.mockResolvedValue({ id: 'bridge-1', status: 'in_progress', progress: 40 });

		resumeGenerationJobs();
		await until(() => mocks.videoStatus.mock.calls.length > 0, 'the reattach');
		await until(() => getInFlightEntries(s.conv.id)[0]?.videoJobId === 'bridge-1', 'the job id');
		getInFlightEntries(s.conv.id)[0].controller.abort();
		await until(() => jobRows().length === 0, 'the job to stop', 3000);
		expect(mocks.videoCancel).toHaveBeenCalledWith(expect.anything(), 'bridge-1');
	});
});

describe('a job whose anchor goes away', () => {
	it('is deleted with its conversation', () => {
		const s = seed();
		setResourceGroupPaused(endpoint(), true);
		void submitGenerationJob(job(s));
		deleteConversation(s.conv.id, s.user.id);
		expect(jobRows()).toEqual([]);
	});

	it('abandons the generation rather than landing a result with nowhere to go', async () => {
		const s = seed();
		setResourceGroupPaused(endpoint(), true);
		const stream = submitGenerationJob(job(s));
		// The row vanishes while the job waits in line — the cascade from a
		// branch delete, reduced to its effect.
		mocks.testDb
			.delete(generationJobs)
			.where(eq(generationJobs.anchorMessageId, s.userMessage.id))
			.run();
		setResourceGroupPaused(endpoint(), false);

		const events = await drain(stream);
		expect(events.at(-1)).toMatchObject({ type: 'error', message: 'Cancelled' });
		expect(getSiblingAssistants(s.conv.id, s.userMessage.id)).toEqual([]);
	});

	it('deletes the media it generated when the result is discarded', async () => {
		const s = seed();
		// A real media row this time, so its fate is observable.
		mocks.persistGeneratedImage.mockImplementation(async () => {
			return {
				id: insertMedia({
					userId: s.user.id,
					storagePath: 'generated/out.png',
					contentType: 'image/png',
					byteSize: 16,
					kind: 'image',
					sourceEndpointId: 'bridge',
					sourceModel: 'bridge::sdxl',
					promptExcerpt: 'a cat',
				}).id,
				dimensions: null,
			};
		});
		let release!: () => void;
		mocks.imageGeneration.mockReturnValue(
			new Promise((r) => {
				release = () => r({ data: [{ url: 'http://img/out.png' }] });
			}),
		);
		const stream = submitGenerationJob(job(s));
		await until(() => jobRows()[0]?.state === 'running', 'the job to start');
		// Deleted mid-generation: the result will have nowhere to land.
		mocks.testDb.delete(generationJobs).run();
		release();

		const events = await drain(stream);
		expect(events.at(-1)).toMatchObject({ type: 'error', message: 'Cancelled' });
		const [row] = mocks.testDb.select().from(media).all();
		expect(row.deletedAt).not.toBeNull();
		expect(mocks.unlinkMediaFiles).toHaveBeenCalledWith(
			[{ id: row.id, storagePath: 'generated/out.png' }],
			'media-relay.discard',
		);
	});
});

describe('a grid branch', () => {
	it('survives a failing notification on a resumed run', async () => {
		// Nobody awaits a resumed run, so a throw escaping its cleanup would be an
		// unhandled rejection — which vitest fails the run on, as Node would crash.
		const s = seed();
		// An early exit — the source frame of this image-to-video branch is gone —
		// so the runner's own cleanup is what settles it, not the relay's.
		leftover(s, {
			origin: 'fanout',
			kind: 'video',
			fanoutIndex: 0,
			paramsJson: JSON.stringify({ ...job(s).params, dispatchMediaIds: ['vanished-media'] }),
		});
		mocks.notifyFanout.mockImplementation(() => {
			throw new Error('push service down');
		});
		const err = vi.spyOn(console, 'error').mockImplementation(() => {});

		resumeGenerationJobs();
		await until(() => jobRows().length === 0, 'the resumed branch to finish');
		await until(() => getInFlightEntries(s.conv.id).length === 0, 'the registry to clear');
		expect(err).toHaveBeenCalled();
		err.mockRestore();
	});

	it('registers per job, pins the leaf, and defers to the aggregate notification', async () => {
		const s = seed();
		setResourceGroupPaused(endpoint(), true);
		void submitGenerationJob(job(s, { origin: 'fanout', fanoutIndex: 0 }));
		void submitGenerationJob(job(s, { origin: 'fanout', fanoutIndex: 1 }));
		// Neither supersedes the other.
		expect(getInFlightEntries(s.conv.id)).toHaveLength(2);

		setResourceGroupPaused(endpoint(), false);
		await until(() => jobRows().length === 0, 'both branches to finish');
		const siblings = getSiblingAssistants(s.conv.id, s.userMessage.id);
		expect(siblings.map((m) => m.fanoutIndex)).toEqual([0, 1]);
		expect(mocks.notify).not.toHaveBeenCalled();
		expect(mocks.notifyFanout).toHaveBeenCalled();
	});

	it('still counts toward its grid after a restart', async () => {
		const s = seed();
		const paramsJson = JSON.stringify({ ...job(s).params, fanoutSize: 2 });
		leftover(s, { origin: 'fanout', fanoutIndex: 0, paramsJson });
		leftover(s, { origin: 'fanout', fanoutIndex: 1, paramsJson });
		setResourceGroupPaused(endpoint(), true);

		resumeGenerationJobs();
		// Both back as turn entries — what the recovered grid's pending columns
		// and the aggregate's "am I last" both read.
		expect(getInFlightEntries(s.conv.id)).toHaveLength(2);
		setResourceGroupPaused(endpoint(), false);
		await until(() => jobRows().length === 0, 'both branches to finish');
		expect(mocks.notifyFanout.mock.calls.at(-1)?.[0]).toMatchObject({ fanoutSize: 2 });
	});
});

describe('what a page load sees after a restart', () => {
	// The recovery UI — the restored grid's pending columns, the "still
	// generating" bubble, the sidebar dot — reads the in-flight registry, which a
	// restart empties. These pin that resume puts back exactly what it reads.

	it('a restored grid reports its unfinished branches as pending columns', () => {
		const s = seed();
		setFanoutParent(s.conv.id, s.user.id, s.userMessage.id);
		leftover(s, { origin: 'fanout', fanoutIndex: 0, modelId: 'bridge::sdxl' });
		// This one was generating when the process died: it goes back in line.
		leftover(s, { origin: 'fanout', fanoutIndex: 1, modelId: 'bridge::flux', state: 'running' });
		setResourceGroupPaused(endpoint(), true);

		resumeGenerationJobs();
		const state = getFanoutRecoveryState(s.conv.id, s.user.id, s.userMessage.id);
		expect(state.pending).toBe(2);
		expect([...state.pendingModelIds].sort()).toEqual(['bridge::flux', 'bridge::sdxl']);
		// Nothing holds the GPU yet: both columns read QUEUED, not generating.
		expect(state.pendingStartedAt.every((t) => t === null)).toBe(true);
	});

	it('a restored single send reads as queued since it was submitted', () => {
		const s = seed();
		leftover(s, { createdAt: 12345 });
		setResourceGroupPaused(endpoint(), true);

		resumeGenerationJobs();
		expect(getInFlightSince(s.conv.id)).toBe(12345);
		expect(getInFlightGeneratingSince(s.conv.id)).toBeNull();
	});
});

describe('a resumed portrait draw', () => {
	let mediaSeq = 0;
	function seedDescription() {
		const s = seed();
		const description = appendMessage({
			conversationId: s.conv.id,
			parentMessageId: s.userMessage.id,
			role: 'assistant',
			parts: [{ type: 'text', text: 'a weathered navigator in an orange coat' }],
		});
		mocks.persistGeneratedImage.mockImplementation(async () => {
			return {
				id: insertMedia({
					userId: s.user.id,
					storagePath: `generated/portrait-${++mediaSeq}.png`,
					contentType: 'image/png',
					byteSize: 16,
					kind: 'image',
					sourceEndpointId: 'bridge',
					sourceModel: 'bridge::sdxl',
					promptExcerpt: 'a navigator',
				}).id,
				dimensions: null,
			};
		});
		return { ...s, description };
	}

	function conv(convId: string) {
		return mocks.testDb
			.select({ avatar: conversations.avatarMediaId, leaf: conversations.activeLeafMessageId })
			.from(conversations)
			.where(eq(conversations.id, convId))
			.get()!;
	}
	const portraits = () =>
		mocks.testDb
			.select()
			.from(messageImages)
			.all()
			.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));

	it('lands as a version on the description, and becomes the face', async () => {
		const s = seedDescription();
		const leafBefore = conv(s.conv.id).leaf;
		leftover(s, {
			origin: 'portrait',
			anchorMessageId: s.description.id,
			paramsJson: JSON.stringify({ ...job(s).params, displayOnly: true }),
		});

		resumeGenerationJobs();
		await until(() => jobRows().length === 0, 'the portrait to land');
		const [stored] = mocks.testDb.select({ id: media.id }).from(media).all();
		expect(portraits()).toMatchObject([
			{ messageId: s.description.id, kind: 'portrait', markerIndex: null, mediaId: stored.id },
		]);
		expect(portraits()[0].shownAt).not.toBeNull();
		// The thread is untouched: no message, and the leaf where it was.
		expect(getSiblingAssistants(s.conv.id, s.description.id)).toEqual([]);
		expect(conv(s.conv.id)).toEqual({ avatar: stored.id, leaf: leafBefore });
	});

	it('takes the face only with its version on show, in a comparison', async () => {
		const s = seedDescription();
		const params = JSON.stringify({ ...job(s).params, displayOnly: true, compareId: 'cmp' });
		// Something is on show already: a comparison's results wait for the pick.
		leftover(s, { origin: 'portrait', anchorMessageId: s.description.id });
		resumeGenerationJobs();
		await until(() => jobRows().length === 0, 'the first portrait to land');
		const face = conv(s.conv.id).avatar;
		resetGenerationJobsForTests();

		leftover(s, { origin: 'portrait', anchorMessageId: s.description.id, paramsJson: params });
		resumeGenerationJobs();
		await until(() => jobRows().length === 0, 'the compared portrait to land');

		expect(portraits().map((p) => p.shownAt !== null)).toEqual([true, false]);
		expect(conv(s.conv.id).avatar).toBe(face);
	});

	it('leaves the face to the pick, even when its comparison takes the stage', async () => {
		const s = seedDescription();
		const face = conv(s.conv.id).avatar;
		const params = JSON.stringify({ ...job(s).params, displayOnly: true, compareId: 'cmp' });
		// Nothing on show yet, so the first result to land takes the stage.
		leftover(s, { origin: 'portrait', anchorMessageId: s.description.id, paramsJson: params });
		resumeGenerationJobs();
		await until(() => jobRows().length === 0, 'the compared portrait to land');

		expect(portraits().map((p) => p.shownAt !== null)).toEqual([true]);
		expect(conv(s.conv.id).avatar).toBe(face);
	});

	it('is not counted as part of the conversation’s turn', () => {
		const s = seedDescription();
		leftover(s, { origin: 'portrait', anchorMessageId: s.description.id });
		setResourceGroupPaused(endpoint(), true);

		resumeGenerationJobs();
		expect(photoDrawsInFlight(s.conv.id)).toBe(1);
		expect(getInFlightSince(s.conv.id)).toBeNull();
	});
});

describe('a texting photo', () => {
	let mediaSeq = 0;
	function seedReply(text = 'look!\n\n[photo: me at the beach]\n\n[photo: the dog]') {
		const s = seed();
		const reply = appendMessage({
			conversationId: s.conv.id,
			parentMessageId: s.userMessage.id,
			role: 'assistant',
			parts: [{ type: 'text', text }],
		});
		mocks.persistGeneratedImage.mockImplementation(async () => ({
			id: insertMedia({
				userId: s.user.id,
				storagePath: `generated/photo-${++mediaSeq}.png`,
				contentType: 'image/png',
				byteSize: 16,
				kind: 'image',
				sourceEndpointId: 'bridge',
				sourceModel: 'bridge::sdxl',
				promptExcerpt: 'a photo',
			}).id,
			dimensions: null,
		}));
		return { ...s, reply };
	}

	function photoJob(
		s: ReturnType<typeof seedReply>,
		index = 0,
		over: Partial<SubmitGenerationJob['params']> = {},
		modelId = 'bridge::sdxl',
	): SubmitGenerationJob {
		return job(s, {
			anchorMessageId: s.reply.id,
			origin: 'photo',
			modelId,
			params: {
				...job(s).params,
				displayOnly: true,
				photo: { sourceMessageId: s.reply.id, index },
				...over,
			},
		});
	}

	const versions = (s: ReturnType<typeof seedReply>) =>
		listImagesForMessages(s.conv.id, [s.reply.id]).get(s.reply.id) ?? [];

	it('lands on the reply as a version, leaving the thread as it was', async () => {
		const s = seedReply();
		// The conversation has moved on; the photo can still develop.
		const later = appendMessage({
			conversationId: s.conv.id,
			parentMessageId: s.reply.id,
			role: 'user',
			parts: [{ type: 'text', text: 'cute' }],
		});
		const events = await drain(submitGenerationJob(photoJob(s, 1)));
		expect(events.map((e) => e.type)).toEqual(['start', 'done']);
		expect(versions(s)).toMatchObject([
			{ kind: 'photo', markerIndex: 1, modelId: 'bridge::sdxl', error: null, shown: true },
		]);
		// No message of its own, and the leaf stays on what the user wrote.
		expect(getSiblingAssistants(s.conv.id, s.reply.id)).toEqual([]);
		expect(
			mocks.testDb
				.select({ leaf: conversations.activeLeafMessageId })
				.from(conversations)
				.where(eq(conversations.id, s.conv.id))
				.get()!.leaf,
		).toBe(later.id);
		expect(mocks.linkMessageMedia).toHaveBeenCalledWith(
			s.reply.id,
			versions(s)[0].mediaId,
			expect.anything(),
		);
		expect(jobRows()).toEqual([]);
		// One notification, for the reply.
		expect(mocks.notify).toHaveBeenCalledWith(
			expect.objectContaining({ assistantMessageId: s.reply.id, modality: 'image' }),
		);
	});

	it('keeps a failure on the photo until the next attempt lands', async () => {
		const s = seedReply();
		mocks.imageGeneration.mockRejectedValueOnce(new Error('upstream exploded'));
		await drain(submitGenerationJob(photoJob(s)));
		expect(versions(s)).toMatchObject([{ mediaId: null, error: 'upstream exploded' }]);
		expect(getSiblingAssistants(s.conv.id, s.reply.id)).toEqual([]);

		await drain(submitGenerationJob(photoJob(s)));
		expect(versions(s)).toMatchObject([{ error: null, shown: true }]);
	});

	it('puts a new version on show when developed again', async () => {
		const s = seedReply();
		await drain(submitGenerationJob(photoJob(s)));
		await drain(submitGenerationJob(photoJob(s)));
		const [first, second] = versions(s);
		expect([first.shown, second.shown]).toEqual([false, true]);
		// Picking the first again (the arrows) puts it back. A millisecond on, as a
		// click always is: the second went on show when it landed, and a tie in
		// `shown_at` is broken by age.
		await new Promise((r) => setTimeout(r, 2));
		expect(showMessageImage(s.user.id, s.conv.id, first.id)).toMatchObject({ kind: 'photo' });
		expect(versions(s).map((v) => v.shown)).toEqual([true, false]);
	});

	it('lets every photo of a reply develop at once, outside the turn', () => {
		const s = seedReply();
		setResourceGroupPaused(endpoint(), true);
		const a = submitGenerationJob(photoJob(s, 0));
		const b = submitGenerationJob(photoJob(s, 1));
		const entries = getInFlightEntries(s.conv.id);
		expect(entries).toHaveLength(2);
		expect(entries.every((e) => !e.isTurn && !e.controller.signal.aborted)).toBe(true);
		expect(getInFlightSince(s.conv.id)).toBeNull();
		void a.cancel();
		void b.cancel();
	});

	it('shows the first of a comparison, keeps the rest, and notifies once', async () => {
		const s = seedReply();
		mocks.endpoint = endpoint(2);
		await Promise.all([
			drain(submitGenerationJob(photoJob(s, 0, { compareId: 'cmp-1' }, 'bridge::sdxl'))),
			drain(submitGenerationJob(photoJob(s, 0, { compareId: 'cmp-1' }, 'bridge::flux'))),
		]);
		const all = versions(s);
		expect(all).toHaveLength(2);
		// Whichever landed first; the other waits to be picked.
		expect(all.filter((v) => v.shown)).toHaveLength(1);
		expect(mocks.notify).toHaveBeenCalledTimes(1);
		expect(mocks.notify).toHaveBeenCalledWith(
			expect.objectContaining({ assistantMessageId: s.reply.id, summary: '2 photos ready' }),
		);
	});

	it('keeps a comparison’s failed result when another of its results lands', async () => {
		const s = seedReply();
		mocks.imageGeneration.mockRejectedValueOnce(new Error('out of memory'));
		await drain(submitGenerationJob(photoJob(s, 0, { compareId: 'cmp-1' }, 'bridge::flux')));
		await drain(submitGenerationJob(photoJob(s, 0, { compareId: 'cmp-1' }, 'bridge::sdxl')));
		// Both rows can share a millisecond, and the tiebreak is a random id.
		expect(versions(s).map((v) => [v.modelId, v.error])).toEqual(
			expect.arrayContaining([
				['bridge::flux', 'out of memory'],
				['bridge::sdxl', null],
			]),
		);
		expect(versions(s)).toHaveLength(2);
		// A later draw outside that comparison does replace it.
		await drain(submitGenerationJob(photoJob(s, 0)));
		expect(versions(s).some((v) => v.error)).toBe(false);
	});

	it('counts every result of a comparison in its notification, a late re-roll too', async () => {
		const s = seedReply();
		await drain(submitGenerationJob(photoJob(s, 0, { compareId: 'cmp-1' })));
		expect(mocks.notify).toHaveBeenLastCalledWith(
			expect.objectContaining({ summary: '1 photo ready' }),
		);
		// A re-roll started after the first had landed.
		await drain(submitGenerationJob(photoJob(s, 0, { compareId: 'cmp-1' }, 'bridge::flux')));
		expect(mocks.notify).toHaveBeenLastCalledWith(
			expect.objectContaining({ summary: '2 photos ready' }),
		);
	});

	it('lands a draw that finishes after the pick as a plain version, quietly', async () => {
		const s = seedReply();
		mocks.endpoint = endpoint(2);
		let finishSlow!: () => void;
		mocks.imageGeneration
			.mockImplementationOnce(
				() =>
					new Promise((r) => (finishSlow = () => r({ data: [{ url: 'http://img/slow.png' }] }))),
			)
			.mockResolvedValueOnce({ data: [{ url: 'http://img/fast.png' }] });
		const slow = drain(submitGenerationJob(photoJob(s, 0, { compareId: 'cmp-1' }, 'bridge::flux')));
		await until(() => finishSlow !== undefined, 'the slow draw to start');
		await drain(submitGenerationJob(photoJob(s, 0, { compareId: 'cmp-1' })));
		const [fast] = versions(s);
		// The user picks while the slow one is still drawing.
		const picked = resolveComparison(s.user.id, s.conv.id, fast.id)!;
		closePhotoComparison(picked.messageId, picked.comparisonId);
		showMessageImage(s.user.id, s.conv.id, fast.id);
		finishSlow();
		await slow;

		const rows = mocks.testDb.select().from(messageImages).all();
		expect(rows.map((r) => [r.modelId, r.comparisonId])).toEqual([
			['bridge::sdxl', null],
			['bridge::flux', null],
		]);
		expect(versions(s).find((v) => v.shown)?.id).toBe(fast.id);
		expect(mocks.notify).not.toHaveBeenCalled();
	});

	it('keeps nothing of a draw that fails after the pick', async () => {
		const s = seedReply();
		mocks.endpoint = endpoint(2);
		let failSlow!: () => void;
		mocks.imageGeneration
			.mockImplementationOnce(
				() => new Promise((_, reject) => (failSlow = () => reject(new Error('oom')))),
			)
			.mockResolvedValueOnce({ data: [{ url: 'http://img/fast.png' }] });
		const slow = drain(submitGenerationJob(photoJob(s, 0, { compareId: 'cmp-1' }, 'bridge::flux')));
		await until(() => failSlow !== undefined, 'the slow draw to start');
		await drain(submitGenerationJob(photoJob(s, 0, { compareId: 'cmp-1' })));
		const [fast] = versions(s);
		const picked = resolveComparison(s.user.id, s.conv.id, fast.id)!;
		closePhotoComparison(picked.messageId, picked.comparisonId);
		failSlow();
		await slow;

		expect(versions(s).map((v) => v.id)).toEqual([fast.id]);
		expect(jobRows()).toEqual([]);
	});

	it('cleans up its image when the reply is deleted mid-draw', async () => {
		const s = seedReply();
		// The real link, whose key on the message is what a vanished reply trips.
		const real = await vi.importActual<typeof import('#lib/server/db/queries/media.js')>(
			'#lib/server/db/queries/media.js',
		);
		mocks.linkMessageMedia.mockImplementation(real.linkMessageMedia);
		let release!: () => void;
		mocks.imageGeneration.mockReturnValueOnce(
			new Promise((r) => (release = () => r({ data: [{ url: 'http://img/out.png' }] }))),
		);
		const stream = submitGenerationJob(photoJob(s));
		await until(() => jobRows()[0]?.state === 'running', 'the draw to start');
		// The reply goes, and its job with it.
		mocks.testDb.delete(messages).where(eq(messages.id, s.reply.id)).run();
		release();

		const events = await drain(stream);
		expect(events.at(-1)).toMatchObject({ type: 'error', message: 'Cancelled' });
		const [row] = mocks.testDb.select().from(media).all();
		expect(row.deletedAt).not.toBeNull();
		expect(mocks.unlinkMediaFiles).toHaveBeenCalled();
	});

	it('comes back after a restart and lands on the reply', async () => {
		const s = seedReply();
		leftover(s, {
			origin: 'photo',
			anchorMessageId: s.reply.id,
			paramsJson: JSON.stringify(photoJob(s, 1).params),
		});
		resumeGenerationJobs();
		await until(() => jobRows().length === 0, 'the photo to land');
		expect(versions(s)).toMatchObject([{ markerIndex: 1, shown: true }]);
	});
});
