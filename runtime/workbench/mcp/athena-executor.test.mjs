import test from 'node:test';
import assert from 'node:assert/strict';
import { createSqlExecutor } from './athena-executor.mjs';

const prefix = 'EXPLAIN (TYPE IO, FORMAT JSON) ';
const east = { value: 'EAST', bound: 'EXACTLY' };
const plan = (columnConstraints = [{ columnName: 'plant_id', type: 'varchar', domain: { nullsAllowed: false, ranges: [{ low: east, high: east }] } }]) =>
  JSON.stringify({ inputTableColumnInfos: [{ table: { catalog: 'awsdatacatalog', schemaTable: { schema: 'db', table: 't' } },
    constraint: { none: false, columnConstraints }, estimate: {} }], estimate: { outputRowCount: 1 } }, null, 2);
const row = values => ({ Data: values.map(value => value === null ? {} : { VarCharValue: value }) });
const scope = { database: 'db', allowedTables: new Map([['db.t', { sourceId: 't', rowScopes: { plant: 'plant_id' } }]]), grants: { plant: ['EAST'] } };
const sql = "SELECT n FROM t WHERE plant_id = 'EAST'";

// Each query takes its states in order and keeps the last one. Results are paged by MaxResults.
function fake({ explain = {}, query = {} } = {}) {
  const calls = [];
  const specs = {
    explain: { columns: [['Query Plan', 'varchar']], rows: plan().split('\n').map(line => [line]), header: false, ...explain },
    query: { columns: [['n', 'integer']], rows: [['1']], header: true, ...query }
  };
  return { calls, of: name => calls.filter(call => call.name === name + 'Command').map(call => call.input), async send({ constructor, input }, options) {
    calls.push({ name: constructor.name, input, options });
    const id = input.QueryExecutionId ?? (input.QueryString.startsWith(prefix) ? 'explain' : 'query');
    const spec = specs[id];
    if (constructor.name === 'StartQueryExecutionCommand') {
      if (spec.startError) throw spec.startError;
      return { QueryExecutionId: id };
    }
    if (constructor.name === 'GetQueryExecutionCommand') {
      spec.states ??= ['SUCCEEDED'];
      const State = spec.states.length > 1 ? spec.states.shift() : spec.states[0];
      return { QueryExecution: { Status: { State, StateChangeReason: spec.reason }, Statistics: { DataScannedInBytes: 42, TotalExecutionTimeInMillis: 7 } } };
    }
    if (constructor.name === 'GetQueryResultsCommand') {
      if (spec.resultError) throw spec.resultError;
      const all = [...(spec.header ? [spec.columns.map(([name]) => name)] : []), ...spec.rows];
      const start = Number(input.NextToken ?? 0);
      const end = start + Math.min(input.MaxResults, spec.page ?? 1000);
      return { ResultSet: { ResultSetMetadata: { ColumnInfo: spec.columns.map(([Name, Type]) => ({ Name, Type })) }, Rows: all.slice(start, end).map(row) },
        ...(end < all.length ? { NextToken: String(end) } : {}) };
    }
    return {};
  } };
}
const executor = (athena, options) => createSqlExecutor({ athena, workgroup: 'governed', pollMs: 1, ...options });

test('a workgroup is required', () => {
  assert.throws(() => createSqlExecutor({ athena: {} }), /workgroup/);
  assert.throws(() => executor({}, { maxRows: 0 }), /maxRows/);
});

test('execute validates, polls and returns typed rows with evidence', async () => {
  const athena = fake({
    explain: { states: ['QUEUED', 'SUCCEEDED'], page: 5 },
    query: { states: ['QUEUED', 'RUNNING', 'SUCCEEDED'],
      columns: [['i', 'integer'], ['b', 'bigint'], ['d', 'double'], ['m', 'decimal'], ['m', 'decimal(38,2)'], ['ok', 'boolean'], ['s', 'varchar'], ['__proto__', 'varchar']],
      rows: [['1', '9007199254740993', '1.5E3', '12.3400', '12345678901234567.89', 'true', '007', 'x'], [null, '-5', 'NaN', '0.00', '-9007199254740991', 'false', '', null]] }
  });
  const result = await executor(athena).execute('  ' + sql + ';  ', scope);
  assert.deepEqual(result.columns.map(({ name }) => name), ['i', 'b', 'd', 'm', 'm_2', 'ok', 's', '__proto__']);
  assert.deepEqual(result.rows.map(Object.values), [
    [1, '9007199254740993', 1500, 12.34, '12345678901234567.89', true, '007', 'x'], [null, -5, 'NaN', 0, -9007199254740991, false, '', null]]);
  assert.deepEqual({ ...result, columns: 0, rows: 0 }, { columns: 0, rows: 0, truncated: false, queryExecutionId: 'query', bytesScanned: 42, executionMs: 7,
    check: { tables: ['db.t'], scopes: { 'db.t': { plant: ['EAST'] } } } });
  assert.deepEqual(athena.of('StartQueryExecution').map(({ QueryString }) => QueryString), [prefix + sql, sql]);
  for (const input of athena.of('StartQueryExecution')) {
    assert.equal(input.WorkGroup, 'governed');
    assert.deepEqual(input.QueryExecutionContext, { Catalog: 'AwsDataCatalog', Database: 'db' });
    assert.equal(input.ResultReuseConfiguration.ResultReuseByAgeConfiguration.Enabled, false);
  }
  assert.equal(athena.of('StopQueryExecution').length, 0);
});

test('explain joins split rows and ignores a header row', async () => {
  const rows = plan().match(/[^]{1,37}/g).map(part => [part]);
  for (const header of [false, true]) {
    assert.deepEqual(JSON.parse(await executor(fake({ explain: { rows, header } })).explain(sql, scope)), JSON.parse(plan()));
  }
});

test('results stop at maxRows', async () => {
  const rows = count => Array.from({ length: count }, (_, index) => [String(index)]);
  for (const [count, maxRows, page, requests, truncated] of [
    [3, 3, 1000, 1, false], [4, 3, 1000, 1, true], [50, 3, 2, 2, true], [1000, 1000, 1000, 2, false], [1001, 1000, 1000, 2, true], [5000, 1000, 1000, 2, true], [0, 3, 1000, 1, false]]) {
    const athena = fake({ query: { rows: rows(count), page } });
    const result = await executor(athena, { maxRows }).execute(sql, scope);
    assert.deepEqual(result.rows, rows(Math.min(count, maxRows)).map(([n]) => ({ n: Number(n) })));
    assert.equal(result.truncated, truncated);
    assert.equal(athena.of('GetQueryResults').filter(input => input.QueryExecutionId === 'query').length, requests);
  }
  // One statement can ask for fewer rows, never for more.
  for (const [maxRows, expected] of [[2, 2], [9, 3]]) {
    const result = await executor(fake({ query: { rows: rows(5) } }), { maxRows: 3 }).execute(sql, { ...scope, maxRows });
    assert.deepEqual([result.rows.length, result.truncated], [expected, true]);
  }
});

test('rejected SQL never runs', async () => {
  const lexical = fake();
  await assert.rejects(executor(lexical).execute('DROP TABLE t', scope), { code: 'SQL_REJECTED' });
  assert.equal(lexical.calls.length, 0);
  for (const [rows, allowedTables, code] of [[[[plan([])]], scope.allowedTables, 'SQL_SCOPE_REQUIRED'],
    [[[plan()]], new Map(), 'SQL_TABLE_FORBIDDEN'], [[['nonsense']], scope.allowedTables, 'SQL_PLAN_INVALID']]) {
    const athena = fake({ explain: { rows } });
    await assert.rejects(executor(athena).execute(sql, { ...scope, allowedTables }), { code });
    assert.equal(athena.of('StartQueryExecution').length, 1);
  }
});

test('explain errors are repairable and redacted', async () => {
  const reason = "COLUMN_NOT_FOUND: line 1:8: 'x' arn:aws-cn:iam::123456789012:role/r at s3://bucket/key for 123456789012 " + 'y'.repeat(400) + '\nsecond line';
  await assert.rejects(executor(fake({ explain: { states: ['FAILED'], reason } })).validate(sql, scope), error => {
    assert.equal(error.code, 'SQL_INVALID');
    assert.equal(error.detail.length, 300);
    assert.ok(error.detail.startsWith("COLUMN_NOT_FOUND: line 1:8: 'x' [redacted-arn] at [redacted-url] for [redacted-account] yyy"));
    return true;
  });
  const startError = Object.assign(new Error('line 1:1: mismatched input'), { name: 'InvalidRequestException' });
  await assert.rejects(executor(fake({ explain: { startError } })).validate(sql, scope), { code: 'SQL_INVALID', detail: 'line 1:1: mismatched input' });
  await assert.rejects(executor(fake({ explain: { startError: new Error('denied arn:aws:iam::123456789012:role/r') } })).validate(sql, scope),
    { code: 'SQL_FAILED', detail: 'denied [redacted-arn]' });
});

test('timeouts and cancellation stop the query', async () => {
  for (const [spec, options, id] of [[{ query: { states: ['RUNNING'] } }, { deadlineMs: 20 }, 'query'],
    [{ explain: { states: ['QUEUED'] } }, { explainDeadlineMs: 20 }, 'explain']]) {
    const athena = fake(spec);
    await assert.rejects(executor(athena, options).execute(sql, scope), { code: 'SQL_TIMEOUT', queryExecutionId: id });
    assert.deepEqual(athena.of('StopQueryExecution'), [{ QueryExecutionId: id }]);
  }
  const athena = fake({ query: { states: ['RUNNING'] } });
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 20);
  await assert.rejects(executor(athena).execute(sql, { ...scope, signal: controller.signal }), { code: 'SQL_FAILED', detail: 'The request was cancelled.' });
  assert.equal(athena.of('StopQueryExecution').length, 1);
  const idle = fake();
  await assert.rejects(executor(idle).execute(sql, { ...scope, signal: AbortSignal.abort() }), { code: 'SQL_FAILED' });
  assert.equal(idle.calls.length, 0);
});

test('runtime failures map to stable codes without quoting row values', async () => {
  for (const [state, reason, expected] of [
    ['CANCELLED', 'Query cancelled! : Bytes scanned limit was exceeded', { code: 'SQL_SCAN_LIMIT' }],
    ['CANCELLED', undefined, { code: 'SQL_FAILED', detail: 'The query was cancelled.' }],
    ['FAILED', "INVALID_CAST_ARGUMENT: Cannot cast 'secret' to INT", { code: 'SQL_FAILED', detail: 'INVALID_CAST_ARGUMENT' }],
    ['FAILED', 'secret: arn:aws:s3:::b', { code: 'SQL_FAILED', detail: 'The query failed while running.' }]
  ]) {
    const athena = fake({ query: { states: [state], reason } });
    await assert.rejects(executor(athena).execute(sql, scope), { ...expected, queryExecutionId: 'query' });
    assert.equal(athena.of('StopQueryExecution').length, 0);
  }
  await assert.rejects(executor(fake({ query: { resultError: new Error('read s3://b/k failed') } })).execute(sql, scope),
    { code: 'SQL_FAILED', detail: 'read [redacted-url] failed' });
});

test('execute checks with the service identity and runs with the caller identity', async () => {
  const service = fake();
  const caller = fake();
  const running = fake({ query: { states: ['RUNNING'] } });
  const { execute, validate } = executor(service, { deadlineMs: 20 });
  const identity = { athena: caller, workgroup: 'group' };
  assert.equal((await execute(sql, { ...scope, ...identity })).rows.length, 1);
  // Filtered principals see no input tables in EXPLAIN, so the check never uses the caller identity.
  assert.ok(service.of('StartQueryExecution').every(({ QueryString }) => QueryString.startsWith('EXPLAIN')));
  assert.ok(caller.of('StartQueryExecution').every(({ QueryString, WorkGroup }) => !QueryString.startsWith('EXPLAIN') && WorkGroup === 'group'));
  assert.equal(caller.of('StartQueryExecution').length, 1);
  await validate(sql, { ...scope, ...identity });
  assert.equal(caller.of('StartQueryExecution').length, 2);
  await assert.rejects(execute(sql, { ...scope, athena: running, workgroup: 'group' }), { code: 'SQL_TIMEOUT' });
  assert.equal(running.of('StopQueryExecution').length, 1);
});

test('a plan without input tables for a statement with FROM is rejected', async () => {
  const empty = JSON.stringify({ inputTableColumnInfos: [], estimate: { outputRowCount: 1 } });
  const hidden = fake({ explain: { rows: [[empty]] } });
  const { validate } = executor(hidden);
  await assert.rejects(validate(sql, scope), { code: 'SQL_PLAN_INVALID' });
  await validate("SELECT 'from' AS word", scope);
});
