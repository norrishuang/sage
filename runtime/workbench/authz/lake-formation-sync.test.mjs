import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { applyAccess, planAccess, planContexts } from './lake-formation-sync.mjs';

const catalogId = '111122223333';
const demo = JSON.parse(readFileSync(new URL('../../../fixtures/demo/replenishment/semantic-model.json', import.meta.url), 'utf8'));
const arn = id => `arn:aws:iam::${catalogId}:role/sage-data-${id}`;
const group = (id, plants, role = 'planner', domainId = 'replenishment') =>
  ({ id, idpGroups: [id], grants: [{ role, domainId, plants }], roleArn: arn(id), workgroup: 'wg-' + id });
const east = group('east-planners', ['EAST']);
const south = group('south-planners', ['SOUTH']);
const admin = group('admins', ['SOUTH', 'EAST'], 'admin');
const groups = [east, south, admin];

function modelWith(change) {
  const model = structuredClone(demo);
  change?.(model.sources, model);
  return model;
}
// The demo model plus a restricted price column and one table without row scopes.
const model = modelWith(sources => {
  sources[3].columns.find(column => column.name === 'unit_price_cny').sensitivity = 'restricted';
  delete sources[1].rowScopes;
});
const plan = (overrides = {}) => planAccess({ model, groups, catalogId, ...overrides });
const apply = (lakeformation, overrides = {}) => {
  const input = { model, groups, ...overrides };
  return applyAccess({ lakeformation, catalogId, retryDelayMs: 0, plan: plan({ model: input.model, groups: input.groups }), ...input });
};

const awsError = name => Object.assign(new Error('denied for ' + arn('secret')), { name });
const mutating = /^(Create|Update|Delete|BatchGrant|BatchRevoke)/;

// In-memory Lake Formation. `fault(name, input)` returns an error name for a call, `entryFault` for a batch entry.
function fakeLakeFormation({ pageSize = 100, fault = () => {}, entryFault = () => {} } = {}) {
  const filters = [];
  const permissions = new Map();
  const calls = [];
  const tableKey = f => [f.TableCatalogId, f.DatabaseName, f.TableName].join('.');
  const same = (a, b) => tableKey(a) === tableKey(b) && a.Name === b.Name;
  const find = data => filters.findIndex(filter => same(filter, data));
  const page = (items, { NextToken, MaxResults }) => {
    const start = Number(NextToken ?? 0);
    const end = start + Math.min(pageSize, MaxResults);
    return { items: items.slice(start, end), NextToken: end < items.length ? String(end) : undefined };
  };
  // As the service does, list SELECT on a table under TableWithColumns.
  const listed = ({ principal, resource, permission }) => ({
    Principal: { DataLakePrincipalIdentifier: principal }, Permissions: [permission], PermissionsWithGrantOption: [],
    Resource: resource.Table && permission === 'SELECT'
      ? { TableWithColumns: { CatalogId: resource.Table.CatalogId, DatabaseName: resource.Table.DatabaseName,
        Name: resource.Table.Name ?? 'ALL_TABLES', ColumnWildcard: {} } } : resource
  });
  const each = ({ Principal, Resource, Permissions }, action) => {
    for (const permission of Permissions) {
      const value = { principal: Principal.DataLakePrincipalIdentifier, resource: Resource, permission };
      action(JSON.stringify(value), value);
    }
  };
  const batch = (input, action) => {
    assert.ok(input.Entries.length <= 20);
    const Failures = [];
    for (const entry of input.Entries) {
      const error = entryFault(entry, input);
      if (error) Failures.push({ RequestEntry: entry, Error: { ErrorCode: error, ErrorMessage: arn('secret') } });
      else each(entry, action);
    }
    return { Failures };
  };
  const handlers = {
    ListPermissions(input) {
      // As the service does: a principal needs a resource, and only grants on that exact resource come back.
      if (!input.Resource) throw awsError('InvalidInputException');
      const { DataCellsFilter: cell, Table: asked } = input.Resource;
      if (cell && find(cell) < 0) throw awsError('EntityNotFoundException');
      const matches = ({ principal, resource }) => principal === input.Principal.DataLakePrincipalIdentifier
        && (isDeepStrictEqual(resource, input.Resource) || Boolean(asked?.Name && resource.TableWithColumns
          && ['CatalogId', 'DatabaseName', 'Name'].every(key => resource.TableWithColumns[key] === asked[key])));
      const { items, NextToken } = page([...permissions.values()].filter(matches), input);
      return { PrincipalResourcePermissions: items.map(listed), NextToken };
    },
    ListDataCellsFilter(input) {
      const { CatalogId, DatabaseName, Name } = input.Table;
      const { items, NextToken } = page(filters.filter(filter => tableKey(filter) === [CatalogId, DatabaseName, Name].join('.')), input);
      return { DataCellsFilters: items, NextToken };
    },
    CreateDataCellsFilter({ TableData }) {
      if (find(TableData) >= 0) throw awsError('AlreadyExistsException');
      filters.push(TableData);
    },
    UpdateDataCellsFilter({ TableData }) { filters[find(TableData)] = TableData; },
    DeleteDataCellsFilter(input) {
      assert.ok(![...permissions.values()].some(({ principal, resource }) => principal !== arn('foreign')
        && resource.DataCellsFilter && same(resource.DataCellsFilter, input)), 'deleted a granted filter');
      filters.splice(find(input), 1);
    },
    BatchGrantPermissions: input => batch(input, (key, value) => {
      const cells = value.resource.DataCellsFilter;
      if (cells) assert.ok(find(cells) >= 0, 'granted a missing filter');
      permissions.set(key, value);
    }),
    BatchRevokePermissions: input => batch(input, key => {
      assert.ok(permissions.delete(key), 'revoked a missing permission: ' + key);
    })
  };
  return {
    filters, permissions, calls,
    mutations: () => calls.map(call => call.name).filter(name => mutating.test(name)),
    grant: (principal, resource, ...granted) =>
      each({ Principal: { DataLakePrincipalIdentifier: principal }, Resource: resource, Permissions: granted },
        (key, value) => permissions.set(key, value)),
    has: (principal, resource, permission) => permissions.has(JSON.stringify({ principal, resource, permission })),
    async send(command, { abortSignal }) {
      abortSignal.throwIfAborted();
      const name = command.constructor.name.replace(/Command$/, '');
      calls.push({ name, input: command.input });
      const error = fault(name, command.input);
      if (error) throw awsError(error);
      return structuredClone(await handlers[name](command.input) ?? {});
    }
  };
}

const table = name => ({ Table: { CatalogId: catalogId, DatabaseName: 'sage_demo', Name: name } });
const cells = (name, tableName) => ({ DataCellsFilter: {
  TableCatalogId: catalogId, DatabaseName: 'sage_demo', TableName: tableName, Name: name } });
const empty = { created: [], updated: [], deleted: [], granted: [], revoked: [], errors: [] };
const changes = ({ unchanged, ...rest }) => rest;

test('plans row filters, excluded columns and table grants per group', () => {
  const { filters, grants, databases, tables } = plan();
  assert.deepEqual(databases, [{ catalogId, database: 'sage_demo' }]);
  assert.equal(tables.length, 4);
  assert.equal(filters.length, 9);
  const byName = new Map(filters.map(filter => [filter.name, filter]));
  assert.deepEqual(byName.get('sage_east_planners_supplier_quote'), {
    name: 'sage_east_planners_supplier_quote', catalogId, database: 'sage_demo', table: 'supplier_quote',
    rowFilter: "plant_id IN ('EAST')", excludedColumns: ['unit_price_cny'] });
  assert.equal(byName.get('sage_south_planners_inventory_snapshot').rowFilter, "plant_id IN ('SOUTH')");
  assert.deepEqual(byName.get('sage_south_planners_inventory_snapshot').excludedColumns, []);
  assert.equal(byName.get('sage_admins_inventory_snapshot').rowFilter, "plant_id IN ('EAST', 'SOUTH')");

  const own = grants.filter(grant => grant.roleArn === east.roleArn);
  const permissions = resource => own.filter(grant => JSON.stringify(grant.resource) === JSON.stringify(resource))
    .map(grant => grant.permissions);
  assert.equal(own.length, 8);
  assert.deepEqual(permissions({ Database: { CatalogId: catalogId, Name: 'sage_demo' } }), [['DESCRIBE']]);
  assert.deepEqual(permissions(table('bill_of_materials')), [['DESCRIBE', 'SELECT']]);
  assert.deepEqual(permissions(table('supplier_quote')), [['DESCRIBE']]);
  assert.deepEqual(permissions(cells('sage_east_planners_supplier_quote', 'supplier_quote')), [['SELECT']]);
});

test('plan is deterministic across input order', () => {
  const reversed = modelWith((sources, copy) => { copy.sources = structuredClone(model.sources).reverse(); });
  assert.deepEqual(plan({ model: reversed, groups: [...groups].reverse() }), plan());
});

test('restricted columns without row scopes keep all rows', () => {
  const unscoped = modelWith(sources => {
    delete sources[3].rowScopes;
    sources[3].columns.at(-1).sensitivity = 'restricted';
  });
  const filter = plan({ model: unscoped, groups: [east] }).filters.find(item => item.table === 'supplier_quote');
  assert.equal(filter.rowFilter, null);
  assert.deepEqual(filter.excludedColumns, ['unit_price_cny']);
});

test('joins several row scopes with AND', () => {
  const scoped = modelWith(sources => { sources[0].rowScopes = { plant: 'plant_id', component: 'component_id' }; });
  assert.equal(plan({ model: scoped, groups: [east] }).filters.find(item => item.table === 'inventory_snapshot').rowFilter,
    "component_id IN ('EAST') AND plant_id IN ('EAST')");
});

test('only read grants for the model domain contribute scope values', () => {
  const mixed = { ...east, grants: [...east.grants, { role: 'publisher', domainId: 'replenishment', plants: ['SOUTH'] },
    { role: 'admin', domainId: 'other', plants: ['NORTH'] }] };
  assert.ok(plan({ groups: [mixed] }).filters.every(filter => filter.rowFilter === "plant_id IN ('EAST')"));
  assert.deepEqual(plan({ groups: [group('publishers', ['EAST'], 'publisher')] }).grants, []);
  assert.ok(plan({ groups: [group('bi', ['EAST'], 'bi_reader')] }).filters.length);
});

test('a group without scope values gets no grant on scoped tables', () => {
  const { filters, grants } = plan({ groups: [group('empty', [])] });
  assert.deepEqual(filters, []);
  assert.deepEqual(grants.map(grant => grant.resource), [
    { Database: { CatalogId: catalogId, Name: 'sage_demo' } }, table('bill_of_materials')]);
});

test('rejects unsafe scope values and ambiguous groups', () => {
  for (const value of ["EAST') OR ('1'='1", "O'Brien", '', ' EAST', 'EAST\n', 'x'.repeat(65), 7]) {
    assert.throws(() => plan({ groups: [group('east', [value])] }), { code: 'ACCESS_SCOPE_INVALID' });
  }
  for (const invalid of [[east, east], [east, { ...south, roleArn: east.roleArn }], [{ ...east, roleArn: undefined }],
    [{ ...east, id: 'East' }]]) {
    assert.throws(() => plan({ groups: invalid }), { code: 'ACCESS_GROUPS_INVALID' });
  }
});

test('long filter names are cut with a stable hash', () => {
  const names = ['a', 'b'].map(suffix => plan({ groups: [east],
    model: modelWith(sources => { sources[0].table = 't'.repeat(300) + suffix; }) }).filters.find(item => item.table.length > 300).name);
  assert.ok(names.every(name => name.length === 255 && name.startsWith('sage_east_planners_ttt')));
  assert.notEqual(names[0], names[1]);
});

test('first run creates and grants, second run changes nothing', async () => {
  const lf = fakeLakeFormation();
  const first = await apply(lf);
  assert.equal(first.created.length, 9);
  assert.equal(first.granted.length, 24);
  assert.ok(first.created.includes('sage_demo.supplier_quote/sage_east_planners_supplier_quote'));
  assert.ok(first.granted.includes('east-planners DESCRIBE+SELECT sage_demo.bill_of_materials'));
  assert.deepEqual([first.updated, first.deleted, first.revoked, first.unchanged, first.errors], [[], [], [], [], []]);
  assert.deepEqual(lf.calls.find(call => call.name === 'CreateDataCellsFilter' && call.input.TableData.TableName === 'supplier_quote'
    && call.input.TableData.Name.includes('east')).input, { TableData: {
    TableCatalogId: catalogId, DatabaseName: 'sage_demo', TableName: 'supplier_quote', Name: 'sage_east_planners_supplier_quote',
    RowFilter: { FilterExpression: "plant_id IN ('EAST')" }, ColumnWildcard: { ExcludedColumnNames: ['unit_price_cny'] } } });
  assert.ok(!lf.has(east.roleArn, table('supplier_quote'), 'SELECT'));

  lf.calls.length = 0;
  const second = await apply(lf);
  assert.deepEqual(changes(second), empty);
  assert.equal(second.unchanged.length, 33);
  assert.deepEqual(lf.mutations(), []);
});

test('all-rows filters use the wildcard and are stable', async () => {
  const unscoped = modelWith(sources => {
    delete sources[3].rowScopes;
    sources[3].columns.at(-1).sensitivity = 'restricted';
  });
  const lf = fakeLakeFormation();
  await apply(lf, { model: unscoped, groups: [east] });
  assert.deepEqual(lf.filters.find(filter => filter.TableName === 'supplier_quote').RowFilter, { AllRowsWildcard: {} });
  assert.deepEqual(changes(await apply(lf, { model: unscoped, groups: [east] })), empty);
});

test('changed scope values and columns update the filter only', async () => {
  const lf = fakeLakeFormation();
  await apply(lf, { groups: [east] });
  const wider = await apply(lf, { groups: [group('east-planners', ['EAST', 'SOUTH'])] });
  assert.equal(wider.updated.length, 3);
  assert.deepEqual({ ...changes(wider), updated: [] }, empty);
  assert.ok(lf.filters.every(filter => filter.RowFilter.FilterExpression === "plant_id IN ('EAST', 'SOUTH')"));

  const restricted = structuredClone(model);
  restricted.sources[0].columns.at(-1).sensitivity = 'restricted';
  const { updated } = await apply(lf, { model: restricted, groups: [group('east-planners', ['EAST', 'SOUTH'])] });
  assert.deepEqual(updated, ['sage_demo.inventory_snapshot/sage_east_planners_inventory_snapshot']);
});

test('losing the domain grant revokes, then deletes the filters', async () => {
  const lf = fakeLakeFormation();
  await apply(lf);
  lf.calls.length = 0;
  const removed = [{ ...east, grants: [{ role: 'publisher', domainId: 'replenishment', plants: ['EAST'] }] }, south, admin];
  const report = await apply(lf, { groups: removed });
  assert.equal(report.deleted.length, 3);
  assert.equal(report.revoked.length, 8);
  assert.deepEqual(lf.mutations(), ['BatchRevokePermissions', ...Array(3).fill('DeleteDataCellsFilter')]);
  assert.ok(![...lf.permissions.values()].some(item => item.principal === east.roleArn));
  assert.equal(lf.filters.length, 6);
});

test('a table that becomes scoped gets its filter before losing the table grant', async () => {
  const lf = fakeLakeFormation();
  await apply(lf, { groups: [east] });
  lf.calls.length = 0;
  const report = await apply(lf, { model: demo, groups: [east] });
  assert.deepEqual(lf.mutations(), ['CreateDataCellsFilter', 'UpdateDataCellsFilter', 'BatchGrantPermissions', 'BatchRevokePermissions']);
  assert.deepEqual(report.revoked, ['east-planners SELECT sage_demo.bill_of_materials']);
  assert.ok(lf.has(east.roleArn, table('bill_of_materials'), 'DESCRIBE'));
});

test('lists permissions per role and resource, including every sage_ filter', async () => {
  const lf = fakeLakeFormation();
  await apply(lf, { groups: [east, south] });
  // Another group's filter on this role would widen its rows.
  const leaked = cells('sage_south_planners_supplier_quote', 'supplier_quote');
  lf.grant(east.roleArn, leaked, 'SELECT');
  lf.calls.length = 0;
  const report = await apply(lf, { groups: [east, south] });
  assert.deepEqual(changes(report), { ...empty, revoked: ['east-planners SELECT sage_demo.supplier_quote/sage_south_planners_supplier_quote'] });
  assert.ok(lf.has(south.roleArn, leaked, 'SELECT'));
  const asked = lf.calls.filter(call => call.name === 'ListPermissions').map(call => call.input);
  assert.ok(asked.every(input => input.Principal && input.Resource));
  const own = asked.filter(input => input.Principal.DataLakePrincipalIdentifier === east.roleArn).map(input => input.Resource);
  assert.equal(own.length, 12); // database, all tables, 4 tables, 6 filters
  for (const resource of [{ Database: { CatalogId: catalogId, Name: 'sage_demo' } }, table('supplier_quote'), leaked]) {
    assert.ok(own.some(item => isDeepStrictEqual(item, resource)));
  }
});

test('a resource whose permissions cannot be listed is left alone, the rest converges', async () => {
  let hidden = false;
  const lf = fakeLakeFormation({ fault: (name, input) => hidden && name === 'ListPermissions'
    && input.Resource.DataCellsFilter?.TableName === 'supplier_quote' && 'InternalServiceException' });
  await apply(lf, { groups: [east] });
  hidden = true;
  const report = await apply(lf, { groups: [{ ...east, grants: [] }] });
  assert.deepEqual(report.errors, [{ operation: 'list', error: 'InternalServiceException',
    entry: 'east-planners permissions sage_demo.supplier_quote/sage_east_planners_supplier_quote' }]);
  assert.equal(report.revoked.length, 7);
  assert.deepEqual(lf.filters.map(filter => filter.Name), ['sage_east_planners_supplier_quote']);
});

test('a table that left the model is cleaned up when the caller keeps it in plan.tables', async () => {
  const lf = fakeLakeFormation();
  await apply(lf, { groups: [east] });
  const smaller = { ...model, sources: model.sources.filter(source => source.table !== 'supplier_quote') };
  const next = plan({ model: smaller, groups: [east] });
  next.tables = plan({ groups: [east] }).tables;
  const report = await apply(lf, { plan: next, groups: [east] });
  assert.deepEqual(report.deleted, ['sage_demo.supplier_quote/sage_east_planners_supplier_quote']);
  assert.equal(report.revoked.length, 2);
});

test('broad and column grants on the group role are revoked', async () => {
  const lf = fakeLakeFormation();
  const all = { Table: { CatalogId: catalogId, DatabaseName: 'sage_demo', TableWildcard: {} } };
  const columns = { TableWithColumns: { CatalogId: catalogId, DatabaseName: 'sage_demo', Name: 'supplier_quote',
    ColumnNames: ['unit_price_cny'] } };
  lf.grant(east.roleArn, all, 'SELECT');
  lf.grant(east.roleArn, columns, 'SELECT');
  const { revoked } = await apply(lf, { groups: [east] });
  assert.deepEqual(revoked.sort(), ['east-planners SELECT sage_demo.*',
    'east-planners SELECT sage_demo.supplier_quote (columns)']);
  assert.ok(!lf.has(east.roleArn, all, 'SELECT') && !lf.has(east.roleArn, columns, 'SELECT'));
});

test('foreign filters, principals, databases and resources stay untouched', async () => {
  const lf = fakeLakeFormation();
  const other = { Table: { CatalogId: catalogId, DatabaseName: 'finance', Name: 'ledger' } };
  const location = { DataLocation: { CatalogId: catalogId, ResourceArn: 'arn:aws:s3:::lake' } };
  for (const name of ['analyst_view', 'sage_unknown_inventory_snapshot']) {
    lf.filters.push({ ...cells(name, 'inventory_snapshot').DataCellsFilter, RowFilter: { AllRowsWildcard: {} } });
  }
  lf.grant(arn('foreign'), table('inventory_snapshot'), 'SELECT');
  lf.grant(east.roleArn, other, 'SELECT');
  lf.grant(east.roleArn, location, 'DATA_LOCATION_ACCESS');
  lf.grant(east.roleArn, cells('analyst_view', 'inventory_snapshot'), 'SELECT');
  const before = lf.permissions.size;
  await apply(lf);
  const report = await apply(lf, { groups: groups.map(item => ({ ...item, grants: [] })) });
  assert.equal(report.deleted.length, 9);
  assert.equal(lf.permissions.size, before);
  assert.deepEqual(lf.filters.map(filter => filter.Name), ['analyst_view', 'sage_unknown_inventory_snapshot']);
});

test('follows pagination of filters and permissions', async () => {
  const lf = fakeLakeFormation({ pageSize: 1 });
  await apply(lf);
  assert.deepEqual(changes(await apply(lf)), empty);
  assert.ok(lf.calls.some(call => call.name === 'ListDataCellsFilter' && call.input.NextToken === '2'));
  assert.ok(lf.calls.some(call => call.name === 'ListPermissions' && call.input.NextToken === '1'));
});

test('partial failures are reported without messages and block dependent grants', async () => {
  const failing = 'sage_east_planners_supplier_quote';
  const lf = fakeLakeFormation({
    fault: (name, input) => name === 'CreateDataCellsFilter' && input.TableData.Name === failing && 'InvalidInputException',
    entryFault: entry => entry.Principal.DataLakePrincipalIdentifier === south.roleArn && entry.Resource.Database
      && 'AccessDeniedException'
  });
  const report = await apply(lf);
  assert.deepEqual(report.errors, [
    { operation: 'create', entry: 'sage_demo.supplier_quote/' + failing, error: 'InvalidInputException' },
    { operation: 'grant', entry: 'south-planners DESCRIBE sage_demo', error: 'AccessDeniedException' }]);
  assert.equal(report.created.length, 8);
  assert.equal(report.granted.length, 22);
  assert.ok(!JSON.stringify(report).includes('arn:'));
});

test('a filter is kept while its revoke fails or its grants cannot be listed', async () => {
  let broken = false;
  let hidden = false;
  const lf = fakeLakeFormation({
    entryFault: entry => broken && entry.Resource.DataCellsFilter && 'InvalidInputException',
    fault: name => hidden && name === 'ListPermissions' && 'InternalServiceException'
  });
  await apply(lf, { groups: [east] });
  const none = { groups: [{ ...east, grants: [] }] };
  hidden = true;
  const unlisted = await apply(lf, none);
  assert.deepEqual([unlisted.deleted, unlisted.revoked, unlisted.errors.length], [[], [], 9]);
  hidden = false;
  broken = true;
  const report = await apply(lf, none);
  assert.equal(report.errors.length, 3);
  assert.deepEqual(report.deleted, []);
  assert.equal(lf.filters.length, 3);
});

test('fails when every operation is denied', async () => {
  const listing = fakeLakeFormation({ fault: () => 'AccessDeniedException' });
  await assert.rejects(apply(listing), { code: 'ACCESS_SYNC_DENIED' });
  const writing = fakeLakeFormation({ fault: name => mutating.test(name) && 'AccessDeniedException' });
  await assert.rejects(apply(writing), { code: 'ACCESS_SYNC_DENIED' });
});

test('retries concurrent modification and throttling, within bounds', async () => {
  const seen = new Set();
  const once = key => !seen.has(key) && Boolean(seen.add(key));
  const lf = fakeLakeFormation({
    fault: name => once(name) && 'ThrottlingException',
    entryFault: entry => once('entry' + JSON.stringify(entry.Resource)) && 'ConcurrentModificationException'
  });
  const report = await apply(lf);
  assert.deepEqual(report.errors, []);
  assert.equal(report.granted.length, 24);

  const stuck = fakeLakeFormation({ entryFault: () => 'ConcurrentModificationException' });
  const failed = await apply(stuck, { groups: [east] });
  assert.equal(failed.errors.length, 8);
  assert.equal(stuck.calls.filter(call => call.name === 'BatchGrantPermissions').length, 4);
});

test('dryRun reports the same changes without mutating', async () => {
  const lf = fakeLakeFormation();
  const dry = await apply(lf, { dryRun: true });
  assert.deepEqual(lf.mutations(), []);
  assert.deepEqual(dry, await apply(lf));
  lf.calls.length = 0;
  const none = { groups: groups.map(item => ({ ...item, grants: [] })) };
  const removal = await apply(lf, { ...none, dryRun: true });
  assert.deepEqual(lf.mutations(), []);
  assert.deepEqual(removal, await apply(lf, none));
});

test('stops when the caller aborts', async () => {
  const controller = new AbortController();
  const lf = fakeLakeFormation({ fault: name => { if (name === 'BatchGrantPermissions') controller.abort(); } });
  await assert.rejects(apply(lf, { signal: controller.signal, groups }), { name: 'AbortError' });
  assert.equal(lf.mutations().at(-1), 'BatchGrantPermissions');
});

// The demo tables as the model of a Context without a row-level dimension.
const openModel = change => modelWith((sources, whole) => {
  whole.domain.id = 'finance';
  delete whole.scopes;
  for (const source of sources) delete source.rowScopes;
  change?.(sources);
});

test('a Context without a dimension grants whole tables and still hides restricted columns', () => {
  const analysts = group('analysts', [], 'planner', 'finance');
  const whole = openModel(sources => { sources[3].columns.find(({ name }) => name === 'unit_price_cny').sensitivity = 'restricted'; });
  const { filters, grants } = planAccess({ model: whole, groups: [analysts, east], catalogId });
  assert.deepEqual(filters.map(({ table: name, rowFilter, excludedColumns }) => [name, rowFilter, excludedColumns]),
    [['supplier_quote', null, ['unit_price_cny']]]);
  assert.ok(grants.every(({ groupId: id }) => id === 'analysts'));
  assert.equal(grants.filter(({ resource, permissions }) => resource.Table && permissions.includes('SELECT')).length, whole.sources.length - 1);
  // While the approved model still has the old dimension, a grant without values reads nothing.
  const pending = planAccess({ model, groups: [group('analysts', [])], catalogId });
  assert.deepEqual([pending.filters, pending.grants.filter(({ permissions, resource }) => permissions.includes('SELECT') && !resource.Table)], [[], []]);
});

test('adding and removing a group grant changes its permissions, and shared tables keep those of the other Context', async () => {
  const lakeformation = fakeLakeFormation();
  const finance = openModel();
  const sync = (target, current, others) => applyAccess({ lakeformation, catalogId, retryDelayMs: 0, groups: current,
    plan: planContexts({ model: target, others, groups: current, catalogId }) });
  const none = { ...south, grants: [] };
  await sync(demo, [east, none], []);
  const filter = 'sage_south_planners_inventory_snapshot';
  const reads = () => lakeformation.has(arn('south-planners'), cells(filter, 'inventory_snapshot'), 'SELECT');
  assert.equal(reads(), false);
  assert.ok((await sync(demo, [east, south], [])).granted.length);
  assert.equal(reads(), true);
  assert.ok((await sync(demo, [east, none], [])).revoked.length);
  assert.equal(reads(), false);
  assert.ok(!lakeformation.filters.some(({ Name }) => Name === filter));

  // Archiving finance, whose models read the same tables, leaves the grants of replenishment alone.
  await sync(finance, [east, none], [demo]);
  const before = lakeformation.permissions.size;
  assert.ok(before > 0);
  const again = await sync(finance, [east, none], [demo]);
  assert.deepEqual(changes(again), empty);
  assert.equal(lakeformation.permissions.size, before);
  assert.ok((await sync(demo, [{ ...east, grants: [] }, none], [finance])).revoked.length);
  assert.equal(lakeformation.permissions.size, 0);
});

test('one filter serves a table two Contexts share: rows of both, columns neither restricts', () => {
  const other = modelWith((sources, whole) => { whole.domain.id = 'planning'; });
  const both = { ...east, grants: [...east.grants, { role: 'planner', domainId: 'planning', plants: ['SOUTH'] }] };
  const { filters } = planContexts({ model, others: [other], groups: [both], catalogId });
  const quote = filters.filter(({ table: name }) => name === 'supplier_quote');
  assert.deepEqual(quote.map(({ rowFilter, excludedColumns }) => [rowFilter, excludedColumns]),
    [["(plant_id IN ('EAST')) OR (plant_id IN ('SOUTH'))", ['unit_price_cny']]]);
  assert.deepEqual(planContexts({ model, others: [modelWith((sources, whole) => {
    whole.domain.id = 'planning';
    for (const source of sources) source.database = 'elsewhere';
  })], groups: [both], catalogId }), planContexts({ model, groups: [both], catalogId }));
});
