import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import * as retrieval from '../context/retrieval.mjs';
import { SageError } from '../errors.mjs';
import { createSemanticTools } from './semantic-tools.mjs';
import { checkPlan } from './sql-guard.mjs';

const model = JSON.parse(readFileSync(new URL('../../../fixtures/demo/replenishment/semantic-model.json', import.meta.url), 'utf8'));
const revision = 'b'.repeat(64);
const catalog = { domains: [{ id: 'replenishment', name: '补货', aliases: ['补货'] }, { id: 'quality', name: '质量', aliases: [] }] };

async function connect({ grants, draft = null, approved = { revision, model, approvedAt: '2026-12-28T00:00:00.000Z' }, executor, dataAccess, identity } = {}) {
  const calls = [];
  const audits = [];
  const tools = createSemanticTools({ catalog, retrieval, dataAccess, audit: event => audits.push(event),
    semantic: { approved: async domainId => domainId === 'replenishment' ? approved : null, draft: async () => draft },
    executor: executor ?? { execute: async (sql, options) => {
      calls.push({ sql, options });
      return { columns: [{ name: 'n', type: 'bigint' }], rows: [{ n: 1 }], truncated: false,
        queryExecutionId: '00000000-0000-0000-0000-000000000001', bytesScanned: 10, check: { tables: ['sage_demo.inventory_snapshot'] } };
    } } });
  const server = new McpServer({ name: 'test', version: '1' });
  tools.register(server, { grants: grants ?? [{ role: 'planner', domainId: 'replenishment', plants: ['EAST'] }], identity, requestId: 'r' });
  const [left, right] = InMemoryTransport.createLinkedPair();
  await server.connect(left);
  const client = new Client({ name: 'client', version: '1' });
  await client.connect(right);
  const call = (name, args) => client.callTool({ name, arguments: args });
  return { client, call, calls, audits };
}

test('Contexts, search results and table descriptions come from the approved model', async () => {
  const { client, call } = await connect();
  assert.deepEqual((await client.listTools()).tools.map(tool => tool.name),
    ['list_contexts', 'search_context', 'describe_table', 'execute_sql']);
  const { contexts } = (await call('list_contexts', {})).structuredContent;
  assert.deepEqual(contexts.map(context => [context.contextId, context.revision, context.scopes[0].allowedValues]),
    [['replenishment', revision, ['EAST']]]);
  const context = (await call('search_context', { contextId: 'replenishment', question: '华东工厂下周缺多少件？' })).structuredContent;
  assert.equal(context.revision, revision);
  assert.deepEqual([context.contextId, context.context.id, 'domain' in context], ['replenishment', 'replenishment', false]);
  assert.deepEqual(context.allowedScopeValues, { plant: ['EAST'] });
  assert.ok(context.tables.some(table => table.table === 'inventory_snapshot'));
  assert.ok(context.rules.some(rule => /plant_id IN/.test(rule)));
  const table = (await call('describe_table', { contextId: 'replenishment', table: 'supplier_quote' })).structuredContent.table;
  assert.ok(table.columns.some(column => column.name === 'unit_price_cny'));
  const missing = await call('describe_table', { contextId: 'replenishment', table: 'nope' });
  assert.equal(missing.structuredContent.error.code, 'NOT_FOUND');
});

test('execute_sql passes the approved tables and the caller scope to the executor', async () => {
  const { call, calls, audits } = await connect();
  const result = await call('execute_sql', { contextId: 'replenishment', revision, sql: 'SELECT 1' });
  assert.equal(result.isError, undefined);
  assert.equal(result.structuredContent.queryExecutionId, '00000000-0000-0000-0000-000000000001');
  const { options } = calls[0];
  assert.equal(options.database, 'sage_demo');
  assert.deepEqual(options.grants, { plant: ['EAST'] });
  assert.deepEqual(options.allowedTables.get('sage_demo.supplier_quote'), { sourceId: 'supplier-quote', rowScopes: { plant: 'plant_id' } });
  assert.equal(audits.at(-1).queryExecutionId, '00000000-0000-0000-0000-000000000001');
  const stale = await call('execute_sql', { contextId: 'replenishment', revision: 'c'.repeat(64), sql: 'SELECT 1' });
  assert.equal(stale.structuredContent.error.code, 'RELEASE_STALE');
  assert.equal(calls.length, 1);
});

test('agent-actionable SQL errors keep their fields and other failures stay opaque', async () => {
  const errors = [Object.assign(new SageError('SQL_SCOPE_REQUIRED'), { table: 'sage_demo.inventory_snapshot', column: 'plant_id', allowed: ['EAST'] }),
    new Error('arn:aws-cn:iam::123456789012:role/secret leaked')];
  const { call } = await connect({ executor: { execute: async () => { throw errors.shift(); } } });
  const scoped = (await call('execute_sql', { contextId: 'replenishment', sql: 'SELECT 1' })).structuredContent.error;
  assert.deepEqual([scoped.code, scoped.column, scoped.allowed], ['SQL_SCOPE_REQUIRED', 'plant_id', ['EAST']]);
  const opaque = await call('execute_sql', { contextId: 'replenishment', sql: 'SELECT 1' });
  assert.equal(opaque.structuredContent.error.code, 'TOOL_UNAVAILABLE');
  assert.doesNotMatch(JSON.stringify(opaque), /arn:aws-cn/);
});

test('domains without an ask grant or an approved model are refused', async () => {
  const { call } = await connect({ grants: [{ role: 'bi_reader', domainId: 'replenishment', plants: ['EAST'] }] });
  assert.equal((await call('search_context', { contextId: 'replenishment', question: '缺多少' })).structuredContent.error.code, 'FORBIDDEN');
  const other = await connect({ grants: [{ role: 'planner', domainId: 'quality', plants: ['SOUTH'] }] });
  assert.equal((await other.call('search_context', { contextId: 'quality', question: '合格率' })).structuredContent.error.code,
    'NO_SEMANTIC_MODEL');
  assert.equal((await other.call('execute_sql', { contextId: 'replenishment', sql: 'SELECT 1' })).structuredContent.error.code,
    'FORBIDDEN');
});

test('execute_sql uses the data role and plants of the access group', async () => {
  const identity = { issuer: 'i', subject: 'alice' };
  const grants = [{ role: 'planner', domainId: 'replenishment', plants: ['EAST', 'SOUTH'] }];
  const athena = {};
  const resolved = { mode: 'group', groupId: 'planners', workgroup: 'sage-sql-planners', roleArn: 'arn:aws-cn:iam::123456789012:role/r', plants: ['EAST'] };
  const { call, calls, audits } = await connect({ grants, identity, dataAccess: {
    resolve: (...args) => { assert.deepEqual(args, [identity, 'replenishment']); return resolved; },
    athenaFor: async (...args) => { assert.deepEqual(args, [identity, resolved]); return athena; }
  } });
  const { contexts } = (await call('list_contexts', {})).structuredContent;
  assert.deepEqual(contexts[0].scopes[0].allowedValues, ['EAST']);
  assert.ok(!('accessError' in contexts[0]));
  const context = (await call('search_context', { contextId: 'replenishment', question: '缺多少' })).structuredContent;
  assert.deepEqual(context.allowedScopeValues, { plant: ['EAST'] });
  const result = await call('execute_sql', { contextId: 'replenishment', sql: 'SELECT 1' });
  assert.deepEqual(result.structuredContent.dataAccess, { mode: 'group', groupId: 'planners' });
  assert.equal(calls[0].options.athena, athena);
  assert.equal(calls[0].options.workgroup, 'sage-sql-planners');
  assert.deepEqual(calls[0].options.grants, { plant: ['EAST'] });
  assert.deepEqual(audits.at(-1).dataAccess, { mode: 'group', groupId: 'planners' });
  assert.doesNotMatch(JSON.stringify([result, audits]), /arn:aws-cn/);
});

test('the service identity keeps the executor defaults, and access errors never run SQL', async () => {
  const service = await connect({ dataAccess: { resolve: () => ({ mode: 'service' }) } });
  const result = await service.call('execute_sql', { contextId: 'replenishment', sql: 'SELECT 1' });
  assert.deepEqual(result.structuredContent.dataAccess, { mode: 'service', groupId: null });
  assert.ok(!('athena' in service.calls[0].options) && !('workgroup' in service.calls[0].options));

  const ambiguous = await connect({ dataAccess: { resolve: () => {
    throw Object.assign(new SageError('ACCESS_AMBIGUOUS'), { groups: ['a', 'b'] });
  } } });
  const { error } = (await ambiguous.call('execute_sql', { contextId: 'replenishment', sql: 'SELECT 1' })).structuredContent;
  assert.deepEqual([error.code, error.groups], ['ACCESS_AMBIGUOUS', ['a', 'b']]);
  const search = await ambiguous.call('search_context', { contextId: 'replenishment', question: '缺多少' });
  assert.equal(search.isError, true);
  assert.deepEqual(search.structuredContent.error, error);
  const [entry] = (await ambiguous.call('list_contexts', {})).structuredContent.contexts;
  assert.deepEqual([entry.contextId, entry.accessError, entry.scopes[0].allowedValues], ['replenishment', error, []]);
  const unavailable = await connect({ dataAccess: { resolve: () => ({ mode: 'group', groupId: 'a', plants: ['EAST'] }),
    athenaFor: async () => { throw new SageError('ACCESS_UNAVAILABLE'); } } });
  assert.equal((await unavailable.call('execute_sql', { contextId: 'replenishment', sql: 'SELECT 1' })).structuredContent.error.code, 'ACCESS_UNAVAILABLE');
  assert.equal(unavailable.audits.at(-1).dataAccess.groupId, 'a');
  assert.equal(ambiguous.calls.length + unavailable.calls.length, 0);
});

test('only editors reach the draft, by asking for it explicitly', async () => {
  const draft = { revision: 'd'.repeat(64), blocked: [], model: { ...model, domain: { ...model.domain, description: 'draft' } } };
  const target = { contextId: 'replenishment', target: 'draft' };
  const grants = [{ role: 'editor', domainId: 'replenishment', plants: ['EAST'] }];
  const { call, calls, audits } = await connect({ grants, draft });
  const found = (await call('search_context', { ...target, question: '缺多少' })).structuredContent;
  assert.deepEqual([found.revision, found.target, found.approvedAt, found.context.description], [draft.revision, 'draft', null, 'draft']);
  assert.equal((await call('execute_sql', { ...target, revision: draft.revision, sql: 'SELECT 1' })).structuredContent.revision, draft.revision);
  assert.deepEqual([calls[0].options.grants, audits.at(-1).target], [{ plant: ['EAST'] }, 'draft']);
  assert.equal((await call('execute_sql', { ...target, revision, sql: 'SELECT 1' })).structuredContent.error.code, 'RELEASE_STALE');
  // Without the explicit target the draft revision stays unreachable.
  assert.equal((await call('execute_sql', { contextId: 'replenishment', revision: draft.revision, sql: 'SELECT 1' })).structuredContent.error.code, 'RELEASE_STALE');
  const planner = await connect({ draft });
  for (const [name, input] of [['search_context', { question: '缺多少' }], ['describe_table', { table: 'supplier_quote' }], ['execute_sql', { sql: 'SELECT 1' }]]) {
    assert.equal((await planner.call(name, { ...target, ...input })).structuredContent.error.code, 'FORBIDDEN', name);
  }
  assert.equal(planner.calls.length, 0);
  assert.equal((await (await connect({ grants })).call('search_context', { ...target, question: '缺' })).structuredContent.error.code, 'NO_DRAFT');
});

test('a Context without a dimension needs no scope filter, and a model that still has one stays closed', async () => {
  const open = structuredClone(model);
  delete open.scopes;
  for (const source of open.sources) delete source.rowScopes;
  const grants = [{ role: 'planner', domainId: 'replenishment', plants: [] }];
  const { call, calls } = await connect({ grants, approved: { revision, model: open, approvedAt: '2026-12-28T00:00:00.000Z' } });
  assert.deepEqual((await call('list_contexts', {})).structuredContent.contexts.map(({ contextId, scopes }) => [contextId, scopes]),
    [['replenishment', []]]);
  const context = (await call('search_context', { contextId: 'replenishment', question: '缺多少' })).structuredContent;
  assert.deepEqual([context.allowedScopeValues, context.scopes], [{}, []]);
  assert.doesNotMatch(JSON.stringify([context.rules, context.guidance]), /scope/);
  assert.equal((await call('execute_sql', { contextId: 'replenishment', sql: 'SELECT 1' })).isError, undefined);
  const { options } = calls[0];
  assert.deepEqual([options.grants, [...options.allowedTables.values()].every(({ rowScopes }) => !Object.keys(rowScopes).length)], [{}, true]);
  assert.equal((await call('search_context', { contextId: 'quality', question: '合格率' })).structuredContent.error.code, 'FORBIDDEN');

  const table = 'sage_demo.inventory_snapshot';
  const plan = { tables: [{ catalog: 'awsdatacatalog', schema: 'sage_demo', table: 'inventory_snapshot', none: false, constraints: {} }] };
  assert.deepEqual(checkPlan(plan, options), { tables: [table], scopes: {} });
  const pending = await connect({ grants });
  await pending.call('execute_sql', { contextId: 'replenishment', sql: 'SELECT 1' });
  assert.throws(() => checkPlan(plan, pending.calls[0].options), { code: 'SQL_SCOPE_REQUIRED', allowed: [] });
});
