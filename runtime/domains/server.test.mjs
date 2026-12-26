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

const t4Path = '/v1/domains/replenishment';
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
