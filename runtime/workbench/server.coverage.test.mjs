// The competency question coverage route through createApp: who may read it, and that it reads one stored revision
// without SQL.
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
  const empty = JSON.stringify({ sequence: 0, version: 0, draft: null, review: null, approved: null, scans: [], history: [], operations: {} });
  const files = new Map([['state', empty]]);
  let etag = 0;
  return {
    load: async ({ domainId }) => ({ state: JSON.parse(domainId === 'replenishment' ? files.get('state') : empty), etag: String(etag) }),
    save: async (scope, tag, state) => tag === String(etag) && Boolean(files.set('state', JSON.stringify(state)) && ++etag),
    putArtifact: async (scope, kind, id, value) => { files.set(kind + ':' + id, value); },
    getArtifact: async (scope, kind, id) => files.get(kind + ':' + id) ?? null
  };
}

test('readers of the model get the coverage of a revision; others are refused, and no SQL runs', async t => {
  const executor = { validate: async () => assert.fail('coverage ran SQL'), execute: async () => assert.fail('coverage ran SQL') };
  const server = createApp({ env, audit: () => {}, semanticDependencies: { store: memoryStore(), retrieval, executor } });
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
  model.evaluations = [
    { id: 'shortage', question: '华东工厂下周缺多少件？', required: false, status: 'active' },
    { id: 'satisfaction', question: '各供应商的客户满意度是多少？', required: false, status: 'pending' },
    { id: 'regression', question: '华东缺多少件？', expected: { kind: 'value', value: 120 }, required: true, status: 'active' }
  ];
  const saved = await request(base + '/draft', { subject: 'editor-east', method: 'PUT', body: { operationId: 'edit', expectedVersion: 0, model } });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  const { revision } = saved.data.draft;
  const path = base + '/revisions/' + revision + '/coverage';

  for (const subject of ['editor-east', 'reviewer-east', 'quality-owner-east']) {
    const read = await request(path, { subject });
    assert.equal(read.status, 200, JSON.stringify(read.data));
    assert.equal(read.data.revision, revision);
    assert.deepEqual(read.data.counts, { questions: 2, covered: 1, partial: 1, uncovered: 0 });
    assert.equal(read.data.rate, 0.5);
    assert.deepEqual(read.data.questions.map(item => [item.evaluationId, item.status]), [['shortage', 'covered'], ['satisfaction', 'partial']]);
  }
  for (const subject of ['planner-east', 'bi-east', 'planner-south']) {
    const refused = await request(path, { subject });
    assert.equal(refused.status, 403, subject);
    assert.equal(refused.data.error.code, 'FORBIDDEN');
  }
  const missing = await request(base + '/revisions/' + 'b'.repeat(64) + '/coverage', { subject: 'editor-east' });
  assert.equal(missing.status, 404, JSON.stringify(missing.data));
  assert.equal((await request(base + '/revisions/not-a-revision/coverage', { subject: 'editor-east' })).status, 404);
  assert.equal((await request(path, { subject: 'editor-east', body: {} })).status, 404);
});
