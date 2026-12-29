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

async function connect({ grants, draft = null, approved = { revision, model, approvedAt: '2026-12-28T00:00:00.000Z' }, executor, dataAccess, identity, limitSql } = {}) {
  const calls = [];
  const audits = [];
  const tools = createSemanticTools({ catalog, retrieval, dataAccess, audit: event => audits.push(event), ...(limitSql ? { limitSql } : {}),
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
    ['list_contexts', 'search_context', 'describe_table', 'execute_sql', 'query_metric']);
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

// Answers a compiled statement with the columns it selects, in order.
const metricExecutor = (calls, rows) => ({ execute: async (sql, options) => {
  calls.push({ sql, options });
  const select = sql.split('\n')[0].slice('SELECT '.length);
  const names = [...select.matchAll(/(?:^|, | AS )"([a-z_0-9]+)"(?=, |$)/g)].map(match => match[1]);
  return { columns: names.map(name => ({ name, type: 'varchar' })), rows: rows(names), truncated: false,
    queryExecutionId: '00000000-0000-0000-0000-000000000002', bytesScanned: 5, check: { tables: ['sage_demo.inventory_snapshot'], scopes: {} } };
} });

test('query_metric compiles a metric and runs it under the caller scope like execute_sql', async () => {
  const calls = [];
  const limited = [];
  const { call, audits } = await connect({ executor: metricExecutor(calls, () => [{ plant_id: 'EAST', shortage_units: 40 }]),
    limitSql: async (identity, record) => { limited.push(record.action); } });
  const result = await call('query_metric', { contextId: 'replenishment', revision, metrics: ['shortageUnits'], groupBy: ['plant_id'] });
  assert.equal(result.isError, undefined);
  const value = result.structuredContent;
  assert.deepEqual(value.rows, [{ plant_id: 'EAST', shortage_units: 40 }]);
  assert.deepEqual(value.metrics.map(({ id, column }) => [id, column]), [['shortageUnits', 'shortage_units']]);
  assert.equal(value.sql, calls[0].sql);
  assert.match(calls[0].sql, /"plant_id" IN \('EAST'\)/);
  assert.deepEqual(calls[0].options.grants, { plant: ['EAST'] });
  assert.ok(calls[0].options.allowedTables.has('sage_demo.inventory_snapshot'));
  assert.deepEqual(limited, ['mcp.query_metric']);
  assert.deepEqual([audits.at(-1).action, audits.at(-1).outcome, audits.at(-1).metrics, audits.at(-1).queryExecutionId],
    ['mcp.query_metric', 'ok', ['shortageUnits'], '00000000-0000-0000-0000-000000000002']);

  const dry = (await call('query_metric', { contextId: 'replenishment', metrics: ['lowestQuotePrice'],
    groupBy: ['SupplierQualification.supplier_name'], dry: true })).structuredContent;
  assert.equal(dry.dry, true);
  assert.match(dry.sql, /LEFT JOIN/);
  assert.ok(dry.columns.every(({ kind }) => kind !== 'check'));
  assert.equal(calls.length, 1);
  assert.equal(limited.length, 1);
  assert.equal((await call('query_metric', { contextId: 'replenishment', revision: 'c'.repeat(64), metrics: ['shortageUnits'] }))
    .structuredContent.error.code, 'RELEASE_STALE');
});

test('query_metric refuses scope values outside the caller grants and never widens them', async () => {
  const calls = [];
  const { call } = await connect({ executor: metricExecutor(calls, () => []) });
  const base = { contextId: 'replenishment', metrics: ['shortageUnits'] };
  for (const input of [{ filters: [{ dimension: 'plant_id', op: '=', value: 'SOUTH' }] },
    { filters: [{ dimension: 'plant_id', op: 'in', values: ['EAST', 'SOUTH'] }] }, { scopeValues: { plant: ['SOUTH'] } }, { scopeValues: { region: ['EAST'] } }]) {
    const { error } = (await call('query_metric', { ...base, ...input })).structuredContent;
    assert.equal(error.code, 'SQL_SCOPE_REQUIRED', JSON.stringify(input));
    assert.deepEqual(error.allowed, ['EAST']);
  }
  const narrowed = await connect({ grants: [{ role: 'planner', domainId: 'replenishment', plants: ['EAST', 'SOUTH'] }],
    executor: metricExecutor(calls, () => []) });
  await narrowed.call('query_metric', { ...base, scopeValues: { plant: ['SOUTH'] } });
  assert.match(calls.at(-1).sql, /"plant_id" IN \('SOUTH'\)/);
  assert.equal(calls.length, 1);
});

test('query_metric returns METRIC_* refusals with an actionable message and detail', async () => {
  const calls = [];
  const { call, audits } = await connect({ executor: metricExecutor(calls, names =>
    [Object.fromEntries(names.map(name => [name, name === 'sage_rows' ? 3 : name === 'sage_keys' ? 2 : name === 'sage_join_rows' ? 1 : 'x']))]) });
  const base = { contextId: 'replenishment' };
  const notAllowed = (await call('query_metric', { ...base, metrics: ['shortageUnits'], groupBy: ['supplier_id'] })).structuredContent.error;
  assert.deepEqual([notAllowed.code, notAllowed.detail], ['METRIC_DIMENSION_NOT_ALLOWED', 'supplier_id']);
  assert.match(notAllowed.message, /search_context/);
  const missing = (await call('query_metric', { ...base, metrics: ['nope'] })).structuredContent.error;
  assert.deepEqual([missing.code, missing.detail], ['METRIC_NOT_FOUND', 'nope']);
  const grain = (await call('query_metric', { ...base, metrics: ['shortageUnits'], groupBy: [{ dimension: 'snapshot_at_utc', grain: 'month' }] }));
  assert.equal(grain.structuredContent.error.code, 'METRIC_GRAIN_NOT_ALLOWED');
  const fanOut = (await call('query_metric', { ...base, metrics: ['lowestQuotePrice'], groupBy: ['SupplierQualification.supplier_name'] }))
    .structuredContent.error;
  assert.equal(fanOut.code, 'METRIC_FAN_OUT_DETECTED');
  assert.equal(audits.at(-1).errorCode, 'METRIC_FAN_OUT_DETECTED');
  assert.equal(calls.length, 1);
  const malformed = await call('query_metric', { ...base, metrics: [] });
  assert.equal(malformed.isError, true);
});

test('query_metric follows the ask grant and the draft rules of execute_sql', async () => {
  const reader = await connect({ grants: [{ role: 'bi_reader', domainId: 'replenishment', plants: ['EAST'] }] });
  assert.equal((await reader.call('query_metric', { contextId: 'replenishment', metrics: ['shortageUnits'] })).structuredContent.error.code, 'FORBIDDEN');
  const draftModel = structuredClone(model);
  draftModel.metrics[0].label = '草稿缺口';
  const draft = { revision: 'd'.repeat(64), blocked: [], model: draftModel };
  const input = { contextId: 'replenishment', metrics: ['shortageUnits'], target: 'draft', dry: true };
  const planner = await connect({ draft });
  assert.equal((await planner.call('query_metric', input)).structuredContent.error.code, 'FORBIDDEN');
  const editor = await connect({ draft, grants: [{ role: 'editor', domainId: 'replenishment', plants: ['EAST'] }] });
  const value = (await editor.call('query_metric', input)).structuredContent;
  assert.deepEqual([value.revision, value.target, value.metrics[0].label], [draft.revision, 'draft', '草稿缺口']);
  assert.equal((await editor.call('query_metric', { ...input, revision })).structuredContent.error.code, 'RELEASE_STALE');
  // A joined table that the guard left out is named, not reported as an unreachable dimension.
  const pruned = { ...draft, blocked: ['sage_demo.supplier_qualification'], model: { ...draftModel,
    concepts: draftModel.concepts.filter(({ source }) => source !== 'supplier-qualification') } };
  const guarded = await connect({ draft: pruned, grants: [{ role: 'editor', domainId: 'replenishment', plants: ['EAST'] }] });
  const { error } = (await guarded.call('query_metric', { ...input, metrics: ['lowestQuotePrice'], groupBy: ['SupplierQualification.supplier_name'] })).structuredContent;
  assert.deepEqual([error.code, error.tables], ['SQL_TABLE_FORBIDDEN', ['sage_demo.supplier_qualification']]);
});

test('search_context lists how each metric can be grouped, including dimensions through relationships', async () => {
  const { call } = await connect();
  const context = (await call('search_context', { contextId: 'replenishment', question: '最低报价单价按供应商名称' })).structuredContent;
  const quote = context.metrics.find(({ id }) => id === 'lowestQuotePrice');
  assert.ok(quote, JSON.stringify(context.metrics.map(({ id }) => id)));
  const joined = quote.query.dimensions.find(({ dimension }) => dimension === 'SupplierQualification.supplier_name');
  assert.deepEqual([joined.table, joined.column, joined.joined], ['sage_demo.supplier_qualification', 'supplier_name', true]);
  assert.equal(quote.query.dimensions.find(({ dimension }) => dimension === 'plant_id').scope, 'plant');
  assert.ok(context.rules.some(rule => /query_metric/.test(rule)));
  const shortage = (await call('search_context', { contextId: 'replenishment', question: '缺口件数' })).structuredContent.metrics
    .find(({ id }) => id === 'shortageUnits');
  assert.deepEqual([shortage.query.timeDimension, shortage.query.timeGrains], ['snapshot_at_utc', ['day']]);
});
