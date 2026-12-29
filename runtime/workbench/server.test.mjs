import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { before, test } from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { checkManifest, contentDigest, loadRegistry, queryFixture } from './release/registry.mjs';
import { fakeDynamo } from './fake-dynamo.test.mjs';
import { fakeS3 } from './test-support/fake-s3.mjs';
import { createApp } from './server.mjs';
import { configureSources } from './sources/service.mjs';
import { configureMetrics } from './metrics/service.mjs';
import { fail, SageError } from './errors.mjs';
import { planTurn, renderTurn } from '../agent/governed.mjs';
import { runSemanticAgent } from '../agent/semantic-agent.mjs';
import * as retrieval from './context/retrieval.mjs';
import { publicNames } from './public-names.mjs';
import { allowedDomains, homeModule, parseRoute } from './ui/routes.mjs';

const issuer = 'https://unit-fixture.sage.invalid';
const audience = 'sage-domains-unit';
const east = '华东组件 A 补货缺口是多少？';
const south = '华南质量检验情况如何？';
const preview = '/v1/contexts/replenishment/preview';
const manifestPath = '/v1/contexts/replenishment/manifest';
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

test('browser entry points serve the same anonymous shell and keep API routes authenticated', async t => {
  const { origin, request } = await service(t);
  const paths = ['/', '/playground', '/settings', '/contexts', '/contexts/replenishment',
    ...['sources', 'documents', 'model', 'ontology', 'releases', 'access', 'ask', 'settings'].map(tab => '/contexts/replenishment/' + tab),
    ...['sources', 'sources/stock', 'ontologies', 'ontologies/ontology', 'metrics', 'metrics/cube-replenishment-summary',
      'validation', 'releases', 'releases/replenishment-draft', 'releases/replenishment-draft/preview?context=replenishment']
      .map(path => '/advanced/' + path)];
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
  error(await request('/v1/contexts/replenishment/metrics'), 401, 'UNAUTHENTICATED');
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
  for (const [subject, preview] of [['planner-east', false], ['editor-east', true], ['reviewer-east', false], ['publisher-east', false]]) {
    const { data } = await request('/v1/me', { subject });
    assert.equal(homeModule(data.contexts), 'contexts');
    assert.equal(Boolean(allowedDomains(data.contexts, 'preview').length), preview);
  }
  const domains = [
    { id: 'replenishment', grants: [{ role: 'data_owner', plants: ['EAST'] }] },
    { id: 'quality', grants: [{ role: 'reviewer', plants: ['SOUTH'] }] }
  ];
  assert.equal(homeModule([]), undefined);
  assert.deepEqual(allowedDomains(domains, 'releases').map(({ id }) => id), ['quality']);
  assert.deepEqual(allowedDomains(domains, 'sources').map(({ id }) => id), ['replenishment']);
  assert.deepEqual(parseRoute('/advanced/releases/replenishment-draft/preview'), { module: 'preview', id: 'replenishment-draft' });
});

test('released metadata exposes only authorized fixture definitions', async t => {
  const { request } = await service(t);
  const base = '/v1/contexts/replenishment/';
  const metrics = await request(base + 'metrics', { subject: 'planner-east' });
  assert.deepEqual(metrics.data.metadata, { measure: 'shortageUnits', availableBasis: 'stock' });
  assert.equal(metrics.data.kind, 'fixture');
  assert.equal(metrics.data.tools[0].id, 'cube-replenishment-summary');
  const ontology = await request(base + 'ontologies', { subject: 'reviewer-east' });
  assert.equal(ontology.data.metadata.ontology.rootClass, 'SupplierQualification');
  error(await request(base + 'ontologies', { subject: 'planner-east' }), 403, 'FORBIDDEN');
  error(await request(base + 'metrics', { subject: 'publisher-east' }), 403, 'FORBIDDEN');
});

function error(response, status, code) {
  assert.equal(response.status, status);
  assert.equal(response.data.error.code, code);
  assert.deepEqual(Object.keys(response.data).sort(), ['error', 'requestId']);
}

test('two valid identities see their own domains and released values', async t => {
  const { request, traces } = await service(t);
  assert.equal((await request('/health')).status, 200);
  const account = await request('/v1/me', { subject: 'planner-east' });
  assert.deepEqual(account.data.roles, ['planner']);
  assert.deepEqual(account.data.contexts[0].plants, ['EAST']);
  const listed = await request('/v1/contexts', { subject: 'planner-south' });
  assert.deepEqual(listed.data.contexts.map(({ id }) => id), ['quality']);
  const fromEast = await request('/v1/ask', { subject: 'planner-east', body: { question: east } });
  assert.equal(fromEast.status, 200);
  assert.equal(fromEast.data.contextId, 'replenishment');
  assert.equal(fromEast.data.plant, 'EAST');
  assert.equal(fromEast.data.numbers.shortage, 40);
  assert.equal(fromEast.data.mode, 'fixture');
  const trace = traces.find(trace => trace.requestId === fromEast.data.requestId);
  assert.equal(trace.releaseId, fromEast.data.releaseId);
  assert.equal(trace.contentSha256, fromEast.data.contentSha256);
  assert.equal(trace.policyDecision, 'allowed');
  assert.equal(trace.tools[0].revision, fromEast.data.evidence[0].revision);
  assert.equal(trace.dataAsOf, fromEast.data.dataAsOf);
  assert.doesNotMatch(JSON.stringify(traces), /华东组件|Bearer /);
  const fromSouth = await request('/v1/ask', { subject: 'planner-south', body: { question: south } });
  assert.equal(fromSouth.status, 200);
  assert.equal(fromSouth.data.plant, 'SOUTH');
  assert.equal(fromSouth.data.contextId, 'quality');
  assert.deepEqual(fromSouth.data.numbers, { inspected: 20, passed: 18 });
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
  const { request, traces } = await service(t);
  for (const path of ['/v1/domains', '/v1/domains/replenishment/manifest', '/v1/domains/replenishment/semantic', '/v1/admin/domains']) {
    error(await request(path, { subject: 'admin' }), 404, 'NOT_FOUND');
  }
  const listed = await request('/v1/contexts', { subject: 'planner-east' });
  assert.equal(listed.data.contexts[0].id, 'replenishment');
  const responses = [listed, await request('/v1/me', { subject: 'admin' }), await request('/v1/admin/catalog', { subject: 'admin' })];
  for (const path of ['manifest', 'candidates', 'candidates/replenishment-draft', 'sources', 'ontologies', 'metrics', 'validation']) {
    const response = await request('/v1/contexts/replenishment/' + path, { subject: 'admin' });
    assert.equal(response.status, 200);
    assert.equal(response.data.contextId, 'replenishment');
    responses.push(response);
  }
  const asked = await request('/v1/ask', { subject: 'admin', body: { question: '补货和质量情况' } });
  assert.deepEqual(Object.keys(asked.data.options[0]), ['contextId', 'contextName', 'plant', 'plantName']);
  responses.push(asked);
  for (const { data } of responses) assert.doesNotMatch(JSON.stringify(data), /"domain(s|Id|Name)?":/);
  assert.equal(traces.findLast(({ action }) => action === 'manifest').contextId, 'replenishment');
  assert.doesNotMatch(JSON.stringify(traces), /"domain(s|Id|Name)?":/);
});

test('cross-domain and cross-factory scopes, spoofed headers and token claims cannot extend grants', async t => {
  const { request, traces } = await service(t);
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
  error(await request(manifestPath, { subject: 'planner-south' }), 403, 'FORBIDDEN');
  error(await request('/v1/ask', { subject: 'unknown-user', body: { question: east } }), 403, 'FORBIDDEN');
  error(await request('/v1/ask', { bearer, headers, body: { question: east, contextId: 'quality' } }), 403, 'FORBIDDEN');
  assert.equal((await request('/v1/ask', { bearer, body: { question: '缺口是多少？', contextId: 'replenishment' } })).data.plant, 'EAST');
  const allowed = await request('/v1/ask', { bearer, headers, body: { question: east } });
  assert.equal(allowed.data.plant, 'EAST');
});

test('draft preview requires editor or admin and binds independent candidate and scope', async t => {
  const { request } = await service(t);
  const body = { question: east, candidateId: 'replenishment-draft' };
  for (const subject of ['planner-east', 'reviewer-east', 'publisher-east', 'planner-south']) {
    error(await request(preview, { subject, body }), 403, 'FORBIDDEN');
  }
  error(await request('/v1/ask', { subject: 'planner-east', body }), 403, 'FORBIDDEN');
  error(await request('/v1/ask', { subject: 'editor-east', body }), 403, 'FORBIDDEN');
  const result = await request(preview, { subject: 'editor-east', body });
  assert.equal(result.status, 200);
  assert.equal(result.data.view, 'preview');
  assert.equal(result.data.candidateId, 'replenishment-draft');
  assert.equal(result.data.releaseId, 'replenishment-draft.1');
  assert.equal(result.data.numbers.shortage, 0);
  assert.equal(result.data.numbers.stock, 80);
  error(await request(preview, { subject: 'editor-east', body: { ...body, candidateId: 'replenishment-2026-12-26.1' } }), 404, 'NOT_FOUND');
  error(await request(preview, { subject: 'editor-east', body: { ...body, question: '华南补货缺口' } }), 403, 'FORBIDDEN');
  error(await request(preview, { subject: 'admin', body: { ...body, question: '华东和华南补货缺口' } }), 403, 'FORBIDDEN');
  error(await request('/v1/contexts/replenishment/candidates', { subject: 'planner-east' }), 403, 'FORBIDDEN');
  const candidate = await request('/v1/contexts/replenishment/candidates/replenishment-draft', { subject: 'reviewer-east' });
  assert.equal(candidate.data.manifest.state, 'candidate');
  error(await request('/v1/contexts/replenishment/candidates/replenishment-draft/publish',
    { subject: 'reviewer-east', body: {} }), 403, 'FORBIDDEN');
  error(await request('/v1/contexts/replenishment/candidates/replenishment-draft/publish',
    { subject: 'publisher-east', body: {} }), 501, 'NOT_IMPLEMENTED');
});

test('scope and result categories distinguish ambiguity, no release, no records, zero and invalid input', async t => {
  const { request } = await service(t);
  const admin = question => request('/v1/ask', { subject: 'admin', body: { question } });
  const eastAsk = question => request('/v1/ask', { subject: 'planner-east', body: { question } });
  assert.equal((await admin('华南补货和质量检验')).data.options.length, 2);
  const unmatched = await eastAsk('今天星期几？');
  assert.equal(unmatched.data.status, 'clarification_required');
  assert.doesNotMatch(JSON.stringify(unmatched.data), /质量|SOUTH/);
  error(await admin('华南补货缺口'), 409, 'NO_ACTIVE_RELEASE');
  assert.equal((await eastAsk('组件 C 缺口')).data.status, 'no_records');
  assert.equal((await eastAsk('组件 B 缺口')).data.numbers.shortage, 0);
  error(await eastAsk(''), 400, 'BAD_REQUEST');
});

test('manifests bind source, artifact and evidence revisions and require an independent reviewer', async t => {
  const { request } = await service(t);
  const { data } = await request(manifestPath, { subject: 'publisher-east' });
  // Release digests cover the stored domainId key, which the API shows as contextId.
  const { contextId, ...published } = data.manifest;
  const manifest = { ...published, domainId: contextId };
  assert.equal(contextId, 'replenishment');
  assert.equal(data.releaseId, manifest.releaseId);
  assert.equal(manifest.state, 'effective');
  checkManifest(manifest);
  assert.match(manifest.t1References.vocbench.sealedShard, /^version-/);
  assert.equal(manifest.t1References.rdf4j.engineVersion, '5.3.2');
  assert.match(manifest.t1References.cube.modelSha256, /^[a-f0-9]{64}$/);
  const badApproval = structuredClone(manifest);
  badApproval.governance.approvals[0].reviewer = badApproval.governance.submittedBy;
  assert.throws(() => checkManifest(badApproval), /evidence/);
  const badDigest = structuredClone(manifest);
  badDigest.mapping.sha256 = '0'.repeat(64);
  assert.throws(() => checkManifest(badDigest), /evidence/);
  const absentEvidence = structuredClone(manifest);
  absentEvidence.governance.validation = null;
  assert.throws(() => checkManifest(absentEvidence), /Invalid release manifest/);
});

test('in-flight execution keeps the captured release and mixed tool revisions fail closed', async t => {
  const registry = loadRegistry();
  let active = registry.getManifest('replenishment-2026-12-26.1');
  let failEvidence = false;
  const { request } = await service(t, {
    registry: { catalog: registry.catalog, getManifest: () => active },
    execute: async input => {
      const result = queryFixture(input);
      active = { ...registry.getManifest('replenishment-2026-12-26.1'), releaseId: 'replenishment-2026-12-26.2' };
      await new Promise(resolve => setImmediate(resolve));
      if (failEvidence) result.evidence[0].revision = 'wrong-revision';
      return result;
    }
  });
  const published = await request('/v1/ask', { subject: 'planner-east', body: { question: east } });
  assert.equal(published.data.releaseId, 'replenishment-2026-12-26.1');
  assert.equal(published.data.numbers.shortage, 40);
  failEvidence = true;
  error(await request('/v1/ask', { subject: 'planner-east', body: { question: east } }), 503, 'TOOL_UNAVAILABLE');
});

const t4Path = '/v1/contexts/replenishment';
const dataOwner = 'data-owner-east';
const t4Column = (name, type = 'string') => ({ name, type, partitionKey: false });

function t4Fixture() {
  const scopes = new Map();
  const artifacts = new Map();
  const scopeKey = scope => scope.domainId + '/' + scope.plant;
  const key = (scope, kind, digest) => [scopeKey(scope), kind, digest].join('/');
  const store = {
    async load(scope) {
      return structuredClone(scopes.get(scopeKey(scope))
        ?? { etag: 0, state: { sequence: 0, sources: [], sops: [], operations: {} } });
    },
    async save(scope, etag, state) {
      const scopeId = scopeKey(scope);
      if ((scopes.get(scopeId)?.etag ?? 0) !== etag) return false;
      scopes.set(scopeId, { etag: etag + 1, state: structuredClone(state) });
      return true;
    },
    async putArtifact(scope, kind, digest, bytes) {
      const id = key(scope, kind, digest);
      if (artifacts.has(id)) assert.equal(artifacts.get(id), bytes);
      artifacts.set(id, bytes);
    },
    async getArtifact(scope, kind, digest) {
      return artifacts.get(key(scope, kind, digest));
    }
  };
  let probeCount = 0;
  let denied = false;
  let columns = [t4Column('component_id'), t4Column('net_demand_7d_units', 'int')];
  const probe = async (_binding, audit) => {
    probeCount++;
    audit({ queryExecutionId: 'probe-' + probeCount, state: denied ? 'FAILED' : 'SUCCEEDED',
      reusedPreviousResult: false, dataScannedInBytes: denied ? 0 : 16 });
    return denied ? { readable: false, reason: 'query_failed' } : { readable: true, columns };
  };
  const binding = { database: 'sage_t4_replenishment', table: 'inventory' };
  const configured = [{ domainId: 'replenishment', plant: 'EAST', tables: [{ ...binding, dependencies: [
    { kind: 'mapping', id: 'inventory-inventory_snapshot', columns: ['component_id', 'net_demand_7d_units'] },
    { kind: 'metric', id: 'inventory.shortage_units', columns: ['net_demand_7d_units'] }
  ] }] }, { domainId: 'replenishment', plant: 'SOUTH', tables: [{ ...binding, table: 'inventory_south' }] }];
  return { binding, artifacts, counts: () => probeCount, deny: value => { denied = value; },
    change: value => { columns = value; },
    opts: { env: { ...env, SAGE_T4_BUCKET: 'local-t4', SAGE_T4_WORKGROUP: 'local-t4',
      SAGE_T4_BINDINGS_JSON: JSON.stringify(configured) }, t4Dependencies: { store, probe } } };
}

test('managed sources can be registered and read before the first release', async t => {
  const fixture = t4Fixture();
  const registry = loadRegistry();
  const catalog = { ...registry.catalog, domains: registry.catalog.domains.map(domain =>
    domain.id === 'replenishment' ? { ...domain, activeReleaseId: null } : domain) };
  const { request } = await service(t, { ...fixture.opts, registry: { ...registry, catalog } });
  error(await request(manifestPath, { subject: 'planner-east' }), 409, 'NO_ACTIVE_RELEASE');
  error(await request(t4Path + '/sources', { subject: 'planner-east' }), 403, 'FORBIDDEN');
  const read = () => request(t4Path + '/sources', { subject: dataOwner });
  const initial = await read();
  assert.equal(initial.status, 200);
  assert.deepEqual(initial.data.managedSources, []);
  const registered = await request(t4Path + '/sources', { subject: dataOwner, body: {
    operationId: 'first-source', sourceBinding: { id: 'inventory-east', ...fixture.binding }
  } });
  assert.equal(registered.status, 200);
  const after = await read();
  assert.deepEqual(after.data.managedSources, [registered.data.source]);
  assert.deepEqual(after.data.sources, []);
});

test('T4 filters source authorization, records real probe outcomes and serializes concurrent revisions', async t => {
  const fixture = t4Fixture();
  const { request, traces } = await service(t, fixture.opts);
  const get = (tail, subject = dataOwner) => request(t4Path + tail, { subject });
  const post = (tail, body, subject = dataOwner) => request(t4Path + tail, { subject, body });
  const bind = (operationId, options = {}) => ({ operationId, sourceBinding: { id: 'inventory-east', ...fixture.binding, ...options } });
  const scan = '/sources/inventory-east/scan';
  error(await get('/source-options', 'planner-east'), 403, 'FORBIDDEN');
  error(await post('/sources', bind('unauthorized'), 'editor-east'), 403, 'FORBIDDEN');
  error(await post('/sources', bind('other-scope', { table: 'inventory_south' })), 403, 'FORBIDDEN');
  error(await post('/sources', bind('other-db', { database: 'unconfigured' })), 403, 'FORBIDDEN');
  error(await post('/sources', bind('sql', { table: 'inventory; select 1' })), 400, 'BAD_REQUEST');
  assert.equal(fixture.counts(), 0);
  assert.deepEqual((await get('/source-options', 'editor-east')).data.databases,
    [{ name: fixture.binding.database, tables: ['inventory'] }]);

  const initial = await post('/sources', bind('register-1'));
  assert.equal(initial.status, 200);
  assert.equal(initial.data.source.sourceRevision, 1);
  assert.equal(initial.data.source.scan.readable, true);
  assert.ok(traces.find(trace => trace.requestId === initial.data.requestId).t4Probes[0].dataScannedInBytes > 0);

  const list = await get('/sources', 'editor-east');
  assert.ok(list.data.sources.length && list.data.sops.length);
  assert.deepEqual(list.data.managedSources, [initial.data.source]);
  assert.deepEqual(list.data.managedSops, []);

  fixture.change([t4Column('component_id'), t4Column('planned_demand_7d_units', 'int')]);
  const requestBody = { operationId: 'scan-2', expectedSourceRevision: 1 };
  const results = await Promise.all([post(scan, requestBody), post(scan, requestBody)]);
  for (const result of results) {
    assert.equal(result.status, 200);
    assert.equal(result.data.source.sourceRevision, 2);
    assert.deepEqual(result.data.source.scan.changes.possibleRenames,
      [{ from: 'net_demand_7d_units', to: 'planned_demand_7d_units', basis: 'same_type_and_partition_role' }]);
    assert.deepEqual(result.data.source.scan.impact.map(item => item.id),
      ['inventory-inventory_snapshot', 'inventory.shortage_units']);
  }
  assert.equal(results.filter(({ data }) => data.replayed).length, 1);
  error(await post(scan, { operationId: 'scan-2', expectedSourceRevision: 2 }), 409, 'OPERATION_CONFLICT');
  error(await post(scan, { operationId: 'stale', expectedSourceRevision: 1 }), 409, 'REVISION_CONFLICT');

  fixture.deny(true);
  const denied = await post(scan, { operationId: 'scan-3', expectedSourceRevision: 2 });
  assert.equal(denied.status, 200);
  assert.equal(denied.data.source.sourceRevision, 3);
  assert.deepEqual(denied.data.source.scan, { status: 'unreadable', readable: false, reason: 'query_failed',
    checkedAt: denied.data.source.scan.checkedAt, columns: [], changes: null, impact: [] });
  assert.equal((await get('/sources')).data.managedSources[0].scan.readable, false);
  const calls = fixture.counts();
  const replay = await post(scan, requestBody);
  assert.equal(fixture.counts(), calls);
  assert.equal(replay.data.operationSourceRevision, 2);
  assert.equal(replay.data.source.scan.readable, false);
  assert.deepEqual((await get('/source-options')).data.databases, []);
  fixture.deny(false);
  const recovered = await post(scan, { operationId: 'scan-4', expectedSourceRevision: 3 });
  assert.equal(recovered.data.source.scan.readable, true);
  assert.deepEqual(recovered.data.source.scan.changes, { added: [], removed: [], changed: [], possibleRenames: [] });
});

test('T4 SOP revision manifests resolve their own original bytes and clause index across app restarts', async t => {
  const fixture = t4Fixture();
  const { request, traces } = await service(t, fixture.opts);
  const id = 'replenishment-sop';
  const write = (operationId, expectedRevision, text, subject = dataOwner) => request(t4Path + '/sops', { subject,
    body: { operationId, sop: { id, title: '补货 SOP', text, expectedRevision } } });
  const oldText = '内部前言\r\n## 4.2 华东库存\r\n历史条款。\r\n';
  const newText = '第4.2条 华东库存\n新条款。\n\n5. 审核\n核对记录。';
  const source = await request(t4Path + '/sources', { subject: dataOwner,
    body: { operationId: 'source-1', sourceBinding: { id: 'inventory-east', ...fixture.binding } } });
  assert.equal(source.status, 200);
  error(await write('forbidden', null, oldText, 'editor-east'), 403, 'FORBIDDEN');
  error(await write('no-clauses', null, '非编号正文'), 400, 'BAD_REQUEST');
  error(await write('duplicate', null, '4.2 条款\n4.2 重复'), 400, 'BAD_REQUEST');
  error(await write('huge', null, '4.2 条款\n' + '大'.repeat(24000)), 413, 'BODY_TOO_LARGE');
  const first = await write('sop-1', null, oldText);
  assert.equal((await request(t4Path + '/sources/inventory-east/scan', { subject: dataOwner,
    body: { operationId: 'source-2', expectedSourceRevision: 1 } })).status, 200);
  const second = await write('sop-2', 1, newText);
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.deepEqual(second.data.sop.revisions.map(({ revision }) => revision), [2, 1]);
  assert.notEqual(first.data.sop.contentSha256, second.data.sop.contentSha256);
  assert.equal((await write('sop-1', null, oldText)).data.replayed, true);
  error(await write('stale', 1, oldText), 409, 'REVISION_CONFLICT');

  const restarted = await service(t, fixture.opts);
  const history = revision => t4Path + '/sops/' + id + '/revisions/' + revision;
  const old = await restarted.request(history(1), { subject: 'editor-east' });
  const next = await restarted.request(history(2), { subject: 'editor-east' });
  error(await restarted.request(history(3), { subject: 'editor-east' }), 404, 'NOT_FOUND');
  error(await restarted.request(history(1), { subject: 'planner-east' }), 403, 'FORBIDDEN');
  assert.equal(old.data.sop.text, oldText);
  assert.equal(next.data.sop.text, newText);
  assert.deepEqual(old.data.sop.clauses, [{ number: '4.2', heading: '华东库存', text: '历史条款。', line: 2 }]);
  assert.equal(next.data.sop.clauses[0].text, '新条款。');
  assert.equal(next.data.sop.clauses[1].number, '5');
  for (const { data } of [old, next]) {
    assert.equal(data.manifest.sops[0].revision, data.sop.revision);
    assert.equal(data.manifest.sops[0].contentSha256, data.sop.contentSha256);
    assert.equal(data.manifest.id, data.sop.manifestId);
    assert.equal(data.manifest.kind, 't4-source-artifacts');
  }
  assert.notEqual(old.data.manifest.id, next.data.manifest.id);
  assert.equal(old.data.manifest.sources[0].sourceRevision, 1);
  assert.equal(next.data.manifest.sources[0].sourceRevision, 2);
  assert.notEqual(old.data.manifest.sources[0].sha256, next.data.manifest.sources[0].sha256);
  assert.doesNotMatch(JSON.stringify(traces), /历史条款|新条款|补货 SOP/);

  const indexedArtifact = 'replenishment/EAST/clauses/' + old.data.manifest.sops[0].clausesSha256;
  fixture.artifacts.set(indexedArtifact, '[]');
  error(await restarted.request(history(1), { subject: 'editor-east' }), 503, 'TOOL_UNAVAILABLE');
  assert.equal((await restarted.request(history(2), { subject: 'editor-east' })).status, 200);
});

test('T5 connects scoped staging, independent review, fixed-shard export and history', async t => {
  const fixture = t4Fixture();
  const domain = '/v1/contexts/replenishment';
  const root = domain + '/ontologies/workspaces';
  const path = root + '/EAST';
  const editor = 'editor-east';
  const reviewer = 'reviewer-east';
  const project = 't5-unit-project';
  const authorIri = 'https://example.invalid/users/editor';
  const reviewerIri = 'https://example.invalid/users/reviewer';
  const prefix = 'https://example.invalid/t5/';
  const memory = new Map();
  const artifacts = new Map();
  let failArchiveCommit = true;
  const store = {
    async load({ plant, project, candidateId }) {
      return structuredClone(memory.get(plant) ?? { etag: 0, state: { project, candidateId, current: { revision: 0, status: 'draft',
        author: null, mapping: null, review: null, artifact: null, staged: [], stagedAuthorIri: null, submission: null },
      history: [], operations: {}, intent: null } });
    },
    async save({ plant }, etag, state) {
      if ((memory.get(plant)?.etag ?? 0) !== etag) return false;
      if (state.current.status === 'exported' && failArchiveCommit) {
        failArchiveCommit = false;
        throw new Error('simulated revision commit timeout');
      }
      memory.set(plant, structuredClone({ etag: etag + 1, state }));
      return true;
    },
    async putArtifact({ plant }, kind, digest, bytes) {
      const key = [plant, kind, digest].join('/');
      if (artifacts.has(key)) assert.deepEqual(artifacts.get(key), bytes);
      artifacts.set(key, bytes);
      return bytes;
    },
    async getArtifact({ plant }, kind, digest) {
      return artifacts.get([plant, kind, digest].join('/'));
    }
  };
  let pending = [];
  let remoteCalls = 0;
  let exported = 0;
  let time = 1;
  const owl = Buffer.from('<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"/>');
  const sha256 = createHash('sha256').update(owl).digest('hex');
  const add = iri => {
    pending.push({ id: prefix + 'commit-' + ++remoteCalls, authorIri,
      additions: [{ subject: iri, predicate: prefix + 'type', object: prefix + 'Class' }], removals: [],
      patchSha256: createHash('sha256').update(iri).digest('hex') });
    return { changes: structuredClone(pending) };
  };
  const adapter = {
    browse: async ({ project: selected }) => {
      assert.equal(selected, project);
      return { classes: [{ iri: prefix + 'Sample' }], properties: [], relationships: [] };
    },
    pending: async () => ({ changes: structuredClone(pending) }),
    importOntology: async ({ actor }, { bytes, startWrite }) => {
      assert.equal(actor.subject, editor);
      assert.ok(Buffer.isBuffer(bytes));
      await startWrite();
      add(prefix + 'Imported');
      throw new Error('simulated response loss');
    },
    createClass: async (_context, { iri, startWrite }) => {
      await startWrite();
      return add(iri);
    },
    review: async ({ actor }, { editor: submitted, changeIds, decision, reviewId, journal, saveJournal }) => {
      assert.equal(actor.subject, reviewer);
      assert.equal(submitted.subject, editor);
      if (!journal) {
        assert.deepEqual(changeIds, pending.map(change => change.id));
        await saveJournal({ reviewId, decision, editorIri: authorIri, reviewerIri, changes: pending });
        pending = [];
        if (decision === 'approved') throw new Error('simulated failure after approval');
        return { approvals: [], version: null };
      }
      assert.deepEqual(journal.changes.map(change => change.id), changeIds);
      assert.equal(journal.reviewId, reviewId);
      return { approvals: [{ id: prefix + 'approval' }], version: { project, versionId: reviewId,
            shardName: 'version-' + reviewId, repositoryId: 'version-' + reviewId, editable: false } };
    },
    exportOntology: async (_context, { version }) => {
      exported++;
      assert.equal(version.editable, false);
      assert.equal(version.shardName, 'version-' + version.versionId);
      return { bytes: owl, sha256, mediaType: 'application/rdf+xml' };
    }
  };
  const options = { ...fixture.opts, env: { ...fixture.opts.env,
    SAGE_T5_BUCKET: 'local-t5', SAGE_T5_WORKSPACES_JSON: JSON.stringify([{ domainId: 'replenishment', plant: 'EAST', project }]) },
    t5Dependencies: { store, adapter, now: () => time, intentMs: 10 } };
  const firstService = await service(t, options);
  let { request } = firstService;
  const get = (suffix = '', subject = editor) => request(path + suffix, { subject });
  const write = (action, expectedRevision, extra = {}, subject = editor, operationId = action + '-' + expectedRevision) =>
    request(path + '/' + action, { subject, method: action === 'mapping' ? 'PUT' : 'POST',
      body: { operationId, expectedRevision, ...extra } });

  error(await request(root, { subject: 'planner-east' }), 403, 'FORBIDDEN');
  error(await request(root + '/SOUTH', { subject: editor }), 403, 'FORBIDDEN');
  error(await request(root.replace('replenishment', 'quality'), { subject: editor }), 403, 'FORBIDDEN');
  assert.equal((await request(root, { subject: editor })).data.workspaces[0].project, project);
  assert.equal((await get()).data.graph.classes[0].iri, prefix + 'Sample');
  assert.match((await write('editor', 0)).data.editor.url, /workspaces\/EAST\/editor\?context=replenishment$/);

  const registered = await request(domain + '/sources', { subject: 'data-owner-east', body: {
    operationId: 't5-register', sourceBinding: { id: 'inventory-east', ...fixture.binding }
  } });
  assert.equal(registered.status, 200);
  const mapping = {
    turtle: '@prefix rr: <http://www.w3.org/ns/r2rml#> . <https://example.invalid/map> a rr:TriplesMap; ' +
      'rr:logicalTable [ rr:tableName "inventory" ]; rr:subjectMap [ rr:template "https://example.invalid/{component_id}" ].',
    bindings: [{ sourceId: 'inventory-east', sourceRevision: 1, columns: ['component_id'] }]
  };
  error(await write('mapping', 0, { mapping: { ...mapping,
    turtle: mapping.turtle.replace('inventory', 'unauthorized') } }), 409, 'INVALID_MAPPING_BINDING');
  error(await write('mapping', 0, { mapping: { ...mapping,
    turtle: mapping.turtle.replace('rr:tableName "inventory"', 'rr:sqlQuery "SELECT * FROM inventory"') } }), 400, 'BAD_REQUEST');
  const mappingSaved = await write('mapping', 0, { mapping });
  assert.equal(mappingSaved.data.workspace.mapping.revision, 1);
  const artifact = { format: 'turtle', text: '<https://example.invalid/t5/Imported> a <http://www.w3.org/2002/07/owl#Class> .' };
  error(await write('import', 1, { artifact }), 503, 'TOOL_UNAVAILABLE');
  error(await write('submit', 1), 409, 'WORKFLOW_BUSY');
  const secondService = await service(t, options);
  request = secondService.request;
  time += 10;
  assert.equal((await write('import', 1, { artifact })).data.workspace.revision, 2);
  assert.equal(remoteCalls, 1);
  assert.equal((await write('submit', 2)).data.workspace.status, 'pending_review');
  assert.equal((await get('/diff', reviewer)).data.diff.commits[0].iri, prefix + 'commit-1');
  error(await write('review', 3, { decision: 'approved' }), 403, 'FORBIDDEN');
  error(await write('review', 3, { decision: 'changes_requested' }, reviewer), 400, 'BAD_REQUEST');
  const returned = await write('review', 3, { decision: 'changes_requested', reason: 'Please fix the class.' }, reviewer);
  assert.equal(returned.data.workspace.review.reason, 'Please fix the class.');
  assert.equal((await write('edit', 4, { edit: { kind: 'createClass', iri: prefix + 'Revised' } })).status, 200);
  assert.equal((await write('submit', 5)).data.workspace.status, 'pending_review');
  fixture.deny(true);
  error(await write('review', 6, { decision: 'approved' }, reviewer), 409, 'INVALID_MAPPING_BINDING');
  fixture.deny(false);
  error(await write('review', 6, { decision: 'approved' }, reviewer), 503, 'TOOL_UNAVAILABLE');
  error(await write('export', 6), 409, 'WORKFLOW_BUSY');
  time += 10;
  assert.deepEqual((await write('review', 6, { decision: 'approved' }, reviewer)).data.workspace.review.approvalIris,
    [prefix + 'approval']);
  error(await write('export', 7), 503, 'TOOL_UNAVAILABLE');
  const archive = await write('export', 7);
  assert.equal(archive.data.workspace.artifact.sha256, sha256);
  assert.equal((await write('export', 7)).data.replayed, true);
  assert.equal((await write('export', 8)).data.replayed, true);
  assert.equal(exported, 1);
  const digest = await get('/artifacts/' + sha256, reviewer);
  assert.deepEqual(Buffer.from(digest.data.owlBase64, 'base64'), owl);
  assert.equal(digest.data.revisions[0].mapping.revision, 1);
  assert.equal(digest.data.mappings[0].turtle, mapping.turtle);
  assert.equal((await get('/history')).data.history.length, 8);
  assert.equal((await write('edit', 8, { edit: { kind: 'createClass', iri: prefix + 'NewCycle' } }, 'admin')).status, 200);
  assert.equal((await write('submit', 9, {}, 'admin')).status, 200);
  error(await write('review', 10, { decision: 'approved' }, 'admin'), 403, 'FORBIDDEN');
  const manifest = await request(manifestPath, { subject: editor });
  assert.equal(manifest.data.releaseId, 'replenishment-2026-12-26.1');
  assert.ok(!JSON.stringify([...firstService.traces, ...secondService.traces]).includes('Please fix the class.'));
});

test('T6 scopes quality batches, retains reports, and blocks stale or unqualified release requests', async t => {
  const fixture = t4Fixture();
  const root = t4Path + '/candidates/ontology';
  const validation = root + '/validation';
  const quality = 'quality-owner-east';
  const publishedRelease = 'replenishment-2026-12-26.1';
  const hash = value => createHash('sha256').update(value).digest('hex');
  const rulesSha256 = hash('rules');
  const owl = Buffer.from('sealed owl');
  const mappingTurtle = 'sealed mapping';
  const mapping = { revision: 7, sha256: hash(mappingTurtle), bindings: [
    { sourceId: 'inventory-east', sourceRevision: 1, columns: ['component_id'] }
  ] };
  const artifact = { sha256: hash(owl), project: 't6-unit-project', versionId: 'fixed-version' };
  const sealed = { revision: 10, status: 'exported', mapping, artifact };
  let current = sealed;
  const ontologyStore = {
    async load() {
      return { state: { project: artifact.project, candidateId: 'ontology', current, intent: null } };
    },
    async getArtifact(_scope, kind, key) {
      assert.equal(key, kind === 'owl' ? hash(JSON.stringify([artifact.project, artifact.versionId])) : mapping.sha256);
      return kind === 'owl' ? owl : mappingTurtle;
    }
  };

  let state = { revision: 0, pending: null, reports: [], operations: {} };
  let etag = 0;
  let loseCompletionResponse = false;
  const artifacts = new Map();
  const reportStore = {
    async load({ plant }) {
      assert.equal(plant, 'EAST/ontology');
      return { state: structuredClone(state), etag };
    },
    async save(_scope, expected, next) {
      if (etag !== expected) return false;
      etag++;
      state = structuredClone(next);
      if (loseCompletionResponse && !state.pending) {
        loseCompletionResponse = false;
        throw new Error('simulated response loss after commit');
      }
      return true;
    },
    async putArtifact(_scope, _kind, digest, body) {
      if (artifacts.has(digest)) assert.equal(artifacts.get(digest), body);
      artifacts.set(digest, body);
    },
    async getArtifact(_scope, _kind, digest) { return artifacts.get(digest); }
  };

  let samples = 0;
  let rowData = 'initial';
  let validatorResult = 'passed';
  let releaseSampler;
  let samplerStarted;
  let denySample = false;
  const sampler = async ({ domainId, plant, source, sampleId }, audit) => {
    samples++;
    const queryExecutionId = 'unit-execution-' + samples;
    audit({ queryExecutionId, state: denySample ? 'FAILED' : 'SUCCEEDED' });
    if (denySample) throw Object.assign(new Error('private AWS response'), { code: 'T6_SOURCE_UNREADABLE' });
    if (sampleId === 'empty') throw Object.assign(new Error('empty'), { code: 'T6_SAMPLE_EMPTY' });
    if (releaseSampler) {
      samplerStarted();
      await releaseSampler;
    }
    const rows = [{ id: 'synthetic', validFrom: rowData }];
    return { rows, evidence: { domainId, plant, sourceId: source.id, sourceRevision: source.sourceRevision,
      database: source.database, table: source.table, snapshotId: sampleId, sampleCount: 1, sampleLimit: 100,
      snapshotAt: '2026-06-15T01:00:00.000Z', queriedAt: '2026-06-15T01:02:00.000Z',
      sampleSha256: hash(JSON.stringify(rows)), queryExecutionId } };
  };
  const validator = async ({ owlBytes, owlSha256, mappingTurtle: turtle, mappingSha256 }) => {
    assert.deepEqual(owlBytes, owl);
    assert.equal(owlSha256, artifact.sha256);
    assert.equal(turtle, mappingTurtle);
    assert.equal(mappingSha256, mapping.sha256);
    const issues = validatorResult === 'failed' ? [
      { object: 'https://example.org/synthetic', path: 'https://example.org#validTo',
        rule: 'http://www.w3.org/ns/shacl#MinCountConstraintComponent', sourceField: 'valid_to' }
    ] : [];
    return { conforms: issues.length === 0, targetCount: validatorResult === 'no-targets' ? 0 : 1,
      issues, rulesSha256 };
  };
  const options = { ...fixture.opts, env: { ...fixture.opts.env,
    SAGE_T5_BUCKET: 'local-t5', SAGE_T5_WORKSPACES_JSON: JSON.stringify([
      { domainId: 'replenishment', plant: 'EAST', project: artifact.project }]),
    SAGE_T6_BUCKET: 'local-t6', SAGE_T6_CANDIDATES_JSON: JSON.stringify([
      { domainId: 'replenishment', plant: 'EAST', candidateId: 'ontology', sourceId: 'inventory-east',
        sampleIds: ['fixed', 'empty'], defaultSampleId: 'fixed' }])
  }, t5Dependencies: { store: ontologyStore, adapter: {} },
  t6Dependencies: { store: reportStore, sampler, validator, rulesSha256 } };
  const first = await service(t, options);
  let request = first.request;
  const publish = (subject = 'publisher-east', body = {}) => request(root + '/publish', { subject, body });
  const run = (operationId, expectedRevision, extra = {}, subject = quality) =>
    request(validation, { subject, body: { operationId, expectedRevision, ...extra } });
  const get = (path = validation, subject = 'editor-east') => request(path, { subject });

  assert.equal((await get(t4Path + '/validation')).data.validationCandidates[0].gateStatus, 'missing');
  assert.equal((await get(t4Path + '/candidates')).data.candidates.find(item => item.candidateId === 'ontology').validationManaged, true);
  error(await publish(), 409, 'VALIDATION_REQUIRED');
  error(await request(t4Path + '/candidates/replenishment-draft/publish',
    { subject: 'publisher-east', body: {} }), 409, 'VALIDATION_REQUIRED');
  error(await request(t4Path + '/candidates/missing/publish', { subject: 'publisher-east', body: {} }), 404, 'NOT_FOUND');
  error(await publish(quality), 403, 'FORBIDDEN');
  error(await run('editor-forbidden', 0, {}, 'editor-east'), 403, 'FORBIDDEN');
  error(await run('other-scope', 0, {}, 'quality-owner-south'), 403, 'FORBIDDEN');
  error(await run('unmapped-sample', 0, { sampleId: 'injected' }), 400, 'BAD_REQUEST');
  error(await run('spoof', 0, { plant: 'SOUTH' }), 403, 'FORBIDDEN');
  assert.equal((await request(t4Path + '/sources', { subject: dataOwner, body: {
    operationId: 't6-registered', sourceBinding: { id: 'inventory-east', ...fixture.binding }
  } })).status, 200);
  let allowSample;
  releaseSampler = new Promise(resolve => { allowSample = resolve; });
  const started = new Promise(resolve => { samplerStarted = resolve; });
  const running = run('same-operation', 0);
  await started;
  error(await run('same-operation', 0), 409, 'VALIDATION_BUSY');
  error(await publish(), 409, 'VALIDATION_BUSY');
  assert.equal((await get()).data.candidate.gateStatus, 'running');
  releaseSampler = null;
  allowSample();
  const pass = await running;
  assert.equal(pass.status, 200);
  assert.equal(pass.data.report.status, 'passed');
  assert.equal(pass.data.report.input.source.revision, 1);
  assert.equal(pass.data.report.input.ontology.revision, 10);
  assert.equal(pass.data.report.input.mapping.sha256, mapping.sha256);
  assert.equal(pass.data.report.input.sample.range.limit, 100);
  const passedId = pass.data.report.reportId;
  assert.equal((await run('same-operation', 0)).data.report.reportId, passedId);
  assert.equal(samples, 1);
  error(await run('same-operation', 0, { sampleId: 'empty' }), 409, 'OPERATION_CONFLICT');
  error(await run('stale-client', 0), 409, 'REVISION_CONFLICT');
  error(await publish(), 501, 'NOT_IMPLEMENTED');
  assert.equal(first.traces.at(-1).t6.gate, 'passed');
  assert.equal(samples, 2);

  rowData = 'different-row-with-the-same-structure';
  error(await publish(), 409, 'VALIDATION_STALE');
  assert.equal((await get()).data.candidate.gateStatus, 'stale');
  rowData = 'initial';
  error(await publish(), 409, 'VALIDATION_STALE');
  validatorResult = 'failed';
  const rejected = await run('failed', 1);
  assert.equal(rejected.data.report.status, 'failed');
  assert.equal(rejected.data.report.violations[0].sourceHref, '/advanced/sources/glue/inventory-east?context=replenishment');
  assert.match(rejected.data.report.violations[0].termHref, /\/artifacts\/[a-f0-9]{64}\?context=replenishment$/);
  error(await publish(), 409, 'VALIDATION_FAILED');

  const empty = await run('empty', 2, { sampleId: 'empty' });
  assert.equal(empty.data.report.status, 'error');
  assert.equal(empty.data.report.error.code, 'EMPTY_SAMPLE');
  assert.equal(empty.data.report.sampleCount, 0);
  assert.equal(empty.data.report.input.sample.snapshotId, 'empty');
  error(await publish(), 409, 'VALIDATION_FAILED');

  validatorResult = 'no-targets';
  assert.equal((await run('no-targets', 3)).data.report.error.code, 'NO_TARGETS');
  denySample = true;
  assert.equal((await run('unreadable', 4)).data.report.error.code, 'SOURCE_UNAVAILABLE');
  assert.doesNotMatch(JSON.stringify(first.traces), /private AWS response|different-row/);
  denySample = false;
  validatorResult = 'passed';
  loseCompletionResponse = true;
  error(await run('lost', 5), 503, 'TOOL_UNAVAILABLE');
  const restarted = await service(t, options);
  request = restarted.request;
  assert.equal((await run('lost', 5)).data.replayed, true);
  assert.deepEqual((await get(validation + '/' + passedId)).data.report, pass.data.report);
  assert.equal((await get()).data.batches.length, 6);
  error(await get(validation + '/' + passedId, 'quality-owner-south'), 403, 'FORBIDDEN');
  assert.equal((await get(manifestPath)).data.releaseId, publishedRelease);

  current = { ...sealed, revision: sealed.revision + 1 };
  assert.equal((await get()).data.candidate.gateStatus, 'stale');
  error(await publish(), 409, 'VALIDATION_STALE');
  assert.equal((await run('new-ontology-version', 6)).data.report.status, 'passed');
  assert.equal((await request(t4Path + '/sources/inventory-east/scan', { subject: dataOwner,
    body: { operationId: 't6-rescan', expectedSourceRevision: 1 } })).status, 200);
  error(await publish(), 409, 'VALIDATION_STALE');
  assert.equal((await run('new-source-revision', 7)).data.report.error.code, 'SOURCE_UNAVAILABLE');
});

test('T7 shares pinned Cube results across planner and BI, keeps drafts separate, and fails closed', async t => {
  const fixture = t4Fixture();
  const registry = loadRegistry();
  const active = registry.getManifest('replenishment-2026-12-26.1');
  const draft = registry.getManifest('replenishment-draft.1');
  const revision = '7'.repeat(64);
  const draftRevision = '8'.repeat(64);
  const current = { id: active.scope.snapshotId, dataAsOf: active.scope.dataAsOf };
  const older = { id: 'east-2026-06-14', dataAsOf: '2026-06-14T01:00:00.000Z' };
  fixture.change(['inventory_snapshot_id', 'snapshot_id', 'plant_id', 'component_id', 'snapshot_at_utc',
    'stock_units', 'demand_units', 'scheduled_receipt_units'].map(name => t4Column(name)));
  const calls = [];
  const makeRow = ({ component, stock, available = stock, demand, shortage, affected, count = 1 }) => ({
    'inventory.plant': 'EAST', ...(component ? { 'inventory.component': component } : {}),
    'inventory.stock_units': String(stock), 'inventory.available_units': String(available),
    'inventory.demand_units': String(demand), 'inventory.shortage_units': String(shortage),
    'inventory.shortage_components': String(affected), 'inventory.record_count': String(count)
  });

  let corrupt;
  const fetcher = async (url, options) => {
    const [, sentRevision] = /\/v1\/revisions\/([a-f0-9]+)\/load$/.exec(url);
    assert.equal(url, 'http://cube.internal:14000/v1/revisions/' + sentRevision + '/load');
    assert.equal(options.redirect, 'error');
    const { requestId, ...scope } = JSON.parse(options.body);
    assert.match(requestId, /^[a-f0-9-]{36}$/);
    calls.push({ scope, requestId, sentRevision });
    const isDraft = sentRevision === draftRevision;
    const a = { component: 'A', stock: 80, available: isDraft ? 120 : 80, demand: 120, shortage: isDraft ? 0 : 40,
      affected: isDraft ? 0 : 1 };
    const b = { component: 'B', stock: 35, demand: 35, shortage: 0, affected: 0 };
    const summary = scope.snapshotId === older.id ? { stock: 0, demand: 500, shortage: 500, affected: 1 }
      : { stock: 115, available: a.available + 35, demand: 155, shortage: a.shortage, affected: a.affected, count: 2 };
    const data = scope.groupBy === 'plant' ? [makeRow(summary)]
      : [a, b].filter(row => !scope.component || row.component === scope.component).map(makeRow);
    const response = { revision: sentRevision, modelDigest: sentRevision, source: { ...fixture.binding }, scope, data };
    const header = corrupt?.(response) ?? sentRevision;
    return Response.json(response, { headers: { 'X-Cube-Model-Revision': header } });
  };
  const configuredEnv = { ...fixture.opts.env,
    SAGE_T7_CUBE_URL: 'http://cube.internal:14000', SAGE_T7_BINDINGS_JSON: JSON.stringify([{
      domainId: active.domainId, plant: 'EAST', sourceId: 'inventory-t7-east', ...fixture.binding,
      modelRevision: revision, definitionDigest: active.cubeModel.sha256,
      draftModelRevision: draftRevision, draftDefinitionDigest: draft.cubeModel.sha256,
      defaultSnapshotId: current.id, snapshots: [current, older]
    }]) };
  const { request, traces } = await service(t, { ...fixture.opts, env: configuredEnv, t7Dependencies: { fetcher } });
  const get = (tail, subject = 'planner-east') => request(t4Path + '/metrics' + tail, { subject });
  const query = (body, { subject = 'planner-east', draft = false, headers } = {}) =>
    request(t4Path + '/metrics' + (draft ? '/draft/query' : '/query'), { body, subject, headers });
  const catalog = (await get('')).data;
  assert.deepEqual(catalog.catalog.scopes, [{
    plant: 'EAST', defaultSnapshotId: current.id, snapshots: [current, older], modelRevision: revision, availableBasis: 'stock'
  }]);
  assert.equal(catalog.canPreviewDraft, false);
  assert.equal((await get('', 'metric-owner-east')).data.canPreviewDraft, true);
  const draftCatalog = (await get('/draft', 'metric-owner-east')).data;
  assert.equal(draftCatalog.catalog.scopes[0].modelRevision, draftRevision);
  assert.equal(draftCatalog.catalog.scopes[0].availableBasis, 'stock-and-scheduled-receipts');
  error(await get('/draft'), 403, 'FORBIDDEN');
  error(await query({}, { subject: 'bi-east', draft: true }), 403, 'FORBIDDEN');
  error(await query({}, { subject: 'planner-south' }), 403, 'FORBIDDEN');
  error(await query({}, { subject: 'data-owner-east' }), 403, 'FORBIDDEN');
  error(await request('/v1/ask', { subject: 'bi-east', body: { question: east } }), 403, 'FORBIDDEN');
  error(await query({ plant: 'SOUTH' }, { headers: { 'X-Sage-Role': 'admin', 'X-Sage-Plant': 'SOUTH' } }), 403, 'FORBIDDEN');
  error(await query({ plant: 'SOUTH' }, { subject: 'admin' }), 409, 'NO_ACTIVE_RELEASE');
  error(await query({ snapshotId: 'undisclosed-snapshot' }), 404, 'NOT_FOUND');
  error(await query({ component: 'A' }), 400, 'BAD_REQUEST');
  error(await query({ groupBy: ['plant'] }), 400, 'BAD_REQUEST');
  error(await query({ groupBy: 'component', component: 'A,B' }), 400, 'BAD_REQUEST');
  error(await query({ measures: ['inventory.shortage_units'] }), 400, 'BAD_REQUEST');
  error(await query({ candidateId: 'replenishment-draft' }), 403, 'FORBIDDEN');
  error(await query({ revision: draftRevision }), 403, 'FORBIDDEN');
  error(await query({}), 503, 'METRICS_SOURCE_UNAVAILABLE');
  assert.deepEqual(calls, []);
  const registered = await request(t4Path + '/sources', { subject: dataOwner, body: {
    operationId: 't7-register', sourceBinding: { id: 'inventory-t7-east', ...fixture.binding }
  } });
  assert.equal(registered.status, 200);
  const planner = (await query({})).data;
  const bi = (await query({}, { subject: 'bi-east', headers: { 'X-Cube-Model-Revision': draftRevision } })).data;
  assert.equal(planner.status, 'answered');
  assert.deepEqual(planner.rows, [{ plant: 'EAST', stockUnits: 115, availableUnits: 115, demandUnits: 155,
    shortageUnits: 40, shortageComponents: 1 }]);
  assert.deepEqual(bi.rows, planner.rows);
  assert.deepEqual(bi.provenance, planner.provenance);
  assert.equal(planner.provenance.definitionReleaseId, active.releaseId);
  assert.equal(planner.provenance.definitionContentSha256, active.contentSha256);
  assert.equal(planner.provenance.source.id, registered.data.source.id);
  assert.equal(planner.provenance.source.revision, 1);
  assert.match(planner.provenance.source.sha256, /^[a-f0-9]{64}$/);
  assert.deepEqual(calls[0], { requestId: planner.requestId, sentRevision: revision,
    scope: { plant: 'EAST', snapshotId: current.id, snapshotAt: current.dataAsOf, groupBy: 'plant' } });
  const t4 = configureSources(configuredEnv, registry.catalog, fixture.opts.t4Dependencies);
  const tool = configureMetrics(configuredEnv, registry, t4, { fetcher });
  const identity = { domainId: active.domainId, plant: 'EAST', snapshotId: current.id, requestId: planner.requestId };
  const grant = { domainId: active.domainId, plants: ['EAST'] };
  const agent = { ...identity, grants: [{ ...grant, role: 'planner' }] };
  const agentResult = await tool.runAgentTool(agent, {});
  assert.deepEqual(agentResult.rows, planner.rows);
  assert.deepEqual(agentResult.provenance, planner.provenance);
  await assert.rejects(tool.runAgentTool(agent, { snapshotId: older.id }), { code: 'BAD_REQUEST' });
  await assert.rejects(tool.runAgentTool({ ...identity, grants: [{ ...grant, role: 'bi_reader' }] }, {}), { code: 'FORBIDDEN' });
  const unbound = configureMetrics(configuredEnv, { ...registry, getManifest: () => draft }, t4, { fetcher });
  await assert.rejects(unbound.runAgentTool(agent, {}), { code: 'NO_ACTIVE_RELEASE' });

  const detail = (await query({ groupBy: 'component' })).data;
  assert.equal(detail.rows.length, 2);
  assert.deepEqual(detail.rows[0], { plant: 'EAST', component: 'A', stockUnits: 80, availableUnits: 80,
    demandUnits: 120, shortageUnits: 40, shortageComponents: 1 });
  assert.equal(detail.rows[1].component, 'B');
  assert.equal(detail.rows[1].shortageUnits, 0);
  assert.deepEqual(detail.provenance, planner.provenance);
  const empty = (await query({ groupBy: 'component', component: 'Z' })).data;
  assert.equal(empty.status, 'no_records');
  assert.deepEqual(empty.rows, []);
  assert.deepEqual(empty.provenance, planner.provenance);
  const historical = (await query({ snapshotId: older.id })).data;
  assert.equal(historical.rows[0].shortageUnits, 500);
  assert.equal(historical.dataAsOf, older.dataAsOf);
  const drafted = (await query({ groupBy: 'component', component: 'A' }, { subject: 'editor-east', draft: true })).data;
  assert.equal(drafted.view, 'draft');
  assert.equal(drafted.rows[0].availableUnits, 120);
  assert.equal(drafted.rows[0].shortageUnits, 0);
  assert.equal(drafted.provenance.modelRevision, draftRevision);
  assert.equal(drafted.provenance.definitionReleaseId, draft.releaseId);
  assert.equal((await query({})).data.rows[0].shortageUnits, 40);
  assert.deepEqual(traces.find(trace => trace.requestId === planner.requestId).metrics, {
    view: 'published', modelRevision: revision, modelDigest: revision,
    definitionReleaseId: active.releaseId, definitionContentSha256: active.contentSha256, sourceId: 'inventory-t7-east',
    sourceRevision: 1, sourceSha256: planner.provenance.source.sha256
  });

  for (const change of [
    () => draftRevision,
    response => { response.modelDigest = draftRevision; },
    response => { response.source.table = 'another_inventory'; },
    response => { response.scope.snapshotId = older.id; },
    response => { response.data[0]['inventory.plant'] = 'SOUTH'; },
    response => { response.data[0]['inventory.shortage_units'] = null; },
    response => { delete response.data[0]['inventory.record_count']; },
    response => { response.data.push(response.data[0]); }
  ]) {
    corrupt = change;
    error(await query({}), 503, 'TOOL_UNAVAILABLE');
  }
  corrupt = null;
  fixture.deny(true);
  const revoked = await request(t4Path + '/sources/inventory-t7-east/scan', { subject: dataOwner,
    body: { operationId: 't7-revoked', expectedSourceRevision: 1 } });
  assert.equal(revoked.data.source.scan.readable, false);
  const count = calls.length;
  error(await query({}), 503, 'METRICS_SOURCE_UNAVAILABLE');
  assert.equal(calls.length, count);
  const existing = (await request('/v1/ask', { subject: 'planner-east', body: { question: east } })).data;
  assert.equal(existing.mode, 'fixture');
  assert.equal(existing.releaseId, active.releaseId);
});

function t8Fixture() {
  const registry = loadRegistry();
  const baseline = registry.getManifest('replenishment-2026-12-26.1');
  const manifest = structuredClone(baseline);
  manifest.kind = 'product';
  manifest.releaseId = 'ontology';
  manifest.state = 'candidate';
  manifest.effectiveAt = null;
  manifest.governance.approvals = [];
  manifest.governance.submittedBy = { issuer, subject: 'editor-east' };
  const scope = { domainId: baseline.domainId, candidateId: 'ontology', plant: 'EAST' };
  const artifacts = new Map();
  let state;
  let etag = 0;
  let loseCommit = false;
  let interruptRead = false;
  const store = {
    async load() {
      if (interruptRead) {
        interruptRead = false;
        throw new Error('read response interrupted');
      }
      return { etag, state: structuredClone(state) };
    },
    async save(_scope, expected, next) {
      if (expected !== etag) return false;
      state = structuredClone(next);
      etag++;
      if (loseCommit && next.pointerVersion > 0) {
        loseCommit = false;
        interruptRead = true;
        throw new Error('write response interrupted');
      }
      return true;
    },
    async putArtifact(_scope, kind, id, value, { keepFirst } = {}) {
      const key = kind + '/' + id;
      if (artifacts.has(key)) {
        if (!keepFirst) assert.equal(artifacts.get(key), value);
      } else {
        artifacts.set(key, value);
      }
      return artifacts.get(key);
    },
    async getArtifact(_scope, kind, id) {
      return artifacts.get(kind + '/' + id);
    }
  };
  const adapter = {
    scopes: [scope],
    async prepare() {
      return { manifest, evidence: { materialSha256: 'a'.repeat(64), reportId: 'b'.repeat(64) } };
    },
    async verify() {},
    async execute({ manifest: pinned, plant, question }) {
      const result = queryFixture({ manifest: { ...pinned, kind: 'fixture' }, plant, question });
      return { ...result, answer: 'Pinned product' };
    }
  };
  return { registry, baseline, manifest, adapter, store, interrupt: () => { loseCommit = true; },
    options: { registry, t8Dependencies: { adapter, store } } };
}

const t8Path = t4Path + '/candidates/ontology';
const releasesPath = t4Path + '/releases';

async function prepareT8(request, suffix = 'one', pointerVersion = 0) {
  const prepared = await request(t8Path + '/prepare', { subject: 'editor-east',
    body: { operationId: 'prepare-' + suffix, expectedPointerVersion: pointerVersion } });
  assert.equal(prepared.status, 200);
  return prepared.data.prepared;
}

const reviewT8 = (request, preparationId, suffix = 'one', extra = {}) => request(t8Path + '/review', {
  subject: 'reviewer-east', body: { operationId: 'review-' + suffix, preparationId, decision: 'approved', ...extra }
});

const publishT8 = (request, preparationId, operationId, expectedPointerVersion = 0) => request(t8Path + '/publish', {
  subject: 'publisher-east', body: { operationId, preparationId, expectedPointerVersion }
});

test('T8 authorizes release evidence and writes, rejects stale inputs, and atomically recovers durable receipts', async t => {
  const fixture = t8Fixture();
  let verifyCount = 0;
  let verificationError;
  fixture.adapter.verify = async () => {
    verifyCount++;
    if (verificationError) fail(verificationError);
  };
  const { request } = await service(t, fixture.options);
  const get = (path, subject = 'publisher-east') => request(path, { subject });
  error(await get(releasesPath, 'planner-east'), 403, 'FORBIDDEN');
  error(await get(t8Path + '/release', 'planner-south'), 403, 'FORBIDDEN');
  error(await request(t8Path + '/prepare', { subject: 'reviewer-east',
    body: { operationId: 'forbidden', expectedPointerVersion: 0 } }), 403, 'FORBIDDEN');
  error(await request(t8Path + '/prepare', { subject: 'editor-east',
    body: { operationId: 'asserted', expectedPointerVersion: 0, approval: { actor: 'reviewer-east' } } }), 400, 'BAD_REQUEST');
  error(await publishT8(request, 'a'.repeat(64), 'not-prepared'), 409, 'RELEASE_PREPARATION_REQUIRED');

  const first = await prepareT8(request);
  error(await publishT8(request, first.preparationId, 'not-approved'), 409, 'RELEASE_APPROVAL_REQUIRED');
  error(await request(t8Path + '/review', { subject: 'editor-east',
    body: { operationId: 'forbidden-review', preparationId: first.preparationId, decision: 'approved' } }), 403, 'FORBIDDEN');
  const rejection = await reviewT8(request, first.preparationId, 'one', { decision: 'rejected', reason: 'Update the mapping.' });
  assert.equal(rejection.data.prepared.review.reason, 'Update the mapping.');
  assert.equal(rejection.data.prepared.approval, null);
  error(await reviewT8(request, first.preparationId, 'double'), 409, 'RELEASE_CONFLICT');

  const prepared = await prepareT8(request, 'two');
  assert.notEqual(prepared.preparationId, first.preparationId);
  error(await request(preview, { subject: 'editor-east', body: {
    question: east, candidateId: 'ontology', preparationId: first.preparationId } }), 409, 'RELEASE_STALE');
  const dry = await request(preview, { subject: 'editor-east', body: {
    question: east, candidateId: 'ontology', preparationId: prepared.preparationId } });
  assert.equal(dry.data.view, 'preview');
  assert.equal(dry.data.contentSha256, prepared.manifest.contentSha256);
  assert.equal((await reviewT8(request, prepared.preparationId, 'two')).data.prepared.approval.actor.subject, 'reviewer-east');

  verificationError = 'RELEASE_STALE';
  error(await publishT8(request, prepared.preparationId, 'publish-retry'), 409, 'RELEASE_STALE');
  assert.equal((await get(releasesPath)).data.activeReleaseId, fixture.baseline.releaseId);
  verificationError = 'TOOL_UNAVAILABLE';
  error(await publishT8(request, prepared.preparationId, 'publish-retry'), 503, 'TOOL_UNAVAILABLE');
  assert.deepEqual((await get(releasesPath)).data.history, []);
  verificationError = undefined;
  fixture.interrupt();
  error(await publishT8(request, prepared.preparationId, 'publish-retry'), 503, 'TOOL_UNAVAILABLE');

  const restarted = await service(t, fixture.options);
  const switched = (await restarted.request(releasesPath, { subject: 'publisher-east' })).data;
  assert.notEqual(switched.activeReleaseId, fixture.baseline.releaseId);
  assert.equal(switched.pointerVersion, 1);
  assert.equal(switched.history.length, 1);
  const rolledBack = await restarted.request(releasesPath + '/' + fixture.baseline.releaseId + '/rollback', {
    subject: 'publisher-east', body: { operationId: 'rollback', expectedPointerVersion: 1 }
  });
  assert.deepEqual(rolledBack.data.manifest, publicNames(fixture.baseline));
  assert.equal(rolledBack.data.event.previousReleaseId, switched.activeReleaseId);
  assert.equal(rolledBack.data.event.pointerVersion, 2);
  const rollbackRetry = await restarted.request(releasesPath + '/' + fixture.baseline.releaseId + '/rollback', {
    subject: 'publisher-east', body: { operationId: 'rollback', expectedPointerVersion: 1 }
  });
  assert.equal(rollbackRetry.data.replayed, true);
  assert.deepEqual(rollbackRetry.data.event, rolledBack.data.event);
  const recovered = await publishT8(restarted.request, prepared.preparationId, 'publish-retry');
  assert.equal(recovered.data.replayed, true);
  assert.deepEqual(recovered.data.event, switched.history[0]);
  assert.equal(verifyCount, 3);
  error(await publishT8(restarted.request, prepared.preparationId, 'publish-retry', 1), 409, 'OPERATION_CONFLICT');
  error(await publishT8(restarted.request, prepared.preparationId, 'publish-new'), 409, 'RELEASE_CONFLICT');
  const retained = (await restarted.request(releasesPath + '/' + switched.activeReleaseId, { subject: 'reviewer-east' })).data;
  assert.deepEqual(retained.manifest, recovered.data.manifest);
  assert.equal(retained.prepared.preparationId, prepared.preparationId);
  assert.deepEqual(retained.prepared.evidence, prepared.evidence);
  const final = (await restarted.request(releasesPath, { subject: 'publisher-east' })).data;
  assert.equal(final.activeReleaseId, fixture.baseline.releaseId);
  assert.deepEqual(final.history.map(event => event.action), ['rollback', 'publish']);
  assert.equal(final.releases.length, 2);
});

test('T8 rejects a concurrent pointer writer and keeps ask and BI requests pinned through pointer changes', async t => {
  const fixture = t8Fixture();
  const t4 = t4Fixture();
  const oldAskStarted = Promise.withResolvers();
  const releaseOldAsk = Promise.withResolvers();
  const metricStarted = Promise.withResolvers();
  const releaseMetric = Promise.withResolvers();
  const concurrentReady = Promise.withResolvers();
  let verifyRequests = 0;
  fixture.adapter.verify = async () => {
    if (++verifyRequests === 2) concurrentReady.resolve();
    await concurrentReady.promise;
  };
  fixture.adapter.queryMetrics = async ({ manifest, plant }) => {
    metricStarted.resolve();
    await releaseMetric.promise;
    const { snapshotId, dataAsOf } = manifest.scope;
    return { domainId: manifest.domainId, plant, snapshotId, dataAsOf, view: 'published', status: 'answered',
      rows: [{ shortageUnits: 0 }], provenance: { definitionReleaseId: manifest.releaseId,
        definitionContentSha256: manifest.contentSha256, modelRevision: manifest.cubeModel.sha256,
        modelDigest: manifest.cubeModel.sha256, source: {
          id: 'stock', database: manifest.sources[0].database, table: manifest.sources[0].table,
          revision: manifest.sources[0].binding.revision, sha256: manifest.sources[0].binding.sha256
        } } };
  };
  const { request } = await service(t, {
    ...t4.opts, ...fixture.options,
    env: { ...t4.opts.env, SAGE_T7_CUBE_URL: 'http://cube.internal:14000',
      SAGE_T7_BINDINGS_JSON: JSON.stringify([{
        domainId: fixture.baseline.domainId, plant: 'EAST', ...t4.binding, modelRevision: '7'.repeat(64),
        definitionDigest: fixture.baseline.cubeModel.sha256, defaultSnapshotId: fixture.baseline.scope.snapshotId,
        snapshots: [{ id: fixture.baseline.scope.snapshotId, dataAsOf: fixture.baseline.scope.dataAsOf }]
      }]) },
    execute: async input => {
      if (input.manifest.kind === 'fixture') {
        oldAskStarted.resolve();
        await releaseOldAsk.promise;
      }
      return queryFixture(input);
    }
  });
  const ask = () => request('/v1/ask', { subject: 'planner-east', body: { question: east } });
  const askBefore = ask();
  await oldAskStarted.promise;
  const prepared = await prepareT8(request);
  assert.equal((await reviewT8(request, prepared.preparationId)).status, 200);
  const publishes = await Promise.all([
    publishT8(request, prepared.preparationId, 'concurrent-a'),
    publishT8(request, prepared.preparationId, 'concurrent-b')
  ]);
  assert.deepEqual(publishes.map(item => item.status).sort(), [200, 409]);
  assert.equal(publishes.find(item => item.status === 409).data.error.code, 'RELEASE_CONFLICT');
  const winner = publishes.find(item => item.status === 200).data;
  releaseOldAsk.resolve();
  assert.equal((await askBefore).data.releaseId, fixture.baseline.releaseId);
  assert.equal((await ask()).data.releaseId, winner.manifest.releaseId);
  const metricsPath = t4Path + '/metrics/query';
  error(await request(metricsPath, { subject: 'bi-east', body: { plant: 'SOUTH' } }), 403, 'FORBIDDEN');
  error(await request(metricsPath, { subject: 'bi-east', body: { snapshotId: 'older-snapshot' } }), 404, 'NOT_FOUND');
  const inFlightMetric = request(metricsPath, { subject: 'bi-east', body: {} });
  await metricStarted.promise;
  const rollback = await request(releasesPath + '/' + fixture.baseline.releaseId + '/rollback', {
    subject: 'publisher-east', body: { operationId: 'restore', expectedPointerVersion: 1 }
  });
  assert.equal(rollback.status, 200);
  releaseMetric.resolve();
  assert.equal((await inFlightMetric).data.provenance.definitionReleaseId, winner.manifest.releaseId);
  assert.equal((await ask()).data.releaseId, fixture.baseline.releaseId);
});


test('T9 formal turns reauthorize clarification, keep product data pinned, and distinguish recorded zero and missing', async t => {
  const fixture = t8Fixture();
  const { manifest, adapter, baseline } = fixture;
  const supplyTool = { ...manifest.tools[1], id: 'ontop-supply-detail', operationId: 'supply-detail' };
  manifest.tools.push(supplyTool);
  manifest.contentSha256 = contentDigest(manifest);
  manifest.governance.validation.contentSha256 = manifest.contentSha256;
  manifest.governance.regression.contentSha256 = manifest.contentSha256;
  const invocations = [];
  let planWait;
  let planStarted;
  let failInventory = false;
  const agent = async input => {
    invocations.push(input);
    if (input.action === 'plan') {
      planStarted?.();
      await planWait;
      return { plan: await planTurn(input), invocationRequestId: 'agent-plan' };
    }
    return { result: renderTurn(input), invocationRequestId: 'agent-render' };
  };
  const numbers = (component, stockUnits, demandUnits) => ({
    plant: 'EAST', component, rowId: 'test-inventory-' + component, stockUnits, availableUnits: stockUnits,
    demandUnits, shortageUnits: Math.max(demandUnits - stockUnits, 0), shortageComponents: Number(demandUnits > stockUnits)
  });
  const calls = [];
  adapter.queryMetrics = async ({ manifest: pinned, plant, requestId }) => {
    calls.push(['cube', pinned.releaseId, requestId]);
    const { component: _component, rowId: _rowId, ...summary } = numbers(undefined, 180, 190);
    return { ...pinned.scope, domainId: pinned.domainId, plant, view: 'published', status: 'answered',
      rows: [{ ...summary, shortageUnits: 40 }], provenance: {
        definitionReleaseId: pinned.releaseId, definitionContentSha256: pinned.contentSha256,
        modelRevision: pinned.cubeModel.sha256, modelDigest: pinned.cubeModel.sha256,
        source: { id: pinned.sources[0].id, database: pinned.sources[0].database, table: pinned.sources[0].table,
          revision: pinned.sources[0].binding.revision, sha256: pinned.sources[0].binding.sha256 }
      } };
  };
  adapter.queryInventory = async ({ manifest: pinned, requestId }) => {
    calls.push(['inventory', pinned.releaseId, requestId]);
    if (failInventory) throw new Error('private tool response');
    return [numbers('A', 80, 120), numbers('B', 100, 70)];
  };
  adapter.querySupply = async ({ manifest: pinned, requestId }) => {
    calls.push(['supply', pinned.releaseId, requestId]);
    const dates = { valid_from: '2026-06-01', valid_to: '2026-06-30' };
    const record = (kind, fields) => ({ record_kind: kind, component_id: 'A', ...fields });
    return { rows: [
      record('bom', { record_id: 'BOM-1', product_id: 'FG-1', product_name: '成品甲' }),
      record('qualification', { record_id: 'QF-1', supplier_id: 'S-1', supplier_name: '供应商甲', ...dates }),
      record('quote', { record_id: 'QT-1', supplier_id: 'S-1', unit_price_cny: '350', quote_version: 'V1', ...dates }),
      record('qualification', { record_id: 'QF-2', supplier_id: 'S-2', supplier_name: '供应商乙',
        ...dates, valid_to: '2026-06-14' }),
      record('quote', { record_id: 'QT-2', supplier_id: 'S-2', unit_price_cny: '300', quote_version: 'V2', ...dates })
    ], source: { revision: '1' }, dataSha256: 'a'.repeat(64), sop: { clause: '4.2', text: '适用资质及报价' } };
  };
  const data = t4Fixture();
  const snapshot = { id: baseline.scope.snapshotId, dataAsOf: baseline.scope.dataAsOf };
  const { request, traces } = await service(t, { ...data.opts, ...fixture.options,
    env: { ...data.opts.env, SAGE_T9_MODE: 'active', SAGE_T8_BUCKET: 'test', SAGE_T7_CUBE_URL: 'http://cube.internal:14000',
      SAGE_T7_BINDINGS_JSON: JSON.stringify([{ domainId: baseline.domainId, plant: 'EAST', ...data.binding,
        modelRevision: '7'.repeat(64), definitionDigest: baseline.cubeModel.sha256,
        defaultSnapshotId: snapshot.id, snapshots: [snapshot] }]) }, t9Dependencies: { agent } });
  const ask = (question, subject = 'planner-east', extra) => request('/v1/ask', { subject, body: { question, ...extra } });
  error(await ask(east), 409, 'NO_ACTIVE_RELEASE');
  error(await ask('华南补货缺口'), 403, 'FORBIDDEN');
  error(await ask(east, 'bi-east'), 403, 'FORBIDDEN');
  error(await ask(east, 'planner-east', { candidateId: 'ontology' }), 403, 'FORBIDDEN');
  const existingQuality = await ask('华南质量检验情况如何？', 'planner-south');
  assert.equal(existingQuality.status, 200);
  assert.equal(existingQuality.data.mode, 'fixture');
  assert.match(existingQuality.data.answer, /检查 20 批，合格 18 批/);
  error(await ask('华南质量检验情况如何？'), 403, 'FORBIDDEN');
  const prepared = await prepareT8(request);
  assert.equal((await reviewT8(request, prepared.preparationId)).status, 200);
  const published = await publishT8(request, prepared.preparationId, 't9-first-release');
  assert.equal(published.status, 200);
  const releaseId = published.data.manifest.releaseId;

  const ambiguous = await ask('华东补货库存以及华南质量情况', 'admin');
  assert.equal(ambiguous.data.status, 'clarification_required');
  assert.equal(ambiguous.data.options.length, 2);
  const { conversationId } = ambiguous.data;
  const eastOption = ambiguous.data.options.find(option => option.plant === 'EAST').optionId;
  error(await ask('华东补货', 'planner-east', { conversationId, optionId: eastOption }), 409, 'CONVERSATION_EXPIRED');
  error(await ask('华南质量', 'admin', { conversationId, optionId: eastOption }), 403, 'FORBIDDEN');
  const selected = await ask('华东补货', 'admin', { conversationId, optionId: eastOption });
  assert.equal(selected.data.status, 'answered');
  assert.equal(selected.data.plant, 'EAST');
  assert.equal(selected.data.conversationId, conversationId);
  error(await ask('华东补货', 'admin', { conversationId, optionId: eastOption }), 400, 'BAD_REQUEST');
  const unresolved = await ask('华东有几种组件缺料？组件 A 库存、需求、成品影响和供货情况');
  assert.equal(unresolved.data.status, 'answered');
  assert.equal(unresolved.data.releaseId, releaseId);
  assert.equal(unresolved.data.numbers.stock, 80);
  assert.equal(unresolved.data.numbers.demand, 120);
  assert.match(unresolved.data.answer, /成品甲.*供应商甲/);
  const supplier = unresolved.data.evidence.find(item => item.toolId === 'ontop-supply-detail');
  assert.equal(supplier.qualifications.find(item => item.recordId === 'QF-2').applicable, false);
  assert.equal(supplier.sop.clause, '4.2');
  assert.equal(unresolved.data.numbers.affected, 1);
  assert.deepEqual(calls.slice(-3), [
    ['cube', releaseId, unresolved.data.requestId],
    ['inventory', releaseId, unresolved.data.requestId],
    ['supply', releaseId, unresolved.data.requestId]
  ]);
  const zero = await ask('华东组件 B 缺口');
  assert.equal(zero.data.status, 'answered');
  assert.equal(zero.data.numbers.shortage, 0);
  const absent = await ask('华东组件 Z 缺口');
  assert.equal(absent.data.status, 'no_records');
  assert.equal(absent.data.numbers, undefined);
  const future = await ask('华东组件 A 2026-06-16 库存');
  assert.equal(future.data.status, 'clarification_required');
  failInventory = true;
  error(await ask(east), 503, 'TOOL_UNAVAILABLE');
  failInventory = false;

  const started = new Promise(resolve => { planStarted = resolve; });
  let resume;
  planWait = new Promise(resolve => { resume = resolve; });
  const pending = ask(east);
  await started;
  const rolledBack = await request(releasesPath + '/' + baseline.releaseId + '/rollback', {
    subject: 'publisher-east', body: { operationId: 't9-rollback', expectedPointerVersion: 1 }
  });
  assert.equal(rolledBack.status, 200);
  resume();
  assert.equal((await pending).data.releaseId, releaseId);
  error(await ask(east), 409, 'NO_ACTIVE_RELEASE');
  assert.equal(invocations[0].plant, 'EAST');
  assert.equal(invocations[0].useModel, false);
  assert.doesNotMatch(JSON.stringify(traces), /private tool response|供应商甲|华东组件 A|BOM-1/);
  assert.deepEqual(traces.find(trace => trace.requestId === zero.data.requestId).agent.invocations,
    [{ phase: 'plan', requestId: 'agent-plan' }, { phase: 'render', requestId: 'agent-render' }]);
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

test('approved semantic models answer through AgentCore and MCP, and other domains keep the legacy flow', async t => {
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
  const quality = await ask(south, 'planner-south');
  assert.equal(quality.data.mode, 'fixture');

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
  error(await ask('华东可用库存'), 503, 'TOOL_UNAVAILABLE');
  assert.equal(invocations[0].action, 'plan');
  error(await ask('华东可用库存', 'planner-east', { useModel: true }), 403, 'FORBIDDEN');
  assert.equal(invocations.length, 1);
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
  const rpc = async (name, args) => {
    const response = await fetch(origin + '/mcp', { method: 'POST', headers: { authorization: 'Bearer ' + bearers.planner,
      'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
    assert.equal(response.status, 200);
    return (await response.json()).result;
  };
  const legacy = await rpc('get_context', { contextId: 'replenishment', plant: 'EAST' });
  assert.equal(legacy.isError, true);
  assert.equal(tasks[0].traces.find(({ action }) => action === 'mcp.get_context').errorCode, 'NO_ACTIVE_RELEASE');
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
