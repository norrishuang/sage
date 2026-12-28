import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkSemanticModel } from '../semantic/model.mjs';
import { createCatalogScanner } from './catalog.mjs';

const named = name => Object.assign(new Error('private upstream detail'), { name });
const col = (Name, Type = 'string', extra = {}) => ({ Name, Type, ...extra });
const table = (Name, { columns = [col('id')], ...extra } = {}) => ({
  Name, TableType: 'EXTERNAL_TABLE', StorageDescriptor: { Columns: columns }, ...extra
});

// databases: { name: [page, page, ...] }, where a page is a list of tables or an Error.
function fakeGlue(databases) {
  const calls = [];
  return {
    calls,
    async send(command, { abortSignal }) {
      abortSignal.throwIfAborted();
      const { input } = command;
      calls.push({ name: command.constructor.name, input });
      const pages = databases[input.Name ?? input.DatabaseName];
      if (command.constructor.name === 'GetDatabaseCommand') {
        if (!pages) throw named('EntityNotFoundException');
        if (pages instanceof Error) throw pages;
        return { Database: { Name: input.Name } };
      }
      assert.equal(command.constructor.name, 'GetTablesCommand');
      const index = Number(input.NextToken ?? 0);
      if (pages[index] instanceof Error) throw pages[index];
      return { TableList: pages[index], ...(index + 1 < pages.length ? { NextToken: String(index + 1) } : {}) };
    }
  };
}
const scan = (databases, request, options) =>
  createCatalogScanner({ glue: fakeGlue(databases), ...options }).scanDatabases({ databases: Object.keys(databases), ...request });
const code = expected => error => error.code === expected && error.message === expected;

test('maps paginated tables, views and Iceberg tables to schema-valid sources', async () => {
  const glue = fakeGlue({ sales: [[
    table('orders', {
      Description: '  Order facts  ', PartitionKeys: [col('dt', 'date', { Comment: 'Order date' })],
      columns: [col('order_id', 'string', { Comment: ' Order number ' }), col('amount', 'decimal(10,2)', { Comment: ' ' })],
      Parameters: { classification: 'parquet' }
    })], [
    table('lake', { Parameters: { table_type: 'ICEBERG' }, StorageDescriptor: { Location: 's3://bucket/lake', Columns: [
      col('id'), col('dropped', 'string', { Parameters: { 'iceberg.field.current': 'false' } })] } }),
    table('v_orders', { TableType: 'VIRTUAL_VIEW' })
  ]] });
  const result = await createCatalogScanner({ glue, catalogId: '123456789012' }).scanDatabases({ databases: ['sales', 'missing'] });
  assert.deepEqual(result.sources[0], {
    id: 'sales-orders', kind: 'glue-table', catalogId: '123456789012', database: 'sales', table: 'orders',
    description: 'Order facts', origin: 'scan', columns: [
      { name: 'order_id', type: 'string', description: 'Order number', origin: 'scan' },
      { name: 'amount', type: 'decimal(10,2)', origin: 'scan' },
      { name: 'dt', type: 'date', description: 'Order date', partitionKey: true, origin: 'scan' }]
  });
  assert.deepEqual(result.sources[1].columns.map(column => column.name), ['id']);
  assert.deepEqual(result.details, {
    'sales-orders': { tableType: 'EXTERNAL_TABLE', format: 'parquet' },
    'sales-lake': { tableType: 'EXTERNAL_TABLE', format: 'iceberg', location: 's3://bucket/lake' },
    'sales-v-orders': { tableType: 'VIRTUAL_VIEW', format: 'view' }
  });
  assert.deepEqual(result.skipped, [{ database: 'missing', reason: 'database_unavailable' }]);
  assert.equal(result.truncated, false);
  assert.equal(glue.calls.length, 4);
  assert.ok(glue.calls.every(call => call.input.CatalogId === '123456789012'));
  assert.deepEqual(checkSemanticModel({
    schemaVersion: 'sage.semantic/v1', domain: { id: 'sales', name: 'Sales' }, sources: result.sources,
    concepts: result.sources.map((source, index) => ({ id: 'C' + index, label: source.table, source: source.id, key: [source.columns[0].name] }))
  }), []);
});

test('skips tables that the model cannot represent, with a reason', async () => {
  const { sources, skipped } = await scan({ db: [[
    table('link', { TargetTable: { Name: 'x' } }), table('remote', { FederatedTable: {} }),
    table('managed', { TableType: 'MANAGED_TABLE' }), table('empty', { columns: [] }),
    table('wide', { columns: Array.from({ length: 257 }, (_, index) => col('c' + index)) }),
    table('no_type', { columns: [{ Name: 'a' }] }), table('bad-name'),
    table('bad_column', { columns: [col('a" OR 1=1')] }), table('twice', { PartitionKeys: [col('id')] }),
    table('nested', { columns: [col('payload', 'struct<' + 'a:string,'.repeat(60) + 'b:int>')] })
  ]] });
  assert.deepEqual(sources.map(source => source.columns[0].type), ['struct<...>']);
  assert.deepEqual(skipped.map(item => [item.table, item.reason]), [
    ['link', 'resource_link'], ['remote', 'federated'], ['managed', 'unsupported_type'], ['empty', 'unsupported_shape'],
    ['wide', 'unsupported_shape'], ['no_type', 'unsupported_shape'], ['bad-name', 'unsupported_identifier'],
    ['bad_column', 'unsupported_identifier'], ['twice', 'unsupported_identifier']]);
});

test('applies include and exclude globs in linear time', async () => {
  const tables = { db: [['ods_orders', 'ods_tmp', 'dwd_orders', 'a'.repeat(120)].map(name => table(name))] };
  const names = async request => (await scan(tables, request)).sources.map(source => source.table);
  assert.deepEqual(await names({ include: ['ods_*'], exclude: ['*tmp'] }), ['ods_orders']);
  assert.deepEqual(await names({ include: ['*_ord*s'] }), ['ods_orders', 'dwd_orders']);
  assert.deepEqual(await names({ include: ['ods'] }), []);
  assert.deepEqual(await names({ include: ['*a'.repeat(60) + '*b'] }), []);
});

test('truncates at maxTables only when tables remain', async () => {
  const pages = { db: [[table('a'), table('b')], [table('c')]] };
  assert.deepEqual((({ sources, truncated }) => [sources.length, truncated])(await scan(pages, { maxTables: 2 })), [2, true]);
  assert.deepEqual((({ sources, truncated }) => [sources.length, truncated])(await scan(pages, { maxTables: 3 })), [3, false]);
  assert.equal((await scan({ ...pages, more: [[]] }, { maxTables: 3 })).truncated, true);
});

test('creates unique source ids within the slug limit', async () => {
  const long = 'x'.repeat(100);
  const { sources } = await scan({
    a_b: [[table('c'), table('c_2')]], a: [[table('b_c'), table('b__c')]], _1: [[table('t')]],
    d: [[table(long + '1'), table(long + '2')]]
  });
  const ids = sources.map(source => source.id);
  // Integer-like keys do not occur, so the database order follows the literal.
  assert.deepEqual(ids.slice(0, 5), ['a-b-c', 'a-b-c-2', 'a-b-c-3', 'a-b-c-4', 't-1-t']);
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(ids.every(id => /^[a-z][a-z0-9-]{0,63}$/.test(id)));
  assert.match(ids[6], /-2$/);
});

test('caps descriptions and ignores repeated databases', async () => {
  const glue = fakeGlue({ db: [[table('a', { Description: 'x'.repeat(3999) + '😀' })]] });
  const { sources } = await createCatalogScanner({ glue }).scanDatabases({ databases: ['db', 'db'] });
  assert.equal(sources.length, 1);
  assert.equal(sources[0].description, 'x'.repeat(3999));
  assert.ok(glue.calls.every(call => !('CatalogId' in call.input)));
});

test('rejects invalid requests', async () => {
  for (const request of [{ databases: [] }, { databases: 'db' }, { databases: ['Bad'] }, { databases: [null] },
    { include: ['a?'] }, { exclude: 'a' }, { maxTables: 0 }, { maxTables: 257 }]) {
    await assert.rejects(scan({ db: [[]] }, request), code('BAD_REQUEST'));
  }
});

test('maps upstream failures to stable codes', async () => {
  const denied = await scan({ denied: named('AccessDeniedException'), db: [[table('a')]] });
  assert.deepEqual([denied.sources.length, denied.skipped], [1, [{ database: 'denied', reason: 'database_unavailable' }]]);
  await assert.rejects(scan({ db: [named('ThrottlingException')] }), code('CATALOG_TIMEOUT'));
  await assert.rejects(scan({ db: [named('TimeoutError')] }), code('CATALOG_TIMEOUT'));
  await assert.rejects(scan({ db: [named('InternalServiceException')] }), code('CATALOG_UNAVAILABLE'));
  await assert.rejects(scan({ db: [[]] }, { signal: AbortSignal.abort() }), code('CATALOG_UNAVAILABLE'));
  await assert.rejects(scan({ db: [[]] }, { signal: AbortSignal.abort(named('TimeoutError')) }), code('CATALOG_TIMEOUT'));
});
