import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { z } from 'zod';
import { configureContext } from './context.mjs';

test('the MCP endpoint serves only the tools registered for the request', async t => {
  const context = configureContext({ extend: server => server.registerTool('search_context',
    { inputSchema: { question: z.string() } }, async ({ question }) => ({ structuredContent: { question }, content: [] })) });
  const server = createServer((req, res) => context.handle(req, res, undefined));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const client = new Client({ name: 'integration-test', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL('http://127.0.0.1:' + server.address().port + '/mcp')));
  t.after(() => client.close());
  assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), ['search_context']);
  assert.deepEqual((await client.callTool({ name: 'search_context', arguments: { question: '库存' } })).structuredContent,
    { question: '库存' });
});
