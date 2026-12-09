/**
 * The relay's handling of `react_to_message` — the two behaviors that make an
 * emoji reaction feel like one, and cost like one.
 *
 * 1. **It never renders as a tool call.** No `tool_call_start`, no args deltas,
 *    no `executing`, no `result`; one `reaction` frame instead. Every other
 *    tool's four frames are the thing that would give the surprise away.
 * 2. **It doesn't buy a second upstream round-trip.** A reaction made alongside
 *    a reply the model already wrote ends the turn. Without the short-circuit
 *    the cheapest feature in the app (one emoji) would cost a whole extra
 *    request whose only output is an empty assistant message — and on a
 *    single-GPU box that's the turn's latency, not a rounding error.
 *
 * The negative cases matter as much: a reaction with NO reply must still loop
 * (the user is owed words, not just an emoji), and a reaction alongside a real
 * tool call must still loop (the real tool needs its answer).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb, closeTestDb, type TestDB } from './_helpers/test-db';
import { inFlightEntryStub } from './_helpers/in-flight';
import { seedUser } from './_helpers/seed';

const mocks = vi.hoisted(() => ({
	testDb: null as unknown as TestDB,
	upstreamResponses: [] as Array<() => Response>,
	upstreamCalls: [] as unknown[],
}));

vi.mock('#lib/server/endpoints/client.js', async (orig) => {
	const real = await orig<typeof import('#lib/server/endpoints/client.js')>();
	return {
		...real,
		chatCompletionStream: vi.fn(async (_endpoint, body) => {
			mocks.upstreamCalls.push(body);
			const next = mocks.upstreamResponses.shift();
			if (!next) throw new Error('no canned upstream response left');
			return next();
		}),
	};
});

vi.mock('#lib/server/push/notify.js', () => ({
	notifyConversationComplete: vi.fn(async () => {}),
}));
vi.mock('#lib/server/tasks/title-task-runner.js', () => ({
	startTitleTaskIfFirstExchange: vi.fn(() => Promise.resolve(null)),
	raceTitle: vi.fn(async (p: Promise<string | null>) => p),
}));

import { createConversation } from '#lib/server/db/queries/conversations.js';
import { appendMessage, walkActiveBranch } from '#lib/server/db/queries/messages.js';
import { _resetForTests, register } from '#lib/server/tools/registry.js';
import { reactToMessageTool } from '#lib/server/tools/react.js';
import { startStreamingRelay } from '#lib/server/streaming/relay.js';
import { modelStatsDaily, modelUserUsage } from '#lib/server/db/schema.js';
import {
	acquireEndpointSlot,
	resetEndpointGatesForTests,
} from '#lib/server/endpoints/concurrency.js';
import type { ChatCompletionRequest } from '#lib/server/endpoints/client.js';
import type { LoadedEndpoint } from '#lib/server/endpoints/config.js';
import type { ChatMessage, StreamDoneEvent, StreamReactionEvent } from '#lib/types/api.js';

beforeEach(() => {
	mocks.testDb = createTestDb();
	mocks.upstreamResponses = [];
	mocks.upstreamCalls = [];
	_resetForTests();
	// The barrel's side-effect registration doesn't survive _resetForTests().
	register(reactToMessageTool);
});

afterEach(() => {
	closeTestDb();
	_resetForTests();
	resetEndpointGatesForTests();
});

const endpoint: LoadedEndpoint = {
	id: 'bridge',
	displayName: 'Bridge',
	baseUrl: 'http://localhost/v1',
	apiKey: null,
	requestTimeoutSeconds: 120,
	providerQuirk: 'passthrough',
	groupBy: 'endpoint',
	supportsTools: true,
	maxConcurrent: Infinity,
	resourceGroup: 'bridge',
	resourceGroupMaxConcurrent: Infinity,
	release: null,
	contextWindow: null,
	modelContextWindows: {},
	modelPromptStyles: {},
	modelPromptHints: {},
};

function sseResponse(records: string[]): Response {
	const enc = new TextEncoder();
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			for (const r of records) controller.enqueue(enc.encode(`data: ${r}\n\n`));
			controller.enqueue(enc.encode(`data: [DONE]\n\n`));
			controller.close();
		},
	});
	return new Response(stream, { status: 200 });
}

function toolCallStartChunk(args: { index: number; id: string; name: string; args?: string }) {
	return JSON.stringify({
		choices: [
			{
				delta: {
					tool_calls: [
						{
							index: args.index,
							id: args.id,
							type: 'function',
							function: { name: args.name, arguments: args.args ?? '' },
						},
					],
				},
				finish_reason: null,
			},
		],
	});
}

const finishChunk = (reason: string) =>
	JSON.stringify({ choices: [{ delta: {}, finish_reason: reason }] });
const textChunk = (text: string) =>
	JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: null }] });

async function drainEvents(stream: ReadableStream<Uint8Array>): Promise<unknown[]> {
	const events: unknown[] = [];
	const reader = stream.getReader();
	const dec = new TextDecoder();
	let buf = '';
	for (;;) {
		const { value, done } = await reader.read();
		if (done) break;
		buf += dec.decode(value, { stream: true });
		let idx = buf.indexOf('\n\n');
		while (idx !== -1) {
			const frame = buf.slice(0, idx);
			buf = buf.slice(idx + 2);
			const dataLines = frame
				.split('\n')
				.filter((l) => l.startsWith('data: '))
				.map((l) => l.slice(6));
			if (dataLines.length > 0) {
				try {
					events.push(JSON.parse(dataLines.join('\n')));
				} catch {
					// non-JSON sentinel
				}
			}
			idx = buf.indexOf('\n\n');
		}
	}
	return events;
}

/** The `type` discriminant of a drained SSE frame. */
const eventType = (e: unknown): string => (e as { type: string }).type;

function seedConversationWithUserMessage() {
	const u = seedUser();
	const conv = createConversation({
		userId: u.id,
		endpointId: 'bridge',
		modelId: 'bridge::test',
		modelKind: 'chat',
	});
	const userMsg = appendMessage({
		conversationId: conv.id,
		parentMessageId: null,
		role: 'user',
		parts: [{ type: 'text', text: 'I got the job!!' }],
		contentHtml: null,
		reasoningText: null,
		finishReason: null,
		modelUsed: null,
		tokensIn: null,
		tokensOut: null,
	});
	return { conv, user: userMsg, userId: u.id };
}

const initialBody: ChatCompletionRequest = {
	model: 'bridge::test',
	messages: [{ role: 'user', content: 'I got the job!!' }],
	tools: [reactToMessageTool.definition],
	tool_choice: 'auto',
};

/** Run one relay turn against the canned upstream responses already queued. */
async function runTurn(
	conv: { id: string },
	user: ChatMessage,
	userId: string,
	opts: {
		disabledFeatures?: string[];
		requestBody?: ChatCompletionRequest;
		relay?: Partial<Parameters<typeof startStreamingRelay>[0]>;
	} = {},
) {
	const body = opts.requestBody ?? initialBody;
	let rebuildCalls = 0;
	const inFlight = inFlightEntryStub(endpoint);
	const stream = await startStreamingRelay({
		...(opts.disabledFeatures ? { disabledFeatures: opts.disabledFeatures } : {}),
		conversationId: conv.id,
		userId,
		conversationTitle: 'test',
		modelKind: 'chat',
		endpoint,
		providerQuirk: 'passthrough',
		requestBody: body,
		userMessage: user,
		storedModelId: 'bridge::test',
		inFlight,
		onComplete: () => {},
		rebuildRequestBody: async () => {
			rebuildCalls++;
			return body;
		},
		...opts.relay,
	});
	const events = await drainEvents(stream);
	return { events, rebuildCalls, inFlight };
}

describe('reaction alongside a reply', () => {
	it('ends the turn without a second upstream call', async () => {
		const { conv, user, userId } = seedConversationWithUserMessage();
		mocks.upstreamResponses.push(() =>
			sseResponse([
				textChunk('Congratulations! That is genuinely huge.'),
				toolCallStartChunk({
					index: 0,
					id: 'call_r',
					name: 'react_to_message',
					args: '{"emoji":"🎉"}',
				}),
				finishChunk('tool_calls'),
			]),
		);

		const { events, rebuildCalls } = await runTurn(conv, user, userId);

		// The whole point: one request, not two.
		expect(mocks.upstreamCalls).toHaveLength(1);
		expect(rebuildCalls).toBe(0);

		// ...and `done` says so, which is what keeps the client on the cheap
		// `invalidate('app:conversations')` path instead of refetching the whole
		// branch for the sake of one emoji.
		const done = events.find((e) => eventType(e) === 'done') as StreamDoneEvent;
		expect(done.multiIteration).toBeUndefined();

		// The tool still ran and its result is persisted — the model sees its own
		// reaction history next turn, which is the only thing damping frequency.
		const branch = walkActiveBranch(conv.id);
		expect(branch.map((m) => m.role)).toEqual(['user', 'assistant', 'tool']);
		const toolResult = branch[2].parts[0];
		expect(toolResult).toEqual({
			type: 'tool_result',
			toolCallId: 'call_r',
			result: 'ok',
		});
	});

	it('counts as one turn for the model stats', async () => {
		// The turn ends on the reaction's `tool_calls` row, the same finish as a
		// turn halted for approval — which the stats skip, because its resume
		// counts it. This one has no resume, so it must count here.
		const { conv, user, userId } = seedConversationWithUserMessage();
		mocks.upstreamResponses.push(() =>
			sseResponse([
				textChunk('Congratulations!'),
				toolCallStartChunk({
					index: 0,
					id: 'call_r',
					name: 'react_to_message',
					args: '{"emoji":"🎉"}',
				}),
				finishChunk('tool_calls'),
			]),
		);

		await runTurn(conv, user, userId);

		const counters = mocks.testDb.select().from(modelStatsDaily).all();
		expect(counters.filter((r) => r.metric === 'turn').map((r) => r.count)).toEqual([1]);
		expect(mocks.testDb.select().from(modelUserUsage).all()).toMatchObject([
			{ endpointId: 'bridge', modelId: 'test', userId },
		]);
	});

	it('emits a reaction frame and none of the tool_call frames', async () => {
		const { conv, user, userId } = seedConversationWithUserMessage();
		mocks.upstreamResponses.push(() =>
			sseResponse([
				textChunk('Congratulations!'),
				toolCallStartChunk({
					index: 0,
					id: 'call_r',
					name: 'react_to_message',
					args: '{"emoji":"🎉"}',
				}),
				finishChunk('tool_calls'),
			]),
		);

		const { events } = await runTurn(conv, user, userId);
		const types = events.map(eventType);

		expect(types).toEqual(['start', 'text', 'reaction', 'done']);
		expect(types).not.toContain('tool_call_start');
		expect(types).not.toContain('tool_call_args_delta');
		expect(types).not.toContain('tool_call_executing');
		expect(types).not.toContain('tool_call_result');

		const reaction = events.find((e) => eventType(e) === 'reaction') as StreamReactionEvent;
		expect(reaction.emoji).toBe('🎉');
		// Addressed to the USER message, so the badge doesn't have to be inferred
		// from stream position.
		expect(reaction.messageId).toBe(user.id);
	});

	it('drops the args deltas of a reaction split across chunks', async () => {
		// The suppression can't be a per-event name check: only the FIRST frame
		// carries the tool name. A reaction whose arguments arrive in pieces is
		// where a naive implementation leaks half a tool block.
		const { conv, user, userId } = seedConversationWithUserMessage();
		mocks.upstreamResponses.push(() =>
			sseResponse([
				textChunk('ha'),
				toolCallStartChunk({ index: 0, id: 'call_r', name: 'react_to_message', args: '{"emo' }),
				toolCallStartChunk({ index: 0, id: 'call_r', name: '', args: 'ji":"😂"}' }),
				finishChunk('tool_calls'),
			]),
		);

		const { events } = await runTurn(conv, user, userId);
		expect(events.map(eventType)).toEqual(['start', 'text', 'reaction', 'done']);
		expect((events.find((e) => eventType(e) === 'reaction') as StreamReactionEvent).emoji).toBe(
			'😂',
		);
	});
});

describe('reaction that must not short-circuit the loop', () => {
	it('keeps looping when the model reacted but wrote nothing', async () => {
		// A bare emoji is not a reply. Ending here would leave the user staring at
		// a 🎉 and no words.
		const { conv, user, userId } = seedConversationWithUserMessage();
		mocks.upstreamResponses.push(() =>
			sseResponse([
				toolCallStartChunk({
					index: 0,
					id: 'call_r',
					name: 'react_to_message',
					args: '{"emoji":"🎉"}',
				}),
				finishChunk('tool_calls'),
			]),
		);
		mocks.upstreamResponses.push(() =>
			sseResponse([textChunk('Congratulations!'), finishChunk('stop')]),
		);

		const { events, rebuildCalls } = await runTurn(conv, user, userId);
		expect(mocks.upstreamCalls).toHaveLength(2);
		expect(rebuildCalls).toBe(1);
		expect(walkActiveBranch(conv.id).map((m) => m.role)).toEqual([
			'user',
			'assistant',
			'tool',
			'assistant',
		]);

		// The client cannot infer this: the reaction's four `tool_call_*` frames
		// were all suppressed, so its `sawToolCalls` accumulator stays false and
		// it would otherwise append only the last row — dropping the row that
		// CARRIES the reaction, and with it the badge, the moment the reply lands.
		const done = events.find((e) => eventType(e) === 'done') as StreamDoneEvent;
		expect(done.multiIteration).toBe(true);
	});

	it('keeps looping when a real tool was called alongside the reaction', async () => {
		register({
			definition: {
				type: 'function',
				function: {
					name: 'get_current_time',
					description: 'time',
					parameters: { type: 'object', properties: {}, additionalProperties: false },
				},
			},
			execute: () => ({ content: '{"iso":"2026-09-03T00:00:00Z"}' }),
		});
		const { conv, user, userId } = seedConversationWithUserMessage();
		mocks.upstreamResponses.push(() =>
			sseResponse([
				textChunk('Let me check.'),
				toolCallStartChunk({
					index: 0,
					id: 'call_r',
					name: 'react_to_message',
					args: '{"emoji":"🎉"}',
				}),
				toolCallStartChunk({ index: 1, id: 'call_t', name: 'get_current_time', args: '{}' }),
				finishChunk('tool_calls'),
			]),
		);
		mocks.upstreamResponses.push(() =>
			sseResponse([textChunk("It's midnight."), finishChunk('stop')]),
		);

		const { events, rebuildCalls } = await runTurn(conv, user, userId);
		expect(mocks.upstreamCalls).toHaveLength(2);
		expect(rebuildCalls).toBe(1);

		// The real tool renders its block; the reaction beside it still doesn't.
		const types = events.map(eventType);
		expect(types).toContain('tool_call_start');
		expect(types).toContain('reaction');
		const starts = events.filter((e) => eventType(e) === 'tool_call_start') as Array<{
			toolName: string;
		}>;
		expect(starts.map((e) => e.toolName)).toEqual(['get_current_time']);
	});
});

describe('a reaction that will never be honoured is not persisted', () => {
	it('drops the part when the conversation has reactions switched off', async () => {
		// The tool refuses at execute time, but that refusal lives in a tool row
		// the client doesn't always fetch — so a part left on the row would paint a
		// badge anyway and make the toggle look broken.
		const { conv, user, userId } = seedConversationWithUserMessage();
		mocks.upstreamResponses.push(() =>
			sseResponse([
				textChunk('Congratulations!'),
				toolCallStartChunk({
					index: 0,
					id: 'call_r',
					name: 'react_to_message',
					args: '{"emoji":"🎉"}',
				}),
				finishChunk('tool_calls'),
			]),
		);

		const { events } = await runTurn(conv, user, userId, { disabledFeatures: ['reactions'] });

		expect(events.map(eventType)).toEqual(['start', 'text', 'done']);
		const branch = walkActiveBranch(conv.id);
		// No reaction part, and therefore no tool row answering one.
		expect(branch.map((m) => m.role)).toEqual(['user', 'assistant']);
		expect(branch[1].parts.some((p) => p.type === 'tool_call')).toBe(false);
	});

	it('drops the part when the upstream ended the turn without running tools', async () => {
		// `finish_reason: 'stop'` alongside the call means the tool loop never runs,
		// so the emoji was never validated or authorized — and nothing later would
		// ever contradict a badge drawn from it.
		const { conv, user, userId } = seedConversationWithUserMessage();
		mocks.upstreamResponses.push(() =>
			sseResponse([
				textChunk('Congratulations!'),
				toolCallStartChunk({
					index: 0,
					id: 'call_r',
					name: 'react_to_message',
					args: '{"emoji":"🎉"}',
				}),
				finishChunk('stop'),
			]),
		);

		const { events } = await runTurn(conv, user, userId);

		expect(events.map(eventType)).toEqual(['start', 'text', 'done']);
		const branch = walkActiveBranch(conv.id);
		expect(branch.map((m) => m.role)).toEqual(['user', 'assistant']);
		expect(branch[1].parts.some((p) => p.type === 'tool_call')).toBe(false);
	});

	it('keeps a real tool call the same turn ended without running', async () => {
		// Scoped to reactions: another tool's unexecuted call still renders as a
		// visible block, and dropping it would hide something the user should see.
		register({
			definition: {
				type: 'function',
				function: {
					name: 'get_current_time',
					description: 'time',
					parameters: { type: 'object', properties: {}, additionalProperties: false },
				},
			},
			execute: () => ({ content: '{}' }),
		});
		const { conv, user, userId } = seedConversationWithUserMessage();
		mocks.upstreamResponses.push(() =>
			sseResponse([
				textChunk('Let me check.'),
				toolCallStartChunk({ index: 0, id: 'call_t', name: 'get_current_time', args: '{}' }),
				finishChunk('stop'),
			]),
		);

		await runTurn(conv, user, userId);
		const branch = walkActiveBranch(conv.id);
		expect(branch[1].parts.some((p) => p.type === 'tool_call')).toBe(true);
	});
});

describe('a reaction the model got wrong', () => {
	it('records an error result and emits no reaction frame', async () => {
		const { conv, user, userId } = seedConversationWithUserMessage();
		mocks.upstreamResponses.push(() =>
			sseResponse([
				textChunk('Nice.'),
				toolCallStartChunk({
					index: 0,
					id: 'call_r',
					name: 'react_to_message',
					args: '{"emoji":"congrats!"}',
				}),
				finishChunk('tool_calls'),
			]),
		);

		const { events } = await runTurn(conv, user, userId);
		// Invisible to the user...
		expect(events.map(eventType)).toEqual(['start', 'text', 'done']);
		// ...but visible to the model, which reads it next turn.
		const toolMsg = walkActiveBranch(conv.id)[2];
		expect(toolMsg.parts[0]).toMatchObject({ type: 'tool_result', isError: true });
	});
});

describe('a reaction the model typed instead of calling the tool', () => {
	// leading-reaction.ts covers the shape; these cover what the relay does with
	// the call it synthesizes — the same as with a real one.
	const typed = () =>
		sseResponse([
			textChunk('❤️'),
			textChunk('\n\n'),
			textChunk('Oh, Chris. Come here.'),
			finishChunk('stop'),
		]);
	const textOf = (m: ChatMessage) =>
		m.parts.flatMap((p) => (p.type === 'text' ? [p.text] : [])).join('');

	it('becomes a reaction, and the reply keeps its words without the emoji', async () => {
		const { conv, user, userId } = seedConversationWithUserMessage();
		mocks.upstreamResponses.push(typed);

		const { events, rebuildCalls } = await runTurn(conv, user, userId);

		// Short-circuits like a real reaction alongside a reply.
		expect(mocks.upstreamCalls).toHaveLength(1);
		expect(rebuildCalls).toBe(0);
		const branch = walkActiveBranch(conv.id);
		expect(branch.map((m) => m.role)).toEqual(['user', 'assistant', 'tool']);
		const [, assistant, tool] = branch;
		expect(textOf(assistant)).toBe('Oh, Chris. Come here.');
		expect(assistant.finishReason).toBe('tool_calls');
		const call = assistant.parts.find((p) => p.type === 'tool_call');
		expect(call).toMatchObject({ toolName: 'react_to_message', arguments: '{"emoji":"❤️"}' });
		// The tool really ran — the result answers the synthesized call.
		expect(tool.parts[0]).toMatchObject({
			type: 'tool_result',
			toolCallId: call?.type === 'tool_call' ? call.toolCallId : '',
			result: 'ok',
		});

		// The client never saw the emoji as text, and got the badge.
		const chunks = events.filter((e) => eventType(e) === 'text') as Array<{ chunk: string }>;
		expect(chunks.map((c) => c.chunk).join('')).toBe('Oh, Chris. Come here.');
		expect(events.map(eventType)).not.toContain('tool_call_start');
		const reaction = events.find((e) => eventType(e) === 'reaction') as StreamReactionEvent;
		expect(reaction).toMatchObject({ emoji: '❤️', messageId: user.id });
	});

	it('takes the call itself typed out, and loops on for the reply when it was all there was', async () => {
		const { conv, user, userId } = seedConversationWithUserMessage();
		mocks.upstreamResponses.push(() =>
			sseResponse([textChunk('react_to_message(emoji="😳")'), finishChunk('stop')]),
		);
		mocks.upstreamResponses.push(() => sseResponse([textChunk('omg...'), finishChunk('stop')]));

		const { events } = await runTurn(conv, user, userId);

		expect(mocks.upstreamCalls).toHaveLength(2);
		const branch = walkActiveBranch(conv.id);
		expect(branch.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant']);
		expect(textOf(branch[1])).toBe('');
		expect(branch[1].parts.find((p) => p.type === 'tool_call')).toMatchObject({
			toolName: 'react_to_message',
			arguments: '{"emoji":"😳"}',
		});
		expect(textOf(branch[3])).toBe('omg...');
		const chunks = events.filter((e) => eventType(e) === 'text') as Array<{ chunk: string }>;
		expect(chunks.map((c) => c.chunk).join('')).toBe('omg...');
		expect(events.find((e) => eventType(e) === 'reaction')).toMatchObject({ emoji: '😳' });
	});

	it('is left as text when reactions are switched off', async () => {
		const { conv, user, userId } = seedConversationWithUserMessage();
		mocks.upstreamResponses.push(typed);

		const { events } = await runTurn(conv, user, userId, { disabledFeatures: ['reactions'] });

		const [, assistant] = walkActiveBranch(conv.id);
		expect(textOf(assistant)).toBe('❤️\n\nOh, Chris. Come here.');
		expect(assistant.parts.some((p) => p.type === 'tool_call')).toBe(false);
		expect(events.map(eventType)).not.toContain('reaction');
	});

	it('is left as text when the request did not offer the tool', async () => {
		const { conv, user, userId } = seedConversationWithUserMessage();
		mocks.upstreamResponses.push(typed);

		const { tools: _tools, tool_choice: _choice, ...noTools } = initialBody;
		await runTurn(conv, user, userId, { requestBody: noTools });

		const [, assistant] = walkActiveBranch(conv.id);
		expect(textOf(assistant)).toBe('❤️\n\nOh, Chris. Come here.');
		expect(assistant.finishReason).toBe('stop');
	});

	it("is left as text in a check-in's turn, whose reminder has nowhere to show one", async () => {
		const { conv, user, userId } = seedConversationWithUserMessage();
		mocks.upstreamResponses.push(typed);

		const reminder: ChatMessage = {
			...user,
			parts: [{ type: 'text', text: '(Check-in: …)', checkIn: true }],
		};
		const { events } = await runTurn(conv, reminder, userId);

		const [, assistant] = walkActiveBranch(conv.id);
		expect(textOf(assistant)).toBe('❤️\n\nOh, Chris. Come here.');
		expect(events.map(eventType)).not.toContain('reaction');
	});

	it('is left as text once the model has already reacted this turn', async () => {
		const { conv, user, userId } = seedConversationWithUserMessage();
		mocks.upstreamResponses.push(() =>
			sseResponse([
				toolCallStartChunk({
					index: 0,
					id: 'call_r',
					name: 'react_to_message',
					args: '{"emoji":"🎉"}',
				}),
				finishChunk('tool_calls'),
			]),
		);
		mocks.upstreamResponses.push(typed);

		await runTurn(conv, user, userId);

		const branch = walkActiveBranch(conv.id);
		expect(branch.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant']);
		expect(textOf(branch[3])).toBe('❤️\n\nOh, Chris. Come here.');
		expect(branch[3].parts.some((p) => p.type === 'tool_call')).toBe(false);
	});
});

describe("the turn's live record, for a page that picks it up partway", () => {
	// The shape a character chat's reply often takes: a bare reaction, then the
	// words. Its first two rows are saved while the reply is still being written.
	async function reactThenReply() {
		const { conv, user, userId } = seedConversationWithUserMessage();
		mocks.upstreamResponses.push(() =>
			sseResponse([
				toolCallStartChunk({
					index: 0,
					id: 'call_r',
					name: 'react_to_message',
					args: '{"emoji":"🎉"}',
				}),
				finishChunk('tool_calls'),
			]),
		);
		mocks.upstreamResponses.push(() =>
			sseResponse([textChunk('Congrat'), textChunk('ulations!'), finishChunk('stop')]),
		);
		const { inFlight } = await runTurn(conv, user, userId);
		const [, reacted, tool] = walkActiveBranch(conv.id);
		return { live: inFlight.live!, user, reacted, tool };
	}
	const noop = { onEvent: () => {}, onEnd: () => {} };

	it('gives a page holding only the user message the whole turn', async () => {
		const { live, user } = await reactThenReply();
		expect(live.follow(user.id, noop).backlog.map(eventType)).toEqual([
			'start',
			'reaction',
			'text',
			'done',
		]);
	});

	it('gives a page holding the saved rows only what came after them', async () => {
		const { live, reacted, tool } = await reactThenReply();
		// The reaction's result is written after its call is saved, so a page
		// holding only the call still gets it; one holding the tool row doesn't.
		expect(live.follow(reacted.id, noop).backlog.map(eventType)).toEqual([
			'reaction',
			'text',
			'done',
		]);
		const fromTool = live.follow(tool.id, noop);
		expect(fromTool.backlog.map(eventType)).toEqual(['text', 'done']);
		expect(fromTool.backlog[0]).toMatchObject({ chunk: 'Congratulations!' });
		expect(fromTool.ended).toBe(true);
	});

	/** A `/skill` activation's rows, as `synthesizeSkillActivations` leaves them
	 *  before the relay starts, and the relay params that replay them. */
	function seedActivation() {
		const seeded = seedConversationWithUserMessage();
		const call = appendMessage({
			conversationId: seeded.conv.id,
			parentMessageId: seeded.user.id,
			role: 'assistant',
			parts: [{ type: 'tool_call', toolCallId: 'k1', toolName: 'activate_skill', arguments: '{}' }],
			finishReason: 'tool_calls',
		});
		const result = appendMessage({
			conversationId: seeded.conv.id,
			parentMessageId: call.id,
			role: 'tool',
			parts: [{ type: 'tool_result', toolCallId: 'k1', result: 'skill body', isError: false }],
		});
		const relay = {
			initialParentMessageId: result.id,
			preActivatedToolEvents: [
				{
					toolCallId: 'k1',
					toolName: 'activate_skill',
					arguments: '{}',
					result: 'skill body',
					isError: false,
				},
			],
		};
		return { ...seeded, result, relay };
	}

	it('skips the `/skill` rows saved before the turn began, for a page holding them', async () => {
		const { conv, user, userId, result, relay } = seedActivation();
		mocks.upstreamResponses.push(() => sseResponse([textChunk('Using it.'), finishChunk('stop')]));
		const { inFlight } = await runTurn(conv, user, userId, { relay });
		expect(inFlight.live!.follow(result.id, noop).backlog.map(eventType)).toEqual([
			'start',
			'text',
			'done',
		]);
		// A page that loaded before the rows were written still gets them.
		expect(inFlight.live!.follow(user.id, noop).backlog.map(eventType)).toContain(
			'tool_call_result',
		);
	});

	it('sends none of the `/skill` replay to a page that joins while the turn queues', async () => {
		// A busy single-slot endpoint: the turn waits for the slot with the
		// activation rows already saved and the page holding them.
		const { conv, user, userId, result, relay } = seedActivation();
		const busy: LoadedEndpoint = { ...endpoint, maxConcurrent: 1, resourceGroupMaxConcurrent: 1 };
		const held = await acquireEndpointSlot(busy, {
			work: { purpose: 'chat', modelId: 'someone-else' },
		});
		mocks.upstreamResponses.push(() => sseResponse([textChunk('Using it.'), finishChunk('stop')]));
		const inFlight = inFlightEntryStub(busy);
		const stream = await startStreamingRelay({
			conversationId: conv.id,
			userId,
			conversationTitle: 'test',
			modelKind: 'chat',
			endpoint: busy,
			providerQuirk: 'passthrough',
			requestBody: initialBody,
			userMessage: user,
			storedModelId: 'bridge::test',
			inFlight,
			onComplete: () => {},
			...relay,
		});
		const seen: string[] = [];
		const follow = inFlight.live!.follow(result.id, {
			onEvent: (e) => seen.push(e.type),
			onEnd: () => {},
		});
		expect(follow.backlog.map(eventType)).toEqual(['queued']);

		held.release();
		const events = await drainEvents(stream);
		// The page that sent the turn still gets the replay.
		expect(events.map(eventType)).toContain('tool_call_result');
		expect(seen).toEqual(['start', 'text', 'done']);
	});
});
