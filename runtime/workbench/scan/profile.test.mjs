import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkSemanticModel } from '../semantic/model.mjs';
import { createCatalogScanner } from './catalog.mjs';
import { applyProfile, createProfiler } from './profile.mjs';

const code = expected => error => error.code === expected && error.message === expected;
const source = (columns, extra = {}) => ({
  id: 'db-orders', kind: 'glue-table', database: 'db', table: 'orders', origin: 'scan',
  columns: columns.map(([name, type, more]) => ({ name, type, origin: 'scan', ...more })), ...extra
});

// Answers each query from per-column statistics: { column: [nonNull, distinct, values] }.
function fakeAthena({ rows = 100, stats = {}, states = ['RUNNING', 'SUCCEEDED'], override = {} } = {}) {
  const calls = [];
  const queries = [];
  const polls = [];
  return {
    calls, queries,
    of: name => calls.filter(call => call.name === name + 'Command'),
    async send(command, { abortSignal }) {
      abortSignal.throwIfAborted();
      const name = command.constructor.name;
      const { input } = command;
      calls.push({ name, input });
      if (override[name]) return override[name](input);
      if (name === 'StartQueryExecutionCommand') {
        polls.push(0);
        return { QueryExecutionId: 'q' + queries.push(input.QueryString) };
      }
      const index = Number(input.QueryExecutionId?.slice(1)) - 1;
      if (name === 'GetQueryExecutionCommand') {
        const State = states[Math.min(polls[index]++, states.length - 1)];
        return { QueryExecution: { Status: { State, StateChangeReason: 'private detail' }, Statistics: { DataScannedInBytes: 10 } } };
      }
      if (name === 'StopQueryExecutionCommand') return {};
      assert.equal(name, 'GetQueryResultsCommand');
      const cells = [...queries[index].matchAll(/(count\(\*\)|count\("(\w+)"\)|approx_distinct\("(\w+)"\)|CAST\(map_keys\(approx_most_frequent\(5, CAST\("(\w+)" AS varchar\), 1000\)\) AS JSON\)) AS (\w+)/g)]
        .map(([, , nn, nd, top, alias]) => [alias, nn ? stats[nn][0] : nd ? stats[nd][1] : top ? JSON.stringify(stats[top][2]) : rows]);
      return { ResultSet: { Rows: [cells.map(([alias]) => ({ VarCharValue: alias })), cells.map(([, value]) => ({ VarCharValue: String(value) }))]
        .map(Data => ({ Data })) } };
    }
  };
}
const profiler = (athena, options) => createProfiler({ athena, workgroup: 'wg', pollMs: 1, ...options });

test('profiles statistics and safe sample values with two bounded queries', async () => {
  const columns = [['status', 'string'], ['priority', 'int'], ['note', 'varchar(500)'], ['customer_phone', 'string'], ['useremail', 'string'],
    ['lxfs', 'string', { description: '联系手机号' }], ['region', 'string', { sensitivity: 'restricted' }], ['payload', 'struct<a:int>'],
    ['price', 'double'], ['blank', 'string'], ['__proto__', 'string']];
  const stats = Object.fromEntries(columns.map(([name]) => [name, [90, 3, ['x']]]));
  Object.assign(stats, { status: [100, 2, ['a'.repeat(300), 'OPEN', '', '1', '2', '3', '4']], priority: [100, 3, ['1', '2']],
    note: [80, 51, ['never']], blank: [0, 0, null] });
  const athena = fakeAthena({ stats });
  const input = source(columns);
  const profile = await profiler(athena, { sampleRows: 500 }).profileSource(input);

  const from = ' FROM (SELECT * FROM "db"."orders" LIMIT 500) AS sample';
  assert.equal(athena.queries.length, 2);
  assert.ok(athena.queries[0].startsWith('SELECT count(*) AS n, count("status") AS c0_nn, approx_distinct("status") AS c0_nd, '));
  assert.ok(athena.queries.every(sql => sql.endsWith(from)));
  assert.ok(athena.queries[0].includes('count("payload")') && !athena.queries[0].includes('approx_distinct("payload")'));
  assert.deepEqual([...athena.queries[1].slice(0, -from.length).matchAll(/"(\w+)"/g)].map(match => match[1]), ['status', 'priority', '__proto__']);
  const start = athena.of('StartQueryExecution')[0].input;
  assert.deepEqual([start.WorkGroup, start.QueryExecutionContext], ['wg', { Catalog: 'AwsDataCatalog', Database: 'db' }]);

  assert.deepEqual(profile.columns.status, { nonNull: 100, distinct: 2, sampleValues: ['a'.repeat(100), 'OPEN', '1', '2', '3'] });
  assert.deepEqual(profile.columns.priority.sampleValues, ['1', '2']);
  assert.deepEqual(profile.columns.payload, { nonNull: 90, distinct: null });
  assert.deepEqual(Object.getOwnPropertyDescriptor(profile.columns, '__proto__').value.sampleValues, ['x']);
  for (const name of ['note', 'customer_phone', 'useremail', 'lxfs', 'region', 'price', 'blank']) {
    assert.equal('sampleValues' in profile.columns[name], false, name);
  }
  assert.deepEqual([profile.sampledRows, profile.queryExecutionIds, profile.bytesScanned], [100, ['q1', 'q2'], 20]);
  assert.equal(athena.of('StopQueryExecution').length, 0);
});

test('never samples columns with sensitive names', async () => {
  const names = ['phone', 'mobile', 'tel', 'email', 'mail', 'id_card', 'idcard', 'identity', 'passport', 'password', 'passwd', 'secret',
    'token', 'address', 'addr', 'ssn', 'bank', 'card', 'account', 'salary', 'birth'].flatMap(name => [name, 'user_' + name + '_v1']);
  const athena = fakeAthena({ stats: Object.fromEntries(names.map(name => [name, [9, 2, ['x']]])) });
  await profiler(athena).profileSource(source(names.map(name => [name, 'string'])));
  assert.equal(athena.queries.length, 1);
});

test('skips the sample query when it is disabled', async () => {
  const athena = fakeAthena({ stats: { a: [9, 2, ['x']] } });
  const profile = await profiler(athena).profileSource(source([['a', 'string']]), { sampleValues: false });
  assert.deepEqual([athena.queries.length, profile.columns], [1, { a: { nonNull: 9, distinct: 2 } }]);
});

test('rejects unvalidated identifiers before starting a query', async () => {
  const athena = fakeAthena();
  for (const bad of [source([['a" x', 'string']]), source([['a', 'string'], ['a', 'string']]), source([]),
    source([['a', 'string']], { table: 'x"; DROP' }), source([['a', 'string']], { database: 'Db' })]) {
    await assert.rejects(profiler(athena).profileSource(bad), code('PROFILE_FAILED'));
  }
  assert.equal(athena.calls.length, 0);
  assert.throws(() => createProfiler({ athena }));
  assert.throws(() => profiler(athena, { sampleRows: '1) --' }));
});

test('stops the query on timeout and on cancellation', async () => {
  const input = source([['a', 'string']]);
  const slow = fakeAthena({ states: ['RUNNING'] });
  await assert.rejects(profiler(slow, { deadlineMs: 20 }).profileSource(input), code('PROFILE_TIMEOUT'));
  assert.deepEqual(slow.of('StopQueryExecution').map(call => call.input.QueryExecutionId), ['q1']);

  const cancelled = fakeAthena({ states: ['RUNNING'] });
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 10);
  await assert.rejects(profiler(cancelled).profileSource(input, { signal: controller.signal }), code('PROFILE_FAILED'));
  assert.equal(cancelled.of('StopQueryExecution').length, 1);
});

test('maps query and result failures to PROFILE_FAILED', async () => {
  const input = source([['a', 'string']]);
  const failures = [{ states: ['FAILED'] }, { states: ['CANCELLED'] }, { stats: { a: ['x', 1] } },
    { override: { StartQueryExecutionCommand: () => { throw new Error('private'); } } },
    { override: { StartQueryExecutionCommand: () => ({}) } },
    { override: { GetQueryResultsCommand: () => ({ ResultSet: { Rows: [] } }) } }];
  for (const options of failures) {
    const athena = fakeAthena(options);
    await assert.rejects(profiler(athena).profileSource(input), code('PROFILE_FAILED'));
    assert.equal(athena.of('StopQueryExecution').length, 0);
  }
});

test('infers missing roles and keeps human columns unchanged', () => {
  const columns = [['dt', 'date'], ['ts', 'timestamp'], ['id', 'bigint'], ['userid', 'string'], ['plant_id', 'string'], ['is_paid', 'int'],
    ['serial', 'string'], ['qty', 'decimal(10,2)'], ['status', 'string'], ['note', 'string'], ['tags', 'array<string>'],
    ['kept', 'string', { role: 'attribute' }], ['reviewed', 'string', { origin: 'human', sampleValues: ['h'] }]];
  const distinct = { serial: 95, note: 60, tags: null };
  const profile = { sampledRows: 100, columns: Object.fromEntries(columns.map(([name]) =>
    [name, { nonNull: 100, distinct: name in distinct ? distinct[name] : 5, sampleValues: ['p'] }])) };
  const input = source(columns);
  const before = structuredClone(input);
  const output = applyProfile(input, profile);
  assert.deepEqual(input, before);
  assert.deepEqual(output.columns.map(column => column.role), ['time', 'time', 'identifier', 'identifier', 'identifier', 'measure',
    'identifier', 'measure', 'dimension', 'attribute', 'attribute', 'attribute', undefined]);
  assert.deepEqual(output.columns.at(-1), input.columns.at(-1));
  assert.deepEqual(output.columns[8].sampleValues, ['p']);
  // Uniqueness means little in a small sample.
  assert.equal(applyProfile(source([['code', 'string']]), { sampledRows: 19, columns: { code: { nonNull: 19, distinct: 19 } } }).columns[0].role, 'dimension');
});

test('nearly unique fractional columns stay measures', () => {
  const columns = [['price', 'decimal(10,2)'], ['cost', 'double'], ['rate', 'float'], ['ratio', 'real'], ['serial', 'bigint'], ['code', 'string']];
  const profile = { sampledRows: 100, columns: Object.fromEntries(columns.map(([name]) => [name, { nonNull: 100, distinct: 99 }])) };
  assert.deepEqual(applyProfile(source(columns), profile).columns.map(column => column.role),
    ['measure', 'measure', 'measure', 'measure', 'identifier', 'identifier']);
});

test('scanned and profiled sources form a valid semantic model', async () => {
  const table = (Name, Columns) => ({ Name, TableType: 'EXTERNAL_TABLE', StorageDescriptor: { Columns } });
  const glue = { send: async command => command.constructor.name === 'GetDatabaseCommand' ? {} : { TableList: [
    table('orders', [{ Name: 'order_id', Type: 'string' }, { Name: 'status', Type: 'string' }, { Name: 'amount', Type: 'double' }]),
    table('plants', [{ Name: 'plant_id', Type: 'int' }, { Name: 'opened', Type: 'date' }])] } };
  const { sources } = await createCatalogScanner({ glue }).scanDatabases({ databases: ['db'] });
  const athena = fakeAthena({ stats: { order_id: [100, 99], status: [100, 2, ['OPEN', 'DONE']], amount: [90, 70], plant_id: [100, 2, ['1', '2']], opened: [100, 2] } });
  const profiled = [];
  for (const item of sources) profiled.push(applyProfile(item, await profiler(athena).profileSource(item)));
  assert.deepEqual(profiled[0].columns.map(column => column.role), ['identifier', 'dimension', 'measure']);
  assert.deepEqual(profiled[0].columns[1].sampleValues, ['OPEN', 'DONE']);
  assert.deepEqual(checkSemanticModel({
    schemaVersion: 'sage.semantic/v1', domain: { id: 'demo', name: 'Demo' }, sources: profiled,
    concepts: profiled.map((item, index) => ({ id: 'Concept' + index, label: item.table, source: item.id, key: [item.columns[0].name] }))
  }), []);
});
