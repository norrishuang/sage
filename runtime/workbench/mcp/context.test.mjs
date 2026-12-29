import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { fail } from '../errors.mjs';
import { inventoryColumns, inventorySqlBindings } from '../release/inventory.mjs';
import { configureContext } from './context.mjs';

test('MCP clients discover published Context and run only scoped SQL on its current release', async t => {
  const scope = { contextId: 'replenishment', plant: 'EAST' };
  const source = { database: 'fixture', table: 'inventory', columns: inventoryColumns, binding: { revision: '1' } };
  const releaseId = 'release-' + '3'.repeat(64);
  const manifest = {
    domainId: scope.contextId, releaseId, kind: 'product', state: 'effective', sources: [source], tools: [],
    scope: { plants: ['EAST'], snapshotId: 'published-snapshot', dataAsOf: '2026-06-15T01:00:00.000Z' }
  };
  const executions = [];
  const context = configureContext({
    pin: async () => manifest,
    authorize(domainId, plant) {
      if (domainId !== scope.contextId || plant !== scope.plant) fail('FORBIDDEN');
    },
    t8: { queryInventory: async ({ readSql }) => readSql(source) },
    querySql: async (definition, bindings) => {
      executions.push({ definition, bindings });
      return { rows: [{ shortageUnits: 40 }], queryExecutionId: 'synthetic-id' };
    },
    audit() {}
  });
  const server = createServer((req, res) => context.handle(req, res, undefined, 'synthetic-request'));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const client = new Client({ name: 'integration-test', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL('http://127.0.0.1:' + server.address().port + '/mcp'));
  await client.connect(transport);
  t.after(() => client.close());

  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(tool => tool.name).sort(), ['get_context', 'query_sql']);
  const getContext = await client.callTool({ name: 'get_context', arguments: scope });
  assert.equal(getContext.structuredContent.releaseId, releaseId);
  assert.equal(getContext.structuredContent.contextId, scope.contextId);
  assert.ok(!('domainId' in getContext.structuredContent));
  const [{ sql }] = getContext.structuredContent.statements;
  const query = overrides => client.callTool({ name: 'query_sql',
    arguments: { ...scope, releaseId, operation: 'inventory', sql, ...overrides } });
  for (const overrides of [{ plant: 'SOUTH' }, { releaseId: 'release-' + '4'.repeat(64) }, { sql: 'SELECT 1' }]) {
    assert.equal((await query(overrides)).isError, true);
  }
  assert.equal(executions.length, 0);
  const result = await query();
  assert.deepEqual(result.structuredContent.rows, [{ shortageUnits: 40 }]);
  assert.equal(result.structuredContent.queryExecutionId, 'synthetic-id');
  assert.deepEqual(executions[0].bindings, { ...manifest.scope, plant: 'EAST' });
});


test('Athena inventory row identifiers match their published Ontop IRIs', () => {
  const raw = inventorySqlBindings([{ inventory_snapshot_id: "件-A/2026 (+5%)" }]);
  assert.equal(raw.results.bindings[0].row.value, 'https://example.org/data/t8-inventory/件-A%2F2026%20%28%2B5%25%29');
});
