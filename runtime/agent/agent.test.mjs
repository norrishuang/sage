import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AccessError, InputError, ModelUnavailableError, answerQuestion, buildQueries,
  inferComponent, makeModelRelay, makeServer, parseQuestion } from './agent.mjs';

const supplier = name => 'https://example.org/data/supplier/' + name;
const example = {
  inventory: [{ snapshotId: 'I-001', snapshotAt: '2026-06-15T01:00:00', available: '80', demand: '120' }],
  bom: [{ bomId: 'B-001', productId: 'P-01', name: '成品甲' }, { bomId: 'B-002', productId: 'P-02', name: '成品乙' }],
  qualification: [
    { supplier: supplier('S-01'), qualificationId: 'QF-001', validFrom: '2026-01-01', validTo: '2026-12-31' },
    { supplier: supplier('S-02'), qualificationId: 'QF-002', validFrom: '2026-01-01', validTo: '2026-06-14' },
  ],
  quotes: [
    { supplier: supplier('S-01'), quoteId: 'QT-001', price: '350.00', version: 'V1' },
    { supplier: supplier('S-02'), quoteId: 'QT-002', price: '280.00', version: 'V1' },
  ],
};
const templates = buildQueries('EAST', 'A');
function fake(source, fixtures = example) {
  return fixtures[Object.keys(templates).find(name => templates[name] === source)] ?? [];
}

test('returns inventory, BOM, eligible quote and source SOP for the fixture', async () => {
  const data = await answerQuestion({ question: '华东组件 A 在 2026 年 6 月 15 日需要多少？', plant: 'EAST', query: fake });
  assert.equal(data.shortage, 40);
  assert.equal(data.recommended.quoteId, 'QT-001');
  assert.equal(data.suppliers[1].status, 'ineligible');
  assert.deepEqual(data.bom.map(row => row.productId), ['P-01', 'P-02']);
  assert.deepEqual(data.clauses.map(x => x.id), ['3.1', '4.2', '5.1']);
});

test('rejects another plant before tools or model and uses scoped templates', async () => {
  await assert.rejects(answerQuestion({ question: '华南和华东组件 A', plant: 'EAST', useModel: true,
    query: () => assert.fail('tool called'), model: () => assert.fail('model called') }), AccessError);
  assert.match(buildQueries('SOUTH', 'A').inventory, /I-003/);
  assert.doesNotMatch(buildQueries('SOUTH', 'A').inventory, /\/plant\/EAST>/);
  assert.throws(() => buildQueries('EAST', 'A>/?query'), InputError);
  assert.throws(() => parseQuestion('2026 年 2 月 30 日组件 A', 'EAST'), InputError);
  assert.equal(parseQuestion('2026 年 6 月 14 日组件 A', 'EAST').businessDate, '2026-06-14');
});

test('checks date inclusively and distinguishes missing qualification', async () => {
  const result = await answerQuestion({ question: '组件 A 在 2026-06-14 的报价', plant: 'EAST', query: fake });
  assert.equal(result.recommended.quoteId, 'QT-002');
  const missing = await answerQuestion({ question: '组件 A', plant: 'EAST',
    query: q => fake(q, { ...example, qualification: [] }) });
  assert.ok(missing.suppliers.every(s => s.status === 'unverified'));
  assert.equal(missing.recommended, null);
});

test('uses fixed query when model fails and only sends model request by opt-in', async () => {
  const fixed = await answerQuestion({ question: '组件 A', plant: 'EAST', query: fake,
    model: () => assert.fail('external call without opt-in') });
  assert.equal(fixed.modelStatus, 'fixed');
  const fallback = await answerQuestion({ question: '组件 A', plant: 'EAST', query: fake,
    model: () => { throw new Error('model offline'); }, useModel: true });
  assert.equal(fallback.modelStatus, 'fallback');
  assert.equal(fallback.shortage, 40);
});

test('uses model selection when the question does not contain an explicit component', async () => {
  const question = '华东工厂第一种组件需要补货多少？';
  assert.equal(parseQuestion(question, 'EAST').component, undefined);
  const result = await answerQuestion({
    question, useModel: true, plant: 'EAST', query: fake,
    model: received => { assert.equal(received, question); return 'A'; },
  });
  assert.equal(result.component, 'A');
  assert.equal(result.modelStatus, 'used');
  assert.equal(result.recommended.quoteId, 'QT-001');
  await assert.rejects(answerQuestion({
    question, useModel: false, plant: 'EAST', query: () => assert.fail('tool called'),
    model: () => assert.fail('model called without opt-in'),
  }), InputError);
});

test('reports 503 for a model-dependent question when the provider is unavailable', async t => {
  const server = makeServer({ plant: 'EAST',
    model: () => { throw new Error('upstream authentication failure'); },
    query: () => assert.fail('tool called without a component'),
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const result = await fetch('http://127.0.0.1:' + server.address().port + '/api/ask', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ question: '华东工厂第一种组件需要补货多少？', useModel: true }),
  });
  assert.equal(result.status, 503);
  assert.match((await result.json()).error, /模型暂不可用/);
});

test('accepts requests through the browser API and ignores supplied plant overrides', async t => {
  const server = makeServer({ plant: 'EAST', query: fake });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port;
  assert.equal((await fetch(base + '/')).status, 200);
  const result = await fetch(base + '/api/ask', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ question: '组件 A', plant: 'SOUTH' }),
  });
  assert.equal(result.status, 200);
  assert.equal((await result.json()).plant, 'EAST');
});

test('uses the AgentCore contract and preserves responses through the web bridge', async t => {
  const runtime = makeServer({ runtime: true, plant: 'EAST', model: () => 'A', query: fake });
  await new Promise(resolve => runtime.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => runtime.close(resolve)));
  const endpoint = 'http://127.0.0.1:' + runtime.address().port;
  assert.deepEqual(await (await fetch(endpoint + '/ping')).json(), { status: 'Healthy' });
  const invoke = async body => (await fetch(endpoint + '/invocations', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  })).json();
  const gateway = makeServer({ invoke });
  await new Promise(resolve => gateway.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => gateway.close(resolve)));
  const ask = question => fetch('http://127.0.0.1:' + gateway.address().port + '/api/ask', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ question, useModel: true }),
  });
  const success = await ask('华东工厂第一种组件需要补货多少？');
  assert.equal(success.status, 200);
  const output = await success.json();
  assert.equal(output.backend, 'agentcore');
  assert.equal(output.modelStatus, 'used');
  assert.equal(output.shortage, 40);
  assert.equal((await ask('华南组件 A')).status, 403);
});

test('serializes only the opted-in question and fixed prompt to the approved provider', async () => {
  const question = '华东第一种组件缺多少件？';
  const env = { DEEPSEEK_API_KEY: 'synthetic-test-value', DEEPSEEK_MODEL: 'fixture-model' };
  const fetchModel = async (url, options) => {
    assert.equal(url, 'https://api.deepseek.com/chat/completions');
    assert.equal(options.redirect, 'error');
    const body = JSON.parse(options.body);
    assert.deepEqual(Object.keys(body).sort(),
      ['max_tokens', 'messages', 'model', 'response_format', 'temperature', 'thinking']);
    assert.deepEqual(body.messages.map(message => Object.keys(message).sort()),
      [['content', 'role'], ['content', 'role']]);
    assert.equal(body.messages[0].role, 'system');
    assert.deepEqual(body.messages[1], { role: 'user', content: question });
    return new Response(JSON.stringify({ choices: [{ message: { content: '{"component":"A"}' } }] }));
  };
  const requestId = '50000000-0000-4000-8000-000000000001';
  assert.equal(await inferComponent(question, requestId, { env, fetchModel }), 'A');
  await assert.rejects(inferComponent(question, requestId, {
    env: { ...env, SAGE_EXTERNAL_MODEL: 'disabled' },
    fetchModel: () => assert.fail('disabled model reached transport'),
  }), ModelUnavailableError);
});

test('a disabled runtime still serves fixed queries and the relay refuses direct calls', async t => {
  let calls = 0;
  const model = () => { calls++; return 'A'; };
  const runtime = makeServer({ runtime: true, query: fake, model, externalModelDisabled: true });
  const relay = makeModelRelay({ infer: model, externalModelDisabled: true });
  const post = async (server, path, question) => {
    if (!server.listening) {
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
      t.after(() => new Promise(resolve => server.close(resolve)));
    }
    return fetch('http://127.0.0.1:' + server.address().port + path, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ question, useModel: true }),
    });
  };
  const fixed = await (await post(runtime, '/invocations', '华东组件 A 缺多少件？')).json();
  assert.equal(fixed.status, 200);
  assert.equal(fixed.body.shortage, 40);
  assert.equal(fixed.body.modelStatus, 'fixed');
  const unavailable = await (await post(runtime, '/invocations', '华东第一种组件缺多少件？')).json();
  assert.equal(unavailable.status, 503);
  assert.equal((await post(relay, '/intent', '华东第一种组件缺多少件？')).status, 503);
  assert.equal(calls, 0);
});
