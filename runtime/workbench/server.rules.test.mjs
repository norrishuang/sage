// Business rule routes through createApp: who may run, dry-run and read rule checks, and which viewers see samples.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { before, test } from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import * as retrieval from './context/retrieval.mjs';
import { createApp } from './server.mjs';

const issuer = 'https://unit-fixture.sage.invalid';
const audience = 'sage-domains-unit';
let env;
let key;

before(async () => {
  const pair = await generateKeyPair('RS256');
  key = pair.privateKey;
  env = {
    SAGE_OIDC_ISSUER: issuer, SAGE_OIDC_AUDIENCE: audience,
    SAGE_OIDC_JWKS_JSON: JSON.stringify({ keys: [{ ...await exportJWK(pair.publicKey), kid: 'unit-fixture', alg: 'RS256' }] }),
    SAGE_OIDC_BINDINGS_JSON: readFileSync(new URL('../../fixtures/identity/synthetic-bindings.json', import.meta.url), 'utf8'),
    SAGE_SEMANTIC_DOMAINS_JSON: JSON.stringify({ replenishment: { databases: ['sage_demo'] } })
  };
});

function token(subject) {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ iss: issuer, aud: audience, sub: subject, nbf: now - 5, exp: now + 120 })
    .setProtectedHeader({ alg: 'RS256', kid: 'unit-fixture' }).sign(key);
}

function memoryStore() {
  const files = new Map([['state', JSON.stringify({ sequence: 0, version: 0, draft: null, review: null, approved: null, scans: [], history: [], operations: {} })]]);
  let etag = 0;
  const empty = '{"sequence":0,"version":0,"draft":null,"approved":null,"review":null,"scans":[],"history":[],"operations":{}}';
  return {
    load: async ({ domainId }) => ({ state: JSON.parse(domainId === 'replenishment' ? files.get('state') : empty), etag: String(etag) }),
    save: async (scope, tag, state) => tag === String(etag) && Boolean(files.set('state', JSON.stringify(state)) && ++etag),
    putArtifact: async (scope, kind, id, value) => { files.set(kind + ':' + id, value); },
    getArtifact: async (scope, kind, id) => files.get(kind + ':' + id) ?? null
  };
}

test('editors run and dry-run rules, readers list runs, and only full-scope maintainers see samples', async t => {
  const executions = [];
  const executor = { validate: async () => {}, async execute(sql, options) {
    executions.push({ sql, ...options });
    return { columns: [{ name: 'violations', type: 'bigint' }, { name: 'samples', type: 'varchar' }],
      rows: [{ violations: 3, samples: JSON.stringify([JSON.stringify(['Q-9'])]) }], truncated: false,
      queryExecutionId: '20000000-0000-4000-8000-000000000001', bytesScanned: 10, executionMs: 5 };
  } };
  const traces = [];
  const server = createApp({ env, audit: trace => traces.push(trace), semanticDependencies: { store: memoryStore(), retrieval, executor } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const request = async (path, { subject, body, method = body === undefined ? 'GET' : 'POST' } = {}) => {
    const response = await fetch(origin + path, { method, body: body === undefined ? undefined : JSON.stringify(body),
      headers: { authorization: 'Bearer ' + await token(subject), ...(body === undefined ? {} : { 'content-type': 'application/json' }) } });
    return { status: response.status, data: await response.json() };
  };
  const error = (response, status, code) => {
    assert.equal(response.status, status, JSON.stringify(response.data));
    assert.equal(response.data.error.code, code);
  };

  const base = '/v1/contexts/replenishment/semantic';
  const model = JSON.parse(readFileSync(new URL('../../fixtures/demo/replenishment/semantic-model.json', import.meta.url), 'utf8'));
  model.rules = [{ id: 'quoteKeyUnique', label: '报价编号唯一', kind: 'unique', source: 'supplier-quote', columns: ['supplier_quote_id'],
    severity: 'error', status: 'active', origin: 'human' }];
  const saved = await request(base + '/draft', { subject: 'editor-east', method: 'PUT', body: { operationId: 'edit', expectedVersion: 0, model } });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  const revision = saved.data.draft.revision;

  for (const subject of ['planner-east', 'reviewer-east', 'quality-owner-east']) {
    error(await request(base + '/rules/run', { subject, body: { revision } }), 403, 'FORBIDDEN');
    error(await request(base + '/rules/quoteKeyUnique/dry-run', { subject, body: { revision } }), 403, 'FORBIDDEN');
  }
  error(await request(base + '/rules/run', { subject: 'editor-east', body: { revision, plant: 'EAST' } }), 403, 'FORBIDDEN');
  error(await request(base + '/rules/run', { subject: 'editor-east', body: { revision, extra: true } }), 400, 'BAD_REQUEST');

  const run = await request(base + '/rules/run', { subject: 'editor-east', body: { revision } });
  assert.equal(run.status, 200, JSON.stringify(run.data));
  assert.deepEqual([run.data.contextId, run.data.counts, run.data.results[0].violations, run.data.results[0].samplesHidden],
    ['replenishment', { rules: 1, passed: 0, violated: 1, error: 0, blocking: 1 }, 3, true]);
  // The service identity reads: no caller data role or workgroup reaches the executor.
  assert.deepEqual([executions[0].athena, executions[0].workgroup, executions[0].grants], [undefined, undefined, { plant: '*' }]);
  const trace = traces.find(item => item.action === 'semantic.rules.run' && item.status === 200);
  assert.deepEqual([trace.semantic.ruleRun, trace.semantic.rateLimit?.kind ?? trace.rateLimit], [run.data.id, 'sqlPerMinute']);

  const dry = await request(base + '/rules/quoteKeyUnique/dry-run', { subject: 'admin', body: { revision } });
  assert.equal(dry.status, 200, JSON.stringify(dry.data));
  assert.deepEqual([dry.data.subset.rows, dry.data.samples], [1000, [{ supplier_quote_id: 'Q-9' }]]);
  error(await request(base + '/rules/ghost/dry-run', { subject: 'admin', body: { revision } }), 404, 'NOT_FOUND');

  error(await request(base + '/rules/runs', { subject: 'planner-east' }), 403, 'FORBIDDEN');
  const runs = await request(base + '/rules/runs', { subject: 'quality-owner-east' });
  assert.deepEqual(runs.data.runs.map(({ id }) => id), [run.data.id]);
  const detail = subject => request(base + '/rules/runs/' + run.data.id, { subject });
  assert.deepEqual((await detail('admin')).data.run.results[0].samples, [{ supplier_quote_id: 'Q-9' }]);
  for (const subject of ['reviewer-east', 'quality-owner-east']) assert.equal((await detail(subject)).data.run.results[0].samplesHidden, true);
  error(await request(base + '/rules/runs/30000000-0000-4000-8000-000000000000', { subject: 'admin' }), 404, 'NOT_FOUND');
});

test('editors write rules as draft operations and start rule inference; readers cannot', async t => {
  const proposal = { id: 'quoteKeyUnique', label: '报价编号唯一', kind: 'unique', source: 'supplier-quote', columns: ['supplier_quote_id'],
    severity: 'error', status: 'pending', origin: 'llm' };
  const tasks = [];
  const server = createApp({ env, audit: () => {}, semanticDependencies: { store: memoryStore(), retrieval, chat: { model: 'fake' },
    induceRules: async ({ model }) => ({ model: { ...model, rules: [...model.rules ?? [], proposal] },
      report: { model: 'fake', accepted: 1, rules: [proposal.id], dropped: [], repaired: false } }),
    schedule: task => { tasks.push(task); } } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const request = async (path, { subject, body, method = body === undefined ? 'GET' : 'POST' } = {}) => {
    const response = await fetch(origin + path, { method, body: body === undefined ? undefined : JSON.stringify(body),
      headers: { authorization: 'Bearer ' + await token(subject), ...(body === undefined ? {} : { 'content-type': 'application/json' }) } });
    return { status: response.status, data: await response.json() };
  };
  const base = '/v1/contexts/replenishment/semantic';
  const model = JSON.parse(readFileSync(new URL('../../fixtures/demo/replenishment/semantic-model.json', import.meta.url), 'utf8'));
  const saved = await request(base + '/draft', { subject: 'editor-east', method: 'PUT', body: { operationId: 'edit', expectedVersion: 0, model } });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));

  const rule = { id: 'priceKnown', label: '单价必填', kind: 'not_null', source: 'supplier-quote', columns: ['unit_price_cny'],
    severity: 'error', status: 'active' };
  const ops = body => request(base + '/ontology/ops', { subject: 'editor-east', body });
  assert.equal((await request(base + '/ontology/ops', { subject: 'reviewer-east', body: { operationId: 'r', expectedVersion: 1,
    ops: [{ op: 'addRule', rule }] } })).status, 403);
  const added = await ops({ operationId: 'add', expectedVersion: 1, ops: [{ op: 'addRule', rule }] });
  assert.equal(added.status, 200, JSON.stringify(added.data));
  const invalid = await ops({ operationId: 'bad', expectedVersion: 2, ops: [{ op: 'updateRule', id: 'priceKnown', columns: ['ghost'] }] });
  assert.deepEqual([invalid.status, invalid.data.error.code], [422, 'ONTOLOGY_OPS_INVALID']);
  assert.match(invalid.data.error.details.join('\n'), /missing column supplier-quote\.ghost/);
  const stored = await request(base + '/revisions/' + added.data.draft.revision, { subject: 'reviewer-east' });
  assert.deepEqual(stored.data.model.rules, [{ ...rule, origin: 'human' }]);

  for (const subject of ['planner-east', 'reviewer-east', 'quality-owner-east']) {
    assert.equal((await request(base + '/rules/infer', { subject, body: { operationId: 'x', expectedVersion: 2 } })).status, 403);
  }
  const started = await request(base + '/rules/infer', { subject: 'editor-east', body: { operationId: 'infer', expectedVersion: 2 } });
  assert.equal(started.status, 200, JSON.stringify(started.data));
  assert.equal(started.data.inference.status, 'running');
  const extra = await request(base + '/rules/infer', { subject: 'editor-east', body: { operationId: 'y', expectedVersion: 2, plant: 'EAST' } });
  assert.equal(extra.status, 403);
  const busy = await request(base + '/rules/infer', { subject: 'editor-east', body: { operationId: 'z', expectedVersion: 2 } });
  assert.deepEqual([busy.status, busy.data.error.code], [409, 'RULE_INFERENCE_BUSY']);
  await Promise.all(tasks.splice(0).map(task => task()));
  const state = await request(base, { subject: 'quality-owner-east' });
  assert.deepEqual([state.data.ruleInferences[0].status, state.data.draft.via], ['succeeded', 'rules']);
});
