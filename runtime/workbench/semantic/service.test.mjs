import assert from 'node:assert/strict';
import test from 'node:test';
import { loadRegistry } from '../release/registry.mjs';
import { loadSemanticModel } from './model.mjs';
import { alignScopes, configureSemantic, modelRevision, overlayHuman } from './service.mjs';
import { draftModel } from './induce.mjs';

const catalog = loadRegistry().catalog;
const demo = () => structuredClone(loadSemanticModel(new URL('../../../fixtures/demo/replenishment/semantic-model.json', import.meta.url)));
const env = { SAGE_SEMANTIC_BASE_IRI: 'https://data.example.com/ontology/',
  SAGE_SEMANTIC_DOMAINS_JSON: JSON.stringify({ replenishment: { databases: ['sage_demo'],
    scopes: [{ id: 'plant', label: '工厂', column: 'plant_id' }] } }) };
const editor = { issuer: 'https://idp', subject: 'editor' };
const reviewer = { issuer: 'https://idp', subject: 'reviewer' };

function memoryStore() {
  const states = new Map();
  const artifacts = new Map();
  let etag = 0;
  const key = scope => scope.domainId + '/' + scope.plant;
  return {
    artifacts,
    async load(scope) {
      if (!states.has(key(scope))) states.set(key(scope), { value: JSON.stringify({ sequence: 0, version: 0, draft: null,
        review: null, approved: null, scans: [], history: [], operations: {} }), etag: String(++etag) });
      const { value, etag: tag } = states.get(key(scope));
      return { state: JSON.parse(value), etag: tag };
    },
    async save(scope, tag, state) {
      if (states.get(key(scope)).etag !== tag) return false;
      states.set(key(scope), { value: JSON.stringify(state), etag: String(++etag) });
      return true;
    },
    async putArtifact(scope, kind, id, value) { artifacts.set(key(scope) + '/' + kind + '/' + id, value); return value; },
    async getArtifact(scope, kind, id) { return artifacts.get(key(scope) + '/' + kind + '/' + id) ?? null; }
  };
}

function scannedSources() {
  return demo().sources.map(source => ({ ...source, origin: 'scan', rowScopes: undefined,
    columns: source.columns.map(({ name, type }) => ({ name, type })) })).map(({ rowScopes, ...source }) => source);
}

function fixture(overrides = {}) {
  const tasks = [];
  const graphs = [];
  const store = memoryStore();
  const dependencies = {
    store,
    scanner: { scanDatabases: async ({ databases }) => {
      assert.deepEqual(databases, ['sage_demo']);
      return { sources: scannedSources(), skipped: [], truncated: false };
    } },
    profiler: { profileSource: async () => ({ bytesScanned: 10, columns: {} }), applyProfile: source => source },
    draftModel: ({ domain, sources }) => ({ schemaVersion: 'sage.semantic/v1', domain, sources,
      concepts: sources.map((source, index) => ({ id: 'C' + index, label: source.table, source: source.id,
        key: [source.columns[0].name], origin: 'scan' })) }),
    chat: { model: 'fake' },
    induceModel: async ({ draft }) => ({ model: { ...draft, concepts: draft.concepts.map(concept => ({ ...concept, origin: 'llm' })) },
      report: { model: 'fake', accepted: { concepts: 4 }, dropped: [], repaired: false } }),
    graphStore: { ensureRepository: async () => {}, putGraph: async (iri, turtle) => { graphs.push({ iri, turtle }); } },
    toTurtle: model => '# ' + model.domain.id,
    graphIri: ({ baseIri, domainId, revision }) => baseIri + domainId + '/semantic/' + revision,
    schedule: task => { tasks.push(task()); },
    ...overrides
  };
  const semantic = configureSemantic(env, catalog, dependencies);
  return { semantic, tasks, graphs, store, settle: () => Promise.all(tasks.splice(0)) };
}

const call = (semantic, action, actor, payload, resourceId) =>
  semantic.handle({ action, domainId: 'replenishment', actor, payload, resourceId });

test('a scan produces a draft that an independent reviewer approves into the graph store', async () => {
  const { semantic, settle, graphs } = fixture();
  const { scan } = await call(semantic, 'semantic.scan', editor, { operationId: 'scan-1' });
  assert.equal(scan.status, 'running');
  assert.deepEqual(await call(semantic, 'semantic.scan', editor, { operationId: 'scan-1' }), { scan });
  await settle();
  const state = await call(semantic, 'semantic.state', editor);
  assert.equal(state.scans[0].status, 'succeeded');
  assert.equal(state.scans[0].adopted, true);
  assert.equal(state.draft.via, 'scan');
  const { model } = await call(semantic, 'semantic.revision', editor, undefined, state.draft.revision);
  assert.equal(modelRevision(model), state.draft.revision);
  assert.ok(model.concepts.every(concept => concept.origin === 'llm'));

  await call(semantic, 'semantic.submit', editor, { operationId: 'submit-1', expectedVersion: state.version });
  await assert.rejects(call(semantic, 'semantic.review', editor,
    { operationId: 'self-review', revision: state.draft.revision, decision: 'approve' }), { code: 'FORBIDDEN' });
  const approved = await call(semantic, 'semantic.review', reviewer,
    { operationId: 'review-1', revision: state.draft.revision, decision: 'approve' });
  assert.equal(approved.approved.revision, state.draft.revision);
  assert.equal(approved.approved.graphIri, 'https://data.example.com/ontology/replenishment/semantic/' + state.draft.revision);
  assert.equal(graphs.length, 1);
  assert.equal((await semantic.approved('replenishment')).model.domain.id, 'replenishment');
});

test('a model timeout is retried once and a model that still fails leaves the scanned draft', async () => {
  const { SageError } = await import('../errors.mjs');
  for (const [failures, expected] of [[['MODEL_TIMEOUT'], 'llm'], [['MODEL_TIMEOUT', 'MODEL_TIMEOUT'], 'scan'],
    [['MODEL_UNAVAILABLE'], 'scan']]) {
    let calls = 0;
    const { semantic, settle } = fixture({ induceModel: async ({ draft }) => {
      if (calls < failures.length) throw new SageError(failures[calls++]);
      calls++;
      return { model: { ...draft, concepts: draft.concepts.map(concept => ({ ...concept, origin: 'llm' })) },
        report: { model: 'fake', accepted: { concepts: 4 }, dropped: [], repaired: false } };
    } });
    await call(semantic, 'semantic.scan', editor, { operationId: 'scan-1' });
    await settle();
    const state = await call(semantic, 'semantic.state', editor);
    assert.equal(state.scans[0].status, 'succeeded');
    assert.equal(calls, failures[0] === 'MODEL_TIMEOUT' ? 2 : 1);
    const { model } = await call(semantic, 'semantic.revision', editor, undefined, state.draft.revision);
    assert.ok(model.concepts.every(concept => concept.origin === expected));
    if (expected === 'scan') assert.deepEqual(state.scans[0].induction, { model: 'fake', errorCode: failures.at(-1) });
  }
});

test('scans validate the requested databases and run one at a time', async () => {
  const { semantic, settle } = fixture();
  await assert.rejects(call(semantic, 'semantic.scan', editor, { operationId: 'x', databases: ['other_db'] }),
    { code: 'BAD_REQUEST' });
  await assert.rejects(call(semantic, 'semantic.scan', editor, { operationId: 'y', include: ['bad;name'] }),
    { code: 'BAD_REQUEST' });
  await call(semantic, 'semantic.scan', editor, { operationId: 'a' });
  await assert.rejects(call(semantic, 'semantic.scan', editor, { operationId: 'b' }), { code: 'SCAN_BUSY' });
  await settle();
  await assert.rejects(call(semantic, 'semantic.scan', editor, { operationId: 'a', profile: false }),
    { code: 'OPERATION_CONFLICT' });
});

test('a failed scan records its error code and leaves the draft unchanged', async () => {
  const failure = Object.assign(new Error('x'), { code: 'CATALOG_UNAVAILABLE' });
  const { SageError } = await import('../errors.mjs');
  const { semantic, settle } = fixture({ scanner: { scanDatabases: async () => { throw new SageError('CATALOG_UNAVAILABLE'); } } });
  assert.ok(failure);
  await call(semantic, 'semantic.scan', editor, { operationId: 'scan' });
  await settle();
  const state = await call(semantic, 'semantic.state', editor);
  assert.equal(state.scans[0].status, 'failed');
  assert.equal(state.scans[0].errorCode, 'CATALOG_UNAVAILABLE');
  assert.equal(state.draft, null);
});

test('editor revisions are validated and withdraw a pending review', async () => {
  const { semantic } = fixture();
  const model = demo();
  const first = await call(semantic, 'semantic.draft', editor, { operationId: 'edit-1', expectedVersion: 0, model });
  await assert.rejects(call(semantic, 'semantic.draft', editor, { operationId: 'edit-2', expectedVersion: 0, model }),
    { code: 'REVISION_CONFLICT' });
  const broken = demo();
  broken.relationships[0].to = 'Missing';
  await assert.rejects(call(semantic, 'semantic.draft', editor, { operationId: 'edit-3', expectedVersion: 1, model: broken }),
    error => error.code === 'SEMANTIC_MODEL_INVALID' && error.details.some(detail => /Missing/.test(detail)));
  await call(semantic, 'semantic.submit', editor, { operationId: 'submit', expectedVersion: first.version });
  const changed = demo();
  changed.domain.description = '更新说明';
  await call(semantic, 'semantic.draft', editor, { operationId: 'edit-4', expectedVersion: first.version, model: changed });
  const state = await call(semantic, 'semantic.state', editor);
  assert.equal(state.review, null);
  assert.equal(state.history[1].event, 'review.withdrawn');
  await assert.rejects(call(semantic, 'semantic.review', reviewer,
    { operationId: 'late', revision: first.draft.revision, decision: 'approve' }), { code: 'WORKFLOW_CONFLICT' });
});

test('a scan finishing after a human edit does not replace the draft', async () => {
  const fixtureState = fixture({ schedule: task => { fixtureState.pending = task; } });
  const { semantic } = fixtureState;
  await call(semantic, 'semantic.scan', editor, { operationId: 'scan' });
  await call(semantic, 'semantic.draft', editor, { operationId: 'edit', expectedVersion: 0, model: demo() });
  await fixtureState.pending();
  const state = await call(semantic, 'semantic.state', editor);
  assert.equal(state.draft.via, 'edit');
  assert.equal(state.scans[0].status, 'succeeded');
  assert.equal(state.scans[0].adopted, undefined);
  const adopted = await call(semantic, 'semantic.adopt', editor,
    { operationId: 'adopt', expectedVersion: state.version, revision: state.scans[0].revision });
  assert.equal(adopted.draft.revision, state.scans[0].revision);
  assert.equal((await call(semantic, 'semantic.state', editor)).scans[0].adopted, true);
});

test('rescans keep human-owned elements of the current draft', () => {
  const current = demo();
  const fresh = demo();
  for (const source of fresh.sources) {
    source.origin = 'scan';
    for (const column of source.columns) { column.origin = 'scan'; delete column.description; }
  }
  fresh.metrics = [];
  fresh.verifiedQueries = [];
  for (const source of current.sources) source.origin = 'scan';
  current.sources[0].columns[6].origin = 'human';
  const merged = overlayHuman(fresh, current);
  assert.equal(merged.sources[0].columns[6].description, current.sources[0].columns[6].description);
  assert.equal(merged.sources[0].columns[5].description, undefined);
  assert.deepEqual(merged.metrics.map(metric => metric.id), ['shortageUnits', 'shortComponentCount', 'lowestQuotePrice']);
  assert.equal(merged.verifiedQueries.length, 2);
});

test('the semantic service is disabled without storage and rejects unknown domains', () => {
  assert.equal(configureSemantic({}, catalog), null);
  assert.throws(() => configureSemantic({ ...env, SAGE_SEMANTIC_DOMAINS_JSON: '{"unknown":{"databases":["a"]}}' },
    catalog, { store: memoryStore() }), /not in the catalog/);
});

test('approval compiles verified queries first', async () => {
  const { SageError } = await import('../errors.mjs');
  const checked = [];
  const { semantic, graphs } = fixture({ verifyQuery: async sql => {
    checked.push(sql);
    if (/supplier_qualification/.test(sql)) throw Object.assign(new SageError('SQL_INVALID'), { detail: 'COLUMN_NOT_FOUND' });
  } });
  const { draft, version } = await call(semantic, 'semantic.draft', editor, { operationId: 'e', expectedVersion: 0, model: demo() });
  await call(semantic, 'semantic.submit', editor, { operationId: 's', expectedVersion: version });
  await assert.rejects(call(semantic, 'semantic.review', reviewer, { operationId: 'r', revision: draft.revision, decision: 'approve' }),
    error => error.code === 'SEMANTIC_MODEL_INVALID'
      && error.details.some(detail => /short-component-suppliers: SQL_INVALID COLUMN_NOT_FOUND/.test(detail)));
  assert.equal(checked.length, 2);
  assert.equal(graphs.length, 0);
  assert.equal((await call(semantic, 'semantic.state', editor)).review.revision, draft.revision);
});

test('approval syncs Lake Formation access and fails closed on sync errors', async () => {
  const reports = [{ created: ['f'], updated: [], deleted: [], granted: ['g1', 'g2'], revoked: [], unchanged: [], errors: [] },
    { created: [], updated: [], deleted: [], granted: [], revoked: [], unchanged: [],
      errors: [{ operation: 'BatchGrantPermissions', entry: 'east SELECT sage_demo.t', error: 'AccessDeniedException' }] }];
  const synced = [];
  const run = async report => {
    const { semantic, graphs } = fixture({ syncAccess: async model => { synced.push(model.domain.id); return report; } });
    const { draft, version } = await call(semantic, 'semantic.draft', editor, { operationId: 'e', expectedVersion: 0, model: demo() });
    await call(semantic, 'semantic.submit', editor, { operationId: 's', expectedVersion: version });
    return { result: call(semantic, 'semantic.review', reviewer, { operationId: 'r', revision: draft.revision, decision: 'approve' }),
      graphs, semantic };
  };
  const ok = await run(reports[0]);
  const approved = await ok.result;
  assert.deepEqual([approved.approved.access.created, approved.approved.access.granted], [1, 2]);
  const bad = await run(reports[1]);
  await assert.rejects(bad.result, error => error.code === 'ACCESS_SYNC_FAILED'
    && error.details[0] === 'BatchGrantPermissions east SELECT sage_demo.t: AccessDeniedException');
  assert.equal(bad.graphs.length, 0);
  assert.equal((await call(bad.semantic, 'semantic.state', editor)).approved, null);
  assert.deepEqual(synced, ['replenishment', 'replenishment']);
});

test('managed domains resolve at runtime, sync Lake Formation with effective access groups and scan per source', async () => {
  const groups = [{ id: 'north-sales', roleArn: 'arn:aws-cn:iam::123456789012:role/north',
    grants: [{ role: 'planner', domainId: 'ecommerce', plants: ['NORTH'] }] }];
  const synced = [];
  const scans = [];
  const domain = { id: 'ecommerce', name: '电商', aliases: ['电商'], plants: ['NORTH'] };
  const config = { sources: [{ database: 'sage_demo', exclude: ['*_tmp'], scopeColumn: 'plant_id', access: 'ready' },
    { database: 'blocked_db', access: 'needs_grant' }], scopes: [{ id: 'region', label: '区域' }] };
  const document = { id: 'refund', kind: 'sop', title: '退款', concepts: [], sections: [{ id: '1', title: '1 目的', summary: '规范退款。' }] };
  const { semantic, settle } = fixture({
    lookup: async id => id === 'ecommerce' ? { domain, config } : null,
    documents: async () => [document],
    accessGroups: async () => groups,
    draftModel,
    scanner: { scanDatabases: async request => { scans.push(request); return { sources: scannedSources(), skipped: [], truncated: false }; } },
    chat: undefined,
    syncAccess: async (model, previous, effective) => {
      synced.push([model.domain.id, effective.groups]);
      return { created: [], updated: [], deleted: [], granted: [], revoked: [], unchanged: [], errors: [] };
    }
  });
  const managed = (action, actor, payload, resourceId) => semantic.handle({ action, domainId: 'ecommerce', actor, payload, resourceId });
  const state = await managed('semantic.state', editor);
  assert.deepEqual([state.configured, state.databases], [true, ['sage_demo', 'blocked_db']]);
  await assert.rejects(managed('semantic.scan', editor, { operationId: 'all' }),
    error => error.code === 'SOURCE_ACCESS_REQUIRED' && error.details[0] === 'blocked_db');
  await managed('semantic.scan', editor, { operationId: 'ready', databases: ['sage_demo'] });
  await settle();
  assert.deepEqual(scans[0].filters, { sage_demo: { include: undefined, exclude: ['*_tmp'] } });
  const { draft, scans: recorded } = await managed('semantic.state', editor);
  assert.equal(recorded[0].status, 'succeeded', JSON.stringify(recorded[0]));
  const model = await semantic.getModel('ecommerce', draft.revision);
  assert.deepEqual(model.documents, [document]);
  assert.ok(model.sources.filter(source => source.columns.some(column => column.name === 'plant_id'))
    .every(source => source.rowScopes.region === 'plant_id'));
  await managed('semantic.submit', editor, { operationId: 's', expectedVersion: 1 });
  await managed('semantic.review', reviewer, { operationId: 'r', revision: draft.revision, decision: 'approve' });
  assert.deepEqual(synced, [['ecommerce', groups]]);
  await assert.rejects(semantic.handle({ action: 'semantic.state', domainId: 'unknown', actor: editor }), { code: 'NOT_FOUND' });
});

test('a rollback goes through review again, with EXPLAIN and Lake Formation sync, and both runs are recorded', async () => {
  let fail = true;
  const synced = [];
  const { semantic } = fixture({
    verifyQuery: async () => {},
    syncAccess: async model => {
      synced.push(model.domain.description ?? null);
      return { created: [], updated: [], deleted: [], granted: ['g'], revoked: [], unchanged: [],
        errors: fail ? [{ operation: 'grant', entry: 'east', error: 'AccessDeniedException' }] : [] };
    }
  });
  const list = async () => (await call(semantic, 'semantic.revisions', editor)).revisions;
  assert.deepEqual(await list(), []);
  let version = 0;
  const publish = async (id, action, payload) => {
    const { draft } = await call(semantic, action, editor, { operationId: id, expectedVersion: version, ...payload });
    version += 1;
    await call(semantic, 'semantic.submit', editor, { operationId: id + '-submit', expectedVersion: version });
    return draft.revision;
  };
  const approve = (id, revision) => call(semantic, 'semantic.review', reviewer, { operationId: id, revision, decision: 'approve' });

  const first = await publish('one', 'semantic.draft', { model: demo() });
  await assert.rejects(approve('r0', first), { code: 'ACCESS_SYNC_FAILED' });
  const [failed] = await list();
  assert.deepEqual([failed.decision, failed.current, failed.verification.status, failed.access.errorCode, failed.access.errors],
    [null, ['draft', 'review'], 'passed', 'ACCESS_SYNC_FAILED', ['grant east: AccessDeniedException']]);
  fail = false;
  await approve('r1', first);
  const changed = demo();
  changed.domain.description = '新口径';
  const second = await publish('two', 'semantic.draft', { model: changed });
  await approve('r2', second);
  const { changes } = await semantic.handle({ action: 'semantic.diff', domainId: 'replenishment', actor: editor, query: { from: first, to: second } });
  assert.deepEqual(changes.map(({ kind }) => kind), ['context']);
  await assert.rejects(semantic.handle({ action: 'semantic.diff', domainId: 'replenishment', actor: editor, query: { to: 'f'.repeat(64) } }), { code: 'NOT_FOUND' });

  assert.equal(await publish('back', 'semantic.adopt', { revision: first }), first);
  assert.equal((await semantic.approved('replenishment')).revision, second);
  const calls = synced.length;
  await approve('r3', first);
  assert.ok(synced.length > calls);
  assert.equal((await semantic.approved('replenishment')).revision, first);
  const [latest, older] = await list();
  assert.deepEqual([latest.revision, latest.source, latest.current, latest.decision, latest.verification.queries, latest.access.granted],
    [first, 'edit', ['draft', 'approved'], 'approve', 2, 1]);
  assert.ok(latest.adoptedAt);
  assert.deepEqual([older.revision, older.decision, older.current], [second, 'approve', []]);
});

const report = extra => ({ created: [], updated: [], deleted: [], granted: [], revoked: [], unchanged: [], errors: [], ...extra });

test('a rescan drops the dimension its Context no longer has and keeps edited bindings of one that stays', () => {
  const current = demo();
  const plain = draftModel({ domain: { id: 'x', name: 'x' }, sources: scannedSources() });
  assert.ok(!('scopes' in plain));
  const open = alignScopes(overlayHuman(plain, current), plain);
  assert.ok(!('scopes' in open) && open.sources.every(source => !('rowScopes' in source)));
  current.sources[0].rowScopes = { plant: 'component_id' };
  const fresh = draftModel({ domain: { id: 'x', name: 'x' }, sources: scannedSources(), scopes: [{ id: 'plant', label: '工厂', column: 'plant_id' }] });
  assert.deepEqual(alignScopes(current, fresh).sources[0].rowScopes, { plant: 'component_id' });
  const renamed = draftModel({ domain: { id: 'x', name: 'x' }, sources: scannedSources(), scopes: [{ id: 'site', label: '厂区', column: 'plant_id' }] });
  assert.deepEqual(alignScopes(current, renamed).sources[0].rowScopes, { site: 'plant_id' });
});

test('a model with a dimension is refused on a Context without one', async () => {
  const domain = { id: 'replenishment', name: '补货', aliases: [], plants: [], managed: true };
  const semantic = configureSemantic({}, { domains: [] }, { store: memoryStore(), lookup: async () => ({ domain, config: null }) });
  const save = (model, operationId) => call(semantic, 'semantic.draft', editor, { operationId, expectedVersion: 0, model });
  await assert.rejects(save(demo(), 'a'), error => error.code === 'SEMANTIC_MODEL_INVALID' && /no row-level dimension/.test(error.details[0]));
  const model = demo();
  delete model.scopes;
  for (const source of model.sources) delete source.rowScopes;
  assert.ok((await save(model, 'b')).draft.revision);
});

test('an access sync uses the approved revision, sees other Contexts and repeats when grants change meanwhile', async () => {
  let groups = [{ id: 'g', grants: ['old'] }];
  const calls = [];
  const saved = [];
  let during = () => {};
  const { semantic, store } = fixture({ accessGroups: async () => groups, contexts: async () => ['replenishment', 'quality'],
    recordAccess: async (domainId, access) => { saved.push([domainId, access.errors]); },
    syncAccess: async (model, previous, options) => {
      calls.push([model.domain.id, options.groups[0].grants[0], options.others?.length ?? 0]);
      during();
      return report({ granted: ['x'], errors: calls.length === 2 ? [{ operation: 'grant', entry: 'x', error: 'Denied' }] : [] });
    } });
  assert.equal(await semantic.syncAccess('replenishment'), null);
  await semantic.bootstrap({ domainId: 'replenishment', model: demo(), actor: editor, event: 'test' });
  assert.deepEqual([calls, saved], [[['replenishment', 'old', 0]], [['replenishment', []]]]);
  const { state, etag } = await store.load({ domainId: 'replenishment', plant: 'domain' });
  await store.putArtifact({ domainId: 'quality', plant: 'domain' }, 'model', state.approved.revision, JSON.stringify(demo()));
  const quality = await store.load({ domainId: 'quality', plant: 'domain' });
  await store.save({ domainId: 'quality', plant: 'domain' }, quality.etag, state);
  assert.ok(etag);

  during = () => { groups = [{ id: 'g', grants: ['new'] }]; };
  const access = await semantic.syncAccess('replenishment');
  assert.deepEqual(calls.slice(1), [['replenishment', 'old', 1], ['replenishment', 'new', 1]]);
  assert.deepEqual([access.granted, access.errors, 'unchanged' in access], [2, [], false]);
  let n = 0;
  during = () => { groups = [{ id: 'g', grants: [String(n++)] }]; };
  assert.deepEqual((await semantic.syncAccess('replenishment')).errors, [{ operation: 'sync', entry: 'replenishment', error: 'ACCESS_CHANGED' }]);
});
