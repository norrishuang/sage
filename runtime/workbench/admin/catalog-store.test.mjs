import assert from 'node:assert/strict';
import test from 'node:test';
import { fakeS3 } from '../test-support/fake-s3.mjs';
import { createCatalogStore, createS3Document } from './catalog-store.mjs';

const staticCatalog = { plants: [{ id: 'EAST', name: '华东工厂', aliases: ['华东'] }],
  domains: [{ id: 'replenishment', name: '补货', plants: ['EAST'], aliases: ['补货'] }] };
const admin = { issuer: 'https://idp', subject: 'admin' };
const domain = { id: 'ecommerce', name: '电商', aliases: ['订单', 'GMV'], description: '线上订单', scope: { id: 'region', label: '区域' },
  plants: ['NORTH', 'EAST'] };
const plants = [{ id: 'NORTH', name: '华北区', aliases: ['华北'] }];

function setup() {
  const s3 = fakeS3();
  const document = createS3Document({ bucket: 'state', key: 'admin/catalog.json', client: s3 });
  const store = createCatalogStore({ document, staticCatalog, accessGroupIds: ['north-sales'],
    now: () => new Date('2026-12-29T00:00:00.000Z') });
  return { s3, store };
}

const code = async (promise, expected) => {
  await assert.rejects(promise, error => error.code === expected);
};

test('domains are created with history, replayed by operation and protected by the expected version', async () => {
  const { s3, store } = setup();
  const created = await store.createDomain({ actor: admin, operationId: 'op-1', expectedVersion: 0, domain, plants });
  assert.equal(created.version, 1);
  assert.deepEqual(created.domain.grants, [{ principal: { type: 'subject', id: 'admin' }, role: 'admin', plants: ['NORTH', 'EAST'] }]);
  assert.equal(created.domain.archived, false);
  const stored = JSON.parse(s3.objects.get('admin/catalog.json').body);
  assert.deepEqual(stored.plants, plants);
  assert.deepEqual(stored.history.map(({ event, domainId, plants: added }) => [event, domainId, added]),
    [['domain.created', 'ecommerce', ['NORTH']]]);

  const replay = await store.createDomain({ actor: admin, operationId: 'op-1', expectedVersion: 0, domain, plants });
  assert.equal(replay.replayed, true);
  assert.deepEqual({ ...replay, replayed: undefined }, { ...created, replayed: undefined });
  await code(store.createDomain({ actor: admin, operationId: 'op-1', expectedVersion: 0, domain: { ...domain, name: '别的' }, plants }),
    'OPERATION_CONFLICT');
  await code(store.createDomain({ actor: admin, operationId: 'op-2', expectedVersion: 0, domain: { ...domain, id: 'finance' } }),
    'REVISION_CONFLICT');
  await code(store.createDomain({ actor: admin, operationId: 'op-3', expectedVersion: 1, domain }), 'CONTEXT_EXISTS');
  await code(store.createDomain({ actor: admin, operationId: 'op-4', expectedVersion: 1, domain: { ...domain, id: 'replenishment' } }),
    'CONTEXT_EXISTS');
  await code(store.createDomain({ actor: admin, operationId: 'op-5', expectedVersion: 1, domain: { ...domain, id: 'finance' },
    plants: [{ id: 'EAST', name: '重定义' }] }), 'PLANT_EXISTS');
  await code(store.createDomain({ actor: admin, operationId: 'op-6', expectedVersion: 1, domain: { ...domain, id: 'finance',
    plants: ['SOUTH'] } }), 'ADMIN_INPUT_INVALID');
  for (const bad of [{ ...domain, id: 'Bad' }, { ...domain, id: 'x', scope: { id: 'Region', label: 'x' } }, { ...domain, id: 'x', plants: [] },
    { ...domain, id: 'x', extra: true }, { ...domain, id: 'x', name: '' }]) {
    await code(store.createDomain({ actor: admin, operationId: 'op-bad', expectedVersion: 1, domain: bad }), 'ADMIN_INPUT_INVALID');
  }
  await assert.rejects(store.createDomain({ actor: admin, operationId: 'op-9', expectedVersion: 1,
    domain: { ...domain, id: 'Bad', scope: { id: 'region' } } }), error => error.code === 'ADMIN_INPUT_INVALID'
    && error.details.includes('context.id must match ^[a-z][a-z0-9-]{0,63}$')
    && error.details.includes('context.scope is missing label'));
  await assert.rejects(store.createDomain({ actor: admin, operationId: 'op-6b', expectedVersion: 1, domain: { ...domain, id: 'finance',
    plants: ['SOUTH'] } }), error => /unknown dimension values SOUTH/.test(error.details[0]));
  await code(store.updateDomain({ actor: admin, operationId: 'op-7', expectedVersion: 1, domainId: 'replenishment',
    domain: { name: 'x', scope: domain.scope, plants: ['EAST'] } }), 'CONTEXT_STATIC');
  await code(store.updateDomain({ actor: admin, operationId: 'op-8', expectedVersion: 1, domainId: 'missing',
    domain: { name: 'x', scope: domain.scope, plants: ['EAST'] } }), 'NOT_FOUND');
  assert.equal((await store.read()).version, 1);
});

test('concurrent writers with the same version: one wins, the other gets REVISION_CONFLICT', async () => {
  const { store } = setup();
  await store.createDomain({ actor: admin, operationId: 'create', expectedVersion: 0, domain, plants });
  const results = await Promise.allSettled([
    store.setGrants({ actor: admin, operationId: 'a', expectedVersion: 1, domainId: 'ecommerce',
      grants: [{ principal: { type: 'group', id: 'north-sales' }, role: 'planner', plants: ['NORTH'] }] }),
    store.updateDomain({ actor: admin, operationId: 'b', expectedVersion: 1, domainId: 'ecommerce',
      domain: { name: '电商平台', scope: domain.scope, plants: ['NORTH'] } })
  ]);
  assert.deepEqual(results.map(({ status }) => status).sort(), ['fulfilled', 'rejected']);
  assert.equal(results.find(({ status }) => status === 'rejected').reason.code, 'REVISION_CONFLICT');
  assert.equal((await store.read()).version, 2);
});

test('a write that loses the ETag race reloads and re-checks the version and the operation', async () => {
  const { s3, store } = setup();
  await store.createDomain({ actor: admin, operationId: 'create', expectedVersion: 0, domain, plants });
  // Another task writes the same operation between this load and save.
  let raced = false;
  s3.before = async (name, input) => {
    if (name !== 'PutObjectCommand' || raced) return;
    raced = true;
    const state = JSON.parse(s3.objects.get(input.Key).body);
    s3.before = null;
    await createCatalogStore({ document: createS3Document({ bucket: 'state', key: input.Key, client: s3 }), staticCatalog,
      accessGroupIds: ['north-sales'] }).archiveDomain({ actor: admin, operationId: 'archive', expectedVersion: state.version,
      domainId: 'ecommerce' });
  };
  const replay = await store.archiveDomain({ actor: admin, operationId: 'archive', expectedVersion: 1, domainId: 'ecommerce' });
  assert.equal(raced, true);
  assert.equal(replay.replayed, true);
  assert.equal(replay.domain.archived, true);
  await code(store.setGrants({ actor: admin, operationId: 'late', expectedVersion: 2, domainId: 'ecommerce', grants: [] }),
    'CONTEXT_ARCHIVED');
  const state = await store.read();
  assert.deepEqual(state.history.map(({ event }) => event), ['domain.created', 'domain.archived']);
});

test('grants use the role table, the domain scope values and configured access groups only', async () => {
  const { store } = setup();
  await store.createDomain({ actor: admin, operationId: 'create', expectedVersion: 0, domain, plants });
  const grant = { principal: { type: 'group', id: 'north-sales' }, role: 'planner', plants: ['NORTH'] };
  for (const grants of [[{ ...grant, role: 'owner' }], [{ ...grant, plants: ['WEST'] }], [{ ...grant, plants: [] }],
    [{ ...grant, principal: { type: 'group', id: 'unknown' } }], [{ ...grant, principal: { type: 'role', id: 'x' } }],
    [{ ...grant, permissions: ['catalog.admin'] }], [grant, grant], 'all']) {
    await code(store.setGrants({ actor: admin, operationId: 'g-' + JSON.stringify(grants).length, expectedVersion: 1,
      domainId: 'ecommerce', grants }), 'ADMIN_INPUT_INVALID');
  }
  const subject = { principal: { type: 'subject', id: 'carol' }, role: 'editor', plants: ['NORTH', 'EAST'] };
  const saved = await store.setGrants({ actor: admin, operationId: 'g', expectedVersion: 1, domainId: 'ecommerce', grants: [grant, subject] });
  assert.deepEqual(saved.domain.grants, [grant, subject]);
  // Removing a scope value from the domain narrows the grants.
  const updated = await store.updateDomain({ actor: admin, operationId: 'u', expectedVersion: 2, domainId: 'ecommerce',
    domain: { name: '电商', scope: domain.scope, plants: ['EAST'] } });
  assert.deepEqual(updated.domain.grants, [{ ...subject, plants: ['EAST'] }]);
  assert.equal((await store.read()).history.at(-1).droppedGrants, 1);
});

test('sources attach once per database and record checks and removals', async () => {
  const { store } = setup();
  await store.createDomain({ actor: admin, operationId: 'create', expectedVersion: 0, domain, plants });
  const source = { database: 'sales_mart', include: ['orders*'], scopeColumn: 'region_code' };
  const attached = await store.attachSource({ actor: admin, operationId: 's', expectedVersion: 1, domainId: 'ecommerce', source,
    assessment: { access: 'needs_grant', checkedAt: '2026-12-29T00:00:00.000Z', instructions: ['aws lakeformation ...'] } });
  assert.deepEqual([attached.source.database, attached.source.include, attached.source.exclude, attached.source.access],
    ['sales_mart', ['orders*'], [], 'needs_grant']);
  await code(store.attachSource({ actor: admin, operationId: 's2', expectedVersion: 2, domainId: 'ecommerce', source,
    assessment: { access: 'ready' } }), 'SOURCE_EXISTS');
  await code(store.attachSource({ actor: admin, operationId: 's3', expectedVersion: 2, domainId: 'ecommerce',
    source: { database: 'Bad-Name' }, assessment: { access: 'ready' } }), 'ADMIN_INPUT_INVALID');
  const checked = await store.recordSourceCheck({ actor: admin, domainId: 'ecommerce', database: 'sales_mart',
    assessment: { access: 'ready', checkedAt: '2026-12-29T00:01:00.000Z' } });
  assert.equal(checked.source.access, 'ready');
  assert.equal(checked.source.instructions, undefined);
  assert.equal(checked.version, 3);
  const removed = await store.removeSource({ actor: admin, operationId: 'r', expectedVersion: 3, domainId: 'ecommerce', database: 'sales_mart' });
  assert.deepEqual(removed.domain.sources, []);
  assert.deepEqual((await store.read()).history.map(({ event }) => event),
    ['domain.created', 'source.attached', 'source.checked', 'source.removed']);
});

test('a domain without a dimension has whole-Context grants, and dimension changes never widen a grant', async () => {
  const { store } = setup();
  const actor = admin;
  const update = (expectedVersion, change) => store.updateDomain({ actor, operationId: 'u' + expectedVersion, expectedVersion,
    domainId: 'finance', domain: { name: '财务', ...change } });
  await code(store.createDomain({ actor, operationId: 'x', expectedVersion: 0, domain: { id: 'finance', name: '财务', scope: null,
    plants: ['EAST'] } }), 'ADMIN_INPUT_INVALID');
  await code(store.createDomain({ actor, operationId: 'x', expectedVersion: 0, domain: { id: 'finance', name: '财务' } }), 'ADMIN_INPUT_INVALID');
  const { domain: created } = await store.createDomain({ actor, operationId: 'c', expectedVersion: 0,
    domain: { id: 'finance', name: '财务', scope: null } });
  assert.deepEqual([created.scope, created.plants, created.grants[0].plants], [null, [], []]);
  const group = { principal: { type: 'group', id: 'north-sales' }, role: 'planner' };
  await code(store.setGrants({ actor, operationId: 'g0', expectedVersion: 1, domainId: 'finance', grants: [{ ...group, plants: ['EAST'] }] }),
    'ADMIN_INPUT_INVALID');
  const { domain: granted } = await store.setGrants({ actor, operationId: 'g', expectedVersion: 1, domainId: 'finance', grants: [group] });
  assert.deepEqual(granted.grants, [{ ...group, plants: [] }]);
  await code(store.attachSource({ actor, operationId: 's', expectedVersion: 2, domainId: 'finance',
    source: { database: 'ledger', scopeColumn: 'region' }, assessment: { access: 'ready' } }), 'ADMIN_INPUT_INVALID');

  const scope = { id: 'region', label: '区域' };
  const scoped = await store.updateDomain({ actor, operationId: 'on', expectedVersion: 2, domainId: 'finance',
    domain: { name: '财务', scope, plants: ['EAST', 'NORTH'] }, plants });
  assert.equal(scoped.accessChanged, true);
  assert.deepEqual(scoped.domain.grants, [{ ...group, plants: ['EAST', 'NORTH'] }]);
  assert.equal((await update(3, { scope, plants: ['EAST', 'NORTH'] })).accessChanged, false);
  const subject = { principal: { type: 'subject', id: 'carol' }, role: 'planner' };
  await store.setGrants({ actor, operationId: 'g2', expectedVersion: 4, domainId: 'finance',
    grants: [{ ...group, plants: ['EAST', 'NORTH'] }, { ...subject, plants: ['NORTH'] }] });
  const whole = await update(5, { scope: null, plants: [] });
  assert.deepEqual(whole.domain.grants, [{ ...group, plants: [] }]);
  assert.equal((await store.read()).history.at(-1).droppedGrants, 1);
});

test('the last Lake Formation sync is kept without changing the catalog version, also for an archived domain', async () => {
  const { store } = setup();
  await store.createDomain({ actor: admin, operationId: 'c', expectedVersion: 0, domain, plants });
  await store.archiveDomain({ actor: admin, operationId: 'a', expectedVersion: 1, domainId: 'ecommerce' });
  const access = { syncedAt: 'now', created: 0, updated: 0, deleted: 1, granted: 0, revoked: 2,
    errors: [{ operation: 'revoke', entry: 'x', error: 'AccessDeniedException' }] };
  assert.equal((await store.recordAccessSync({ actor: admin, domainId: 'ecommerce', access })).version, 2);
  await store.recordAccessSync({ domainId: 'ecommerce', access: { ...access, errors: [] } });
  const state = await store.read();
  assert.deepEqual(state.domains[0].accessSync.errors, []);
  assert.deepEqual(state.history.map(({ event, failed }) => [event, failed]),
    [['domain.created', undefined], ['domain.archived', undefined], ['access.synced', 1]]);
});
