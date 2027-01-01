/**
 * A minimal real MCP server over stdio, built on the SDK's own low-level
 * `Server`, for tests/unit/mcp-client-real-sdk.test.ts. Spawned as a subprocess
 * by the client under test, exactly as a configured stdio server would be.
 * Appends a line to $MCP_FIXTURE_SPAWN_LOG, if set, each time it starts.
 * With $MCP_FIXTURE_IGNORE_PROBE, never answers the protocol-era probe.
 */
import { appendFileSync } from 'node:fs';
import process from 'node:process';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

if (process.env.MCP_FIXTURE_SPAWN_LOG) {
	appendFileSync(process.env.MCP_FIXTURE_SPAWN_LOG, 'started\n');
}

const server = new Server(
	{ name: 'stdio-fixture', version: '0.0.0' },
	{ capabilities: { tools: {} } },
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
	tools: [
		{
			name: 'echo',
			description: 'Echo the text back',
			inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
		},
	],
}));

server.setRequestHandler(CallToolRequestSchema, async (req) => {
	if (req.params.name !== 'echo') throw new Error(`unknown tool ${req.params.name}`);
	return { content: [{ type: 'text', text: `stdio:${String(req.params.arguments?.text)}` }] };
});

const transport = new StdioServerTransport();
await server.connect(transport);

if (process.env.MCP_FIXTURE_IGNORE_PROBE) {
	const deliver = transport.onmessage;
	transport.onmessage = (message, extra) => {
		if (message.method !== 'server/discover') deliver?.(message, extra);
	};
}
