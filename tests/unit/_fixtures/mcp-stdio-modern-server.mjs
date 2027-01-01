/**
 * A stdio MCP server that speaks only the 2026-07-28 protocol and refuses the
 * older handshake. Appends a line to $MCP_FIXTURE_SPAWN_LOG each time it starts;
 * with $MCP_FIXTURE_SLOW_FIRST_START, the first start outlasts the test's era
 * probe, as a first `npx` install does.
 */
import { appendFileSync, readFileSync } from 'node:fs';
import process from 'node:process';
import { setTimeout as sleep } from 'node:timers/promises';
import { Server } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';

const spawnLog = process.env.MCP_FIXTURE_SPAWN_LOG;
appendFileSync(spawnLog, 'started\n');
const starts = readFileSync(spawnLog, 'utf8').trim().split('\n').length;
if (process.env.MCP_FIXTURE_SLOW_FIRST_START && starts === 1) await sleep(10_000);

serveStdio(
	() => {
		const server = new Server(
			{ name: 'stdio-modern-fixture', version: '0.0.0' },
			{ capabilities: { tools: {} } },
		);
		server.setRequestHandler('tools/list', () => ({
			tools: [{ name: 'modern_echo', inputSchema: { type: 'object' } }],
		}));
		return server;
	},
	{ legacy: 'reject' },
);
