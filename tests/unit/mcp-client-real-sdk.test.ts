/**
 * `connectMcpServer` against REAL MCP servers, with no mocks of the SDK: legacy
 * ones built on the v1 SDK (`@modelcontextprotocol/sdk`, a dependency only for
 * this) and modern-only ones on the v2 SDK.
 *
 * mcp-client.test.ts mocks the SDK entry points and the registry tests mock our
 * client, so an auto-merged SDK minor that changed transport behavior or error
 * classes would pass the suite. These pin what we rely on:
 *
 * - connecting to both protocol eras, including to a legacy server that reacts
 *   badly to the era probe;
 * - list/call round-trips over Streamable HTTP and stdio, with the bearer header
 *   and `isError` surfaced as we map them;
 * - `post_only` never opening the server→client GET stream;
 * - the handshake re-roll on a "Session not found" response (the Fastmail case);
 * - the error CLASSES registry.ts's retry decision keys on: a server-side tool
 *   error must be `ProtocolError`, and an HTTP error status or a timeout
 *   `SdkError` (neither may be retried — the call may have run), while a
 *   refused connection must be neither (safe to retry);
 * - a per-call timeout rejecting within the budget;
 * - `onClose` firing when a stdio server exits.
 */
import {
	createServer,
	type IncomingMessage,
	type Server as HttpServer,
	type ServerResponse,
} from 'node:http';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import process from 'node:process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
	CallToolRequestSchema,
	ErrorCode,
	ListToolsRequestSchema,
	McpError,
} from '@modelcontextprotocol/sdk/types.js';
import { ProtocolError, SdkError, SdkErrorCode, SdkHttpError } from '@modelcontextprotocol/client';
import { createMcpHandler, Server as ModernServer } from '@modelcontextprotocol/server';
import { connectMcpServer, type McpConnection } from '../../src/lib/server/mcp/client';
import type { LoadedHttpMcpServer, LoadedStdioMcpServer } from '../../src/lib/server/mcp/config';

vi.stubGlobal('__APP_VERSION__', 'test');

const TIMEOUT_MS = 5000;

/** A real SDK server: `echo`, `fail` (handler throws), and `slow` (never answers
 *  within the test's timeout). Stateful Streamable HTTP, one session per client. */
function mcpServer(): Server {
	const server = new Server(
		{ name: 'http-fixture', version: '0.0.0' },
		{ capabilities: { tools: {} } },
	);
	server.setRequestHandler(ListToolsRequestSchema, () => ({
		tools: [
			{
				name: 'echo',
				description: 'Echo the text back',
				inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
			},
			{ name: 'fail', inputSchema: { type: 'object' } },
			{ name: 'soft_fail', inputSchema: { type: 'object' } },
			{ name: 'slow', inputSchema: { type: 'object' } },
		],
	}));
	server.setRequestHandler(CallToolRequestSchema, async (req) => {
		switch (req.params.name) {
			case 'echo':
				return { content: [{ type: 'text', text: `http:${String(req.params.arguments?.text)}` }] };
			case 'soft_fail':
				return { content: [{ type: 'text', text: 'nope' }], isError: true };
			case 'fail':
				throw new McpError(ErrorCode.InternalError, 'tool exploded');
			case 'slow':
				await new Promise((r) => setTimeout(r, 30_000));
				return { content: [] };
			default:
				throw new McpError(ErrorCode.MethodNotFound, `unknown tool ${req.params.name}`);
		}
	});
	return server;
}

interface Harness {
	url: string;
	requests: Array<{
		method: string;
		accept: string;
		authorization: string | undefined;
		/** The JSON-RPC method, on a POST. */
		rpc: string | undefined;
	}>;
	/** Answer the next N POSTs, the handshake's and era probe's aside, with the given status + body. */
	failNext: (count: number, status: number, body: unknown) => void;
	close: () => Promise<void>;
}

const harnesses: Harness[] = [];
const connections: McpConnection[] = [];

/** `answers` replies to the JSON-RPC methods it names in place of the SDK server. */
async function startHttpServer(
	answers: Record<string, (res: ServerResponse) => void> = {},
): Promise<Harness> {
	const transports = new Map<string, StreamableHTTPServerTransport>();
	const requests: Harness['requests'] = [];
	let failures: { count: number; status: number; body: unknown } | null = null;

	const readBody = (req: IncomingMessage) =>
		new Promise<unknown>((resolve) => {
			let raw = '';
			req.on('data', (c: Buffer) => (raw += c.toString('utf8')));
			req.on('end', () => resolve(raw ? JSON.parse(raw) : undefined));
		});

	const http: HttpServer = createServer((req, res) => {
		void (async () => {
			const body = req.method === 'POST' ? await readBody(req) : undefined;
			const rpc = (body as { method?: string } | undefined)?.method;
			requests.push({
				method: req.method ?? '',
				accept: req.headers.accept ?? '',
				authorization: req.headers.authorization,
				rpc,
			});
			const isInitialize = rpc === 'initialize';
			const isProbe = rpc === 'server/discover';

			const answer = rpc === undefined ? undefined : answers[rpc];
			if (answer) {
				answer(res);
				return;
			}

			if (failures && failures.count > 0 && req.method === 'POST' && !isInitialize && !isProbe) {
				failures.count--;
				res.writeHead(failures.status, { 'content-type': 'application/json' });
				res.end(JSON.stringify(failures.body));
				return;
			}

			const sessionId = req.headers['mcp-session-id'] as string | undefined;
			let transport = sessionId ? transports.get(sessionId) : undefined;
			if (!transport && isInitialize) {
				transport = new StreamableHTTPServerTransport({
					sessionIdGenerator: () => randomUUID(),
					onsessioninitialized: (id) => {
						transports.set(id, transport!);
					},
				});
				await mcpServer().connect(transport);
			}
			if (!transport) {
				res.writeHead(404, { 'content-type': 'application/json' });
				res.end(
					JSON.stringify({
						jsonrpc: '2.0',
						error: { code: -32001, message: 'Session not found' },
						id: null,
					}),
				);
				return;
			}
			await transport.handleRequest(req, res, body);
		})();
	});
	await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
	const { port } = http.address() as AddressInfo;

	const harness: Harness = {
		url: `http://127.0.0.1:${port}/mcp`,
		requests,
		failNext: (count, status, body) => (failures = { count, status, body }),
		close: async () => {
			for (const t of transports.values()) await t.close().catch(() => {});
			http.closeAllConnections();
			await new Promise<void>((r) => http.close(() => r()));
		},
	};
	harnesses.push(harness);
	return harness;
}

function httpCfg(url: string, overrides: Partial<LoadedHttpMcpServer> = {}): LoadedHttpMcpServer {
	return {
		id: 'fixture',
		displayName: 'Fixture',
		auth: 'global',
		timeoutSeconds: 5,
		idleTimeoutSeconds: 0,
		deferTools: false,
		transport: 'http',
		url,
		apiKey: null,
		postOnly: false,
		...overrides,
	};
}

async function connect(
	cfg: LoadedHttpMcpServer | LoadedStdioMcpServer,
	timeoutMs = TIMEOUT_MS,
): Promise<McpConnection> {
	const conn = await connectMcpServer(cfg, timeoutMs);
	connections.push(conn);
	return conn;
}

const signal = () => new AbortController().signal;

afterEach(async () => {
	for (const c of connections.splice(0)) await c.close();
	for (const h of harnesses.splice(0)) await h.close();
});

describe('connectMcpServer over Streamable HTTP (real SDK server)', () => {
	it('lists tools and round-trips a call, sending the bearer token', async () => {
		const h = await startHttpServer();
		const conn = await connect(httpCfg(h.url, { apiKey: 'secret-token' }));

		const tools = await conn.listTools();
		expect(tools.map((t) => t.name)).toEqual(['echo', 'fail', 'soft_fail', 'slow']);
		expect(tools[0]).toEqual({
			name: 'echo',
			description: 'Echo the text back',
			inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
		});
		expect(tools[1].description).toBe('');

		const res = await conn.callTool('echo', { text: 'hi' }, signal(), TIMEOUT_MS);
		expect(res).toEqual({ content: [{ type: 'text', text: 'http:hi' }], isError: false });

		const soft = await conn.callTool('soft_fail', {}, signal(), TIMEOUT_MS);
		expect(soft.isError).toBe(true);

		const posts = h.requests.filter((r) => r.method === 'POST');
		expect(posts.length).toBeGreaterThan(0);
		expect(posts.every((r) => r.authorization === 'Bearer secret-token')).toBe(true);
	});

	it('post_only never opens the server→client GET event stream', async () => {
		// Contrast first, so "no GET" below means something: by default the SDK
		// does open the stream after the handshake.
		const plain = await startHttpServer();
		await connect(httpCfg(plain.url));
		await expect
			.poll(() =>
				plain.requests.some((r) => r.method === 'GET' && r.accept.includes('text/event-stream')),
			)
			.toBe(true);

		const h = await startHttpServer();
		const conn = await connect(httpCfg(h.url, { postOnly: true }));

		await conn.listTools();
		await conn.callTool('echo', { text: 'x' }, signal(), TIMEOUT_MS);

		expect(h.requests.filter((r) => r.method === 'GET')).toEqual([]);
	});

	it('re-rolls the handshake once on "Session not found"', async () => {
		const h = await startHttpServer();
		// The first post-initialize POST of the first attempt (the
		// notifications/initialized message) is rejected the way Fastmail's
		// load balancer does; the second attempt connects cleanly.
		h.failNext(1, 404, {
			jsonrpc: '2.0',
			error: { code: -32600, message: 'Invalid Request: Session not found' },
			id: null,
		});

		const conn = await connect(httpCfg(h.url));

		expect(h.requests.filter((r) => r.rpc === 'initialize').length).toBe(2);
		expect(h.requests.filter((r) => r.rpc === 'server/discover').length).toBe(1);
		expect((await conn.listTools()).length).toBe(4);
	});

	it('a server-side tool error is a ProtocolError (registry must not retry it)', async () => {
		const h = await startHttpServer();
		const conn = await connect(httpCfg(h.url));

		const err = await conn.callTool('fail', {}, signal(), TIMEOUT_MS).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(ProtocolError);
		expect((err as ProtocolError).message).toContain('tool exploded');
	});

	it('an HTTP error status is an SdkHttpError (registry must not retry it)', async () => {
		const h = await startHttpServer();
		const conn = await connect(httpCfg(h.url));
		h.failNext(1, 500, { error: 'boom' });

		const err = await conn
			.callTool('echo', { text: 'x' }, signal(), TIMEOUT_MS)
			.catch((e: unknown) => e);
		expect(err).toBeInstanceOf(SdkHttpError);
	});

	it('a refused connection is neither class (registry may retry it)', async () => {
		const h = await startHttpServer();
		const conn = await connect(httpCfg(h.url));
		await h.close();
		harnesses.splice(harnesses.indexOf(h), 1);

		const err = await conn
			.callTool('echo', { text: 'x' }, signal(), TIMEOUT_MS)
			.catch((e: unknown) => e);
		expect(err).toBeInstanceOf(Error);
		expect(err).not.toBeInstanceOf(ProtocolError);
		expect(err).not.toBeInstanceOf(SdkError);
	});

	it('rejects a call that outlives its timeout, as an SdkError', async () => {
		const h = await startHttpServer();
		const conn = await connect(httpCfg(h.url));

		const started = Date.now();
		const err = await conn.callTool('slow', {}, signal(), 300).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(SdkError);
		expect((err as SdkError).code).toBe(SdkErrorCode.RequestTimeout);
		expect(Date.now() - started).toBeLessThan(3000);
	});

	it('connects to a legacy server that answers the era probe with a 500', async () => {
		const h = await startHttpServer({ 'server/discover': (res) => res.writeHead(500).end() });
		const conn = await connect(httpCfg(h.url));
		expect((await conn.listTools()).length).toBe(4);
	});

	it('connects to a legacy server that drops the connection on the era probe', async () => {
		const h = await startHttpServer({ 'server/discover': (res) => res.destroy() });
		const conn = await connect(httpCfg(h.url));
		expect((await conn.listTools()).length).toBe(4);
	});

	it('connects to a legacy server whose gateway refuses the era probe with a 403', async () => {
		const h = await startHttpServer({ 'server/discover': (res) => res.writeHead(403).end() });
		const conn = await connect(httpCfg(h.url));
		expect((await conn.listTools()).length).toBe(4);
	});

	it('connects to a legacy server that never answers the era probe', async () => {
		const h = await startHttpServer({ 'server/discover': () => {} });
		const conn = await connect(httpCfg(h.url), 300);
		expect((await conn.listTools()).length).toBe(4);
	});

	it.each(['notifications/initialized', 'initialize'])(
		'gives up on a server that hangs on %s',
		async (method) => {
			const h = await startHttpServer({ [method]: () => {} });
			const started = Date.now();
			await expect(connect(httpCfg(h.url), 300)).rejects.toThrow(/timed out/);
			expect(Date.now() - started).toBeLessThan(3000);
		},
	);

	it('holds the tool listing to the connect timeout', async () => {
		const h = await startHttpServer({ 'tools/list': () => {} });
		const conn = await connect(httpCfg(h.url), 300);
		await expect(conn.listTools()).rejects.toThrow(/timed out/);
	});

	it('reports a rejected token as the 401 it is', async () => {
		const http = createServer((_req, res) => res.writeHead(401).end());
		await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
		try {
			const { port } = http.address() as AddressInfo;
			const err = await connect(httpCfg(`http://127.0.0.1:${port}/mcp`)).catch((e: unknown) => e);
			expect(err).toBeInstanceOf(SdkHttpError);
			expect((err as SdkHttpError).status).toBe(401);
		} finally {
			http.closeAllConnections();
			http.close();
		}
	});
});

describe('connectMcpServer to a modern-only server (real SDK server)', () => {
	/** Refuses the `initialize` handshake. `tools/list` takes two pages. */
	async function startModernServer(): Promise<Harness> {
		const handler = createMcpHandler(
			() => {
				const server = new ModernServer(
					{ name: 'modern-fixture', version: '0.0.0' },
					{ capabilities: { tools: {} } },
				);
				server.setRequestHandler('tools/list', (req) =>
					req.params?.cursor
						? { tools: [{ name: 'slow', inputSchema: { type: 'object' } }] }
						: { tools: [{ name: 'echo', inputSchema: { type: 'object' } }], nextCursor: 'p2' },
				);
				server.setRequestHandler('tools/call', async (req) => {
					if (req.params.name === 'slow') await new Promise((r) => setTimeout(r, 2000));
					return {
						content: [{ type: 'text', text: `modern:${String(req.params.arguments?.text)}` }],
					};
				});
				return server;
			},
			{ legacy: 'reject' },
		);
		const requests: Harness['requests'] = [];
		const http = createServer((req, res) => {
			void (async () => {
				let raw = '';
				for await (const chunk of req) raw += String(chunk);
				requests.push({
					method: req.method ?? '',
					accept: req.headers.accept ?? '',
					authorization: req.headers.authorization,
					rpc: raw ? (JSON.parse(raw) as { method?: string }).method : undefined,
				});
				const response = await handler.fetch(
					new Request(`http://${req.headers.host}${req.url}`, {
						method: req.method,
						headers: req.headers as Record<string, string>,
						body: raw || undefined,
					}),
				);
				res.writeHead(response.status, Object.fromEntries(response.headers));
				res.end(Buffer.from(await response.arrayBuffer()));
			})();
		});
		await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
		const harness: Harness = {
			url: `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`,
			requests,
			failNext: () => {},
			close: async () => {
				http.closeAllConnections();
				await new Promise<void>((r) => http.close(() => r()));
			},
		};
		harnesses.push(harness);
		return harness;
	}

	it('lists every page of tools and round-trips a call, without a handshake', async () => {
		const h = await startModernServer();
		const conn = await connect(httpCfg(h.url, { apiKey: 'secret-token' }));

		expect((await conn.listTools()).map((t) => t.name)).toEqual(['echo', 'slow']);
		const res = await conn.callTool('echo', { text: 'hi' }, signal(), TIMEOUT_MS);
		expect(res).toEqual({ content: [{ type: 'text', text: 'modern:hi' }], isError: false });

		expect(h.requests.some((r) => r.rpc === 'initialize')).toBe(false);
		expect(h.requests.every((r) => r.authorization === 'Bearer secret-token')).toBe(true);
	});

	it('rejects a call that outlives its timeout, as an SdkError', async () => {
		const h = await startModernServer();
		const conn = await connect(httpCfg(h.url));

		const err = await conn.callTool('slow', {}, signal(), 300).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(SdkError);
		expect((err as SdkError).code).toBe(SdkErrorCode.RequestTimeout);
	});
});

describe('connectMcpServer over stdio (real SDK server subprocess)', () => {
	const serverScript = fileURLToPath(new URL('./_fixtures/mcp-stdio-server.mjs', import.meta.url));

	function stdioCfg(): LoadedStdioMcpServer {
		return {
			id: 'stdio-fixture',
			displayName: 'Stdio fixture',
			auth: 'global',
			timeoutSeconds: 5,
			idleTimeoutSeconds: 0,
			deferTools: false,
			transport: 'stdio',
			command: process.execPath,
			args: [serverScript],
			env: {},
		};
	}

	it('spawns the server, lists tools and round-trips a call', async () => {
		const conn = await connect(stdioCfg());

		expect((await conn.listTools()).map((t) => t.name)).toEqual(['echo']);
		const res = await conn.callTool('echo', { text: 'yo' }, signal(), TIMEOUT_MS);
		expect(res).toEqual({ content: [{ type: 'text', text: 'stdio:yo' }], isError: false });
	});

	describe('era detection', () => {
		const modernScript = fileURLToPath(
			new URL('./_fixtures/mcp-stdio-modern-server.mjs', import.meta.url),
		);
		let dir: string;
		let spawnLog: string;

		beforeEach(async () => {
			dir = await mkdtemp(join(tmpdir(), 'mcp-spawns-'));
			spawnLog = join(dir, 'log');
		});
		afterEach(() => rm(dir, { recursive: true }));

		/** The id also keys the client's memory of legacy servers, so each test needs its own. */
		const cfg = (id: string, env: Record<string, string> = {}): LoadedStdioMcpServer => ({
			...stdioCfg(),
			id,
			env: { MCP_FIXTURE_SPAWN_LOG: spawnLog, ...env },
		});
		const spawns = async () => (await readFile(spawnLog, 'utf8')).trim().split('\n').length;

		it('probes a legacy server once, then respawns it without the extra process', async () => {
			await connect(cfg('legacy'));
			expect(await spawns()).toBe(2);
			await connect(cfg('legacy'));
			expect(await spawns()).toBe(3);
		});

		it('connects to a legacy server that never answers the probe', async () => {
			const conn = await connect(cfg('silent', { MCP_FIXTURE_IGNORE_PROBE: '1' }), 1500);
			expect((await conn.listTools()).map((t) => t.name)).toEqual(['echo']);
		});

		it('connects to a modern server too slow to answer the first probe', async () => {
			const slow = { ...cfg('slow', { MCP_FIXTURE_SLOW_FIRST_START: '1' }), args: [modernScript] };
			const conn = await connect(slow, 1500);
			expect((await conn.listTools()).map((t) => t.name)).toEqual(['modern_echo']);
		});

		it('connects to a server upgraded from legacy to modern since it was last seen', async () => {
			await connect(cfg('upgraded'));
			const conn = await connect({ ...cfg('upgraded'), args: [modernScript] });
			expect((await conn.listTools()).map((t) => t.name)).toEqual(['modern_echo']);
		});
	});

	it('fires onClose when the connection closes', async () => {
		const conn = await connectMcpServer(stdioCfg(), TIMEOUT_MS);
		const closed = new Promise<void>((resolve) => conn.onClose(resolve));

		await conn.close();

		await expect(closed).resolves.toBeUndefined();
	});
});
