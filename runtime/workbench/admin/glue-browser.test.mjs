import assert from 'node:assert/strict';
import test from 'node:test';
import { createGlueBrowser, grantInstructions, locationArn, registerInstruction } from './glue-browser.mjs';

const roleArn = 'arn:aws-cn:iam::123456789012:role/sage-workbench';
const error = name => Object.assign(new Error(name), { name });
const table = (name, location, extra = {}) => ({ Name: name, TableType: 'EXTERNAL_TABLE',
  StorageDescriptor: { Columns: [{ Name: 'order_id', Type: 'string' }, { Name: 'region_code', Type: 'string' }], Location: location,
    InputFormat: 'org.apache.hadoop.hive.ql.io.parquet.MapredParquetInputFormat' },
  PartitionKeys: [{ Name: 'dt', Type: 'string' }], ...extra });

// A Glue catalog and a Lake Formation account with permissions per principal and resource.
function account({ admins = [], registered = ['arn:aws-cn:s3:::lake/sales_mart'], listResources = true } = {}) {
  const databases = {
    sales_mart: { Name: 'sales_mart', Description: '销售集市', LocationUri: 's3://lake/sales_mart/',
      tables: [table('orders', 's3://lake/sales_mart/orders/'), table('orders_daily', 's3://lake/sales_mart/orders_daily/'),
        { Name: 'orders_view', TableType: 'VIRTUAL_VIEW', StorageDescriptor: { Columns: [{ Name: 'n', Type: 'bigint' }] } }] },
    finance: { Name: 'finance', LocationUri: 's3://finance-bucket/finance/', tables: [table('ledger', 's3://finance-bucket/raw/ledger/')] },
    hidden: { Name: 'hidden', tables: [] },
    'Bad-Name': { Name: 'Bad-Name', tables: [] }
  };
  const permissions = new Map();
  const key = resource => JSON.stringify(resource);
  const grantsOf = resource => permissions.get(key(resource)) ?? [];
  const calls = [];
  const lakeformation = { async send(command) {
    const { input } = command;
    const name = command.constructor.name;
    calls.push({ name, input });
    if (name === 'GetDataLakeSettingsCommand') {
      return { DataLakeSettings: { DataLakeAdmins: admins.map(id => ({ DataLakePrincipalIdentifier: id })), ReadOnlyAdmins: [] } };
    }
    if (name === 'ListPermissionsCommand') {
      if (input.Principal.DataLakePrincipalIdentifier !== roleArn) throw error('InvalidInputException');
      const { Database, Table } = input.Resource;
      if ((Database && !databases[Database.Name]) || (Table && !databases[Table.DatabaseName])) throw error('EntityNotFoundException');
      // A role that is not an administrator and holds no grant option may not list permissions.
      const items = grantsOf(input.Resource);
      if (!admins.includes(roleArn) && !items.some(item => item.PermissionsWithGrantOption?.length)
        && !grantsOf(Database ? input.Resource : { Database: { Name: Table.DatabaseName } }).some(item => item.PermissionsWithGrantOption?.length)) {
        throw error('AccessDeniedException');
      }
      return { PrincipalResourcePermissions: items.map(item => ({ Principal: { DataLakePrincipalIdentifier: roleArn },
        Resource: input.Resource, ...item })) };
    }
    if (name === 'GrantPermissionsCommand') {
      if (!admins.includes(roleArn)) throw error('AccessDeniedException');
      permissions.set(key(input.Resource), [...grantsOf(input.Resource),
        { Permissions: input.Permissions, PermissionsWithGrantOption: input.PermissionsWithGrantOption }]);
      return {};
    }
    if (name === 'ListResourcesCommand') {
      if (!listResources) throw error('AccessDeniedException');
      return { ResourceInfoList: registered.map(arn => ({ ResourceArn: arn })) };
    }
    if (name === 'DescribeResourceCommand') {
      if (registered.includes(input.ResourceArn)) return { ResourceInfo: { ResourceArn: input.ResourceArn } };
      throw error('EntityNotFoundException');
    }
    throw new Error('unexpected ' + name);
  } };
  const visible = name => admins.includes(roleArn) || grantsOf({ Database: { Name: name } }).length
    || grantsOf({ Table: { DatabaseName: name, TableWildcard: {} } }).length;
  const glue = { async send(command) {
    const { input } = command;
    const name = command.constructor.name;
    calls.push({ name, input });
    if (name === 'GetDatabasesCommand') {
      return { DatabaseList: Object.values(databases).filter(item => visible(item.Name)).map(({ tables, ...item }) => item) };
    }
    if (name === 'GetDatabaseCommand') {
      if (!databases[input.Name] || !visible(input.Name)) throw error('EntityNotFoundException');
      const { tables, ...item } = databases[input.Name];
      return { Database: item };
    }
    if (name === 'GetTablesCommand') {
      if (!visible(input.DatabaseName)) throw error('AccessDeniedException');
      return { TableList: databases[input.DatabaseName].tables };
    }
    throw new Error('unexpected ' + name);
  } };
  const allow = (resource, permissionsList, withGrant = permissionsList) =>
    permissions.set(key(resource), [{ Permissions: permissionsList, PermissionsWithGrantOption: withGrant }]);
  return { glue, lakeformation, calls, allow, permissions };
}

const browser = (lake, options = {}) => createGlueBrowser({ glue: lake.glue, lakeformation: lake.lakeformation, roleArn,
  grantOption: true, ...options });

test('an administrator role lists every database and classifies its own access', async () => {
  const lake = account({ admins: [roleArn] });
  lake.allow({ Database: { Name: 'sales_mart' } }, ['DESCRIBE']);
  lake.allow({ Table: { DatabaseName: 'sales_mart', TableWildcard: {} } }, ['SELECT', 'DESCRIBE']);
  lake.allow({ Database: { Name: 'finance' } }, ['DESCRIBE']);
  const { databases, lakeFormation } = await browser(lake).listDatabases();
  assert.deepEqual(lakeFormation, { workbenchIsAdmin: true });
  assert.deepEqual(databases.map(({ name, access }) => [name, access]),
    [['sales_mart', 'ready'], ['finance', 'describe_only'], ['hidden', 'none']]);
  assert.deepEqual(databases[0], { name: 'sales_mart', description: '销售集市', locationUri: 's3://lake/sales_mart/', access: 'ready' });
});

test('a role without grant options sees describe_only, and SELECT without grant option is not ready for groups', async () => {
  const lake = account();
  lake.allow({ Database: { Name: 'sales_mart' } }, ['DESCRIBE']);
  lake.allow({ Table: { DatabaseName: 'sales_mart', TableWildcard: {} } }, ['SELECT', 'DESCRIBE'], []);
  lake.allow({ Database: { Name: 'finance' } }, ['DESCRIBE'], []);
  const { databases, lakeFormation } = await browser(lake).listDatabases();
  assert.equal(lakeFormation.workbenchIsAdmin, false);
  assert.deepEqual(databases.map(({ name, access }) => [name, access]), [['sales_mart', 'describe_only'], ['finance', 'describe_only']]);
  // Without access groups, SELECT without grant option is enough.
  const plain = await browser(lake, { grantOption: false }).listDatabases();
  assert.deepEqual(plain.databases.map(({ access }) => access), ['ready', 'describe_only']);
});

test('tables report format, columns and whether their location is registered', async () => {
  const lake = account({ admins: [roleArn] });
  const { database, tables } = await browser(lake).listTables('sales_mart');
  assert.equal(database, 'sales_mart');
  assert.deepEqual(tables.map(({ name, type, format, locationRegistered }) => [name, type, format, locationRegistered]),
    [['orders', 'EXTERNAL_TABLE', 'parquet', true], ['orders_daily', 'EXTERNAL_TABLE', 'parquet', true],
      ['orders_view', 'VIRTUAL_VIEW', 'view', null]]);
  assert.deepEqual(tables[0].columns, [{ name: 'order_id', type: 'string' }, { name: 'region_code', type: 'string' },
    { name: 'dt', type: 'string' }]);
  assert.equal(lake.calls.filter(({ name }) => name === 'ListResourcesCommand').length, 1);
  const finance = await browser(lake).listTables('finance');
  assert.equal(finance.tables[0].locationRegistered, false);
  await assert.rejects(browser(lake).listTables('missing'), { code: 'NOT_FOUND' });
  await assert.rejects(browser(lake).listTables('Bad-Name'), { code: 'BAD_REQUEST' });

  // Without ListResources, every prefix is described, longest first.
  const described = account({ admins: [roleArn], listResources: false });
  const result = await browser(described).listTables('sales_mart');
  assert.equal(result.tables[0].locationRegistered, true);
  const arns = described.calls.filter(({ name }) => name === 'DescribeResourceCommand').map(({ input }) => input.ResourceArn);
  assert.equal(arns[0], 'arn:aws-cn:s3:::lake/sales_mart/orders');
  assert.ok(arns.includes('arn:aws-cn:s3:::lake/sales_mart'));
  assert.equal(new Set(arns).size, arns.length);
});

test('attaching as a data lake administrator grants the Workbench role with grant option', async () => {
  const lake = account({ admins: [roleArn] });
  const result = await browser(lake).assess('sales_mart');
  assert.equal(result.access, 'ready');
  assert.equal(result.granted, true);
  const grants = lake.calls.filter(({ name }) => name === 'GrantPermissionsCommand').map(({ input }) => input);
  assert.deepEqual(grants, [
    { Principal: { DataLakePrincipalIdentifier: roleArn }, Resource: { Database: { Name: 'sales_mart' } }, Permissions: ['DESCRIBE'],
      PermissionsWithGrantOption: ['DESCRIBE'] },
    { Principal: { DataLakePrincipalIdentifier: roleArn }, Resource: { Table: { DatabaseName: 'sales_mart', TableWildcard: {} } },
      Permissions: ['DESCRIBE', 'SELECT'], PermissionsWithGrantOption: ['DESCRIBE', 'SELECT'] }]);
  // Granted, but the table data sits on an unregistered location.
  const finance = await browser(lake).assess('finance');
  assert.equal(finance.access, 'location_unregistered');
  assert.deepEqual(finance.instructions, ['aws lakeformation register-resource --resource-arn arn:aws-cn:s3:::finance-bucket/raw '
    + '--use-service-linked-role']);
  await assert.rejects(browser(lake).assess('missing'), { code: 'NOT_FOUND' });
});

test('attaching without Lake Formation administration returns the exact commands and grants nothing', async () => {
  const lake = account();
  lake.allow({ Database: { Name: 'sales_mart' } }, ['DESCRIBE']);
  const result = await browser(lake).assess('sales_mart');
  assert.equal(result.access, 'needs_grant');
  assert.equal(result.granted, false);
  assert.deepEqual(result.instructions, grantInstructions(roleArn, 'sales_mart'));
  assert.deepEqual(result.instructions, [
    `aws lakeformation grant-permissions --principal DataLakePrincipalIdentifier=${roleArn} --resource '{"Database":{"Name":"sales_mart"}}' `
      + '--permissions DESCRIBE --permissions-with-grant-option DESCRIBE',
    `aws lakeformation grant-permissions --principal DataLakePrincipalIdentifier=${roleArn} `
      + `--resource '{"Table":{"DatabaseName":"sales_mart","TableWildcard":{}}}' --permissions DESCRIBE SELECT `
      + '--permissions-with-grant-option DESCRIBE SELECT']);
  assert.equal(lake.calls.some(({ name }) => name === 'GrantPermissionsCommand'), false);
  // An invisible database cannot be told apart from a missing one, so it also needs a grant.
  assert.equal((await browser(lake).assess('hidden')).access, 'needs_grant');
  // After the administrator ran the commands, the check reports ready.
  lake.allow({ Table: { DatabaseName: 'sales_mart', TableWildcard: {} } }, ['DESCRIBE', 'SELECT']);
  assert.equal((await browser(lake).assess('sales_mart')).access, 'ready');
  // Per-table grants count when every table has one.
  const perTable = account();
  perTable.allow({ Database: { Name: 'sales_mart' } }, ['DESCRIBE']);
  for (const name of ['orders', 'orders_daily', 'orders_view']) {
    perTable.allow({ Table: { DatabaseName: 'sales_mart', Name: name } }, ['ALL']);
  }
  assert.equal((await browser(perTable).assess('sales_mart')).access, 'ready');
});

test('locations and instructions are derived without shell metacharacters', () => {
  assert.equal(locationArn('s3://lake/sales_mart/orders/', 'aws-cn'), 'arn:aws-cn:s3:::lake/sales_mart/orders');
  assert.equal(locationArn('s3a://lake', 'aws'), 'arn:aws:s3:::lake');
  assert.equal(locationArn('hdfs://x/y'), null);
  assert.equal(locationArn("s3://lake/a' b"), null);
  assert.equal(registerInstruction('arn:aws:s3:::lake/a'), 'aws lakeformation register-resource --resource-arn arn:aws:s3:::lake/a --use-service-linked-role');
  assert.throws(() => createGlueBrowser({ roleArn: 'not-an-arn' }), /SAGE_WORKBENCH_ROLE_ARN/);
});
