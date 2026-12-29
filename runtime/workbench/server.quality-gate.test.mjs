// The release gate through createApp: submission starts the checks as the submitter, the reviewer sees the gate but
// can neither rerun nor bypass it, and an editor's rerun after a fix lets the approval through.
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

test('submission starts the gate as the submitter; reviewers see it but cannot rerun or bypass it', async t => {
  let revision;
  const asked = [];
  const agent = async (input, authorization) => {
    asked.push(authorization);
    return { invocationRequestId: 'agent', context: { protocol: 'mcp', revision, sqlProvider: 'verified-query', attempts: 1 },
      result: { revision, model: null, evidence: { tables: [], sections: [], metrics: [] }, truncated: false, status: 'answered',
        answer: '华东缺 120 件。', sql: 'SELECT 120', queryExecutionId, columns: [{ name: 'shortage_units', type: 'bigint' }],
        rows: [{ shortage_units: 120 }] } };
  };
  let duplicates = 2;
  const executor = { validate: async () => {}, async execute() {
    return { columns: [], rows: [{ violations: duplicates, samples: null }], truncated: false, queryExecutionId, bytesScanned: 10, executionMs: 5 };
  } };
  const traces = [];
  const server = createApp({ env, audit: trace => traces.push(trace), t9Dependencies: { agent },
    semanticDependencies: { store: memoryStore(), retrieval, executor } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const request = async (path, { subject, body } = {}) => {
    const response = await fetch(origin + path, { method: body === undefined ? 'GET' : 'POST', body: body === undefined ? undefined : JSON.stringify(body),
      headers: { authorization: 'Bearer ' + await token(subject), ...(body === undefined ? {} : { 'content-type': 'application/json' }) } });
    return { status: response.status, data: await response.json() };
  };
  const put = async (path, subject, body) => {
    const response = await fetch(origin + path, { method: 'PUT', body: JSON.stringify(body),
      headers: { authorization: 'Bearer ' + await token(subject), 'content-type': 'application/json' } });
    return { status: response.status, data: await response.json() };
  };
  const error = (response, status, code) => {
    assert.equal(response.status, status, JSON.stringify(response.data));
    assert.equal(response.data.error.code, code);
  };
  const settled = async subject => {
    for (;;) {
      const { data } = await request(base + '/revisions/' + revision + '/quality-gate', { subject });
      if (data.gate.status !== 'pending') return data.gate;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  };

  const base = '/v1/contexts/replenishment/semantic';
  const model = JSON.parse(readFileSync(new URL('../../fixtures/demo/replenishment/semantic-model.json', import.meta.url), 'utf8'));
  model.rules = [{ id: 'quoteKeyUnique', label: '报价编号唯一', kind: 'unique', source: 'supplier-quote', columns: ['supplier_quote_id'],
    severity: 'error', status: 'active', origin: 'human' }];
  model.evaluations = [{ id: 'shortage', question: '华东缺多少件？', expected: { kind: 'value', value: 120 }, required: true, status: 'active',
    origin: 'human' }];
  const saved = await put(base + '/draft', 'editor-east', { operationId: 'edit', expectedVersion: 0, model });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  revision = saved.data.draft.revision;

  const submitted = await request(base + '/draft/submit', { subject: 'editor-east', body: { operationId: 'submit', expectedVersion: 1 } });
  assert.equal(submitted.status, 200, JSON.stringify(submitted.data));
  assert.equal(submitted.data.review.gate.by.subject, 'editor-east');
  assert.equal(asked.length, 1);
  assert.match(asked[0], /^Bearer ey/);

  const gate = await settled('reviewer-east');
  assert.deepEqual([gate.status, gate.rules.status, gate.evaluations.status], ['failed', 'failed', 'passed']);
  assert.deepEqual(gate.blocking, [{ kind: 'rule', id: 'quoteKeyUnique', label: '报价编号唯一', severity: 'error', outcome: 'violated', violations: 2 }]);
  error(await request(base + '/revisions/' + revision + '/quality-gate', { subject: 'planner-east' }), 403, 'FORBIDDEN');

  // The reviewer can neither approve nor run the checks again.
  const refused = await request(base + '/reviews', { subject: 'reviewer-east', body: { operationId: 'approve', revision, decision: 'approve' } });
  error(refused, 422, 'QUALITY_GATE_FAILED');
  assert.deepEqual(refused.data.error.details, ['rule quoteKeyUnique: violated 2 rows']);
  error(await request(base + '/quality-gate/run', { subject: 'reviewer-east', body: { revision } }), 403, 'FORBIDDEN');
  error(await request(base + '/quality-gate/run', { subject: 'editor-east', body: { revision, plant: 'EAST' } }), 403, 'FORBIDDEN');
  const state = await request(base, { subject: 'reviewer-east' });
  assert.equal(state.data.history[0].event, 'review.failed');
  assert.equal(state.data.approved, null);

  // The data is fixed; the editor runs the checks again and the approval goes through.
  duplicates = 0;
  const rerun = await request(base + '/quality-gate/run', { subject: 'editor-east', body: { revision } });
  assert.equal(rerun.status, 200, JSON.stringify(rerun.data));
  assert.equal((await settled('editor-east')).status, 'passed');
  assert.equal(asked.length, 2);
  const approved = await request(base + '/reviews', { subject: 'reviewer-east', body: { operationId: 'approve-2', revision, decision: 'approve' } });
  assert.equal(approved.status, 200, JSON.stringify(approved.data));
  assert.equal(approved.data.approved.quality.status, 'passed');
  assert.ok(traces.some(trace => trace.event === 'sage.semantic.quality' && trace.part === 'approval' && trace.outcome === 'passed'));
  assert.doesNotMatch(JSON.stringify(traces), /Bearer/);
});
