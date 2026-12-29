import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { makeServer } from './agent.mjs';
import { renderRows, runSemanticAgent } from './semantic-agent.mjs';

const revision = 'a'.repeat(64);
const queryExecutionId = '10000000-0000-4000-8000-000000000001';
const url = new URL('https://sage.test/mcp');
const bearer = 'Bearer header.payload.signature';
const verified = { id: 'stock-total', question: '华东库存合计？', sql: 'SELECT verified', sources: ['stock'] };
const context = { contextId: 'replenishment', revision, matched: [{ kind: 'concept', id: 'Stock' }, { kind: 'verifiedQuery', id: 'stock-total' }],
  metrics: [{ id: 'units', label: '库存', source: 'demo.stock', unit: '件' }, { id: 'cost', label: '成本', source: 'demo.cost' }],
  verifiedQueries: [{ ...verified, id: 'other', sql: 'SELECT other' }, verified], sections: [{ documentId: 'sop', title: 'SOP', sectionId: '3.1' }] };
const done = (rows = [{ plant_id: 'EAST', units: 80 }], scopes = { 'demo.stock': { plant: ['EAST'] } }) => ({ contextId: 'replenishment', revision,
  columns: [{ name: 'plant_id', type: 'varchar' }, { name: 'units', type: 'bigint' }], rows, truncated: false, queryExecutionId,
  bytesScanned: 10, executionMs: 5, check: { tables: ['demo.stock'], scopes } });
const failure = code => ({ error: { code, message: 'message', detail: 'detail' } });
const written = (sql, extra) => ({ provider: 'deepseek', model: 'test-model', revision, sql, explanation: '', answerWithModel: false, ...extra });

// Serves scripted tool and relay replies behind the HTTPS endpoint the agent expects.
async function runtime(t, { executions = [], sql = [], answer, search = context, bind = [], metrics = [] } = {}) {
  const calls = { targets: [], search: [], execute: [], sql: [], answer: [], bind: [], metric: [], authorizations: new Set(), ports: new Set() };
  const server = createServer(async (req, res) => {
    calls.authorizations.add(req.headers.authorization);
    let body = '';
    for await (const chunk of req) body += chunk;
    const action = /semantic-(sql|answer|bind)$/.exec(req.url)?.[1];
    if (action) {
      const input = JSON.parse(body);
      calls[action].push(input);
      calls.targets.push(input.target);
      const reply = action === 'sql' ? sql.shift() : action === 'bind' ? bind.shift() : answer;
      const status = typeof reply === 'number' ? reply : reply ? 200 : 404;
      return res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(status === 200 ? reply : {}));
    }
    const mcp = new McpServer({ name: 'test', version: '1' });
    const tool = (value, name, inputSchema) => mcp.registerTool(name, { inputSchema }, async input => {
      calls.targets.push(input.target);
      if (name === 'search_context') calls.search.push(input.question);
      if (name === 'execute_sql') calls.execute.push(input.sql);
      if (name === 'query_metric') calls.metric.push(input);
      const structuredContent = typeof value === 'function' ? value() : value;
      return { structuredContent, content: [], ...(structuredContent.error ? { isError: true } : {}) };
    });
    tool(search, 'search_context', { contextId: z.string(), question: z.string(), target: z.string().optional() });
    tool(() => executions.shift(), 'execute_sql', { contextId: z.string(), sql: z.string(), revision: z.string(), target: z.string().optional() });
    tool(() => metrics.shift(), 'query_metric', { contextId: z.string(), revision: z.string(), metrics: z.array(z.string()),
      groupBy: z.array(z.any()).optional(), filters: z.array(z.any()).optional(), timeRange: z.any().optional(),
      scopeValues: z.record(z.array(z.string())).optional(), target: z.string().optional() });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await mcp.connect(transport);
    await transport.handleRequest(req, res, body ? JSON.parse(body) : undefined);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  const fetchImpl = (target, options) => {
    const { pathname, port } = new URL(target);
    calls.ports.add(pathname + ':' + port);
    return fetch('http://127.0.0.1:' + server.address().port + pathname, options);
  };
  const run = (input = {}, options = {}) => runSemanticAgent({ contextId: 'replenishment', question: '库存多少', useModel: true,
    focus: { plant: ['EAST'] }, ...input }, bearer, { url, fetchImpl, ...options });
  return { calls, run };
}

test('model SQL is repaired with the structured error and answered without sending rows', async t => {
  const { calls, run } = await runtime(t, { executions: [failure('SQL_INVALID'), done()], sql: [written('SELECT bad'), written('SELECT good')] });
  const { context: turn, result } = await run();
  assert.deepEqual(turn, { protocol: 'mcp', revision, sqlProvider: 'deepseek', attempts: 2 });
  assert.deepEqual(calls.sql[1].previousAttempts, [{ sql: 'SELECT bad', error: failure('SQL_INVALID').error }]);
  assert.equal(calls.answer.length, 0);
  assert.equal(result.status, 'answered');
  assert.equal(result.answer, 'plant_id EAST：库存 80 件。\n依据：《SOP》3.1。');
  assert.equal(result.sql, 'SELECT good');
  assert.equal(result.queryExecutionId, queryExecutionId);
  assert.equal(result.model, 'test-model');
  assert.deepEqual(result.evidence, { tables: ['demo.stock'], sections: context.sections, metrics: [{ id: 'units', label: '库存', unit: '件' }] });
  assert.deepEqual([...calls.authorizations], [bearer]);
  assert.deepEqual([...calls.ports], ['/mcp:', '/internal/model/semantic-bind:8443', '/internal/model/semantic-sql:8443']);
});

test('repair stops after three attempts, a second cost error or a repeated statement', async t => {
  const cases = [
    [['SQL_INVALID', 'SQL_FAILED', 'SQL_REJECTED'], ['1', '2', '3', '4'], 3],
    [['SQL_TIMEOUT', 'SQL_SCAN_LIMIT', 'SQL_INVALID'], ['1', '2', '3'], 2],
    [['SQL_INVALID', 'SQL_INVALID'], ['1', '1'], 1]
  ];
  for (const [codes, statements, expected] of cases) {
    const { calls, run } = await runtime(t, { executions: codes.map(failure), sql: statements.map(sql => written(sql)) });
    const { context: turn, result } = await run();
    assert.equal(calls.execute.length, expected);
    assert.equal(turn.attempts, expected);
    assert.equal(result.status, 'failed');
    assert.equal(result.queryExecutionId, null);
    assert.ok(result.answer);
  }
});

test('a turn near its deadline reports the failure instead of starting another repair', async t => {
  const { calls, run } = await runtime(t, { executions: [failure('SQL_INVALID'), done()], sql: [written('1'), written('2')] });
  let clock = 0;
  const { result } = await run({}, { now: () => clock += 14_000 });
  assert.equal(result.status, 'failed');
  assert.equal(calls.execute.length, 1);
});

test('a result outside the selected scope is repaired and never returned', async t => {
  const wide = done([{ plant_id: 'SOUTH', units: 5 }], { 'demo.stock': { plant: ['EAST', 'SOUTH'] } });
  const { calls, run } = await runtime(t, { executions: [wide, done()], sql: [written('1'), written('2')] });
  assert.equal((await run()).result.rows[0].plant_id, 'EAST');
  assert.equal(calls.sql[1].previousAttempts[0].error.code, 'SQL_SCOPE_REQUIRED');
  assert.deepEqual(calls.sql[1].previousAttempts[0].error.allowed, ['EAST']);
  const fixed = await runtime(t, { executions: [wide] });
  const { result } = await fixed.run({ useModel: false });
  assert.equal(result.status, 'failed');
  assert.deepEqual(result.rows, []);
});

test('the best verified query answers without a model', async t => {
  for (const options of [{ useModel: false }, { useModel: true }]) {
    const { calls, run } = await runtime(t, { executions: [done()] });
    const { context: turn, result } = await run(options);
    assert.equal(turn.sqlProvider, 'verified-query');
    assert.deepEqual(calls.execute, ['SELECT verified']);
    assert.equal(calls.sql.length, Number(options.useModel));
    assert.match(result.answer, /已审核的查询「华东库存合计？」/);
    assert.equal(result.model, null);
    assert.equal(result.evidence.verifiedQuery.id, 'stock-total');
  }
  const none = await runtime(t, { search: { ...context, matched: [], verifiedQueries: [] } });
  const { context: turn, result } = await none.run({ useModel: false });
  assert.equal(turn.attempts, 0);
  assert.equal(result.status, 'failed');
});

test('the model writes the answer when allowed, with a deterministic fallback', async t => {
  const rows = Array.from({ length: 120 }, (_, units) => ({ plant_id: 'EAST', units }));
  const allowed = written('1', { answerWithModel: true });
  const accepted = await runtime(t, { executions: [done(rows)], sql: [allowed], answer: { provider: 'deepseek', model: 'm', revision, answer: '共有库存' } });
  const { result } = await accepted.run();
  assert.equal(result.answer, '共有库存');
  assert.equal(accepted.calls.answer[0].rows.length, 100);
  assert.equal(accepted.calls.answer[0].truncated, true);
  assert.equal(result.rows.length, 50);
  assert.equal(result.truncated, true);
  const broken = await runtime(t, { executions: [done(rows)], sql: [allowed], answer: 503 });
  assert.match((await broken.run()).result.answer, /^共 120 条结果，以下为前 5 条：\n· /);
});

test('empty aggregates, unanswerable questions and dependency errors stay distinct', async t => {
  const empty = await runtime(t, { executions: [done([{ plant_id: null, units: null }])], sql: [written('1', { answerWithModel: true })] });
  const { result } = await empty.run();
  assert.equal(result.status, 'no_records');
  assert.equal(empty.calls.answer.length, 0);
  const missing = await runtime(t, { sql: [written(null, { explanation: '模型中没有销售数据。' })] });
  assert.equal((await missing.run()).result.answer, '模型中没有销售数据。');
  const stale = await runtime(t, { executions: [failure('RELEASE_STALE')], sql: [written('1')] });
  await assert.rejects(stale.run(), { message: 'MCP_RELEASE' });
  const offline = await runtime(t, { sql: [503] });
  await assert.rejects(offline.run(), { message: 'SEMANTIC_MODEL' });
  for (const input of [{ contextId: '../x' }, { question: '' }, { focus: { plant: 'EAST' } }, { useModel: 'yes' }]) {
    await assert.rejects(offline.run(input), { message: 'SEMANTIC_REQUEST' });
  }
  await assert.rejects(runSemanticAgent({ contextId: 'a', question: 'q', useModel: false }, bearer, { url: new URL('http://sage.test/mcp') }),
    { message: 'MCP_CONFIGURATION' });
});

test('access errors end the turn with an explanation and without a repair', async t => {
  for (const [code, text] of [['ACCESS_AMBIGUOUS', /多个访问组.*联系管理员/], ['ACCESS_UNAVAILABLE', /稍后重试/], ['FORBIDDEN', /没有查询该业务范围数据的权限/]]) {
    const executing = await runtime(t, { executions: [failure(code)], sql: [written('1'), written('2')] });
    const { context: turn, result } = await executing.run();
    assert.deepEqual(turn, { protocol: 'mcp', revision, sqlProvider: 'deepseek', attempts: 1, errorCode: code });
    assert.equal(result.status, 'failed');
    assert.match(result.answer, text);
    assert.deepEqual([executing.calls.execute.length, executing.calls.sql.length], [1, 1]);

    const searching = await runtime(t, { search: failure(code) });
    const refused = await searching.run();
    assert.deepEqual(refused.context, { protocol: 'mcp', revision: null, sqlProvider: 'deepseek', attempts: 0, errorCode: code });
    assert.equal(refused.result.status, 'failed');
    assert.match(refused.result.answer, text);
    assert.equal(searching.calls.sql.length, 0);
  }
  const other = await runtime(t, { search: failure('TOOL_UNAVAILABLE') });
  await assert.rejects(other.run(), { message: 'MCP_CONTEXT' });
});

test('a selected scope outside the effective scope values is refused before SQL is written', async t => {
  const { calls, run } = await runtime(t, { search: { ...context, allowedScopeValues: { plant: ['EAST'] } }, executions: [done()], sql: [written('1')] });
  const { context: turn, result } = await run({ focus: { plant: ['SOUTH'] } });
  assert.deepEqual([turn.revision, turn.errorCode, turn.attempts, result.status], [revision, 'FORBIDDEN', 0, 'failed']);
  assert.equal(calls.sql.length, 0);
  assert.equal((await run()).result.status, 'answered');
});

test('a follow-up passes the previous turn to the model and widens the context search', async t => {
  const previous = { questions: ['华东库存多少', '按组件拆开'], sql: 'SELECT before', rowCount: 3 };
  const { calls, run } = await runtime(t, { executions: [done(), done()], sql: [written('1')] });
  assert.equal((await run({ question: '那华南呢', previous })).result.status, 'answered');
  assert.deepEqual(calls.search, ['那华南呢\n按组件拆开\n华东库存多少']);
  assert.deepEqual([calls.sql[0].question, calls.sql[0].previous], ['那华南呢', previous]);
  // Without a model the question stands alone.
  await run({ question: '库存', previous, useModel: false });
  assert.equal(calls.search[1], '库存');
  const long = await runtime(t, { executions: [done()], sql: [written('1')] });
  await long.run({ question: '缺'.repeat(1999), previous });
  assert.equal(long.calls.search[0].length, 2000);
  for (const invalid of [null, { questions: [] }, { questions: ['q'.repeat(501)] }, { questions: ['q'], sql: 1 }]) {
    await assert.rejects(run({ previous: invalid }), { message: 'SEMANTIC_REQUEST' });
  }
});

test('rate limits of the relay and execute_sql end the turn with an explanation', async t => {
  for (const script of [{ sql: [429] }, { sql: [written('1')], executions: [failure('RATE_LIMITED')] }]) {
    const { context: turn, result } = await (await runtime(t, script)).run();
    assert.deepEqual([turn.errorCode, result.status, result.answer], ['RATE_LIMITED', 'failed', '您的提问过于频繁，请稍后重试。']);
  }
});

test('deterministic answers cap rows, columns and truncated results', () => {
  const columns = Array.from({ length: 10 }, (_, index) => ({ name: 'c' + index }));
  const row = Object.fromEntries(columns.map(({ name }) => [name, 1]));
  const text = renderRows({ columns, rows: Array(1000).fill(row), truncated: true });
  assert.match(text, /^结果超过返回上限，以下为前 1000 条中的 5 条：/);
  assert.match(text, /其余 4 列和其余记录见结果表/);
  assert.equal(text.split('\n').length, 7);
});

test('the runtime accepts a full-length semantic question on the AgentCore route', async t => {
  process.env.SAGE_CONTEXT_MCP_URL = 'https://127.0.0.1:1/mcp';
  t.after(() => { delete process.env.SAGE_CONTEXT_MCP_URL; });
  const server = makeServer({ runtime: true });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const invoke = async question => (await fetch('http://127.0.0.1:' + server.address().port + '/invocations', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ protocol: 'sage-t9', action: 'semantic-turn', contextId: 'replenishment', question, focus: {}, useModel: false })
  })).json();
  assert.equal((await invoke('缺'.repeat(2000))).status, 502);
  assert.equal((await invoke('缺'.repeat(6000))).status, 413);
});

test('deterministic answers use business labels, units, plant names and SOP sections', () => {
  const context = {
    tables: [{ columns: [{ name: 'plant_id', role: 'dimension', description: '工厂编码。' },
      { name: 'snapshot_at_utc', role: 'time', description: '库存快照的 UTC 时点。取最新快照时使用 MAX(snapshot_at_utc)。' },
      { name: 'supplier_name', role: 'attribute', description: '供应商名称。' },
      { name: 'unit_price_cny', role: 'measure', unit: '元', description: '含税单价，人民币元。' }] }],
    scopes: [{ id: 'plant', label: '工厂', columns: { 'demo.stock': 'plant_id' } }],
    metrics: [{ id: 'shortageUnits', label: '缺口件数', unit: '件' }, { id: 'shortComponentCount', label: '短缺组件数', unit: '种' }],
    sections: [{ title: '加急补货 SOP', sectionId: '3.1', sectionTitle: '判定短缺' }]
  };
  const one = renderRows({ columns: ['plant_id', 'snapshot_at_utc', 'shortage_units', 'short_component_count'].map(name => ({ name })),
    rows: [{ plant_id: 'EAST', snapshot_at_utc: '2026-06-15 01:00:00.000', shortage_units: 40, short_component_count: 1 }] },
  undefined, { context, scopeNames: { EAST: '华东工厂' } });
  assert.equal(one, '华东工厂，库存快照的 UTC 时点 2026-06-15 01:00：缺口件数 40 件，短缺组件数 1 种。\n依据：《加急补货 SOP》3.1 判定短缺。');
  const many = renderRows({ columns: [{ name: 'supplier_name' }, { name: 'unit_price_cny' }],
    rows: [{ supplier_name: '供应商甲', unit_price_cny: 350 }, { supplier_name: '供应商乙', unit_price_cny: 1234.5 }] }, undefined, { context });
  assert.equal(many, '共 2 条结果：\n· 供应商名称 供应商甲：含税单价 350 元\n· 供应商名称 供应商乙：含税单价 1,234.5 元\n依据：《加急补货 SOP》3.1 判定短缺。');
});

test('a Context without a row-level dimension is asked without a focus', async t => {
  const { calls, run } = await runtime(t, { executions: [done(undefined, {})], sql: [written('SELECT 1')],
    search: { ...context, allowedScopeValues: {}, scopes: [] } });
  const { result } = await run({ focus: {} });
  assert.equal(result.status, 'answered');
  assert.deepEqual([calls.execute.length, calls.sql[0].focus], [1, {}]);
});

test('a question about the draft names it in every tool and relay call', async t => {
  for (const [input, expected] of [[{ target: 'draft' }, 'draft'], [{}, undefined]]) {
    const { calls, run } = await runtime(t, { executions: [done()], sql: [written('SELECT good', { answerWithModel: true })],
      answer: { provider: 'deepseek', model: 'test-model', revision, answer: '80 件' } });
    assert.equal((await run(input)).result.answer, '80 件');
    // search_context, bind, sql, execute_sql and answer.
    assert.deepEqual(calls.targets, Array(5).fill(expected));
  }
  const { calls, run } = await runtime(t);
  await assert.rejects(run({ target: 'other' }), /SEMANTIC_REQUEST/);
  assert.equal(calls.targets.length, 0);
});

const bound = (binding, extra) => ({ provider: 'deepseek', model: 'test-model', revision, binding, answerWithModel: false, ...extra });
const metricDone = (scopes = { 'demo.stock': { plant: ['EAST'] } }) => ({ ...done(undefined, scopes), sql: 'SELECT "plant_id", SUM(units) AS "units" FROM compiled',
  metrics: [{ id: 'units', label: '库存', unit: '件', column: 'units' }], parameters: {}, warnings: [] });

test('a question bound to a metric is answered by query_metric without model SQL', async t => {
  const binding = { metrics: ['units'], groupBy: ['plant_id'] };
  const { calls, run } = await runtime(t, { bind: [bound(binding)], metrics: [metricDone()] });
  const { context: turn, result } = await run();
  assert.deepEqual(turn, { protocol: 'mcp', revision, sqlProvider: 'metric', attempts: 1 });
  assert.deepEqual(calls.metric, [{ contextId: 'replenishment', revision, metrics: ['units'], groupBy: ['plant_id'], scopeValues: { plant: ['EAST'] } }]);
  assert.deepEqual([calls.sql.length, calls.execute.length], [0, 0]);
  assert.deepEqual(calls.bind[0].focus, { plant: ['EAST'] });
  assert.equal(result.sql, 'SELECT "plant_id", SUM(units) AS "units" FROM compiled');
  assert.equal(result.answer, 'plant_id EAST：库存 80 件。\n依据：《SOP》3.1。');
  assert.deepEqual(result.evidence.metrics, [{ id: 'units', label: '库存', unit: '件' }]);
  assert.deepEqual(result.evidence.metricQuery, binding);
  assert.equal(result.model, 'test-model');
  // Without a model, nothing binds a question.
  const fixed = await runtime(t, { executions: [done()] });
  assert.equal((await fixed.run({ useModel: false })).context.sqlProvider, 'verified-query');
  assert.equal(fixed.calls.bind.length, 0);
});

test('no binding, a rejected binding or a metric refusal falls back to model SQL', async t => {
  const cases = [
    [{ bind: [bound(null, { reason: 'none' })] }, 'NO_BINDING', 1],
    [{ bind: [bound(null, { reason: 'value' })] }, 'BINDING_REJECTED', 1],
    [{ bind: [503] }, 'BIND_UNAVAILABLE', 1],
    [{ bind: [bound({ metrics: ['units'] })], metrics: [failure('METRIC_FAN_OUT_DETECTED')] }, 'METRIC_FAN_OUT_DETECTED', 2],
    [{ bind: [bound({ metrics: ['units'] })], metrics: [metricDone({ 'demo.stock': { plant: ['EAST', 'SOUTH'] } })] }, 'SQL_SCOPE_REQUIRED', 2]
  ];
  for (const [script, fallback, attempts] of cases) {
    const { calls, run } = await runtime(t, { ...script, executions: [done()], sql: [written('SELECT good')] });
    const { context: turn, result } = await run();
    assert.deepEqual(turn, { protocol: 'mcp', revision, sqlProvider: 'deepseek', attempts, metricFallback: fallback }, fallback);
    assert.deepEqual([result.status, result.sql, calls.execute], ['answered', 'SELECT good', ['SELECT good']]);
    assert.equal(result.evidence.metricQuery, undefined);
  }
  // A Workbench without the bind action answers 404 and the turn goes on as before.
  const old = await runtime(t, { executions: [done()], sql: [written('SELECT good')] });
  assert.deepEqual((await old.run()).context, { protocol: 'mcp', revision, sqlProvider: 'deepseek', attempts: 1 });
  const none = await runtime(t, { search: { ...context, metrics: [] }, executions: [done()], sql: [written('SELECT good')] });
  await none.run();
  assert.equal(none.calls.bind.length, 0);
});

test('access errors and a stale revision from query_metric end the turn instead of falling back', async t => {
  const denied = await runtime(t, { bind: [bound({ metrics: ['units'] })], metrics: [failure('FORBIDDEN')], sql: [written('1')] });
  const { context: turn, result } = await denied.run();
  assert.deepEqual(turn, { protocol: 'mcp', revision, sqlProvider: 'metric', attempts: 1, errorCode: 'FORBIDDEN' });
  assert.equal(result.status, 'failed');
  assert.equal(denied.calls.sql.length, 0);
  const stale = await runtime(t, { bind: [bound({ metrics: ['units'] })], metrics: [failure('RELEASE_STALE')] });
  await assert.rejects(stale.run(), { message: 'MCP_RELEASE' });
});
