// Self-service domains through createApp: admin routes and their permissions, Glue sources, documents, a scan of a
// managed domain, MCP tools and /v1/ask on the managed domain, and an unchanged static-only deployment.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { before, test } from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import * as retrieval from './context/retrieval.mjs';
import { createApp } from './server.mjs';
import { draftModel } from './semantic/induce.mjs';
import { planContexts } from './authz/lake-formation-sync.mjs';
import { fakeS3 } from './test-support/fake-s3.mjs';

const issuer = 'https://unit-fixture.sage.invalid';
const audience = 'sage-domains-unit';
const roleArn = 'arn:aws-cn:iam::123456789012:role/sage-workbench';
let env;
let key;

before(async () => {
  const pair = await generateKeyPair('RS256');
  key = pair.privateKey;
  env = {
    SAGE_OIDC_ISSUER: issuer, SAGE_OIDC_AUDIENCE: audience,
    SAGE_OIDC_JWKS_JSON: JSON.stringify({ keys: [{ ...await exportJWK(pair.publicKey), kid: 'unit-fixture', alg: 'RS256' }] }),
    SAGE_OIDC_BINDINGS_JSON: readFileSync(new URL('../../fixtures/identity/synthetic-bindings.json', import.meta.url), 'utf8')
  };
});

function token(subject, claims = {}) {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ iss: issuer, aud: audience, sub: subject, nbf: now - 5, exp: now + 120, ...claims })
    .setProtectedHeader({ alg: 'RS256', kid: 'unit-fixture' }).sign(key);
}

async function service(t, options = {}) {
  const traces = [];
  const server = createApp({ env, audit: trace => traces.push(trace), ...options });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  const origin = 'http://127.0.0.1:' + server.address().port;
  return {
    origin, traces,
    async request(path, { subject, bearer, body, method = body === undefined ? 'GET' : 'POST' } = {}) {
      const authenticated = bearer ?? (subject && await token(subject));
      const headers = { ...(authenticated ? { authorization: 'Bearer ' + authenticated } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }) };
      const response = await fetch(origin + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: response.status, data: await response.json() };
    },
    async rpc(bearer, name, args) {
      const response = await fetch(origin + '/mcp', { method: 'POST', headers: { authorization: 'Bearer ' + bearer,
        'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
      assert.equal(response.status, 200);
      const text = await response.text();
      return JSON.parse(text.startsWith('{') ? text : /^data: (.+)$/m.exec(text)[1]).result.structuredContent;
    }
  };
}

function error(response, status, code) {
  assert.equal(response.status, status, JSON.stringify(response.data));
  assert.equal(response.data.error.code, code);
}

function memorySemanticStore() {
  const states = new Map();
  const artifacts = new Map();
  let etag = 0;
  return {
    async load({ domainId }) {
      if (!states.has(domainId)) states.set(domainId, { value: JSON.stringify({ sequence: 0, version: 0, draft: null, review: null,
        approved: null, scans: [], history: [], operations: {} }), etag: String(++etag) });
      return { state: JSON.parse(states.get(domainId).value), etag: states.get(domainId).etag };
    },
    async save({ domainId }, tag, state) {
      if (states.get(domainId).etag !== tag) return false;
      states.set(domainId, { value: JSON.stringify(state), etag: String(++etag) });
      return true;
    },
    async putArtifact(scope, kind, id, value) { artifacts.set(id, value); return value; },
    async getArtifact(scope, kind, id) { return artifacts.get(id) ?? null; }
  };
}

// Lake Formation where the Workbench role is a data lake administrator, and a Glue catalog with one database.
function lakeFormation() {
  const permissions = new Map();
  const calls = [];
  const lakeformation = { async send(command) {
    const { input } = command;
    const name = command.constructor.name;
    calls.push(name);
    if (name === 'GetDataLakeSettingsCommand') return { DataLakeSettings: { DataLakeAdmins: [{ DataLakePrincipalIdentifier: roleArn }] } };
    if (name === 'ListPermissionsCommand') {
      const items = permissions.get(JSON.stringify(input.Resource)) ?? [];
      return { PrincipalResourcePermissions: items.map(item => ({ Principal: input.Principal, Resource: input.Resource, ...item })) };
    }
    if (name === 'GrantPermissionsCommand') {
      permissions.set(JSON.stringify(input.Resource), [{ Permissions: input.Permissions, PermissionsWithGrantOption: input.PermissionsWithGrantOption }]);
      return {};
    }
    if (name === 'ListResourcesCommand') return { ResourceInfoList: [{ ResourceArn: 'arn:aws-cn:s3:::lake' }] };
    throw new Error('unexpected ' + name);
  } };
  const orders = { Name: 'orders', TableType: 'EXTERNAL_TABLE', StorageDescriptor: { Location: 's3://lake/sales/orders/',
    Columns: [{ Name: 'order_id', Type: 'string' }, { Name: 'region_code', Type: 'string' }, { Name: 'gmv', Type: 'double' }] } };
  const glue = { async send(command) {
    const name = command.constructor.name;
    if (name === 'GetDatabasesCommand') return { DatabaseList: [{ Name: 'sales_mart', LocationUri: 's3://lake/sales/' }] };
    if (name === 'GetDatabaseCommand') {
      if (command.input.Name !== 'sales_mart') throw Object.assign(new Error('missing'), { name: 'EntityNotFoundException' });
      return { Database: { Name: 'sales_mart', LocationUri: 's3://lake/sales/' } };
    }
    if (name === 'GetTablesCommand') return { TableList: [orders] };
    throw new Error('unexpected ' + name);
  } };
  return { glue, lakeformation, calls };
}

const sop = '1 目的\n规范退款。\n2 审批\n超过 500 元需要区域经理审批。';
const accessGroups = [{ id: 'north-sales', idpGroups: ['idp-north'], roleArn: 'arn:aws-cn:iam::123456789012:role/sage-north',
  workgroup: 'sage-north', grants: [{ role: 'planner', domainId: 'replenishment', plants: ['EAST'] }] }];

test('administrators create a domain, attach a source, grant access and the semantic lifecycle uses it', async t => {
  const s3 = fakeS3();
  const lake = lakeFormation();
  const scans = [];
  let scheduled;
  const scanner = { async scanDatabases(request) {
    scans.push(request);
    return { sources: [{ id: 'sales-mart-orders', kind: 'glue-table', database: 'sales_mart', table: 'orders', origin: 'scan',
      columns: [{ name: 'order_id', type: 'string', origin: 'scan' }, { name: 'region_code', type: 'string', origin: 'scan' },
        { name: 'gmv', type: 'double', origin: 'scan' }] }], skipped: [], truncated: false };
  } };
  const executor = { async execute() { throw new Error('not used'); } };
  const invocations = [];
  const agent = async input => {
    invocations.push(input);
    return { invocationRequestId: 'agent', context: { protocol: 'mcp', revision: input.revision ?? approvedRevision,
      sqlProvider: 'verified-query', attempts: 1 },
    result: { status: 'answered', answer: '华北电商订单 3 单。', revision: approvedRevision, sql: 'SELECT 1',
      queryExecutionId: '20000000-0000-4000-8000-000000000001', columns: [], rows: [], truncated: false, model: null,
      evidence: { tables: [], sections: [], metrics: [] } } };
  };
  let approvedRevision;
  const { request, rpc, traces } = await service(t, {
    env: { ...env, SAGE_SEMANTIC_BUCKET: 'state', SAGE_WORKBENCH_ROLE_ARN: roleArn, SAGE_AWS_ACCOUNT_ID: '123456789012',
      SAGE_ACCESS_GROUPS_JSON: JSON.stringify(accessGroups), SAGE_T9_MODE: 'active', SAGE_CONTEXT_MCP_ORIGIN: 'https://sage.test',
      SAGE_CONTEXT_ATHENA_WORKGROUP: 'test' },
    adminDependencies: { s3, glue: lake.glue, lakeformation: lake.lakeformation },
    semanticDependencies: { store: memorySemanticStore(), scanner, draftModel, retrieval, executor,
      schedule: task => { scheduled = task(); } },
    accessDependencies: { sts: { send: async () => { throw new Error('not used'); } } },
    t9Dependencies: { agent }
  });

  // Permissions: only admins reach the admin routes; only static admins create domains.
  for (const subject of ['editor-east', 'planner-east']) {
    error(await request('/v1/admin/catalog', { subject }), 403, 'FORBIDDEN');
    error(await request('/v1/admin/glue/databases', { subject }), 403, 'FORBIDDEN');
  }
  error(await request('/v1/admin/catalog'), 401, 'UNAUTHENTICATED');
  const empty = await request('/v1/admin/catalog', { subject: 'admin' });
  assert.equal(empty.status, 200);
  assert.equal(empty.data.version, 0);
  assert.deepEqual(empty.data.contexts.map(({ id, managed }) => [id, managed]), [['replenishment', false], ['quality', false]]);
  assert.deepEqual(empty.data.accessGroups, [{ id: 'north-sales', idpGroups: ['idp-north'] }]);
  assert.equal((await request('/v1/me', { subject: 'admin' })).data.capabilities.catalogAdmin, true);

  const domain = { id: 'ecommerce', name: '电商', aliases: ['订单', 'GMV'], description: '线上订单', scope: { id: 'region', label: '区域' },
    plants: ['NORTH', 'WEST'] };
  const plants = [{ id: 'NORTH', name: '华北区', aliases: ['华北'] }, { id: 'WEST', name: '西部区', aliases: ['西部'] }];
  error(await request('/v1/admin/contexts', { subject: 'editor-east', body: { operationId: 'c', expectedVersion: 0, context: domain, plants } }),
    403, 'FORBIDDEN');
  const invalid = await request('/v1/admin/contexts', { subject: 'admin', body: { operationId: 'c0', expectedVersion: 0,
    context: { ...domain, id: 'Ecommerce' }, plants } });
  error(invalid, 422, 'ADMIN_INPUT_INVALID');
  assert.deepEqual(invalid.data.error.details, ['context.id must match ^[a-z][a-z0-9-]{0,63}$']);
  error(await request('/v1/admin/contexts', { subject: 'admin', body: { operationId: 'c1', expectedVersion: 0,
    context: { ...domain, id: 'quality' }, plants } }), 409, 'CONTEXT_EXISTS');
  const created = await request('/v1/admin/contexts', { subject: 'admin', body: { operationId: 'c', expectedVersion: 0, context: domain, plants } });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  assert.equal(created.data.version, 1);
  error(await request('/v1/admin/contexts', { subject: 'admin', body: { operationId: 'c2', expectedVersion: 0,
    context: { ...domain, id: 'finance' } } }), 409, 'REVISION_CONFLICT');
  error(await request('/v1/admin/contexts/replenishment', { subject: 'admin', method: 'PUT', body: { operationId: 'u', expectedVersion: 1,
    context: { name: 'x', scope: domain.scope, plants: ['EAST'] } } }), 409, 'CONTEXT_STATIC');

  // Glue browsing and attaching a source: the Workbench role is a data lake administrator, so it grants itself.
  const databases = await request('/v1/admin/glue/databases', { subject: 'admin' });
  assert.deepEqual(databases.data, { requestId: databases.data.requestId, databases: [{ name: 'sales_mart', description: '',
    locationUri: 's3://lake/sales/', access: 'none' }], lakeFormation: { workbenchIsAdmin: true } });
  const tables = await request('/v1/admin/glue/databases/sales_mart/tables', { subject: 'admin' });
  assert.deepEqual(tables.data.tables.map(({ name, locationRegistered }) => [name, locationRegistered]), [['orders', true]]);
  const attached = await request('/v1/admin/contexts/ecommerce/sources', { subject: 'admin', body: { operationId: 's', expectedVersion: 1,
    source: { database: 'sales_mart', include: ['orders*'], scopeColumn: 'region_code' } } });
  assert.equal(attached.status, 200, JSON.stringify(attached.data));
  assert.equal(attached.data.source.access, 'ready');
  assert.equal(lake.calls.filter(name => name === 'GrantPermissionsCommand').length, 2);
  const replayed = await request('/v1/admin/contexts/ecommerce/sources', { subject: 'admin', body: { operationId: 's', expectedVersion: 1,
    source: { database: 'sales_mart', include: ['orders*'], scopeColumn: 'region_code' } } });
  assert.equal(replayed.data.replayed, true);
  assert.equal(lake.calls.filter(name => name === 'GrantPermissionsCommand').length, 2);
  const checked = await request('/v1/admin/contexts/ecommerce/sources/sales_mart/check', { subject: 'admin', method: 'POST' });
  assert.equal(checked.data.source.access, 'ready');
  assert.equal(checked.data.version, 3);

  // Grants: a group of planners, a subject editor, a subject reviewer and a domain admin.
  const grants = [
    { principal: { type: 'group', id: 'north-sales' }, role: 'planner', plants: ['NORTH'] },
    { principal: { type: 'subject', id: 'carol' }, role: 'editor', plants: ['NORTH', 'WEST'] },
    { principal: { type: 'subject', id: 'rita' }, role: 'reviewer', plants: ['NORTH', 'WEST'] },
    { principal: { type: 'subject', id: 'mia' }, role: 'admin', plants: ['NORTH'] }
  ];
  error(await request('/v1/admin/contexts/ecommerce/grants', { subject: 'admin', method: 'PUT', body: { operationId: 'g0', expectedVersion: 3,
    grants: [{ ...grants[0], role: 'superuser' }] } }), 422, 'ADMIN_INPUT_INVALID');
  const granted = await request('/v1/admin/contexts/ecommerce/grants', { subject: 'admin', method: 'PUT',
    body: { operationId: 'g', expectedVersion: 3, grants } });
  assert.equal(granted.data.version, 4);
  // A managed domain admin manages its domain, but cannot create domains or change others.
  error(await request('/v1/admin/contexts/ecommerce/grants', { subject: 'carol', method: 'PUT',
    body: { operationId: 'g2', expectedVersion: 4, grants } }), 403, 'FORBIDDEN');
  assert.equal((await request('/v1/admin/contexts/ecommerce/grants', { subject: 'mia', method: 'PUT',
    body: { operationId: 'g3', expectedVersion: 4, grants } })).data.version, 5);
  error(await request('/v1/admin/contexts', { subject: 'mia', body: { operationId: 'm', expectedVersion: 5,
    context: { ...domain, id: 'finance' } } }), 403, 'FORBIDDEN');
  // Bringing data under a Context is reserved to static (platform) administrators: a managed Context admin cannot
  // browse Glue or attach, check or remove data sources, because attaching can grant group roles new data.
  for (const [path, method, body] of [['/v1/admin/glue/databases', 'GET'], ['/v1/admin/glue/databases/sales_mart/tables', 'GET'],
    ['/v1/admin/contexts/ecommerce/sources', 'POST', { operationId: 'ms', expectedVersion: 5, source: { database: 'hr_private' } }],
    ['/v1/admin/contexts/ecommerce/sources/sales_mart/check', 'POST', { operationId: 'mc' }],
    ['/v1/admin/contexts/ecommerce/sources/sales_mart', 'DELETE', { operationId: 'md', expectedVersion: 5 }]]) {
    error(await request(path, { subject: 'mia', method, ...(body ? { body } : {}) }), 403, 'FORBIDDEN');
  }
  assert.ok(traces.some(trace => trace.action === 'admin.source.attach' && trace.status === 403 && trace.policyDecision === 'denied'));
  assert.ok(['admin.context.create', 'admin.source.attach', 'admin.source.check', 'admin.context.grants']
    .every(action => traces.some(trace => trace.action === action && trace.status === 200)));
  assert.deepEqual(traces.find(trace => trace.action === 'admin.source.attach').admin,
    { version: 2, database: 'sales_mart', access: 'ready' });

  const member = await token('grace', { groups: ['idp-north'] });
  const me = (await request('/v1/me', { bearer: member })).data;
  assert.deepEqual(me.contexts.map(({ id, plants: values }) => [id, values]), [['replenishment', ['EAST']], ['ecommerce', ['NORTH']]]);
  assert.deepEqual(me.plants, [{ id: 'EAST', name: '华东工厂' }, { id: 'NORTH', name: '华北区' }]);
  assert.deepEqual(me.contexts.map(({ description }) => description), [null, '线上订单']);

  // Documents: editors upload, planners cannot.
  error(await request('/v1/contexts/ecommerce/documents', { bearer: member }), 403, 'FORBIDDEN');
  error(await request('/v1/contexts/ecommerce/documents', { subject: 'carol', body: { operationId: 'd0',
    document: { kind: 'sop', title: '大文件', text: 'a'.repeat(300 * 1024) } } }), 413, 'DOCUMENT_TOO_LARGE');
  const uploaded = await request('/v1/contexts/ecommerce/documents', { subject: 'carol', body: { operationId: 'd1',
    document: { kind: 'sop', title: 'Refund SOP', version: 'v1', text: sop } } });
  assert.equal(uploaded.status, 200, JSON.stringify(uploaded.data));
  assert.deepEqual(uploaded.data.document.sections.map(({ id }) => id), ['1', '2']);
  const listed = await request('/v1/contexts/ecommerce/documents', { subject: 'rita' });
  assert.deepEqual(listed.data.documents.map(({ id, revision }) => [id, revision]), [['refund-sop', 1]]);
  const text = await request('/v1/contexts/ecommerce/documents/refund-sop/revisions/1', { subject: 'rita' });
  assert.equal(text.data.text, sop);
  assert.equal(traces.find(trace => trace.action === 'documents.upload' && trace.status === 200).document.sections, 2);

  // A scan of the managed domain uses its sources, table patterns, scope column and documents.
  const base = '/v1/contexts/ecommerce/semantic';
  const state = await request(base, { subject: 'carol' });
  assert.deepEqual([state.data.configured, state.data.databases], [true, ['sales_mart']]);
  error(await request(base + '/scans', { subject: 'carol', body: { operationId: 'scan-x', databases: ['other'] } }), 400, 'BAD_REQUEST');
  const scan = await request(base + '/scans', { subject: 'carol', body: { operationId: 'scan-1', profile: false } });
  assert.equal(scan.status, 200, JSON.stringify(scan.data));
  await scheduled;
  assert.deepEqual(scans[0], { databases: ['sales_mart'], include: undefined, exclude: undefined,
    filters: { sales_mart: { include: ['orders*'], exclude: undefined } } });
  const scanned = await request(base, { subject: 'carol' });
  const { revision } = scanned.data.draft;
  const model = (await request(base + '/revisions/' + revision, { subject: 'carol' })).data.model;
  assert.deepEqual(model.scopes, [{ id: 'region', label: '区域' }]);
  assert.deepEqual(model.sources[0].rowScopes, { region: 'region_code' });
  assert.deepEqual(model.documents, [{ id: 'refund-sop', kind: 'sop', title: 'Refund SOP', version: 'v1', concepts: [],
    sections: [{ id: '1', title: '1 目的', summary: '规范退款。' }, { id: '2', title: '2 审批', summary: '超过 500 元需要区域经理审批。' }] }]);
  assert.equal((await request(base + '/draft/submit', { subject: 'carol', body: { operationId: 'sub', expectedVersion: 1 } })).status, 200);
  const review = await request(base + '/reviews', { subject: 'rita', body: { operationId: 'rev', revision, decision: 'approve' } });
  assert.equal(review.status, 200, JSON.stringify(review.data));
  approvedRevision = revision;

  // MCP and the Playground see the managed domain with the group's scope values.
  const { contexts } = await rpc(member, 'list_contexts', {});
  assert.deepEqual(contexts.map(({ contextId, revision: value, scopes }) => [contextId, value, scopes.map(({ id, allowedValues }) => [id, allowedValues])]),
    [['replenishment', null, []], ['ecommerce', revision, [['region', ['NORTH']]]]]);
  const context = await rpc(member, 'search_context', { contextId: 'ecommerce', question: '退款审批' });
  assert.equal(context.revision, revision);
  assert.deepEqual(context.allowedScopeValues, { region: ['NORTH'] });
  assert.ok(context.sections.some(section => section.documentId === 'refund-sop'));
  const answer = await request('/v1/ask', { bearer: member, body: { question: '华北电商订单有多少？' } });
  assert.equal(answer.status, 200, JSON.stringify(answer.data));
  assert.equal(answer.data.contextId, 'ecommerce');
  assert.equal(answer.data.plant, 'NORTH');
  assert.deepEqual([invocations[0].contextId, invocations[0].focus, invocations[0].scopeNames.NORTH], ['ecommerce', { region: ['NORTH'] }, '华北区']);
  error(await request('/v1/ask', { bearer: member, body: { question: '西部电商订单有多少？' } }), 403, 'FORBIDDEN');

  // Archiving removes the domain and its grants at once; its semantic state stays.
  const archived = await request('/v1/admin/contexts/ecommerce/archive', { subject: 'admin', body: { operationId: 'a', expectedVersion: 5 } });
  assert.equal(archived.data.context.archived, true);
  assert.deepEqual((await request('/v1/me', { bearer: member })).data.contexts.map(({ id }) => id), ['replenishment']);
  assert.deepEqual((await rpc(member, 'list_contexts', {})).contexts.map(({ contextId }) => contextId), ['replenishment']);
  error(await request(base, { subject: 'carol' }), 403, 'FORBIDDEN');
  error(await request('/v1/ask', { bearer: member, body: { question: '华北电商订单有多少？' } }), 403, 'FORBIDDEN');
  error(await request('/v1/admin/contexts/ecommerce/grants', { subject: 'admin', method: 'PUT',
    body: { operationId: 'g4', expectedVersion: 6, grants } }), 409, 'CONTEXT_ARCHIVED');
  const catalog = (await request('/v1/admin/catalog', { subject: 'admin' })).data;
  assert.equal(catalog.contexts.find(({ id }) => id === 'ecommerce').archived, true);
  assert.equal(catalog.history[0].event, 'domain.archived');
  assert.equal(catalog.history[0].contextId, 'ecommerce');
  assert.doesNotMatch(JSON.stringify(catalog), /"domain(s|Id|Name)?":/);
  assert.ok(JSON.parse(s3.objects.get('admin/catalog.json').body).domains[0].sources.length);
});

test('a role without Lake Formation administration gets needs_grant with commands, and scans wait for the grant', async t => {
  const lake = lakeFormation();
  const { send } = lake.lakeformation;
  lake.lakeformation.send = async command => {
    if (command.constructor.name === 'GetDataLakeSettingsCommand') return { DataLakeSettings: { DataLakeAdmins: [] } };
    if (command.constructor.name === 'GrantPermissionsCommand') throw new Error('must not grant');
    return send(command);
  };
  const { request } = await service(t, {
    env: { ...env, SAGE_SEMANTIC_BUCKET: 'state', SAGE_WORKBENCH_ROLE_ARN: roleArn },
    adminDependencies: { s3: fakeS3(), glue: lake.glue, lakeformation: lake.lakeformation },
    semanticDependencies: { store: memorySemanticStore(), scanner: { scanDatabases: async () => { throw new Error('no'); } }, draftModel }
  });
  await request('/v1/admin/contexts', { subject: 'admin', body: { operationId: 'c', expectedVersion: 0, context: { id: 'finance',
    name: '财务', scope: { id: 'region', label: '区域' }, plants: ['EAST'] } } });
  const attached = await request('/v1/admin/contexts/finance/sources', { subject: 'admin', body: { operationId: 's', expectedVersion: 1,
    source: { database: 'sales_mart' } } });
  assert.equal(attached.data.source.access, 'needs_grant');
  assert.match(attached.data.source.instructions[1], /^aws lakeformation grant-permissions --principal DataLakePrincipalIdentifier=arn:aws-cn:iam::123456789012:role\/sage-workbench --resource '\{"Table":\{"DatabaseName":"sales_mart","TableWildcard":\{\}\}\}'/);
  error(await request('/v1/admin/contexts/finance/sources', { subject: 'admin', body: { operationId: 's2', expectedVersion: 2,
    source: { database: 'sales_mart' } } }), 409, 'SOURCE_EXISTS');
  // The creator is the first admin of the domain and can scan it, which fails until the grant exists.
  const scan = await request('/v1/contexts/finance/semantic/scans', { subject: 'admin', body: { operationId: 'scan' } });
  error(scan, 409, 'SOURCE_ACCESS_REQUIRED');
  assert.deepEqual(scan.data.error.details, ['sales_mart']);
  const removed = await request('/v1/admin/contexts/finance/sources/sales_mart', { subject: 'admin', method: 'DELETE',
    body: { operationId: 'r', expectedVersion: 2 } });
  assert.deepEqual(removed.data.context.sources, []);
});

test('a static-only deployment is unchanged and admin writes are not available', async t => {
  const { request } = await service(t);
  const me = (await request('/v1/me', { subject: 'planner-east' })).data;
  assert.deepEqual(me.contexts.map(({ id, plants }) => [id, plants]), [['replenishment', ['EAST']]]);
  assert.deepEqual(me.capabilities, { mode: 'advanced', legacyModules: true, catalogAdmin: false, platformAdmin: false, modelConfigured: false, mcpEndpoint: null });
  assert.deepEqual(me.plants, [{ id: 'EAST', name: '华东工厂' }]);
  const catalog = await request('/v1/admin/catalog', { subject: 'admin' });
  assert.equal(catalog.data.version, 0);
  assert.deepEqual(catalog.data.contexts.map(({ id, managed }) => [id, managed]), [['replenishment', false], ['quality', false]]);
  error(await request('/v1/admin/contexts', { subject: 'admin', body: { operationId: 'c', expectedVersion: 0,
    context: { id: 'x', name: 'x', scope: { id: 'region', label: 'r' }, plants: ['EAST'] } } }), 501, 'NOT_IMPLEMENTED');
  error(await request('/v1/admin/glue/databases', { subject: 'admin' }), 501, 'NOT_IMPLEMENTED');
  error(await request('/v1/contexts/replenishment/documents', { subject: 'editor-east' }), 501, 'NOT_IMPLEMENTED');
  error(await request('/v1/admin/unknown', { subject: 'admin' }), 404, 'NOT_FOUND');
  assert.equal((await request('/v1/contexts/replenishment/manifest', { subject: 'planner-east' })).status, 200);

  // A lightweight deployment hides the legacy pipeline and its routes.
  const light = await service(t, { env: { ...env, SAGE_DEPLOYMENT_MODE: 'lightweight' } });
  const lightMe = (await light.request('/v1/me', { subject: 'editor-east' })).data;
  assert.deepEqual(lightMe.modules, ['playground']);
  assert.deepEqual(lightMe.capabilities, { mode: 'lightweight', legacyModules: false, catalogAdmin: false, platformAdmin: false, modelConfigured: false, mcpEndpoint: null });
  error(await light.request('/v1/contexts/replenishment/manifest', { subject: 'planner-east' }), 404, 'NOT_FOUND');
  error(await light.request('/v1/contexts/replenishment/ontologies/workspaces', { subject: 'editor-east' }), 404, 'NOT_FOUND');
  assert.throws(() => createApp({ env: { ...env, SAGE_DEPLOYMENT_MODE: 'other' } }), /deployment mode/);
});

test('a Context without a dimension works end to end, and access changes sync Lake Formation at once', async t => {
  const lake = lakeFormation();
  const synced = [];
  let failing = false;
  let scheduled;
  let revision;
  const invocations = [];
  const executions = [];
  const scanner = { scanDatabases: async () => ({ sources: [{ id: 'sales-mart-orders', kind: 'glue-table', database: 'sales_mart', table: 'orders',
    origin: 'scan', columns: ['order_id', 'region_code'].map(name => ({ name, type: 'string', origin: 'scan' })) }], skipped: [], truncated: false }) };
  const { request, rpc, traces } = await service(t, {
    env: { ...env, SAGE_SEMANTIC_BUCKET: 'state', SAGE_WORKBENCH_ROLE_ARN: roleArn, SAGE_AWS_ACCOUNT_ID: '123456789012',
      SAGE_ACCESS_GROUPS_JSON: JSON.stringify(accessGroups), SAGE_T9_MODE: 'active', SAGE_CONTEXT_MCP_ORIGIN: 'https://sage.test',
      SAGE_CONTEXT_ATHENA_WORKGROUP: 'test' },
    adminDependencies: { s3: fakeS3(), glue: lake.glue, lakeformation: lake.lakeformation },
    semanticDependencies: { store: memorySemanticStore(), scanner, draftModel, retrieval, schedule: task => { scheduled = task(); },
      executor: { execute: async (sql, options) => {
        executions.push(options);
        return { columns: [{ name: 'n', type: 'bigint' }], rows: [{ n: 3 }], truncated: false, bytesScanned: 1,
          queryExecutionId: '20000000-0000-4000-8000-000000000001', check: { tables: ['sales_mart.orders'], scopes: {} } };
      } },
      syncAccess: async (model, previous, { groups, others }) => {
        const plan = planContexts({ model, previous, others, groups, catalogId: '123456789012' });
        synced.push(plan);
        return { created: [], updated: [], deleted: [], granted: plan.grants, revoked: [], unchanged: [],
          errors: failing ? [{ operation: 'grant', entry: 'north-sales SELECT sales_mart.orders', error: 'AccessDeniedException' }] : [] };
      } },
    accessDependencies: { sts: { send: async () => ({ Credentials: { AccessKeyId: 'a', SecretAccessKey: 'b', SessionToken: 'c',
      Expiration: new Date(Date.now() + 900_000) } }) } },
    t9Dependencies: { agent: async input => {
      invocations.push(input);
      return { invocationRequestId: 'agent', context: { protocol: 'mcp', revision, sqlProvider: 'verified-query', attempts: 1 },
        result: { status: 'answered', answer: '3 单。', revision, sql: 'SELECT 1', queryExecutionId: '20000000-0000-4000-8000-000000000001',
          columns: [], rows: [], truncated: false, model: null, evidence: { tables: [], sections: [], metrics: [] } } };
    } }
  });
  let version = 0;
  const admin = async (path, body, method = 'POST', subject = 'admin') => {
    const response = await request('/v1/admin/contexts' + path, { subject, method,
      body: { operationId: 'op-' + path.replaceAll('/', '.') + version, expectedVersion: version, ...body } });
    assert.equal(response.status, 200, JSON.stringify(response.data));
    ({ version } = response.data);
    return response.data;
  };
  const subject = (id, role) => ({ principal: { type: 'subject', id }, role, plants: [] });
  const planner = { principal: { type: 'group', id: 'north-sales' }, role: 'planner', plants: [] };
  const people = [subject('carol', 'editor'), subject('rita', 'reviewer')];
  await admin('', { context: { id: 'ecommerce', name: '电商', aliases: ['订单'], scope: null } });
  await admin('/ecommerce/sources', { source: { database: 'sales_mart' } });
  // Nothing is approved yet, so there is nothing to sync.
  assert.equal((await admin('/ecommerce/grants', { grants: people }, 'PUT')).access, null);

  const base = '/v1/contexts/ecommerce/semantic';
  assert.equal((await request(base + '/scans', { subject: 'carol', body: { operationId: 'scan', profile: false } })).status, 200);
  await scheduled;
  ({ revision } = (await request(base, { subject: 'carol' })).data.draft);
  const { model } = (await request(base + '/revisions/' + revision, { subject: 'carol' })).data;
  assert.ok(!('scopes' in model) && !('rowScopes' in model.sources[0]));
  await request(base + '/draft/submit', { subject: 'carol', body: { operationId: 'sub', expectedVersion: 1 } });
  assert.equal((await request(base + '/reviews', { subject: 'rita', body: { operationId: 'rev', revision, decision: 'approve' } })).status, 200);

  // Adding the group plans SELECT on the whole table at once; the sync outcome is returned and kept.
  const selects = plan => plan.grants.filter(({ permissions }) => permissions.includes('SELECT')).map(({ groupId, resource }) => [groupId, resource.Table?.Name]);
  assert.deepEqual(selects(synced.at(-1)), []);
  const saved = await admin('/ecommerce/grants', { grants: [...people, planner] }, 'PUT');
  assert.deepEqual(selects(synced.at(-1)), [['north-sales', 'orders']]);
  assert.deepEqual([synced.at(-1).filters, saved.access.granted, saved.access.errors], [[], 2, []]);
  assert.deepEqual(saved.context.accessSync, saved.access);
  assert.equal('accessChanged' in saved, false);

  const member = await token('grace', { groups: ['idp-north'] });
  const me = (await request('/v1/me', { bearer: member })).data.contexts.find(({ id }) => id === 'ecommerce');
  assert.deepEqual([me.plants, me.grants], [[], [{ role: 'planner', plants: [] }]]);
  const listed = (await rpc(member, 'list_contexts', {})).contexts.find(({ contextId }) => contextId === 'ecommerce');
  assert.deepEqual([listed.revision, listed.scopes], [revision, []]);
  assert.equal((await rpc(member, 'execute_sql', { contextId: 'ecommerce', sql: 'SELECT 1' })).rows[0].n, 3);
  assert.deepEqual(executions[0].grants, {});
  error(await request(base, { bearer: member }), 403, 'FORBIDDEN');
  for (const question of ['订单有多少？', '华南的订单有多少？']) {
    const answer = await request('/v1/ask', { bearer: member, body: { question } });
    assert.equal(answer.status, 200, JSON.stringify(answer.data));
    assert.deepEqual([answer.data.contextId, answer.data.plant, invocations.at(-1).focus], ['ecommerce', null, {}]);
  }
  error(await request('/v1/ask', { subject: 'planner-east', body: { question: '订单有多少？' } }), 403, 'FORBIDDEN');

  // A failed sync keeps the saved grants, is reported and can be retried.
  failing = true;
  const removed = await admin('/ecommerce/grants', { grants: people }, 'PUT');
  assert.deepEqual(selects(synced.at(-1)), []);
  assert.deepEqual(removed.context.grants, people);
  assert.equal(removed.access.errors[0].error, 'AccessDeniedException');
  const catalog = async () => (await request('/v1/admin/catalog', { subject: 'admin' })).data;
  assert.equal((await catalog()).contexts.find(({ id }) => id === 'ecommerce').accessSync.errors.length, 1);
  assert.deepEqual([(await catalog()).history[0].event, (await catalog()).history[0].failed, (await catalog()).version], ['access.synced', 1, version]);
  assert.ok(traces.some(trace => trace.action === 'admin.context.grants' && trace.admin.sync?.errors === 1));
  failing = false;
  error(await request('/v1/admin/contexts/ecommerce/access/sync', { subject: 'carol', method: 'POST' }), 403, 'FORBIDDEN');
  error(await request('/v1/admin/contexts/replenishment/access/sync', { subject: 'admin', method: 'POST' }), 409, 'CONTEXT_STATIC');
  const retried = await request('/v1/admin/contexts/ecommerce/access/sync', { subject: 'admin', method: 'POST' });
  assert.deepEqual([retried.data.access.errors, retried.data.version], [[], version]);

  // A name change is no access change. Turning the dimension on is one, and archiving revokes.
  const count = synced.length;
  assert.equal('access' in await admin('/ecommerce', { context: { name: '电商零售', aliases: ['订单'], scope: null } }, 'PUT'), false);
  assert.equal(synced.length, count);
  await admin('/ecommerce/grants', { grants: [...people, planner] }, 'PUT');
  const scoped = await admin('/ecommerce', { context: { name: '电商', scope: { id: 'region', label: '区域' }, plants: ['EAST'] } }, 'PUT');
  assert.ok(scoped.access);
  const checked = await request('/v1/admin/contexts/ecommerce/sources/sales_mart/check', { subject: 'admin', method: 'POST' });
  assert.deepEqual(checked.data.source.unscopedTables, ['orders']);
  ({ version } = checked.data);
  const archived = await admin('/ecommerce/archive', {});
  assert.deepEqual([synced.at(-1).grants, synced.at(-1).tables.map(({ table }) => table), archived.access.errors], [[], ['orders'], []]);
  assert.equal((await request('/v1/admin/contexts/ecommerce/access/sync', { subject: 'admin', method: 'POST' })).status, 200);
});

test('a Context created on one Workbench task is usable at once on another task', async t => {
  const lake = lakeFormation();
  const s3 = fakeS3();
  const options = { env: { ...env, SAGE_SEMANTIC_BUCKET: 'state', SAGE_WORKBENCH_ROLE_ARN: roleArn },
    adminDependencies: { s3, glue: lake.glue, lakeformation: lake.lakeformation } };
  const first = await service(t, options);
  const second = await service(t, options);
  // Warm the second task's cache before the Context exists.
  assert.equal((await second.request('/v1/admin/catalog', { subject: 'admin' })).status, 200);
  const created = await first.request('/v1/admin/contexts', { subject: 'admin', body: { operationId: 'c', expectedVersion: 0,
    context: { id: 'finance', name: '财务', scope: null, plants: [] } } });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  const uploaded = await second.request('/v1/contexts/finance/documents', { subject: 'admin', body: { operationId: 'd',
    document: { kind: 'glossary', title: '财务术语', text: '# 1 收入\n确认收入的口径。' } } });
  assert.equal(uploaded.status, 200, JSON.stringify(uploaded.data));
  // An identity without a grant is still refused after the fresh read.
  assert.equal((await second.request('/v1/contexts/finance/documents', { subject: 'planner-east' })).status, 403);
});
