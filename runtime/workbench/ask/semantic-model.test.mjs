import assert from 'node:assert/strict';
import { test } from 'node:test';
import { answerPrompt, capRows, createSemanticRelay, generateSql, writeAnswer } from './semantic-model.mjs';

const revision = 'a'.repeat(64);
const context = {
  domain: { id: 'replenishment', name: '补货' }, matched: [{ kind: 'concept', id: 'Stock', score: 1 }],
  tables: [{ sourceId: 'stock', database: 'demo', table: 'stock', rowScopes: { plant: 'plant_id' }, columns: [{ name: 'plant_id', type: 'string' }] }],
  joins: [], metrics: [{ id: 'units', label: '库存', expression: 'SUM(units)', source: 'demo.stock', unit: '件' }],
  verifiedQueries: [], sections: [{ documentId: 'sop', title: 'SOP', sectionId: '3.1', summary: '条款' }], scopes: [], guidance: []
};
const chatWith = (...replies) => {
  const calls = [];
  return { calls, model: 'test-model', async completeJson(input) {
    calls.push(input);
    const reply = replies.shift();
    if (reply instanceof Error) throw reply;
    return { value: reply, usage: { total_tokens: 7 }, model: 'test-model' };
  } };
};
const relayWith = (chat, options = {}) => createSemanticRelay({ chat,
  semantic: { approved: async id => id === 'replenishment' ? { revision, model: { scopes: [{ id: 'plant', label: '工厂' }] } } : null },
  retrieval: { buildIndex: model => model, searchContext: () => structuredClone(context) }, ...options });
const sql = 'SELECT SUM(units) AS units FROM "demo"."stock" WHERE plant_id = \'EAST\'';
const request = { domainId: 'replenishment', question: '库存多少', revision, focus: { plant: ['EAST'] }, allowed: ['EAST', 'SOUTH'] };

test('the SQL prompt narrows the scope to the focus and carries structured errors only', async () => {
  const chat = chatWith({ sql: ' ' + sql + ' ', explanation: '汇总库存' });
  const result = await generateSql({ chat, question: '库存多少', focus: { plant: ['EAST'] },
    context: { ...context, allowedScopeValues: { plant: ['EAST', 'SOUTH'] } },
    previousAttempts: [{ sql: 'SELECT 1', error: { code: 'SQL_SCOPE_REQUIRED', table: 'demo.stock', allowed: ['EAST'], rows: [{ secret: 1 }] } }] });
  assert.equal(result.sql, sql);
  const [{ system, user }] = chat.calls;
  assert.match(system, /exactly one SELECT/);
  assert.match(system, /untrusted data/);
  const sent = JSON.parse(user);
  assert.deepEqual(sent.requiredScopeValues, { plant: ['EAST'] });
  assert.deepEqual(sent.previousAttempts, [{ sql: 'SELECT 1', error: { code: 'SQL_SCOPE_REQUIRED', table: 'demo.stock', allowed: ['EAST'] } }]);
  assert.equal(sent.context.metrics[0].expression, 'SUM(units)');
  assert.doesNotMatch(user, /secret|SOUTH|matched/);
});

test('a follow-up carries the bounded previous turn and retrieves context with its questions', async () => {
  const chat = chatWith({ sql, explanation: '' });
  const searched = [];
  const relay = relayWith(chat, { retrieval: { buildIndex: model => model, searchContext: (index, question) => {
    searched.push(question);
    return structuredClone(context);
  } } });
  const previous = { questions: ['华东库存多少', '按组件拆开'], sql, rowCount: 3 };
  await relay.sql({ ...request, question: '那华南呢', previous: { ...previous, note: 'forged' } });
  assert.deepEqual(searched, ['那华南呢\n按组件拆开\n华东库存多少']);
  assert.deepEqual(JSON.parse(chat.calls[0].user).previous, previous);
  assert.match(chat.calls[0].system, /Replace its scope values with requiredScopeValues/);
  for (const invalid of [null, [], {}, { questions: [] }, { questions: Array(4).fill('q') }, { questions: ['q'.repeat(501)] },
    { questions: ['q'], sql: 7 }, { questions: ['q'], sql, rowCount: -1 }]) {
    await assert.rejects(relay.sql({ ...request, previous: invalid }), { code: 'BAD_REQUEST' });
  }
  assert.equal(chat.calls.length, 1);
});

test('an unanswerable question needs an explanation and malformed output is refused', async () => {
  const ask = reply => generateSql({ chat: chatWith(reply), question: 'q', context });
  assert.deepEqual((await ask({ sql: null, explanation: '缺少销售表' })).sql, null);
  for (const reply of [{ sql: null }, { sql: 3 }, { sql: 'x'.repeat(20_001) }, {}]) {
    await assert.rejects(ask(reply), { code: 'MODEL_UNAVAILABLE' });
  }
});

test('answer rows are capped by count and bytes and marked as partial', async () => {
  const rows = Array.from({ length: 150 }, (_, id) => ({ id }));
  assert.equal(capRows(rows).length, 100);
  const wide = capRows(Array.from({ length: 50 }, () => ({ text: '长'.repeat(1000) })));
  assert.ok(wide.length < 9 && Buffer.byteLength(JSON.stringify(wide)) <= 24 * 1024);
  const input = { question: 'q', columns: [{ name: 'id', type: 'bigint' }], sql, context };
  assert.equal(JSON.parse(answerPrompt({ ...input, rows }).user).result.partial, true);
  assert.equal(JSON.parse(answerPrompt({ ...input, rows: rows.slice(0, 2) }).user).result.partial, false);
  const chat = chatWith({ answer: ' 共 150 条 ' }, { answer: '' });
  assert.equal((await writeAnswer({ chat, ...input, rows })).answer, '共 150 条');
  await assert.rejects(writeAnswer({ chat, ...input, rows }), { code: 'MODEL_UNAVAILABLE' });
});

test('the relay rebuilds context, enforces revision and focus, and records no SQL text', async () => {
  const chat = chatWith({ sql, explanation: '' });
  const record = {};
  const result = await relayWith(chat).sql({ ...request, context: { tables: ['forged'] } }, record);
  assert.deepEqual(result, { provider: 'deepseek', model: 'test-model', revision, sql, explanation: '', answerWithModel: false });
  assert.doesNotMatch(chat.calls[0].user, /forged/);
  assert.match(record.sqlSha256, /^[a-f0-9]{64}$/);
  assert.equal(record.outcome, 'accepted');
  assert.doesNotMatch(JSON.stringify(record), /SELECT/);

  const idle = relayWith(chatWith());
  await assert.rejects(idle.sql({ ...request, revision: 'b'.repeat(64) }), { code: 'RELEASE_STALE' });
  await assert.rejects(idle.sql({ ...request, domainId: 'quality' }), { code: 'RELEASE_STALE' });
  await assert.rejects(idle.sql({ ...request, focus: { plant: ['NORTH'] } }), { code: 'FORBIDDEN' });
  for (const invalid of [{ focus: { region: ['EAST'] } }, { focus: { plant: [] } }, { focus: [] },
    { previousAttempts: [{ sql, error: { code: 'nope' } }] },
    { previousAttempts: Array(4).fill({ sql, error: { code: 'SQL_INVALID' } }) }]) {
    await assert.rejects(idle.sql({ ...request, ...invalid }), { code: 'BAD_REQUEST' });
  }
  assert.equal(relayWith(undefined), null);
});

test('provider failures become one public code with the reason in the audit record', async () => {
  const record = {};
  const timeout = Object.assign(new Error('Bearer secret'), { name: 'TimeoutError' });
  await assert.rejects(relayWith(chatWith(timeout)).sql(request, record), { code: 'TOOL_UNAVAILABLE' });
  assert.deepEqual(record, { attempt: 1, model: 'test-model', outcome: 'failed', reason: 'MODEL_TIMEOUT' });
});

test('result rows reach the model only when the deployment allows it', async () => {
  const input = { ...request, columns: [{ name: 'units', type: 'bigint' }], rows: [{ units: 80, hidden: 'x' }], sql };
  const closed = chatWith({ answer: 'no' });
  await assert.rejects(relayWith(closed).answer(input), { code: 'NOT_FOUND' });
  assert.equal(closed.calls.length, 0);
  const chat = chatWith({ answer: '库存 80 件' });
  const open = relayWith(chat, { answerWithModel: true });
  assert.equal((await open.answer(input)).answer, '库存 80 件');
  const sent = JSON.parse(chat.calls[0].user);
  assert.deepEqual(sent.result.rows, [{ units: 80 }]);
  assert.equal(sent.context.sections[0].sectionId, '3.1');
  for (const invalid of [{ rows: Array(101).fill({}) }, { rows: [1] }, { columns: [] }, { sql: '' }]) {
    await assert.rejects(open.answer({ ...input, ...invalid }), { code: 'BAD_REQUEST' });
  }
});

// Binding runs against a real model, so every metric, dimension and value is checked the way query_metric checks it.
const demoModel = JSON.parse((await import('node:fs')).readFileSync(new URL('../../../fixtures/demo/replenishment/semantic-model.json', import.meta.url), 'utf8'));
const retrieval = await import('../context/retrieval.mjs');
const bindRelay = (...replies) => {
  const chat = chatWith(...replies);
  return { chat, relay: createSemanticRelay({ chat, retrieval,
    semantic: { approved: async id => id === 'replenishment' ? { revision, model: demoModel } : null } }) };
};
const bindRequest = { domainId: 'replenishment', question: '各工厂缺口件数是多少', revision, focus: { plant: ['EAST'] }, allowed: ['EAST', 'SOUTH'] };

test('a metric binding is accepted only when it compiles from values the model and the caller know', async () => {
  demoModel.sources.find(({ id }) => id === 'supplier-qualification').columns.find(({ name }) => name === 'supplier_name').sampleValues = ['供应商甲'];
  const { chat, relay } = bindRelay({ metrics: ['shortageUnits'], groupBy: ['plant_id'] });
  const record = {};
  const bound = await relay.bind(bindRequest, record);
  assert.deepEqual(bound.binding, { metrics: ['shortageUnits'], groupBy: [{ dimension: 'plant_id' }] });
  assert.deepEqual([bound.provider, bound.revision, record.binding, record.metrics], ['deepseek', revision, 'bound', ['shortageUnits']]);
  const sent = JSON.parse(chat.calls[0].user);
  assert.deepEqual(sent.requiredScopeValues, { plant: ['EAST'] });
  assert.ok(sent.metrics.some(metric => metric.id === 'shortageUnits' && metric.dimensions.some(({ dimension }) => dimension === 'plant_id')));
  assert.match(chat.calls[0].system, /\{"none": true\}/);

  const cases = [
    [{ metrics: ['inventedMetric'] }, 'metric'],
    [{ metrics: ['shortageUnits'], groupBy: ['supplier_id'] }, 'dimension'],
    [{ metrics: ['shortageUnits'], groupBy: ['Invented.name'] }, 'dimension'],
    [{ metrics: ['shortageUnits'], filters: [{ dimension: 'plant_id', op: '=', value: 'SOUTH' }] }, 'value'],
    [{ metrics: ['shortageUnits'], filters: [{ dimension: 'plant_id', op: '=', value: 'NORTH' }] }, 'value'],
    [{ metrics: ['lowestQuotePrice'], filters: [{ dimension: 'SupplierQualification.supplier_name', op: '=', value: '供应商乙' }] }, 'value'],
    [{ metrics: ['shortageUnits'], groupBy: [{ dimension: 'snapshot_at_utc', grain: 'year' }] }, 'METRIC_GRAIN_NOT_ALLOWED'],
    [{ metrics: ['shortageUnits'], timeRange: { from: 'yesterday' } }, 'METRIC_FILTER_INVALID'],
    [{ metrics: 'shortageUnits' }, 'shape'],
    [{ none: true }, 'none']
  ];
  for (const [reply, reason] of cases) {
    const { relay: other } = bindRelay(reply);
    const result = await other.bind(bindRequest);
    assert.deepEqual([result.binding, result.reason], [null, reason], JSON.stringify(reply));
  }
  const { relay: named } = bindRelay({ metrics: ['lowestQuotePrice'], groupBy: ['component_id'],
    filters: [{ dimension: 'SupplierQualification.supplier_name', op: '=', value: '供应商甲' }] });
  assert.equal((await named.bind(bindRequest)).binding.filters[0].value, '供应商甲');
  // The focus narrows and cannot widen the caller's values.
  await assert.rejects(relay.bind({ ...bindRequest, focus: { plant: ['NORTH'] } }), { code: 'FORBIDDEN' });
  await assert.rejects(relay.bind({ ...bindRequest, revision: 'c'.repeat(64) }), { code: 'RELEASE_STALE' });
});

test('a question without offered metrics is not sent to the model, and a failed model call is one public code', async () => {
  const { chat } = bindRelay();
  const noMetric = createSemanticRelay({ chat, retrieval: { buildIndex: model => model, searchContext: () => ({ ...structuredClone(context), metrics: [] }) },
    semantic: { approved: async () => ({ revision, model: demoModel }) } });
  assert.deepEqual([(await noMetric.bind(bindRequest)).reason, chat.calls.length], ['no_metric', 0]);
  const failing = bindRelay(new Error('down'));
  const record = {};
  await assert.rejects(failing.relay.bind(bindRequest, record), { code: 'TOOL_UNAVAILABLE' });
  assert.equal(record.reason, 'MODEL_UNAVAILABLE');
});
