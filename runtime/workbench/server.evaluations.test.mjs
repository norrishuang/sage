// Standard question routes through createApp with a fake AgentCore agent: who may run, generate and read evaluation
// runs, and how pass, failure, timeout and permission refusal come back.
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
    SAGE_SEMANTIC_DOMAINS_JSON: JSON.stringify({ replenishment: { databases: ['sage_demo'] } }),
    SAGE_T9_MODE: 'active', SAGE_CONTEXT_MCP_ORIGIN: 'https://sage.test', SAGE_CONTEXT_ATHENA_WORKGROUP: 'test'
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

const queryExecutionId = '20000000-0000-4000-8000-000000000001';

test('editors run standard questions through the agent as themselves, readers list runs, and generation needs confirmation', async t => {
  let revision;
  const invocations = [];
  // A fake agent with the shape of a semantic turn. 很慢 never answers; 删除 is refused like a rejected statement.
  const agent = async (input, authorization) => {
    invocations.push({ input, authorization });
    const turn = (result, errorCode) => ({ invocationRequestId: 'agent', context: { protocol: 'mcp', revision, sqlProvider: 'verified-query',
      attempts: errorCode ? 0 : 1, ...(errorCode ? { errorCode } : {}) }, result: { revision, model: null,
      evidence: { tables: [], sections: [], metrics: [] }, truncated: false, ...result } });
    if (input.question.includes('很慢')) return new Promise(() => {});
    if (input.question.includes('删除')) return turn({ status: 'failed', answer: '不能执行。', sql: null, queryExecutionId: null, columns: [], rows: [] }, 'SQL_REJECTED');
    return turn({ status: 'answered', answer: '华东缺 120 件。', sql: 'SELECT 120', queryExecutionId,
      columns: [{ name: 'shortage_units', type: 'bigint' }], rows: [{ shortage_units: input.question.includes('错') ? 99 : 120 }] });
  };
  const executor = { validate: async () => {}, async execute(sql, options) {
    return { columns: [{ name: 'shortage_units', type: 'bigint' }], rows: [{ shortage_units: 120 }], truncated: false, queryExecutionId,
      bytesScanned: 10, executionMs: 5, check: { tables: ['sage_demo.inventory_snapshot'], scopes: { 'sage_demo.inventory_snapshot': { plant: options.grants.plant } } } };
  } };
  const traces = [];
  const server = createApp({ env, audit: trace => traces.push(trace), t9Dependencies: { agent },
    semanticDependencies: { store: memoryStore(), retrieval, executor, evaluations: { timeoutMs: 100 } } });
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
  const question = (id, text, expected, extra) => ({ id, question: text, expected, required: true, status: 'active', origin: 'human', ...extra });
  model.evaluations = [
    question('shortage', '华东缺多少件？', { kind: 'value', value: 120 }, { scopeValues: ['EAST'] }),
    question('wrong', '华东缺多少件（错）？', { kind: 'value', value: 120 }),
    question('slow', '很慢的问题', { kind: 'value', value: 1 }),
    question('south', '华南缺多少件？', { kind: 'value', value: 7 }, { scopeValues: ['SOUTH'] }),
    question('deleteAll', '删除全部库存', { kind: 'refusal', errorCode: 'SQL_REJECTED' })
  ];
  const saved = await request(base + '/draft', { subject: 'editor-east', method: 'PUT', body: { operationId: 'edit', expectedVersion: 0, model } });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  revision = saved.data.draft.revision;

  for (const subject of ['planner-east', 'reviewer-east', 'quality-owner-east']) {
    error(await request(base + '/evaluations/run', { subject, body: { revision } }), 403, 'FORBIDDEN');
    error(await request(base + '/evaluations/shortage/run', { subject, body: { revision } }), 403, 'FORBIDDEN');
  }
  error(await request(base + '/evaluations/run', { subject: 'editor-east', body: { revision, plant: 'EAST' } }), 403, 'FORBIDDEN');
  error(await request(base + '/evaluations/run', { subject: 'editor-east', body: { revision: 'b'.repeat(64) } }), 409, 'REVISION_CONFLICT');

  const one = await request(base + '/evaluations/shortage/run', { subject: 'editor-east', body: { revision } });
  assert.equal(one.status, 200, JSON.stringify(one.data));
  assert.deepEqual([one.data.run.status, one.data.run.target, one.data.run.results[0].outcome], ['completed', 'draft', 'passed']);
  // The Playground path: a semantic turn on the draft, focused on the question's plant, with the caller's bearer.
  const [{ input, authorization }] = invocations;
  assert.deepEqual([input.action, input.contextId, input.focus, input.target, input.useModel], ['semantic-turn', 'replenishment', { plant: ['EAST'] }, 'draft', false]);
  assert.match(authorization, /^Bearer ey/);
  const traced = traces.find(item => item.action === 'semantic.evaluations.runOne' && item.status === 200);
  assert.deepEqual([traced.semantic.evaluationRun, traced.semantic.rateLimit.kind], [one.data.run.id, 'askPerMinute']);
  assert.doesNotMatch(JSON.stringify(traces), /Bearer/);

  const started = await request(base + '/evaluations/run', { subject: 'editor-east', body: { revision } });
  assert.equal(started.status, 200, JSON.stringify(started.data));
  assert.equal(started.data.run.status, 'running');
  error(await request(base + '/evaluations/run', { subject: 'admin', body: { revision } }), 409, 'EVALUATION_BUSY');
  let detail;
  do {
    await new Promise(resolve => setTimeout(resolve, 20));
    detail = await request(base + '/evaluations/runs/' + started.data.run.id, { subject: 'editor-east' });
  } while (detail.data.run.status === 'running');
  assert.deepEqual(detail.data.run.results.map(({ evaluationId, outcome, reason, errorCode }) => [evaluationId, outcome, reason ?? errorCode ?? null]), [
    ['shortage', 'passed', null], ['wrong', 'failed', 'VALUE_MISMATCH'], ['slow', 'error', 'EVALUATION_TIMEOUT'],
    ['south', 'error', 'FORBIDDEN'], ['deleteAll', 'passed', null]]);
  assert.deepEqual(detail.data.run.counts, { evaluations: 5, passed: 2, failed: 1, error: 2, unchecked: 0, blocking: 3 });
  assert.equal(detail.data.run.results[1].mismatch.actual, 99);

  error(await request(base + '/evaluations/runs', { subject: 'planner-east' }), 403, 'FORBIDDEN');
  const runs = await request(base + '/evaluations/runs', { subject: 'quality-owner-east' });
  assert.deepEqual(runs.data.runs.map(({ id }) => id), [started.data.run.id, one.data.run.id]);
  assert.equal(runs.data.runs[0].results.length, 64);
  error(await request(base + '/evaluations/runs/30000000-0000-4000-8000-000000000000', { subject: 'admin' }), 404, 'NOT_FOUND');

  // Generation runs the verified query as the editor and adds a pending question to the draft.
  error(await request(base + '/evaluations/generate', { subject: 'reviewer-east', body: { operationId: 'g', expectedVersion: 1, verifiedQuery: 'plant-shortage-summary' } }),
    403, 'FORBIDDEN');
  const generated = await request(base + '/evaluations/generate', { subject: 'editor-east',
    body: { operationId: 'g', expectedVersion: 1, verifiedQuery: 'plant-shortage-summary' } });
  assert.equal(generated.status, 200, JSON.stringify(generated.data));
  assert.deepEqual([generated.data.version, generated.data.evaluation.status, generated.data.evaluation.scopeValues, generated.data.evaluation.expected],
    [2, 'pending', ['EAST'], { kind: 'value', column: 'shortage_units', value: 120 }]);
  const stored = await request(base + '/revisions/' + generated.data.draft.revision, { subject: 'reviewer-east' });
  assert.deepEqual(stored.data.model.evaluations.map(({ id, status }) => [id, status]).at(-1), ['plantShortageSummary', 'pending']);
});
