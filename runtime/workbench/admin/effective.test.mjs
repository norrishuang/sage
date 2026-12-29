import assert from 'node:assert/strict';
import test from 'node:test';
import { createEffectiveCatalog } from './effective.mjs';

const staticCatalog = { plants: [{ id: 'EAST', name: '华东工厂', aliases: ['华东'] }],
  domains: [{ id: 'replenishment', name: '补货', plants: ['EAST'], aliases: ['补货'], activeReleaseId: null, candidates: [],
    exampleQuestions: [] }] };
const groups = [{ id: 'north-sales', idpGroups: ['idp-north'], roleArn: 'arn:aws-cn:iam::123456789012:role/north', workgroup: 'w',
  grants: [{ role: 'planner', domainId: 'replenishment', plants: ['EAST'] }] }];
const record = (id, extra = {}) => ({ id, name: id === 'ecommerce' ? '电商' : '财务', aliases: ['订单'], description: '',
  scope: { id: 'region', label: '区域' }, plants: ['NORTH', 'EAST'], archived: false,
  sources: [{ database: 'sales_mart', include: ['orders*'], exclude: [], scopeColumn: 'region_code', access: 'ready' }], ...extra });

function state(domains) {
  return { version: 7, plants: [{ id: 'NORTH', name: '华北区', aliases: ['华北'] }, { id: 'EAST', name: '冲突', aliases: [] }],
    domains, history: [], operations: {} };
}

test('managed grants apply through access groups and subjects, and archived or invalid grants do not', async () => {
  const grants = [
    { principal: { type: 'group', id: 'north-sales' }, role: 'planner', plants: ['NORTH'] },
    { principal: { type: 'subject', id: 'carol' }, role: 'editor', plants: ['NORTH', 'EAST'] },
    { principal: { type: 'group', id: 'unknown' }, role: 'planner', plants: ['NORTH'] },
    { principal: { type: 'subject', id: 'carol' }, role: 'owner', plants: ['NORTH'] },
    { principal: { type: 'subject', id: 'carol' }, role: 'reviewer', plants: ['SOUTH'] },
    { principal: { type: 'subject', id: 'carol' }, role: 'reviewer', plants: [] }
  ];
  const store = { read: async () => state([record('ecommerce', { grants }), record('finance', { archived: true, grants }),
    record('replenishment', { grants })]) };
  const effective = createEffectiveCatalog({ staticCatalog, accessGroups: groups, store });
  const view = await effective.get();
  assert.equal(view.version, 7);
  assert.deepEqual(view.catalog.plants.map(({ id }) => id), ['EAST', 'NORTH']);
  assert.deepEqual(view.catalog.domains.map(({ id }) => id), ['replenishment', 'ecommerce']);
  assert.deepEqual(view.catalog.domains[1], { id: 'ecommerce', name: '电商', plants: ['NORTH', 'EAST'], aliases: ['电商', '订单'],
    activeReleaseId: null, candidates: [], exampleQuestions: [], managed: true });
  assert.deepEqual(view.scopeCatalog.domains.map(({ id }) => id), ['replenishment', 'ecommerce']);

  assert.deepEqual(view.grantsFor({ subject: 'grace', accessGroups: ['north-sales'] }),
    [{ role: 'planner', domainId: 'ecommerce', plants: ['NORTH'] }]);
  assert.deepEqual(view.grantsFor({ subject: 'carol', accessGroups: [] }),
    [{ role: 'editor', domainId: 'ecommerce', plants: ['NORTH', 'EAST'] }]);
  assert.deepEqual(view.grantsFor({ subject: 'dave', accessGroups: [] }), []);
  // Lake Formation sync and data access see the access group with its managed grants added.
  assert.deepEqual(view.groups[0].grants, [...groups[0].grants, { role: 'planner', domainId: 'ecommerce', plants: ['NORTH'] }]);
  assert.deepEqual(view.semanticConfig('ecommerce'), { sources: [{ database: 'sales_mart', include: ['orders*'],
    scopeColumn: 'region_code', access: 'ready' }], scopes: [{ id: 'region', label: '区域' }] });
  assert.equal(view.semanticConfig('finance'), undefined);
  assert.equal(view.managed.has('replenishment'), false);
});

test('the view is cached for the TTL, reloaded after invalidation and falls back when the store fails', async () => {
  let reads = 0;
  let current = state([record('ecommerce', { grants: [] })]);
  let failure;
  const store = { read: async () => { reads++; if (failure) throw failure; return structuredClone(current); } };
  const clock = { now: 0 };
  const errors = [];
  const effective = createEffectiveCatalog({ staticCatalog, accessGroups: groups, store, now: () => clock.now,
    onError: error => errors.push(error) });
  await Promise.all([effective.get(), effective.get()]);
  assert.equal(reads, 1);
  current = state([record('ecommerce', { archived: true, grants: [] })]);
  clock.now = 14_999;
  assert.equal((await effective.get()).managed.has('ecommerce'), true);
  effective.invalidate();
  assert.equal((await effective.get()).managed.has('ecommerce'), false);
  assert.equal(reads, 2);

  current = state([record('ecommerce', { grants: [] })]);
  clock.now += 15_000;
  assert.equal((await effective.get()).managed.has('ecommerce'), true);
  failure = new Error('S3 outage');
  clock.now += 15_000;
  const stale = await effective.get();
  assert.equal(stale.status, 'stale');
  assert.equal(stale.managed.has('ecommerce'), true);
  clock.now += 5 * 60_000;
  const fallback = await effective.get();
  assert.equal(fallback.status, 'unavailable');
  assert.deepEqual(fallback.catalog, staticCatalog);
  assert.equal(errors.length, 2);
  await assert.rejects(effective.get({ fresh: true }), /S3 outage/);
});

test('without a managed store the static configuration is the whole view', async () => {
  const effective = createEffectiveCatalog({ staticCatalog, accessGroups: groups });
  const view = await effective.get();
  assert.equal(view.status, 'static');
  assert.equal(view.catalog, staticCatalog);
  assert.equal(view.groups, groups);
  assert.deepEqual(view.grantsFor({ subject: 'x', accessGroups: ['north-sales'] }), []);
});

test('Lake Formation planning gives access group roles the managed domain grants', async () => {
  const { planAccess } = await import('../authz/lake-formation-sync.mjs');
  const store = { read: async () => state([record('ecommerce', { grants: [
    { principal: { type: 'group', id: 'north-sales' }, role: 'planner', plants: ['NORTH'] }] })]) };
  const view = await createEffectiveCatalog({ staticCatalog, accessGroups: groups, store }).get();
  const model = { domain: { id: 'ecommerce' }, sources: [{ id: 'orders', database: 'sales_mart', table: 'orders',
    rowScopes: { region: 'region_code' }, columns: [{ name: 'region_code', type: 'string' }] }] };
  const plan = planAccess({ model, groups: view.groups, catalogId: '123456789012' });
  assert.deepEqual(plan.filters.map(({ rowFilter }) => rowFilter), ["region_code IN ('NORTH')"]);
  assert.deepEqual(planAccess({ model, groups, catalogId: '123456789012' }).filters, []);
});

test('grants without values count only on a Context without a dimension', async () => {
  const grants = [{ principal: { type: 'group', id: 'north-sales' }, role: 'planner', plants: [] },
    { principal: { type: 'subject', id: 'carol' }, role: 'planner', plants: ['NORTH'] }];
  const store = { read: async () => state([record('ecommerce', { grants }), record('finance', { scope: null, plants: [], grants }),
    record('broken', { scope: null, grants }), record('empty', { plants: [], grants })]) };
  const view = await createEffectiveCatalog({ staticCatalog, accessGroups: groups, store }).get();
  assert.deepEqual([...view.managed.keys()], ['ecommerce', 'finance']);
  assert.deepEqual(view.grantsFor({ subject: 'x', accessGroups: ['north-sales'] }), [{ role: 'planner', domainId: 'finance', plants: [] }]);
  assert.deepEqual(view.grantsFor({ subject: 'carol', accessGroups: [] }), [{ role: 'planner', domainId: 'ecommerce', plants: ['NORTH'] }]);
  const config = view.semanticConfig('finance');
  assert.deepEqual([config.scopes, config.sources[0].scopeColumn], [[], undefined]);
});
