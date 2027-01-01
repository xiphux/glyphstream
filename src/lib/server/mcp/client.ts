import { Client, ProtocolError, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/client/stdio';
import { withTimeout } from '../util/with-timeout';
import type { LoadedMcpServer } from './config';

export interface McpToolDescriptor {
	name: string;
	description: string;
	inputSchema: Record<string, unknown>;
}

export type McpContentBlock =
	| { type: 'text'; text: string }
	| { type: 'image'; data: string; mimeType: string }
	| { type: 'audio'; data: string; mimeType: string }
	| { type: 'resource'; resource: unknown }
	| { type: string; [k: string]: unknown };

export interface McpCallResult {
	content: McpContentBlock[];
	isError: boolean;
}

/**
 * A thin wrapper around an MCP SDK Client + its transport. Hides the
 * transport-vs-Client split from the registry so connection lifecycle
 * logic is transport-agnostic.
 */
export interface McpConnection {
	listTools(): Promise<McpToolDescriptor[]>;
	callTool(
		name: string,
		args: unknown,
		signal: AbortSignal,
		timeoutMs: number,
	): Promise<McpCallResult>;
	close(): Promise<void>;
	/** Subscribe to transport-level close events (subprocess died, HTTP session expired). */
	onClose(cb: () => void): void;
}

/**
 * Spawn the configured MCP server, complete the protocol handshake, and
 * return a connection wrapper. Throws on any failure (caller catches and
 * records).
 *
 * Servers speak one of two protocol eras: `modern` (2026-07-28 on, no handshake)
 * or `legacy` (the `initialize` handshake). The first attempt probes for the
 * era; see openProbingEra.
 *
 * For Streamable HTTP transports this re-rolls the handshake on a "Session
 * not found" response, up to MAX_CONNECT_ATTEMPTS times in total. That
 * constant is load-bearing beyond this function: each attempt carries the
 * full `connectTimeoutMs` (plus the era probe's, see MAX_ERA_PROBES), so it
 * sets how long a healthy connect can take, and healthyBootstrapBudgetMs in
 * registry.ts prices the readiness wait off it. Changing it changes that
 * budget. Per the MCP spec, the client is meant to discard a stale session ID
 * and re-initialize when it sees this; the SDK doesn't do that automatically.
 * At boot we have no session ID of our own to clear, but the upstream's session
 * affinity may need a second roll — Fastmail's MCP, for example, load-
 * balances such that `initialize` and `notifications/initialized` can
 * land on different replicas, and the second one rejects the session
 * the first one just minted. Rebuilding the Client + transport and
 * trying again clears the SDK's internal `_sessionId` for free. Only the
 * legacy era has sessions, so the re-roll doesn't probe again.
 */
export const MAX_CONNECT_ATTEMPTS = 2;

/** The most era probes one connect can make: a stdio server may need a second. */
export const MAX_ERA_PROBES = 2;

/**
 * How long a server gets to answer the era probe, on top of `connectTimeoutMs`.
 * Never longer than that, so an operator's short timeout stays short. A legacy
 * stdio server that ignores unknown requests costs all of it, on the first
 * connect only.
 */
export function eraProbeTimeoutMs(connectTimeoutMs: number): number {
	return Math.min(10_000, connectTimeoutMs);
}

/**
 * Ids of the stdio servers last seen to be legacy. Probing a stdio server
 * spawns a second, throwaway process, which every respawn after an idle reap
 * would otherwise pay for. HTTP servers aren't remembered: their probe is one
 * request, and they can be upgraded while this process runs.
 */
const legacyStdioServers = new Set<string>();

export async function connectMcpServer(
	cfg: LoadedMcpServer,
	connectTimeoutMs: number,
): Promise<McpConnection> {
	let lastErr: unknown;
	for (let attempt = 1; attempt <= MAX_CONNECT_ATTEMPTS; attempt++) {
		try {
			return attempt === 1
				? await openProbingEra(cfg, connectTimeoutMs)
				: await openMcpConnection(cfg, connectTimeoutMs, 'legacy');
		} catch (err) {
			lastErr = err;
			// Anything that isn't a retryable session-loss fails now, on any
			// attempt. Only the session-lost case falls through to another roll.
			if (!(cfg.transport === 'http' && isSessionLostError(err))) throw err;
		}
	}
	throw lastErr;
}

/**
 * Connect in whichever era the server speaks. The SDK itself falls back to the
 * legacy handshake when the probe's answer identifies a legacy server; this
 * also falls back when the probe settles nothing (a 5xx, silence over HTTP, a
 * dropped connection, a 401 or 403), since a legacy server or a gateway in
 * front of it may react that way to a request it doesn't know. If the server
 * is really down or the token is bad, the handshake reports it.
 *
 * The opposite mistake happens on stdio: a modern server still starting when
 * the probe gives up (a first `npx` install), or upgraded since it was last
 * seen, is taken for a legacy one and refuses the handshake. It gets one more
 * probe.
 */
async function openProbingEra(
	cfg: LoadedMcpServer,
	connectTimeoutMs: number,
): Promise<McpConnection> {
	const knownLegacy = legacyStdioServers.has(cfg.id);
	try {
		return await openMcpConnection(cfg, connectTimeoutMs, knownLegacy ? 'legacy' : 'auto');
	} catch (err) {
		legacyStdioServers.delete(cfg.id);
		if (isInconclusiveProbeError(err)) {
			return await openMcpConnection(cfg, connectTimeoutMs, 'legacy');
		}
		if (cfg.transport === 'stdio' && err instanceof ProtocolError) {
			return await openMcpConnection(cfg, connectTimeoutMs, 'auto');
		}
		throw err;
	}
}

/**
 * Whether connecting failed in the era probe, before any handshake. Matches on
 * the message because a probe timeout shares its code with a handshake timeout.
 */
function isInconclusiveProbeError(err: unknown): boolean {
	return err instanceof Error && err.message.startsWith('Version negotiation');
}

/**
 * Detect a "Session not found" signal from the upstream. The spec maps
 * this to HTTP 404 + JSON-RPC code -32001, but real-world MCP servers
 * vary (Fastmail returns it as -32600 "Invalid Request"), so match on
 * the message text rather than the code.
 */
function isSessionLostError(err: unknown): boolean {
	if (!(err instanceof Error)) return false;
	return /session not found/i.test(err.message);
}

/**
 * A `fetch` for the StreamableHTTP transport that declines the OPTIONAL
 * server→client GET SSE stream: it answers that GET with a synthetic 405, which
 * the SDK reads as "server offers no GET stream" (`_startOrAuthSse`) and then
 * operates POST-only. GlyphStream never consumes server-initiated messages, so
 * this loses nothing functionally. Used for HTTP servers configured `post_only`
 * — notably Fastmail, whose long-lived GET stream the runtime can't always drain
 * (some Node/undici + egress combinations), and which routes tool responses INTO
 * that stream, so leaving it open hangs every call to the request timeout.
 *
 * Exported for unit testing; not part of the module's public surface.
 */
export function postOnlyFetch(input: string | URL, init?: RequestInit): Promise<Response> {
	const method = (init?.method ?? 'GET').toUpperCase();
	const accept = new Headers(init?.headers).get('accept') ?? '';
	if (method === 'GET' && accept.includes('text/event-stream')) {
		return Promise.resolve(
			new Response(null, { status: 405, statusText: 'SSE stream disabled (post_only)' }),
		);
	}
	return fetch(input, init);
}

async function openMcpConnection(
	cfg: LoadedMcpServer,
	connectTimeoutMs: number,
	era: 'auto' | 'legacy',
): Promise<McpConnection> {
	const probeTimeoutMs = era === 'auto' ? eraProbeTimeoutMs(connectTimeoutMs) : 0;
	const client = new Client(
		// __APP_VERSION__ is baked from package.json at build time (see
		// vite.config.ts). Keeps the MCP initialize handshake's
		// clientInfo.version in lockstep with the build the server's
		// actually running, instead of drifting silently on each bump.
		{ name: 'glyphstream', version: __APP_VERSION__ },
		{
			capabilities: {},
			versionNegotiation: { mode: era, probe: { timeoutMs: probeTimeoutMs } },
		},
	);

	const transport =
		cfg.transport === 'stdio'
			? new StdioClientTransport({
					command: cfg.command,
					args: cfg.args,
					env: { ...getDefaultEnvironment(), ...cfg.env },
				})
			: new StreamableHTTPClientTransport(new URL(cfg.url), {
					requestInit: cfg.apiKey
						? { headers: { Authorization: `Bearer ${cfg.apiKey}` } }
						: undefined,
					// post_only servers decline the server→client GET SSE stream — see
					// postOnlyFetch. Default keeps the SDK's normal (stream-enabled) fetch.
					...(cfg.postOnly ? { fetch: postOnlyFetch } : {}),
				});

	try {
		// Bounded here because the SDK's own timeout covers neither the probe nor
		// the handshake's closing notification.
		await withTimeout(
			client.connect(transport, { timeout: connectTimeoutMs }),
			probeTimeoutMs + connectTimeoutMs,
			'MCP connect',
		);
	} catch (err) {
		await transport.close().catch(() => {});
		throw err;
	}

	if (cfg.transport === 'stdio' && client.getProtocolEra() === 'legacy') {
		legacyStdioServers.add(cfg.id);
	}

	const closeListeners: Array<() => void> = [];
	const originalOnClose = client.onclose;
	client.onclose = () => {
		try {
			originalOnClose?.();
		} finally {
			for (const cb of closeListeners) {
				try {
					cb();
				} catch {
					// listeners must not throw past us
				}
			}
		}
	};

	return {
		async listTools(): Promise<McpToolDescriptor[]> {
			const res = await client.listTools(undefined, { timeout: connectTimeoutMs });
			return res.tools.map((t) => ({
				name: t.name,
				description: t.description ?? '',
				inputSchema: (t.inputSchema as Record<string, unknown>) ?? { type: 'object' },
			}));
		},

		async callTool(name, args, signal, timeoutMs): Promise<McpCallResult> {
			const res = await client.callTool(
				{ name, arguments: (args as Record<string, unknown> | undefined) ?? {} },
				{ signal, timeout: timeoutMs },
			);
			return {
				content: (res.content as McpContentBlock[]) ?? [],
				isError: res.isError === true,
			};
		},

		async close() {
			await client.close().catch(() => {});
		},

		onClose(cb) {
			closeListeners.push(cb);
		},
	};
}
