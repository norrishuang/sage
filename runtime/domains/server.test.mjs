import assert from 'node:assert/strict';
import { once } from 'node:events';
import { before, test } from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { checkManifest, loadRegistry, queryFixture } from './registry.mjs';
import { createApp } from './server.mjs';
import { allowedDomains, homeModule, legacyPath, parseRoute } from './ui/routes.mjs';

const issuer = 'https://unit-fixture.sage.invalid';
const audience = 'sage-domains-unit';
const east = '华东组件 A 补货缺口是多少？';
const south = '华南质量检验情况如何？';
const preview = '/v1/domains/replenishment/preview';
const manifestPath = '/v1/domains/replenishment/manifest';
let env;
let signingKey;
let unrelatedKey;

before(async () => {
  const [accepted, unrelated] = await Promise.all([generateKeyPair('RS256'), generateKeyPair('RS256')]);
  signingKey = accepted.privateKey;
  unrelatedKey = unrelated.privateKey;
  env = {
    SAGE_OIDC_ISSUER: issuer, SAGE_OIDC_AUDIENCE: audience,
    SAGE_OIDC_JWKS_JSON: JSON.stringify({ keys: [{ ...await exportJWK(accepted.publicKey), kid: 'unit-fixture', alg: 'RS256' }] })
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
    async request(path, { subject, bearer, body, headers = {} } = {}) {
      const authenticated = bearer ?? (subject && await token(subject));
      if (authenticated) headers = { ...headers, authorization: 'Bearer ' + authenticated };
      const response = await fetch(origin + path, {
        method: body === undefined ? 'GET' : 'POST',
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
  const paths = ['/', '/playground', '/sources', '/sources/stock', '/ontologies', '/ontologies/ontology',
    '/metrics', '/metrics/cube-replenishment-summary', '/validation', '/releases',
    '/releases/replenishment-draft', '/releases/replenishment-draft/preview?domain=replenishment'];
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
  error(await request('/v1/domains/replenishment/metrics'), 401, 'UNAUTHENTICATED');
  error(await request('/sage-ui/static.mjs', { subject: 'editor-east' }), 404, 'NOT_FOUND');
  error(await request('/v1/sources/stock', { subject: 'editor-east' }), 404, 'NOT_FOUND');
});

test('navigation derives the home and domain-specific routes from each grant', async t => {
  const { request } = await service(t);
  for (const [subject, homepage, preview] of [
    ['planner-east', 'playground', false], ['editor-east', 'playground', true],
    ['reviewer-east', 'releases', false], ['publisher-east', 'releases', false]
  ]) {
    const { data } = await request('/v1/me', { subject });
    assert.equal(homeModule(data.domains), homepage);
    assert.equal(Boolean(allowedDomains(data.domains, 'preview').length), preview);
  }
  const domains = [
    { id: 'replenishment', grants: [{ role: 'data_owner', plants: ['EAST'] }] },
    { id: 'quality', grants: [{ role: 'reviewer', plants: ['SOUTH'] }] }
  ];
  assert.equal(homeModule([domains[0]]), 'sources');
  assert.equal(homeModule([]), undefined);
  assert.deepEqual(allowedDomains(domains, 'releases').map(({ id }) => id), ['quality']);
  assert.deepEqual(allowedDomains(domains, 'sources').map(({ id }) => id), ['replenishment']);
  assert.equal(legacyPath('#source'), '/sources');
  assert.equal(legacyPath('#artifacts'), '/ontologies');
  assert.equal(legacyPath('#main'), null);
  assert.deepEqual(parseRoute('/releases/replenishment-draft/preview'), { module: 'preview', id: 'replenishment-draft' });
});

test('released metadata exposes only authorized fixture definitions', async t => {
  const { request } = await service(t);
  const base = '/v1/domains/replenishment/';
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
  assert.deepEqual(account.data.domains[0].plants, ['EAST']);
  const listed = await request('/v1/domains', { subject: 'planner-south' });
  assert.deepEqual(listed.data.domains.map(({ id }) => id), ['quality']);
  const fromEast = await request('/v1/ask', { subject: 'planner-east', body: { question: east } });
  assert.equal(fromEast.status, 200);
  assert.equal(fromEast.data.domainId, 'replenishment');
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
  assert.equal(fromSouth.data.domainId, 'quality');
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
  assert.ok(!Object.hasOwn(trace, 'domainId'));
  error(await request('/v1/ask', { subject: 'planner-east', body: { question: '华南补货缺口是多少？' } }), 403, 'FORBIDDEN');
  error(await request('/v1/ask', { subject: 'planner-south', body: { question: '华南补货缺口是多少？' } }), 403, 'FORBIDDEN');
  error(await request('/v1/ask', { subject: 'planner-south', body: { question: '华东质量检验如何？' } }), 403, 'FORBIDDEN');
  error(await request('/v1/ask', { subject: 'planner-east', body: { question: '华东和华南各缺多少库存？' } }), 403, 'FORBIDDEN');
  error(await request(manifestPath, { subject: 'planner-south' }), 403, 'FORBIDDEN');
  error(await request('/v1/ask', { subject: 'unknown-user', body: { question: east } }), 403, 'FORBIDDEN');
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
  error(await request('/v1/domains/replenishment/candidates', { subject: 'planner-east' }), 403, 'FORBIDDEN');
  const candidate = await request('/v1/domains/replenishment/candidates/replenishment-draft', { subject: 'reviewer-east' });
  assert.equal(candidate.data.manifest.state, 'candidate');
  error(await request('/v1/domains/replenishment/candidates/replenishment-draft/publish',
    { subject: 'reviewer-east', body: {} }), 403, 'FORBIDDEN');
  error(await request('/v1/domains/replenishment/candidates/replenishment-draft/publish',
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
  const { manifest } = data;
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
