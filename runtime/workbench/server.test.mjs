import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { before, test } from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { fakeDynamo } from './fake-dynamo.test.mjs';
import { fakeS3 } from './test-support/fake-s3.mjs';
import { createApp } from './server.mjs';
import { SageError } from './errors.mjs';
import { runSemanticAgent } from '../agent/semantic-agent.mjs';
import * as retrieval from './context/retrieval.mjs';
import { allowedDomains, homeModule, parseRoute } from './ui/routes.mjs';

const issuer = 'https://unit-fixture.sage.invalid';
const audience = 'sage-domains-unit';
const east = '华东组件 A 补货缺口是多少？';
const south = '华南质量检验情况如何？';
let env;
let signingKey;
let unrelatedKey;

before(async () => {
  const [accepted, unrelated] = await Promise.all([generateKeyPair('RS256'), generateKeyPair('RS256')]);
  signingKey = accepted.privateKey;
  unrelatedKey = unrelated.privateKey;
  env = {
    SAGE_OIDC_ISSUER: issuer, SAGE_OIDC_AUDIENCE: audience,
    SAGE_OIDC_JWKS_JSON: JSON.stringify({ keys: [{ ...await exportJWK(accepted.publicKey), kid: 'unit-fixture', alg: 'RS256' }] }),
    SAGE_OIDC_BINDINGS_JSON: readFileSync(new URL('../../fixtures/identity/synthetic-bindings.json', import.meta.url), 'utf8')
  };
});

function token(subject, claims = {}, key = signingKey, header = {}) {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ iss: issuer, aud: audience, sub: subject, nbf: now - 5, exp: now + 120, ...claims })
    .setProtectedHeader({ alg: 'RS256', kid: 'unit-fixture', ...header })
    .sign(key);
}

async function service(t, options = {}) {
  const traces = [];
  const server = createApp({ env, audit: trace => traces.push(trace), ...options });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  const origin = 'http://127.0.0.1:' + server.address().port;
  return {
    origin,
    traces,
    async request(path, { subject, bearer, body, headers = {}, method = body === undefined ? 'GET' : 'POST' } = {}) {
      const authenticated = bearer ?? (subject && await token(subject));
      if (authenticated) headers = { ...headers, authorization: 'Bearer ' + authenticated };
      const response = await fetch(origin + path, {
        method,
        headers: body === undefined ? headers : { 'content-type': 'application/json', ...headers },
        body: body === undefined ? undefined : JSON.stringify(body)
      });
      const data = await response.json();
      assert.equal(data.requestId, response.headers.get('x-request-id'));
      assert.match(data.requestId, /^[a-f0-9-]{36}$/);
      return { status: response.status, data };
    }
  };
}

// Playground questions go to the AgentCore Context agent. Without an approved semantic model no question reaches it.
const askService = (t, options = {}) => service(t, { ...options, env: { ...env, SAGE_T9_MODE: 'active', ...options.env },
  t9Dependencies: { agent: async () => { throw new Error('No Context has an approved model in this test.'); } } });

test('browser entry points serve the same anonymous shell and keep API routes authenticated', async t => {
  const { origin, request } = await service(t);
  const paths = ['/', '/playground', '/settings', '/contexts', '/contexts/replenishment',
    ...['sources', 'documents', 'model', 'ontology', 'releases', 'access', 'ask', 'settings'].map(tab => '/contexts/replenishment/' + tab)];
  const pages = await Promise.all(paths.map(path => fetch(origin + path)));
  for (const response of pages) {
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /^text\/html/);
    assert.match(response.headers.get('content-security-policy'), /connect-src 'self'/);
    const body = await response.text();
    assert.match(body, /src="\/sage-ui\/app.mjs"/);
    assert.doesNotMatch(body, /planner-east|replenishment-draft|replenishment-summary/);
  }
  for (const asset of ['app.mjs', 'views.mjs', 'routes.mjs', 'style.css']) {
    const response = await fetch(origin + '/sage-ui/' + asset, { method: 'HEAD' });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /^text\/(javascript|css)/);
    assert.equal(await response.text(), '');
  }
  error(await request('/v1/me'), 401, 'UNAUTHENTICATED');
  // The pages of the removed replenishment pipeline are not found.
  for (const path of ['/advanced/sources', '/advanced/releases/replenishment-draft/preview']) {
    assert.equal((await fetch(origin + path)).status, 404);
  }
  error(await request('/v1/contexts/replenishment/semantic'), 401, 'UNAUTHENTICATED');
  error(await request('/sage-ui/static.mjs', { subject: 'editor-east' }), 404, 'NOT_FOUND');
  error(await request('/v1/sources/stock', { subject: 'editor-east' }), 404, 'NOT_FOUND');
});

test('production rejects questions that name a disabled plant or domain before calling AgentCore', async t => {
  const jwksUrl = issuer + '/.well-known/jwks.json';
  const fetcher = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (url, init) => String(url) === jwksUrl
    ? Promise.resolve(new Response(env.SAGE_OIDC_JWKS_JSON, { headers: { 'content-type': 'application/json' } }))
    : fetcher(url, init));
  let invocations = 0;
  const { request } = await service(t, {
    env: { ...env, SAGE_PRODUCTION: 'true', SAGE_T9_MODE: 'active', SAGE_OIDC_JWKS_JSON: undefined,
      SAGE_OIDC_JWKS_URL: jwksUrl, SAGE_OIDC_BINDINGS_JSON: JSON.stringify({
        'planner-east': [{ role: 'planner', domainId: 'replenishment', plants: ['EAST'] }]
      }) },
    t9Dependencies: { agent: async () => { invocations++; } }
  });

  const identity = await request('/v1/me', { subject: 'planner-east' });
  assert.deepEqual(identity.data.contexts.map(({ id, plants }) => ({ id, plants })),
    [{ id: 'replenishment', plants: ['EAST'] }]);
  for (const question of [
    '华南工厂未来七天有多少种组件缺料，共缺多少件？',
    'What is the shortage at the south plant?',
    '华东工厂的缺料和质量检验结果如何？'
  ]) {
    error(await request('/v1/ask', { subject: 'planner-east', body: { question } }), 403, 'FORBIDDEN');
  }
  error(await request('/v1/ask', { subject: 'planner-east', body: { question: east } }), 409, 'NO_ACTIVE_RELEASE');
  assert.equal(invocations, 0);
});

test('navigation derives the home and Context-specific routes from each grant', async t => {
  const { request } = await service(t);
  for (const [subject, semantic] of [['planner-east', false], ['editor-east', true], ['reviewer-east', true], ['publisher-east', false]]) {
    const { data } = await request('/v1/me', { subject });
    assert.equal(homeModule(data.contexts), 'contexts');
    assert.equal(Boolean(allowedDomains(data.contexts, 'semantic').length), semantic);
  }
  const domains = [
    { id: 'replenishment', grants: [{ role: 'planner', plants: ['EAST'] }] },
    { id: 'quality', grants: [{ role: 'reviewer', plants: ['SOUTH'] }] }
  ];
  assert.equal(homeModule([]), undefined);
  assert.deepEqual(allowedDomains(domains, 'semantic').map(({ id }) => id), ['quality']);
  assert.deepEqual(allowedDomains(domains, 'playground').map(({ id }) => id), ['replenishment']);
  assert.equal(parseRoute('/advanced/releases/replenishment-draft/preview'), null);
});

function error(response, status, code) {
  assert.equal(response.status, status);
  assert.equal(response.data.error.code, code);
  assert.deepEqual(Object.keys(response.data).sort(), ['error', 'requestId']);
}

test('two valid identities see their own domains, and a question is scoped before the model is checked', async t => {
  const { request, traces } = await askService(t);
  assert.equal((await request('/health')).status, 200);
  const account = await request('/v1/me', { subject: 'planner-east' });
  assert.deepEqual(account.data.roles, ['planner']);
  assert.deepEqual(account.data.contexts[0].plants, ['EAST']);
  const listed = await request('/v1/contexts', { subject: 'planner-south' });
  assert.deepEqual(listed.data.contexts.map(({ id }) => id), ['quality']);
  // Neither Context has an approved semantic model.
  const fromEast = await request('/v1/ask', { subject: 'planner-east', body: { question: east } });
  error(fromEast, 409, 'NO_ACTIVE_RELEASE');
  const trace = traces.find(trace => trace.requestId === fromEast.data.requestId);
  assert.deepEqual([trace.contextId, trace.plant, trace.policyDecision], ['replenishment', 'EAST', 'allowed']);
  assert.doesNotMatch(JSON.stringify(traces), /华东组件|Bearer /);
  const fromSouth = await request('/v1/ask', { subject: 'planner-south', body: { question: south } });
  error(fromSouth, 409, 'NO_ACTIVE_RELEASE');
  const southTrace = traces.find(trace => trace.requestId === fromSouth.data.requestId);
  assert.deepEqual([southTrace.contextId, southTrace.plant], ['quality', 'SOUTH']);
});

test('identity rejects unauthenticated, wrong signatures, expiry, premature and wrong issuer/audience', async t => {
  const { request } = await service(t);
  const now = Math.floor(Date.now() / 1000);
  for (const bearer of [
    undefined,
    await token('planner-east', {}, unrelatedKey),
    await token('planner-east', { exp: now - 1 }),
    await token('planner-east', { nbf: now + 300 }),
    await token('planner-east', { iss: 'https://untrusted.invalid' }),
    await token('planner-east', { aud: 'other-api' }),
    await token('planner-east', { exp: undefined }),
    await token('planner-east', {}, signingKey, { kid: 'unknown' })
  ]) {
    error(await request('/v1/me', { bearer }), 401, 'UNAUTHENTICATED');
  }
});

test('the API names business domains contexts and has no aliases for the old names', async t => {
  const { request, traces } = await askService(t);
  for (const path of ['/v1/domains', '/v1/domains/replenishment/manifest', '/v1/domains/replenishment/semantic', '/v1/admin/domains']) {
    error(await request(path, { subject: 'admin' }), 404, 'NOT_FOUND');
  }
  const listed = await request('/v1/contexts', { subject: 'planner-east' });
  assert.equal(listed.data.contexts[0].id, 'replenishment');
  const responses = [listed, await request('/v1/me', { subject: 'admin' }), await request('/v1/admin/catalog', { subject: 'admin' })];
  const asked = await request('/v1/ask', { subject: 'admin', body: { question: '补货和质量情况' } });
  assert.deepEqual(Object.keys(asked.data.options[0]), ['optionId', 'contextId', 'contextName', 'plant', 'plantName']);
  responses.push(asked);
  for (const { data } of responses) assert.doesNotMatch(JSON.stringify(data), /"domain(s|Id|Name)?":/);
  assert.equal(traces.findLast(({ action }) => action === 'contexts.list').status, 200);
  assert.doesNotMatch(JSON.stringify(traces), /"domain(s|Id|Name)?":/);
});

test('cross-domain and cross-factory scopes, spoofed headers and token claims cannot extend grants', async t => {
  const { request, traces } = await askService(t);
  const headers = { 'x-role': 'admin', 'x-roles': 'admin', 'x-domain': 'quality',
    'x-factory': 'SOUTH', 'x-plant': 'SOUTH', 'x-user': 'admin', 'x-request-id': 'fake' };
  error(await request('/v1/ask', { headers, body: { question: south } }), 401, 'UNAUTHENTICATED');
  const bearer = await token('planner-east', { roles: ['admin'], groups: ['admins'], plant: 'SOUTH', domainId: 'quality' });
  const denied = await request('/v1/ask', { bearer, headers, body: { question: south } });
  error(denied, 403, 'FORBIDDEN');
  const trace = traces.find(item => item.requestId === denied.data.requestId);
  assert.equal(trace.policyDecision, 'denied');
  assert.ok(!Object.hasOwn(trace, 'contextId'));
  error(await request('/v1/ask', { subject: 'planner-east', body: { question: '华南补货缺口是多少？' } }), 403, 'FORBIDDEN');
  error(await request('/v1/ask', { subject: 'planner-south', body: { question: '华南补货缺口是多少？' } }), 403, 'FORBIDDEN');
  error(await request('/v1/ask', { subject: 'planner-south', body: { question: '华东质量检验如何？' } }), 403, 'FORBIDDEN');
  error(await request('/v1/ask', { subject: 'planner-east', body: { question: '华东和华南各缺多少库存？' } }), 403, 'FORBIDDEN');
  error(await request('/v1/ask', { subject: 'unknown-user', body: { question: east } }), 403, 'FORBIDDEN');
  error(await request('/v1/ask', { bearer, headers, body: { question: east, contextId: 'quality' } }), 403, 'FORBIDDEN');
  // The planner's own scope is allowed; the Context has no approved model to answer from.
  const scoped = async body => {
    const response = await request('/v1/ask', { bearer, headers, body });
    error(response, 409, 'NO_ACTIVE_RELEASE');
    return traces.find(item => item.requestId === response.data.requestId).plant;
  };
  assert.equal(await scoped({ question: '缺口是多少？', contextId: 'replenishment' }), 'EAST');
  assert.equal(await scoped({ question: east }), 'EAST');
});

test('scope categories distinguish ambiguity, unmatched questions, no approved model and invalid input', async t => {
  const { request } = await askService(t);
  const admin = question => request('/v1/ask', { subject: 'admin', body: { question } });
  const eastAsk = question => request('/v1/ask', { subject: 'planner-east', body: { question } });
  assert.equal((await admin('华南补货和质量检验')).data.options.length, 2);
  const unmatched = await eastAsk('今天星期几？');
  assert.equal(unmatched.data.status, 'clarification_required');
  assert.doesNotMatch(JSON.stringify(unmatched.data), /质量|SOUTH/);
  error(await admin('华南补货缺口'), 409, 'NO_ACTIVE_RELEASE');
  error(await eastAsk(''), 400, 'BAD_REQUEST');
});

test('semantic model routes enforce roles, bodies and independent review', async t => {
  const states = new Map();
  const artifacts = new Map();
  let etag = 0;
  const store = {
    async load(scope) {
      const key = scope.domainId;
      if (!states.has(key)) states.set(key, { value: JSON.stringify({ sequence: 0, version: 0, draft: null, review: null,
        approved: null, scans: [], history: [], operations: {} }), etag: String(++etag) });
      return { state: JSON.parse(states.get(key).value), etag: states.get(key).etag };
    },
    async save(scope, tag, state) {
      if (states.get(scope.domainId).etag !== tag) return false;
      states.set(scope.domainId, { value: JSON.stringify(state), etag: String(++etag) });
      return true;
    },
    async putArtifact(scope, kind, id, value) { artifacts.set(id, value); return value; },
    async getArtifact(scope, kind, id) { return artifacts.get(id) ?? null; }
  };
  const model = JSON.parse(readFileSync(new URL('../../fixtures/demo/replenishment/semantic-model.json', import.meta.url), 'utf8'));
  const { request, traces } = await service(t, {
    env: { ...env, SAGE_SEMANTIC_DOMAINS_JSON: JSON.stringify({ replenishment: { databases: ['sage_demo'] } }) },
    semanticDependencies: { store }
  });
  const base = '/v1/contexts/replenishment/semantic';

  assert.equal((await request(base, { subject: 'planner-east' })).status, 403);
  const empty = await request(base, { subject: 'editor-east' });
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.data.databases, ['sage_demo']);
  assert.equal(empty.data.draft, null);

  const scan = await request(base + '/scans', { subject: 'editor-east', body: { operationId: 'scan-1' } });
  assert.equal(scan.status, 501);
  assert.equal((await request(base + '/draft', { subject: 'reviewer-east', method: 'PUT',
    body: { operationId: 'e', expectedVersion: 0, model } })).status, 403);
  assert.equal((await request(base + '/draft', { subject: 'editor-east', method: 'PUT',
    body: { operationId: 'e', expectedVersion: 0, model, plant: 'EAST' } })).status, 403);

  const broken = structuredClone(model);
  broken.metrics[0].source = 'missing';
  const invalid = await request(base + '/draft', { subject: 'editor-east', method: 'PUT',
    body: { operationId: 'bad', expectedVersion: 0, model: broken } });
  assert.equal(invalid.status, 422);
  assert.ok(invalid.data.error.details.some(detail => /unknown source missing/.test(detail)));

  const draft = await request(base + '/draft', { subject: 'editor-east', method: 'PUT',
    body: { operationId: 'edit', expectedVersion: 0, model } });
  assert.equal(draft.status, 200);
  const { revision } = draft.data.draft;
  assert.equal((await request(base + '/revisions/' + revision, { subject: 'reviewer-east' })).data.model.domain.id,
    'replenishment');
  assert.equal((await request(base + '/draft/submit', { subject: 'editor-east',
    body: { operationId: 'submit', expectedVersion: 1 } })).status, 200);
  assert.equal((await request(base + '/reviews', { subject: 'editor-east',
    body: { operationId: 'self', revision, decision: 'approve' } })).status, 403);
  const approved = await request(base + '/reviews', { subject: 'reviewer-east',
    body: { operationId: 'review', revision, decision: 'approve', reason: '口径已核对' } });
  assert.equal(approved.status, 200);
  assert.equal(approved.data.approved.revision, revision);
  assert.equal(approved.data.approved.graphIri, null);
  assert.ok(traces.some(trace => trace.action === 'semantic.review' && trace.semantic?.revision === revision));

  // Revisions, their comparison and a rollback through the normal review.
  const as = subject => (path, body, method) => request(base + path, { subject, body, method });
  const [editor, reviewer, planner] = ['editor-east', 'reviewer-east', 'planner-east'].map(as);
  const next = structuredClone(model);
  next.metrics[0].label = '新名称';
  const changed = (await editor('/draft', { operationId: 'edit-2', expectedVersion: 1, model: next }, 'PUT')).data.draft.revision;
  const list = await reviewer('/revisions');
  assert.equal(list.data.contextId, 'replenishment');
  assert.deepEqual(list.data.revisions.map(item => [item.revision, item.current]), [[changed, ['draft']], [revision, ['approved']]]);
  const [, effective] = list.data.revisions;
  assert.deepEqual([effective.source, effective.author.subject, effective.submittedBy.subject, effective.reviewedBy.subject, effective.decision,
    effective.reason, effective.verification.status], ['edit', 'editor-east', 'editor-east', 'reviewer-east', 'approve', '口径已核对', 'skipped']);
  const diff = await reviewer(`/diff?from=${revision}&to=${changed}`);
  assert.equal(diff.status, 200);
  assert.deepEqual(diff.data.changes, [{ kind: 'metrics', added: [], removed: [], changed: [{ id: model.metrics[0].id, label: '新名称',
    fields: [{ field: 'label', before: model.metrics[0].label, after: '新名称' }] }] }]);
  assert.equal((await reviewer('/diff?to=' + changed)).data.from, null);
  assert.ok(traces.some(trace => trace.action === 'semantic.diff' && trace.semantic?.revision === changed));

  error(await planner('/revisions'), 403, 'FORBIDDEN');
  error(await planner(`/diff?from=${revision}&to=${changed}`), 403, 'FORBIDDEN');
  error(await request(`${base}/diff?to=${changed}`), 401, 'UNAUTHENTICATED');
  error(await reviewer('/diff?to=' + 'f'.repeat(64)), 404, 'NOT_FOUND');
  for (const query of ['', '?', `?from=${revision}`, '?to=', '?to=abc', `?to=${changed.toUpperCase()}`, `?to=${changed}&to=${revision}`,
    `?from=&to=${changed}`, `?to=${changed}&plant=EAST`, `?to=${changed}%0A`]) error(await reviewer('/diff' + query), 400, 'BAD_REQUEST');
  // Every other route still refuses a query string.
  for (const path of ['', '/revisions', '/revisions/' + revision]) error(await reviewer(`${path}?to=${changed}`), 400, 'BAD_REQUEST');
  error(await editor(`/diff?to=${changed}`, { operationId: 'x' }), 400, 'BAD_REQUEST');

  error(await reviewer('/draft/adopt', { operationId: 'back', expectedVersion: 2, revision }), 403, 'FORBIDDEN');
  assert.equal((await editor('/draft/submit', { operationId: 'submit-2', expectedVersion: 2 })).status, 200);
  assert.equal((await reviewer('/reviews', { operationId: 'review-2', revision: changed, decision: 'approve' })).status, 200);
  assert.equal((await editor('/draft/adopt', { operationId: 'back', expectedVersion: 2, revision })).data.draft.via, 'adopt');
  assert.equal((await reviewer('')).data.approved.revision, changed);
  assert.equal((await editor('/draft/submit', { operationId: 'submit-3', expectedVersion: 3 })).status, 200);
  assert.equal((await reviewer('/reviews', { operationId: 'review-3', revision, decision: 'approve' })).data.approved.revision, revision);
});

test('ontology import and export follow the roles, the size limit and the draft version', async t => {
  let state = { sequence: 0, version: 0, draft: null, review: null, approved: null, scans: [], history: [], operations: {} };
  const artifacts = new Map();
  const store = { load: async () => ({ state: structuredClone(state), etag: String(state.sequence) }),
    save: async (scope, etag, next) => { state = structuredClone(next); return true; },
    putArtifact: async (scope, kind, id, value) => { artifacts.set(kind + id, value); return value; },
    getArtifact: async (scope, kind, id) => artifacts.get(kind + id) ?? null };
  const model = JSON.parse(readFileSync(new URL('../../fixtures/demo/replenishment/semantic-model.json', import.meta.url), 'utf8'));
  const settings = { ...env, SAGE_SEMANTIC_DOMAINS_JSON: JSON.stringify({ replenishment: { databases: ['sage_demo'] } }),
    SAGE_SEMANTIC_BASE_IRI: 'https://data.example.com/ontology/' };
  const { request, traces, origin } = await service(t, { env: settings, semanticDependencies: { store } });
  const path = '/v1/contexts/replenishment/semantic';
  await request(path + '/draft', { subject: 'editor-east', method: 'PUT', body: { operationId: 'draft', expectedVersion: 0, model } });
  const text = '@prefix owl: <http://www.w3.org/2002/07/owl#> . @prefix sage: <urn:sage:vocab#> . @prefix : <https://example.org/#> .\n'
    + ':Stock a owl:Class ; sage:mappedTo "inventory-snapshot" . :Other a owl:Class .';
  const body = { operationId: 'import', expectedVersion: 1, format: 'turtle', text };
  const importing = (subject, input = body) => request(path + '/ontology/import', { subject, body: input });
  error(await importing(undefined), 401, 'UNAUTHENTICATED');
  for (const subject of ['planner-east', 'reviewer-east']) error(await importing(subject), 403, 'FORBIDDEN');
  error(await importing('editor-east', { ...body, roles: ['admin'] }), 403, 'FORBIDDEN');
  error(await importing('editor-east', { ...body, extra: 1 }), 400, 'BAD_REQUEST');
  // Only the headers are sent, because the server answers before it reads a body that is too large.
  const oversized = httpRequest(origin + path + '/ontology/import', { method: 'POST', headers: { 'content-type': 'application/json',
    'content-length': 1024 * 1024 + 1, authorization: 'Bearer ' + await token('editor-east') } });
  oversized.on('error', () => {});
  oversized.flushHeaders();
  const [refused] = await once(oversized, 'response');
  assert.equal(refused.statusCode, 413);
  oversized.destroy();
  // A file far above the default body limit is read.
  error(await importing('editor-east', { ...body, text: text + '#'.repeat(900 * 1024), expectedVersion: 0 }), 409, 'REVISION_CONFLICT');
  const xml = await importing('editor-east', { ...body, format: 'rdfxml' });
  assert.deepEqual([xml.status, xml.data.error.code, xml.data.error.details.length], [422, 'ONTOLOGY_FORMAT_UNSUPPORTED', 1]);
  assert.equal(state.version, 1);

  const imported = await importing('editor-east');
  assert.equal(imported.status, 200);
  assert.deepEqual([imported.data.contextId, imported.data.version, imported.data.draft.via], ['replenishment', 2, 'import']);
  assert.deepEqual(imported.data.counts, { concepts: 1, properties: 0, relationships: 0, pending: 1, skipped: 0 });
  assert.deepEqual(imported.data.pending.map(({ id, reason }) => [id, reason]), [['Other', 'mapping_missing']]);
  const { revision } = imported.data.draft;
  assert.ok(traces.some(trace => trace.action === 'semantic.ontology.import' && trace.semantic?.import?.concepts === 1));
  assert.doesNotMatch(JSON.stringify(traces), /example\.org/);

  const file = `${path}/revisions/${revision}/ontology.ttl`;
  error(await request(file, { subject: 'planner-east' }), 403, 'FORBIDDEN');
  error(await request(file), 401, 'UNAUTHENTICATED');
  error(await request(file.replace('ontology.ttl', 'ontologyxttl'), { subject: 'reviewer-east' }), 404, 'NOT_FOUND');
  error(await request(file.replace(revision, 'f'.repeat(64)), { subject: 'reviewer-east' }), 404, 'NOT_FOUND');
  const download = await fetch(origin + file, { headers: { authorization: 'Bearer ' + await token('reviewer-east') } });
  assert.equal(download.status, 200);
  assert.equal(download.headers.get('content-type'), 'text/turtle; charset=utf-8');
  assert.equal(download.headers.get('content-disposition'), `attachment; filename="replenishment-${revision.slice(0, 12)}.ttl"`);
  assert.equal(download.headers.get('x-content-type-options'), 'nosniff');
  assert.match(await download.text(), /<https:\/\/example\.org\/#Stock> a owl:Class/);
  assert.ok(traces.some(trace => trace.action === 'semantic.ontology.export' && trace.semantic?.revision === revision));
});

test('ontology edits, undo, redo and history follow the roles and return operation details', async t => {
  let state = { sequence: 0, version: 0, draft: null, review: null, approved: null, scans: [], history: [], operations: {} };
  const artifacts = new Map();
  const store = { load: async () => ({ state: structuredClone(state), etag: String(state.sequence) }),
    save: async (scope, etag, next) => { state = structuredClone(next); return true; },
    putArtifact: async (scope, kind, id, value) => { artifacts.set(kind + id, value); return value; },
    getArtifact: async (scope, kind, id) => artifacts.get(kind + id) ?? null };
  const model = JSON.parse(readFileSync(new URL('../../fixtures/demo/replenishment/semantic-model.json', import.meta.url), 'utf8'));
  const settings = { ...env, SAGE_SEMANTIC_DOMAINS_JSON: JSON.stringify({ replenishment: { databases: ['sage_demo'] } }) };
  const { request, traces } = await service(t, { env: settings, semanticDependencies: { store } });
  const path = '/v1/contexts/replenishment/semantic';
  await request(path + '/draft', { subject: 'editor-east', method: 'PUT', body: { operationId: 'draft', expectedVersion: 0, model } });
  const ops = [{ op: 'addSynonym', target: { concept: 'BomEntry' }, synonym: '用料' }];
  const body = { operationId: 'ops', expectedVersion: 1, ops };
  const editing = (subject, input = body) => request(path + '/ontology/ops', { subject, body: input });
  error(await editing(undefined), 401, 'UNAUTHENTICATED');
  for (const subject of ['planner-east', 'reviewer-east']) error(await editing(subject), 403, 'FORBIDDEN');
  error(await editing('editor-east', { ...body, extra: 1 }), 400, 'BAD_REQUEST');
  const bad = await editing('editor-east', { ...body, ops: [{ op: 'deleteConcept', id: 'Nobody' }] });
  assert.deepEqual([bad.status, bad.data.error.code, bad.data.error.details], [422, 'ONTOLOGY_OPS_INVALID',
    ['/ops/0 deleteConcept: concept Nobody does not exist']]);

  const edited = await editing('editor-east');
  assert.deepEqual([edited.status, edited.data.contextId, edited.data.version, edited.data.draft.via, edited.data.change.summary],
    [200, 'replenishment', 2, 'ops', ['为 BomEntry 添加同义词「用料」']]);
  assert.ok(traces.some(trace => trace.action === 'semantic.ontology.ops' && trace.semantic?.revision === edited.data.draft.revision));
  const history = await request(path + '/ontology/history', { subject: 'reviewer-east' });
  assert.deepEqual([history.status, history.data.undo.map(item => item.change)], [200, [edited.data.change.id]]);
  const change = await request(path + '/ontology/history/' + edited.data.change.id, { subject: 'reviewer-east' });
  assert.deepEqual(change.data.change.ops, ops);
  error(await request(path + '/ontology/history', { subject: 'planner-east' }), 403, 'FORBIDDEN');
  error(await request(path + '/ontology/history/xyz', { subject: 'reviewer-east' }), 404, 'NOT_FOUND');

  error(await request(path + '/ontology/undo', { subject: 'reviewer-east', body: { operationId: 'u', expectedVersion: 2 } }), 403, 'FORBIDDEN');
  const undone = await request(path + '/ontology/undo', { subject: 'editor-east', body: { operationId: 'u', expectedVersion: 2 } });
  assert.deepEqual([undone.status, undone.data.draft.via, undone.data.history], [200, 'undo', { undo: 0, redo: 1 }]);
  error(await request(path + '/ontology/undo', { subject: 'editor-east', body: { operationId: 'u2', expectedVersion: 3 } }), 409, 'ONTOLOGY_HISTORY_EMPTY');
  const redone = await request(path + '/ontology/redo', { subject: 'editor-east', body: { operationId: 'r', expectedVersion: 3 } });
  assert.deepEqual([redone.status, redone.data.draft.revision], [200, edited.data.draft.revision]);
});

test('AI ontology suggestions follow the roles, report model failures and apply picked items', async t => {
  let state = { sequence: 0, version: 0, draft: null, review: null, approved: null, scans: [], history: [], operations: {} };
  const artifacts = new Map();
  const store = { load: async () => ({ state: structuredClone(state), etag: String(state.sequence) }),
    save: async (scope, etag, next) => { state = structuredClone(next); return true; },
    putArtifact: async (scope, kind, id, value) => { artifacts.set(kind + id, value); return value; },
    getArtifact: async (scope, kind, id) => artifacts.get(kind + id) ?? null };
  const answers = [];
  const chat = { model: 'fake-model', completeJson: async () => {
    const next = answers.shift();
    if (next instanceof Error) throw next;
    return { value: next, usage: {}, model: 'fake-model' };
  } };
  const model = JSON.parse(readFileSync(new URL('../../fixtures/demo/replenishment/semantic-model.json', import.meta.url), 'utf8'));
  const settings = { ...env, SAGE_SEMANTIC_DOMAINS_JSON: JSON.stringify({ replenishment: { databases: ['sage_demo'] } }) };
  const { request, traces } = await service(t, { env: settings, semanticDependencies: { store, chat } });
  const path = '/v1/contexts/replenishment/semantic/ontology/suggestions';
  await request('/v1/contexts/replenishment/semantic/draft', { subject: 'editor-east', method: 'PUT',
    body: { operationId: 'draft', expectedVersion: 0, model } });
  const body = { operationId: 's1', expectedVersion: 1, intent: '为物料清单补充同义词' };
  const suggest = (subject, input = body) => request(path, { subject, body: input });
  error(await suggest(undefined), 401, 'UNAUTHENTICATED');
  for (const subject of ['planner-east', 'reviewer-east']) error(await suggest(subject), 403, 'FORBIDDEN');
  error(await suggest('editor-east', { ...body, extra: 1 }), 400, 'BAD_REQUEST');
  answers.push(new SageError('MODEL_TIMEOUT'), new SageError('MODEL_UNAVAILABLE'));
  error(await suggest('editor-east'), 504, 'MODEL_TIMEOUT');
  error(await suggest('editor-east'), 503, 'MODEL_UNAVAILABLE');

  answers.push({ rationale: '补充同义词', changes: [{ op: { op: 'addSynonym', target: { concept: 'BomEntry' }, synonym: '用料' }, reason: '常用叫法' },
    { op: { op: 'deleteConcept', id: 'Nobody' } }] });
  const created = await suggest('editor-east');
  assert.deepEqual([created.status, created.data.contextId, created.data.suggestion.status, created.data.suggestion.items.map(item => item.valid)],
    [200, 'replenishment', 'pending', [true, false]]);
  const { id } = created.data.suggestion;
  assert.ok(traces.some(trace => trace.action === 'semantic.ontology.suggest' && trace.status === 200));
  const listed = await request(path, { subject: 'reviewer-east' });
  assert.deepEqual([listed.status, listed.data.suggestions.map(item => item.id)], [200, [id]]);
  assert.equal((await request(path + '/' + id, { subject: 'reviewer-east' })).data.suggestion.items.length, 2);
  error(await request(path, { subject: 'planner-east' }), 403, 'FORBIDDEN');
  error(await request(path + '/nope', { subject: 'reviewer-east' }), 404, 'NOT_FOUND');

  const apply = (subject, items) => request(path + '/' + id + '/apply', { subject, body: { operationId: 'a', expectedVersion: 1, items } });
  error(await apply('reviewer-east', [0]), 403, 'FORBIDDEN');
  const refused = await apply('editor-east', [0, 1]);
  assert.deepEqual([refused.status, refused.data.error.code], [422, 'ONTOLOGY_OPS_INVALID']);
  assert.match(refused.data.error.details[0], /^\/items\/1 did not pass the checks: deleteConcept: concept Nobody does not exist/);
  const applied = await apply('editor-east', [0]);
  assert.deepEqual([applied.status, applied.data.version, applied.data.suggestion.status, applied.data.change.summary],
    [200, 2, 'applied', ['为 BomEntry 添加同义词「用料」']]);
  error(await request(path + '/' + id + '/discard', { subject: 'editor-east', body: { operationId: 'd' } }), 409, 'SUGGESTION_CLOSED');

  answers.push({ rationale: '', changes: [{ op: { op: 'addSynonym', target: { concept: 'SupplierQuote' }, synonym: '报价单' } }] });
  const second = (await suggest('editor-east', { ...body, operationId: 's2', expectedVersion: 2 })).data.suggestion;
  await request('/v1/contexts/replenishment/semantic/ontology/undo', { subject: 'editor-east', body: { operationId: 'u', expectedVersion: 2 } });
  error(await request(path + '/' + second.id + '/apply', { subject: 'editor-east', body: { operationId: 'a2', expectedVersion: 3, items: [0] } }),
    409, 'SUGGESTION_STALE');
  const checked = await request(path + '/' + second.id + '/check', { subject: 'editor-east', body: { operationId: 'c', expectedVersion: 3 } });
  assert.deepEqual([checked.status, checked.data.suggestion.stale], [200, false]);
  const discarded = await request(path + '/' + second.id + '/discard', { subject: 'editor-east', body: { operationId: 'd' } });
  assert.deepEqual([discarded.status, discarded.data.suggestion.status], [200, 'discarded']);
});

test('approved semantic models answer through AgentCore and MCP, and a Context without one has no answer', async t => {
  const model = JSON.parse(readFileSync(new URL('../../fixtures/demo/replenishment/semantic-model.json', import.meta.url), 'utf8'));
  const revision = 'c'.repeat(64);
  let approved = { revision, approvedBy: { issuer, subject: 'reviewer-east' }, approvedAt: '2026-12-28T01:00:00.000Z', graphIri: null };
  const store = {
    load: async ({ domainId }) => ({ etag: '1', state: { sequence: 0, version: 0, draft: null, review: null, scans: [], history: [],
      operations: {}, approved: domainId === 'replenishment' ? approved : null } }),
    getArtifact: async () => JSON.stringify(model)
  };
  const queryExecutionId = '20000000-0000-4000-8000-000000000001';
  const secret = 'row-value-' + '9'.repeat(8);
  const statement = 'SELECT plant_id, SUM(available_units) AS units FROM "sage_demo"."inventory_snapshot" WHERE plant_id = \'EAST\' GROUP BY plant_id';
  const executions = [];
  const executor = { async execute(sql, { grants }) {
    executions.push({ sql, grants });
    if (sql === 'SELECT broken') throw Object.assign(new SageError('SQL_INVALID'), { detail: 'line 1: column missing' });
    return { columns: [{ name: 'plant_id', type: 'varchar' }, { name: 'note', type: 'varchar' }], rows: [{ plant_id: 'EAST', note: secret }],
      truncated: false, queryExecutionId, bytesScanned: 10, executionMs: 5,
      check: { tables: ['sage_demo.inventory_snapshot'], scopes: { 'sage_demo.inventory_snapshot': { plant: ['EAST'] } } } };
  } };
  const prompts = [];
  const replies = [];
  // Metric bindings have a queue of their own. Without one the model finds no metric for the question.
  const bindings = [];
  const binds = [];
  const chat = { model: 'deepseek-test', async completeJson({ system, user }) {
    if (/bind it to one metric query/.test(system)) {
      binds.push(user);
      return { value: bindings.shift() ?? { none: true }, usage: { total_tokens: 1 }, model: 'deepseek-test' };
    }
    prompts.push(user);
    return { value: replies.shift(), usage: { total_tokens: 1 }, model: 'deepseek-test' };
  } };
  const invocations = [];
  let origin;
  let tamper = turn => turn;
  // The agent requires HTTPS, so its requests are redirected to the test listener.
  const fetchImpl = (target, options) => fetch(origin + new URL(target).pathname, options);
  const agent = async (input, authorization) => {
    invocations.push(input);
    if (input.action !== 'semantic-turn') throw new Error('legacy');
    return tamper({ ...await runSemanticAgent(input, authorization, { url: new URL('https://sage.test/mcp'), fetchImpl }),
      invocationRequestId: 'agent-semantic' });
  };
  const start = async (extra = {}, dependencies = {}) => {
    const instance = await service(t, { env: { ...env, SAGE_T9_MODE: 'active', SAGE_CONTEXT_MCP_ORIGIN: 'https://sage.test',
      SAGE_CONTEXT_ATHENA_WORKGROUP: 'test', SAGE_RATE_LIMIT_JSON: '{"askPerMinute":1000}', ...extra }, t9Dependencies: { agent },
    semanticDependencies: { store, retrieval, executor, chat, ...dependencies } });
    ({ origin } = instance);
    return instance;
  };
  const { request, traces } = await start();
  const ask = (question, subject = 'planner-east', extra) => request('/v1/ask', { subject, body: { question, ...extra } });

  replies.push({ sql: 'SELECT broken', explanation: '' }, { sql: statement, explanation: '' });
  const { status, data } = await ask('华东可用库存是多少？');
  assert.equal(status, 200);
  assert.equal(data.mode, 'semantic');
  assert.equal(data.status, 'answered');
  assert.equal(data.revision, revision);
  assert.equal(data.sql, statement);
  assert.equal(data.queryExecutionId, queryExecutionId);
  assert.equal(data.model, 'deepseek-test');
  assert.deepEqual(data.context, { protocol: 'mcp', revision, sqlProvider: 'deepseek', attempts: 2 });
  assert.deepEqual(data.evidence.tables, ['sage_demo.inventory_snapshot']);
  assert.ok(data.evidence.sections.length);
  assert.deepEqual(invocations[0], { action: 'semantic-turn', contextId: 'replenishment', focus: { plant: ['EAST'] },
    question: '华东可用库存是多少?', scopeNames: { EAST: '华东工厂', SOUTH: '华南工厂' }, useModel: true, requestId: data.requestId });
  assert.deepEqual(executions[0].grants, { plant: ['EAST'] });
  assert.match(JSON.parse(prompts[1]).previousAttempts[0].error.detail, /column missing/);
  const turn = traces.find(trace => trace.requestId === data.requestId);
  assert.deepEqual(turn.agent, { backend: 'agentcore', invocationRequestId: 'agent-semantic', protocol: 'mcp', revision,
    sqlProvider: 'deepseek', attempts: 2, queryExecutionId, metricFallback: 'NO_BINDING' });
  assert.ok(binds.length && traces.some(trace => trace.action === 'model.semantic-bind' && trace.model.binding === 'none'));
  const relayed = traces.filter(trace => trace.action === 'model.semantic-sql');
  assert.deepEqual(relayed.map(trace => trace.model.outcome), ['accepted', 'accepted']);
  assert.equal(relayed[1].model.sqlSha256, createHash('sha256').update(statement).digest('hex'));
  assert.doesNotMatch(JSON.stringify(traces) + prompts.join(), new RegExp(secret));
  assert.doesNotMatch(JSON.stringify(traces), /SELECT|可用库存/);
  assert.doesNotMatch(prompts.join(), /Bearer|eyJ/);

  const fixed = await ask('华东工厂最新快照下未来七天缺多少件、涉及几种组件？补货', 'planner-east', { useModel: false });
  assert.equal(fixed.data.context.sqlProvider, 'verified-query');
  assert.equal(fixed.data.sql, model.verifiedQueries[0].sql);
  assert.equal(prompts.length, 2);
  // A question bound to a defined metric is compiled, not written by the model, and runs under the caller scope.
  bindings.push({ metrics: ['shortageUnits'], groupBy: ['plant_id'] });
  const deterministic = await ask('华东工厂缺口件数是多少？');
  assert.equal(deterministic.status, 200, JSON.stringify(deterministic.data));
  assert.deepEqual(deterministic.data.context, { protocol: 'mcp', revision, sqlProvider: 'metric', attempts: 1 });
  assert.match(deterministic.data.sql, /SUM\(GREATEST\(net_demand_7d_units - available_units, 0\)\)[\s\S]*"plant_id" IN \('EAST'\)/);
  assert.equal(executions.at(-1).sql, deterministic.data.sql);
  assert.deepEqual(deterministic.data.evidence.metricQuery, { metrics: ['shortageUnits'], groupBy: [{ dimension: 'plant_id' }] });
  assert.deepEqual(deterministic.data.evidence.metrics.map(({ id }) => id), ['shortageUnits']);
  assert.equal(traces.find(trace => trace.requestId === deterministic.data.requestId).agent.sqlProvider, 'metric');
  assert.equal(prompts.length, 2);
  // A hallucinated dimension is rejected by the Workbench and the turn falls back to model SQL.
  bindings.push({ metrics: ['shortageUnits'], groupBy: ['supplier_id'] });
  replies.push({ sql: statement, explanation: '' });
  const fallback = await ask('华东工厂缺口件数按供应商');
  assert.deepEqual([fallback.data.context.sqlProvider, fallback.data.sql], ['deepseek', statement]);
  assert.equal(traces.find(trace => trace.requestId === fallback.data.requestId).agent.metricFallback, 'BINDING_REJECTED');
  prompts.length = 2;
  error(await ask(south, 'planner-south'), 409, 'NO_ACTIVE_RELEASE');

  for (const change of [turn => { turn.context.revision = 'b'.repeat(64); }, turn => { turn.result.revision = 'b'.repeat(64); },
    turn => { turn.result.queryExecutionId = 'none'; }, turn => { turn.result.status = 'unknown'; }, turn => { turn.context.attempts = 9; },
    turn => { turn.result.rows = Array(51).fill({}); }, turn => { delete turn.result; }]) {
    tamper = value => { change(value); return value; };
    replies.push({ sql: statement, explanation: '' });
    error(await ask('华东可用库存'), 503, 'TOOL_UNAVAILABLE');
  }
  tamper = value => value;

  const relay = (body, subject = 'planner-east', action = 'sql') => request('/internal/model/semantic-' + action, { subject, body });
  const body = { contextId: 'replenishment', question: '库存', revision };
  error(await request('/internal/model/semantic-sql', { body }), 401, 'UNAUTHENTICATED');
  error(await relay(body, 'bi-east'), 403, 'FORBIDDEN');
  error(await relay(body, 'planner-south'), 403, 'FORBIDDEN');
  error(await relay({ ...body, focus: { plant: ['SOUTH'] } }), 403, 'FORBIDDEN');
  error(await relay({ ...body, revision: 'b'.repeat(64) }), 409, 'RELEASE_STALE');
  error(await relay({ ...body, unknown: {} }), 400, 'BAD_REQUEST');
  error(await relay({ ...body, previousAttempts: 'x'.repeat(170_000) }), 413, 'BODY_TOO_LARGE');
  error(await request('/internal/model/semantic-sql', { subject: 'planner-east' }), 404, 'NOT_FOUND');
  error(await relay({ ...body, columns: [{ name: 'a', type: 'int' }], rows: [], sql: 'SELECT 1' }, 'planner-east', 'answer'), 404, 'NOT_FOUND');
  assert.equal(replies.length, 0);

  const open = await start({ SAGE_SEMANTIC_ANSWER_WITH_MODEL: 'true' });
  replies.push({ sql: statement, explanation: '' }, { answer: '华东有库存。' });
  assert.equal((await open.request('/v1/ask', { subject: 'planner-east', body: { question: '华东可用库存' } })).data.answer, '华东有库存。');
  assert.match(prompts.at(-1), new RegExp(secret));
  assert.doesNotMatch(JSON.stringify(open.traces), new RegExp(secret));

  const offline = await start({}, { chat: undefined });
  const offlineAsk = extra => offline.request('/v1/ask', { subject: 'planner-east', body: { question: '华东库存缺多少', ...extra } });
  assert.equal((await offlineAsk()).data.context.sqlProvider, 'verified-query');
  error(await offlineAsk({ useModel: true }), 403, 'FORBIDDEN');

  // contextId fixes the Context whatever the question names, and never widens what the caller may ask.
  const inside = (question, extra, subject) => ask(question, subject, { contextId: 'replenishment', useModel: false, ...extra });
  const bound = await inside('缺多少件？');
  assert.equal(bound.status, 200, JSON.stringify(bound.data));
  assert.deepEqual([bound.data.contextId, bound.data.plant, bound.data.mode], ['replenishment', 'EAST', 'semantic']);
  const followUp = await inside('质量检验涉及几种组件？', { conversationId: bound.data.conversationId });
  assert.equal(followUp.data.contextId, 'replenishment');
  error(await inside('华南缺多少件？'), 403, 'FORBIDDEN');
  error(await inside('缺多少件？', {}, 'planner-south'), 403, 'FORBIDDEN');
  error(await inside('缺多少件？', { contextId: 'unknown' }), 403, 'FORBIDDEN');
  for (const contextId of ['', 'Bad', 7, null]) error(await inside('缺多少件？', { contextId }), 400, 'BAD_REQUEST');
  const scopes = await inside('缺多少件？', {}, 'admin');
  assert.equal(scopes.data.status, 'clarification_required');
  assert.deepEqual(scopes.data.options.map(({ contextId, plant }) => [contextId, plant]), [['replenishment', 'EAST'], ['replenishment', 'SOUTH']]);
  const chosen = await inside('华东', { conversationId: scopes.data.conversationId, optionId: scopes.data.options[0].optionId }, 'admin');
  assert.equal(chosen.data.plant, 'EAST');
  const { capabilities, contexts } = (await request('/v1/me', { subject: 'planner-east' })).data;
  assert.deepEqual([capabilities.modelConfigured, capabilities.mcpEndpoint], [true, 'https://sage.test/mcp']);
  assert.equal(contexts[0].description, null);
  assert.equal((await offline.request('/v1/me', { subject: 'planner-east' })).data.capabilities.modelConfigured, false);

  approved = null;
  invocations.length = 0;
  error(await ask('华东可用库存'), 409, 'NO_ACTIVE_RELEASE');
  error(await ask('华东可用库存', 'planner-east', { useModel: true }), 409, 'NO_ACTIVE_RELEASE');
  assert.equal(invocations.length, 0);
});

test('editors trial a draft and ask against it without touching the effective revision', async t => {
  const model = JSON.parse(readFileSync(new URL('../../fixtures/demo/replenishment/semantic-model.json', import.meta.url), 'utf8'));
  const objects = new Map([['state', JSON.stringify({ sequence: 0, version: 0, draft: null, review: null, approved: null, scans: [], history: [], operations: {} })]]);
  let etag = 0;
  const store = {
    load: async ({ domainId }) => ({ state: JSON.parse(domainId === 'replenishment' ? objects.get('state')
      : '{"draft":null,"approved":null,"review":null,"scans":[],"history":[],"operations":{}}'), etag: String(etag) }),
    save: async (scope, tag, state) => tag === String(etag) && Boolean(objects.set('state', JSON.stringify(state)) && ++etag),
    putArtifact: async (scope, kind, id, value) => { objects.set(id, value); },
    getArtifact: async (scope, kind, id) => objects.get(id) ?? null
  };
  const queryExecutionId = '20000000-0000-4000-8000-000000000001';
  const executions = [];
  const executor = { validate: async () => {}, async execute(sql, options) {
    executions.push({ sql, ...options });
    if (/broken/.test(sql)) throw Object.assign(new SageError('SQL_INVALID'), { detail: 'line 1: broken' });
    // A compiled metric trial returns its dimension and metric columns.
    const metricTrial = /AS "shortage_units"/.test(sql);
    return { columns: metricTrial ? [{ name: 'plant_id', type: 'varchar' }, { name: 'shortage_units', type: 'bigint' }] : [{ name: 'units', type: 'bigint' }],
      rows: [metricTrial ? { plant_id: 'EAST', shortage_units: 80 } : { units: 80 }], truncated: false, queryExecutionId, bytesScanned: 10, executionMs: 5,
      check: { tables: ['sage_demo.inventory_snapshot'], scopes: { 'sage_demo.inventory_snapshot': { plant: ['EAST'] } } } };
  } };
  const prompts = [];
  const chat = { model: 'deepseek-test', async completeJson({ system, user }) {
    if (/bind it to one metric query/.test(system)) return { value: { none: true }, usage: {}, model: 'deepseek-test' };
    prompts.push(JSON.parse(user));
    return { value: { sql: "SELECT 1 AS units WHERE 'EAST' = 'EAST'", explanation: '' }, usage: {}, model: 'deepseek-test' };
  } };
  let origin;
  const agent = async (input, authorization) => ({ ...await runSemanticAgent(input, authorization, { url: new URL('https://sage.test/mcp'),
    fetchImpl: (target, options) => fetch(origin + new URL(target).pathname, options) }), invocationRequestId: 'agent' });
  const instance = await service(t, { env: { ...env, SAGE_T9_MODE: 'active', SAGE_CONTEXT_MCP_ORIGIN: 'https://sage.test',
    SAGE_CONTEXT_ATHENA_WORKGROUP: 'test', SAGE_SEMANTIC_DOMAINS_JSON: JSON.stringify({ replenishment: { databases: ['sage_demo'] } }) },
  t9Dependencies: { agent }, semanticDependencies: { store, retrieval, executor, chat } });
  ({ origin } = instance);
  const { request, traces } = instance;
  const base = '/v1/contexts/replenishment/semantic';
  const put = (value, expectedVersion) => request(base + '/draft', { subject: 'editor-east', method: 'PUT',
    body: { operationId: 'edit-' + expectedVersion, expectedVersion, model: value } });
  const ask = (extra, subject = 'editor-east') => request('/v1/ask', { subject, body: { question: '可用库存是多少？', contextId: 'replenishment', ...extra } });
  error(await ask({ target: 'draft' }), 409, 'NO_DRAFT');

  const effective = (await put(model, 0)).data.draft.revision;
  await request(base + '/draft/submit', { subject: 'editor-east', body: { operationId: 'submit', expectedVersion: 1 } });
  assert.equal((await request(base + '/reviews', { subject: 'reviewer-east', body: { operationId: 'review', revision: effective, decision: 'approve' } })).status, 200);
  const next = structuredClone(model);
  next.metrics[0].description = '草稿口径';
  // The draft drops its row scope. The effective revision still requires it.
  delete next.scopes;
  for (const source of next.sources) delete source.rowScopes;
  const draft = (await put(next, 1)).data.draft.revision;

  const trial = (body, subject = 'editor-east') => request(base + '/trial', { subject, body: { revision: draft, ...body } });
  const metric = await trial({ kind: 'metric', id: 'shortageUnits', dimensions: ['plant_id'] });
  assert.equal(metric.status, 200, JSON.stringify(metric.data));
  assert.deepEqual([metric.data.contextId, metric.data.queryExecutionId, metric.data.bytesScanned, metric.data.rows], ['replenishment', queryExecutionId, 10, [{ plant_id: 'EAST', shortage_units: 80 }]]);
  assert.match(executions[0].sql, /"plant_id" IN \('EAST'\)/);
  assert.deepEqual([executions[0].maxRows, executions[0].grants], [50, { plant: ['EAST'] }]);
  const failed = await trial({ kind: 'sql', sql: 'SELECT broken' });
  error(failed, 422, 'SQL_INVALID');
  assert.deepEqual(failed.data.error.details, [{ field: 'detail', message: 'line 1: broken' }]);
  for (const subject of ['planner-east', 'reviewer-east']) error(await trial({ kind: 'sql', sql: 'SELECT 1' }, subject), 403, 'FORBIDDEN');
  error(await trial({ kind: 'sql', sql: 'SELECT 1', plant: 'SOUTH' }), 403, 'FORBIDDEN');
  error(await trial({ kind: 'sql', sql: 'x'.repeat(70_000) }), 413, 'BODY_TOO_LARGE');
  error(await request(base + '/trials', { subject: 'planner-east' }), 403, 'FORBIDDEN');
  const { trials } = (await request(base + '/trials', { subject: 'reviewer-east' })).data;
  assert.deepEqual(trials.map(({ id, current, rows }) => [id, current, rows]), [['shortageUnits', ['draft', 'approved'], [{ plant_id: 'EAST', shortage_units: 80 }]]]);
  const recorded = traces.find(trace => trace.action === 'semantic.trial' && trace.status === 200);
  assert.deepEqual([recorded.semantic.revision, recorded.semantic.queryExecutionId, recorded.rateLimit ?? recorded.semantic.rateLimit.kind], [draft, queryExecutionId, 'sqlPerMinute']);

  const byDefault = await ask();
  assert.deepEqual([byDefault.data.revision, byDefault.data.view], [effective, 'published']);
  const answer = await ask({ target: 'draft' });
  assert.equal(answer.status, 200, JSON.stringify(answer.data));
  assert.deepEqual([answer.data.status, answer.data.revision, answer.data.view, answer.data.plant, answer.data.restrictedTables, 'approvedAt' in answer.data],
    ['answered', draft, 'draft', 'EAST', [], false]);
  assert.deepEqual(prompts.at(-1).requiredScopeValues, { plant: ['EAST'] });
  assert.deepEqual([executions.at(-1).grants, executions.at(-1).allowedTables.get('sage_demo.inventory_snapshot').rowScopes], [{ plant: ['EAST'] }, { plant: 'plant_id' }]);
  assert.equal(traces.find(trace => trace.requestId === answer.data.requestId).semantic.target, 'draft');
  const state = (await request(base, { subject: 'reviewer-east' })).data;
  assert.deepEqual([state.approved.revision, state.draft.revision, state.version], [effective, draft, 2]);
  assert.equal((await ask({}, 'planner-east')).data.revision, effective);

  error(await ask({ target: 'draft' }, 'planner-east'), 403, 'FORBIDDEN');
  error(await ask({ target: 'draft', contextId: undefined }), 400, 'BAD_REQUEST');
  error(await ask({ target: 'latest' }), 400, 'BAD_REQUEST');
  error(await ask({ target: 'draft', question: '华南可用库存是多少？' }), 403, 'FORBIDDEN');
  const relay = subject => request('/internal/model/semantic-sql', { subject, body: { contextId: 'replenishment', question: '库存', revision: draft, target: 'draft' } });
  error(await relay('planner-east'), 403, 'FORBIDDEN');
  assert.equal((await relay('editor-east')).status, 200);
  assert.doesNotMatch(JSON.stringify(traces), /SELECT|草稿口径/);
});

test('IdP groups run agent SQL with the group data role through MCP and the Playground', async t => {
  const model = JSON.parse(readFileSync(new URL('../../fixtures/demo/replenishment/semantic-model.json', import.meta.url), 'utf8'));
  const revision = 'c'.repeat(64);
  const store = {
    load: async () => ({ etag: '1', state: { sequence: 0, version: 0, draft: null, review: null, scans: [], history: [], operations: {},
      approved: { revision, approvedBy: { issuer, subject: 'reviewer-east' }, approvedAt: '2026-12-28T01:00:00.000Z', graphIri: null } } }),
    getArtifact: async () => JSON.stringify(model)
  };
  const executions = [];
  const executor = { async execute(sql, options) {
    executions.push(options);
    return { columns: [{ name: 'n', type: 'bigint' }], rows: [{ n: 1 }], truncated: false,
      queryExecutionId: '20000000-0000-4000-8000-000000000001', bytesScanned: 10, executionMs: 5,
      check: { tables: ['sage_demo.inventory_snapshot'], scopes: { 'sage_demo.inventory_snapshot': { plant: ['EAST'] } } } };
  } };
  const chat = { model: 'deepseek-test', completeJson: async () => ({ value: { sql: 'SELECT 1', explanation: '' }, usage: {}, model: 'deepseek-test' }) };
  const accessGroup = id => ({ id, idpGroups: ['idp-' + id], grants: [{ role: 'planner', domainId: 'replenishment', plants: ['EAST'] }],
    roleArn: 'arn:aws-cn:iam::123456789012:role/sage-data-' + id, workgroup: 'sage-sql-' + id });
  const assumed = [];
  let stsError;
  const sts = { async send({ input }) {
    assumed.push(input);
    if (stsError) throw stsError;
    return { Credentials: { AccessKeyId: 'key', SecretAccessKey: 'session-secret', SessionToken: 'session-token',
      Expiration: new Date(Date.now() + 900_000) } };
  } };
  let origin;
  let tamper = () => {};
  const agent = async (input, authorization) => {
    const turn = await runSemanticAgent(input, authorization, { url: new URL('https://sage.test/mcp'),
      fetchImpl: (target, options) => fetch(origin + new URL(target).pathname, options) });
    tamper(turn);
    return { ...turn, invocationRequestId: 'agent' };
  };
  const instance = await service(t, {
    env: { ...env, SAGE_T9_MODE: 'active', SAGE_CONTEXT_MCP_ORIGIN: 'https://sage.test', SAGE_CONTEXT_ATHENA_WORKGROUP: 'test',
      SAGE_ACCESS_GROUPS_JSON: JSON.stringify([accessGroup('planners'), accessGroup('buyers')]) },
    t9Dependencies: { agent }, semanticDependencies: { store, retrieval, executor, chat },
    accessDependencies: { sts, clientFor: credentials => ({ credentials }) }
  });
  ({ origin } = instance);
  const { request, traces } = instance;
  const execute = async bearer => {
    const response = await fetch(origin + '/mcp', { method: 'POST', headers: { authorization: 'Bearer ' + bearer,
      'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'execute_sql', arguments: { contextId: 'replenishment', revision, sql: 'SELECT 1' } } }) });
    assert.equal(response.status, 200);
    const text = await response.text();
    return JSON.parse(text.startsWith('{') ? text : /^data: (.+)$/m.exec(text)[1]).result.structuredContent;
  };

  const member = await token('grace', { groups: ['idp-planners', 'unknown'] });
  const me = (await request('/v1/me', { bearer: member })).data;
  assert.deepEqual([me.accessGroups, me.roles, me.contexts.map(({ id }) => id)], [['planners'], ['planner'], ['replenishment']]);
  assert.deepEqual((await request('/v1/me', { subject: 'planner-east' })).data.accessGroups, []);

  assert.deepEqual((await execute(member)).dataAccess, { mode: 'group', groupId: 'planners' });
  assert.equal(executions[0].workgroup, 'sage-sql-planners');
  assert.equal(executions[0].athena.credentials.accessKeyId, 'key');
  assert.deepEqual(executions[0].grants, { plant: ['EAST'] });
  assert.equal(assumed[0].SourceIdentity, 'grace');
  assert.equal(assumed[0].RoleArn, 'arn:aws-cn:iam::123456789012:role/sage-data-planners');

  const answer = await request('/v1/ask', { bearer: member, body: { question: '华东可用库存是多少？' } });
  assert.equal(answer.data.status, 'answered');
  assert.equal(executions[1].athena, executions[0].athena);
  assert.equal(assumed.length, 1);

  assert.deepEqual((await execute(await token('planner-east'))).dataAccess, { mode: 'service', groupId: null });
  assert.equal(executions[2].athena, undefined);

  const both = await execute(await token('grace', { groups: 'idp-planners idp-buyers' }));
  assert.deepEqual([both.error.code, both.error.groups], ['ACCESS_AMBIGUOUS', ['buyers', 'planners']]);
  stsError = new Error('not authorized: arn:aws-cn:iam::123456789012:role/sage-data-buyers');
  const denied = await execute(await token('heidi', { groups: ['idp-buyers'] }));
  assert.equal(denied.error.code, 'ACCESS_UNAVAILABLE');

  // The Playground explains access errors instead of answering 503.
  for (const [groups, code, text] of [[['idp-planners', 'idp-buyers'], 'ACCESS_AMBIGUOUS', /多个访问组/], [['idp-buyers'], 'ACCESS_UNAVAILABLE', /稍后重试/]]) {
    const { status, data } = await request('/v1/ask', { bearer: await token('heidi', { groups }), body: { question: '华东可用库存是多少？' } });
    assert.equal(status, 200);
    assert.deepEqual([data.status, data.revision, data.queryExecutionId, data.rows], ['failed', revision, null, []]);
    assert.match(data.answer, text);
    assert.equal(traces.find(trace => trace.requestId === data.requestId).agent.errorCode, code);
    // The Playground shows the code of a failed turn.
    assert.equal(data.context.errorCode, code);
  }
  tamper = turn => { turn.context.revision = turn.result.revision = null; };
  error(await request('/v1/ask', { bearer: member, body: { question: '华东可用库存是多少？' } }), 503, 'TOOL_UNAVAILABLE');
  tamper = () => {};
  executions.pop();
  error(await request('/mcp', { bearer: await token('heidi', { groups: ['unknown'] }), body: {} }), 403, 'FORBIDDEN');
  assert.equal(executions.length, 3);
  assert.equal(traces.filter(trace => trace.action === 'mcp.execute_sql' && trace.dataAccess?.mode === 'group').length, 5);
  assert.doesNotMatch(JSON.stringify([denied, traces]), /arn:aws-cn|session-secret|session-token/);
});

test('a lightweight deployment starts with the demo model, shared conversations and rate limits', async t => {
  const objects = new Map();
  let etag = 0;
  const initial = JSON.stringify({ sequence: 0, version: 0, draft: null, review: null, approved: null, scans: [], history: [], operations: {} });
  const store = {
    load: async ({ domainId }) => {
      if (!objects.has(domainId)) objects.set(domainId, { text: initial, etag: ++etag });
      return { state: JSON.parse(objects.get(domainId).text), etag: objects.get(domainId).etag };
    },
    save: async ({ domainId }, tag, state) => {
      if (objects.get(domainId).etag !== tag) return false;
      objects.set(domainId, { text: JSON.stringify(state), etag: ++etag });
      return true;
    },
    putArtifact: async (scope, kind, id, value) => { objects.set(id, value); },
    getArtifact: async (scope, kind, id) => objects.get(id) ?? null
  };
  const statement = plant => 'SELECT SUM(available_units) AS units FROM "sage_lite_demo"."inventory_snapshot" WHERE plant_id = \'' + plant + '\'';
  const executor = { async execute(sql) {
    return { columns: [{ name: 'units', type: 'bigint' }], rows: [{ units: 80 }], truncated: false,
      queryExecutionId: '20000000-0000-4000-8000-000000000001', bytesScanned: 10, executionMs: 5,
      check: { tables: ['sage_lite_demo.inventory_snapshot'],
        scopes: { 'sage_lite_demo.inventory_snapshot': { plant: [/'([A-Z]+)'/.exec(sql)[1]] } } } };
  } };
  const prompts = [];
  const chat = { model: 'deepseek-test', async completeJson({ system, user }) {
    if (/bind it to one metric query/.test(system)) return { value: { none: true }, usage: {}, model: 'deepseek-test' };
    prompts.push(JSON.parse(user));
    return { value: { sql: statement(prompts.at(-1).requiredScopeValues.plant[0]), explanation: '' }, usage: {}, model: 'deepseek-test' };
  } };
  const members = { planner: 'lite-planner', reviewer: 'lite-reviewer' };
  // The complete task environment of a lightweight deployment. The access groups and SAGE_DOMAINS_JSON are deployment input.
  const { SAGE_OIDC_BINDINGS_JSON: _bindings, ...oidc } = env;
  const plants = ['NORTH', 'WEST'];
  const lightweight = {
    ...oidc, AWS_REGION: 'cn-northwest-1', SAGE_PRODUCTION: 'true', SAGE_T9_MODE: 'active',
    SAGE_OIDC_BINDINGS_JSON: JSON.stringify({ alice: [
      { role: 'planner', domainId: 'replenishment', plants: ['EAST'] }, { role: 'planner', domainId: 'retail', plants }] }),
    SAGE_AGENTCORE_ARN: 'arn:aws-cn:bedrock-agentcore:cn-northwest-1:123456789012:runtime/sage-context', SAGE_AGENTCORE_QUALIFIER: 'WEB',
    SAGE_CONTEXT_MCP_ORIGIN: 'https://sage.test', SAGE_CONTEXT_ATHENA_WORKGROUP: 'sage-context-sql', SAGE_CONTEXT_SQL_WORKGROUP: 'sage-context-sql',
    SAGE_CONTEXT_DEEPSEEK_MODEL: 'deepseek-test', DEEPSEEK_API_KEY: 'test-key',
    SAGE_SEMANTIC_BUCKET: 'sage-semantic', SAGE_SEMANTIC_WORKGROUP: 'sage-scan', SAGE_SEMANTIC_BASE_IRI: 'https://data.example.com/',
    SAGE_SEMANTIC_DOMAINS_JSON: JSON.stringify({ replenishment: { databases: ['sage_lite_demo'] } }),
    SAGE_ACCESS_GROUPS_JSON: JSON.stringify(Object.entries(members).map(([role, name]) => ({ id: name, idpGroups: [name],
      grants: [{ role, domainId: 'replenishment', plants: ['EAST'] }], roleArn: 'arn:aws-cn:iam::123456789012:role/' + name, workgroup: name }))),
    SAGE_DOMAINS_JSON: JSON.stringify({ plants: [{ id: 'NORTH', name: '华北门店', aliases: ['华北'] }, { id: 'WEST', name: '西部门店', aliases: ['西部'] }],
      domains: [{ id: 'retail', name: '零售', aliases: ['销售'], plants }] }),
    SAGE_CONVERSATION_TABLE: 'sage-conversations', SAGE_RATE_LIMIT_JSON: '{"askPerMinute":7,"sqlPerMinute":3}',
    SAGE_DEMO_SEMANTIC_JSON: '{"domainId":"replenishment","database":"sage_lite_demo"}'
  };
  assert.ok(!Object.keys(lightweight).some(name => /^SAGE_T[4-8]_/.test(name)));
  // The AWS adapters are built from this environment alone. Building them sends no request.
  const { SAGE_DEMO_SEMANTIC_JSON: _demo, ...withoutDemo } = lightweight;
  const bucket = fakeS3();
  assert.equal((await (await service(t, { env: withoutDemo, adminDependencies: { s3: bucket } })).request('/health')).status, 200);

  let origin;
  const invocations = [];
  const agent = async (input, authorization) => {
    invocations.push(input);
    return { ...await runSemanticAgent(input, authorization, { url: new URL('https://sage.test/mcp'),
      fetchImpl: (target, options) => fetch(origin + new URL(target).pathname, options) }), invocationRequestId: 'agent' };
  };
  const client = fakeDynamo();
  const clock = { time: 1_800_000_000_000 };
  const start = () => service(t, { env: lightweight, t9Dependencies: { agent }, semanticDependencies: { store, retrieval, executor, chat },
    accessDependencies: { sts: { send: async () => ({ Credentials: { AccessKeyId: 'k', SecretAccessKey: 's', SessionToken: 't',
      Expiration: new Date(Date.now() + 900_000) } }) }, clientFor: () => ({}) },
    stateDependencies: { client, now: () => clock.time }, adminDependencies: { s3: bucket } });
  // Two tasks behind the load balancer.
  const tasks = [await start(), await start()];
  ({ origin } = tasks[0]);
  const bearers = Object.fromEntries(await Promise.all(Object.entries(members).map(async ([role, group]) =>
    [role, await token(role, { groups: [group] })])));

  const me = (await tasks[0].request('/v1/me', { bearer: bearers.reviewer })).data;
  assert.deepEqual(me.modules, ['playground', 'semantic']);
  const visible = me.contexts.map(domain => ({ ...domain, modules: me.modules }));
  assert.equal(homeModule(visible), 'contexts');
  assert.deepEqual(allowedDomains(visible, 'releases'), []);
  const states = await Promise.all(tasks.map(({ request }) => request('/v1/contexts/replenishment/semantic', { bearer: bearers.reviewer })));
  for (const { status, data } of states) {
    assert.equal(status, 200);
    assert.equal(data.approved.approvedBy.subject, 'demo-bootstrap');
    assert.deepEqual(data.history.map(({ event }) => event), ['bootstrap.demo']);
  }

  const ask = (task, question, conversationId, bearer = bearers.planner) => tasks[task].request('/v1/ask', { bearer,
    body: { question, ...(conversationId ? { conversationId } : {}) } });
  const first = await ask(0, '华东可用库存是多少？');
  assert.equal(first.status, 200, JSON.stringify(first.data));
  assert.equal(first.data.sql, statement('EAST'));
  // The follow-up reaches the other task and still knows the first question and its SQL.
  const followUp = await ask(1, '按组件拆开', first.data.conversationId);
  assert.equal(followUp.status, 200);
  const previous = { questions: ['华东可用库存是多少?'], sql: statement('EAST'), rowCount: 1 };
  assert.deepEqual(invocations[1].previous, previous);
  assert.deepEqual(prompts[1].previous, previous);
  assert.ok(prompts[1].context.tables.some(({ table }) => table === 'inventory_snapshot'));

  // Two turns used four of the seven requests: each turn also calls the model relay once.
  const call = async (method, params) => {
    const response = await fetch(origin + '/mcp', { method: 'POST', headers: { authorization: 'Bearer ' + bearers.planner,
      'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
    assert.equal(response.status, 200);
    return (await response.json()).result;
  };
  const rpc = (name, args) => call('tools/call', { name, arguments: args });
  // Only the semantic-model tools are offered.
  assert.deepEqual((await call('tools/list', {})).tools.map(({ name }) => name).sort(),
    ['describe_table', 'execute_sql', 'list_contexts', 'query_metric', 'search_context']);
  const sql = { contextId: 'replenishment', sql: statement('EAST') };
  assert.equal((await rpc('execute_sql', sql)).structuredContent.rows[0].units, 80);
  const { error: limited } = (await rpc('execute_sql', sql)).structuredContent;
  assert.deepEqual([limited.code, limited.retryAfter], ['RATE_LIMITED', 60]);
  assert.equal(tasks[0].traces.findLast(({ action }) => action === 'mcp.execute_sql').rateLimit.decision, 'denied');

  // The limit of SQL statements ends a turn with an explanation. The same limit applies on every task.
  const refused = await ask(0, '华东可用库存是多少？');
  assert.deepEqual([refused.data.status, refused.data.answer], ['failed', '您的提问过于频繁，请稍后重试。']);
  assert.equal(tasks[0].traces.find(({ requestId }) => requestId === refused.data.requestId).agent.errorCode, 'RATE_LIMITED');
  const relayRefused = await ask(1, '华东可用库存是多少？');
  assert.equal(relayRefused.data.status, 'failed');
  // Only /v1/ask counts toward askPerMinute; relay calls from AgentCore within a turn do not.
  let blocked;
  for (let attempt = 0; attempt < 8; attempt++) {
    blocked = await fetch(tasks[attempt % 2].origin + '/v1/ask', { method: 'POST', headers: { authorization: 'Bearer ' + bearers.planner,
      'content-type': 'application/json' }, body: JSON.stringify({ question: '华东可用库存是多少？' }) });
    if (blocked.status === 429) break;
    await blocked.body?.cancel();
  }
  assert.equal(blocked.status, 429);
  assert.equal(blocked.headers.get('retry-after'), '60');
  assert.equal((await blocked.json()).error.code, 'RATE_LIMITED');

  // The next window opens, and a domain without an approved model keeps its own error.
  clock.time += 60_000;
  error(await ask(0, '华北销售情况', undefined, await token('alice')), 409, 'NO_ACTIVE_RELEASE');
  client.failure = new Error('outage');
  const counterless = await ask(0, '华东可用库存是多少？');
  error(counterless, 503, 'TOOL_UNAVAILABLE');
  assert.equal(tasks[0].traces.find(({ requestId }) => requestId === counterless.data.requestId).rateLimit.reason, 'COUNTER_UNAVAILABLE');
  assert.doesNotMatch(JSON.stringify(tasks.map(({ traces }) => traces)), /SELECT|可用库存/);
});
