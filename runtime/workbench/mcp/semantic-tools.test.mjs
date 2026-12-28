import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import * as retrieval from '../context/retrieval.mjs';
import { SageError } from '../errors.mjs';
import { createSemanticTools } from './semantic-tools.mjs';

const model = JSON.parse(readFileSync(new URL('../../../fixtures/demo/replenishment/semantic-model.json', import.meta.url), 'utf8'));
const revision = 'b'.repeat(64);
const catalog = { domains: [{ id: 'replenishment', name: '补货', aliases: ['补货'] }, { id: 'quality', name: '质量', aliases: [] }] };

async function connect({ grants, approved = { revision, model, approvedAt: '2026-12-28T00:00:00.000Z' }, executor } = {}) {
  const calls = [];
  const audits = [];
  const tools = createSemanticTools({ catalog, retrieval, audit: event => audits.push(event),
    semantic: { approved: async domainId => domainId === 'replenishment' ? approved : null },
    executor: executor ?? { execute: async (sql, options) => {
      calls.push({ sql, options });
      return { columns: [{ name: 'n', type: 'bigint' }], rows: [{ n: 1 }], truncated: false,
        queryExecutionId: '00000000-0000-0000-0000-000000000001', bytesScanned: 10, check: { tables: ['sage_demo.inventory_snapshot'] } };
    } } });
  const server = new McpServer({ name: 'test', version: '1' });
  tools.register(server, { grants: grants ?? [{ role: 'planner', domainId: 'replenishment', plants: ['EAST'] }], requestId: 'r' });
  const [left, right] = InMemoryTransport.createLinkedPair();
  await server.connect(left);
  const client = new Client({ name: 'client', version: '1' });
  await client.connect(right);
  const call = (name, args) => client.callTool({ name, arguments: args });
  return { client, call, calls, audits };
}

test('domains, context and table descriptions come from the approved model', async () => {
  const { client, call } = await connect();
  assert.deepEqual((await client.listTools()).tools.map(tool => tool.name),
    ['list_domains', 'search_context', 'describe_table', 'execute_sql']);
  const { domains } = (await call('list_domains', {})).structuredContent;
  assert.deepEqual(domains.map(domain => [domain.domainId, domain.revision, domain.scopes[0].allowedValues]),
    [['replenishment', revision, ['EAST']]]);
  const context = (await call('search_context', { domainId: 'replenishment', question: '华东工厂下周缺多少件？' })).structuredContent;
  assert.equal(context.revision, revision);
  assert.deepEqual(context.allowedScopeValues, { plant: ['EAST'] });
  assert.ok(context.tables.some(table => table.table === 'inventory_snapshot'));
  assert.ok(context.rules.some(rule => /plant_id IN/.test(rule)));
  const table = (await call('describe_table', { domainId: 'replenishment', table: 'supplier_quote' })).structuredContent.table;
  assert.ok(table.columns.some(column => column.name === 'unit_price_cny'));
  const missing = await call('describe_table', { domainId: 'replenishment', table: 'nope' });
  assert.equal(missing.structuredContent.error.code, 'NOT_FOUND');
});

test('execute_sql passes the approved tables and the caller scope to the executor', async () => {
  const { call, calls, audits } = await connect();
  const result = await call('execute_sql', { domainId: 'replenishment', revision, sql: 'SELECT 1' });
  assert.equal(result.isError, undefined);
  assert.equal(result.structuredContent.queryExecutionId, '00000000-0000-0000-0000-000000000001');
  const { options } = calls[0];
  assert.equal(options.database, 'sage_demo');
  assert.deepEqual(options.grants, { plant: ['EAST'] });
  assert.deepEqual(options.allowedTables.get('sage_demo.supplier_quote'), { sourceId: 'supplier-quote', rowScopes: { plant: 'plant_id' } });
  assert.equal(audits.at(-1).queryExecutionId, '00000000-0000-0000-0000-000000000001');
  const stale = await call('execute_sql', { domainId: 'replenishment', revision: 'c'.repeat(64), sql: 'SELECT 1' });
  assert.equal(stale.structuredContent.error.code, 'RELEASE_STALE');
  assert.equal(calls.length, 1);
});

test('agent-actionable SQL errors keep their fields and other failures stay opaque', async () => {
  const errors = [Object.assign(new SageError('SQL_SCOPE_REQUIRED'), { table: 'sage_demo.inventory_snapshot', column: 'plant_id', allowed: ['EAST'] }),
    new Error('arn:aws-cn:iam::123456789012:role/secret leaked')];
  const { call } = await connect({ executor: { execute: async () => { throw errors.shift(); } } });
  const scoped = (await call('execute_sql', { domainId: 'replenishment', sql: 'SELECT 1' })).structuredContent.error;
  assert.deepEqual([scoped.code, scoped.column, scoped.allowed], ['SQL_SCOPE_REQUIRED', 'plant_id', ['EAST']]);
  const opaque = await call('execute_sql', { domainId: 'replenishment', sql: 'SELECT 1' });
  assert.equal(opaque.structuredContent.error.code, 'TOOL_UNAVAILABLE');
  assert.doesNotMatch(JSON.stringify(opaque), /arn:aws-cn/);
});

test('domains without an ask grant or an approved model are refused', async () => {
  const { call } = await connect({ grants: [{ role: 'bi_reader', domainId: 'replenishment', plants: ['EAST'] }] });
  assert.equal((await call('search_context', { domainId: 'replenishment', question: '缺多少' })).structuredContent.error.code, 'FORBIDDEN');
  const other = await connect({ grants: [{ role: 'planner', domainId: 'quality', plants: ['SOUTH'] }] });
  assert.equal((await other.call('search_context', { domainId: 'quality', question: '合格率' })).structuredContent.error.code,
    'NO_SEMANTIC_MODEL');
  assert.equal((await other.call('execute_sql', { domainId: 'replenishment', sql: 'SELECT 1' })).structuredContent.error.code,
    'FORBIDDEN');
});
