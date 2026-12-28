// Profiles a bounded sample of one source with Athena. Catalog metadata and query results are untrusted input.
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  AthenaClient, GetQueryExecutionCommand, GetQueryResultsCommand, StartQueryExecutionCommand, StopQueryExecutionCommand
} from '@aws-sdk/client-athena';
import { fail } from '../errors.mjs';
import { cap, identifier } from './catalog.mjs';

const maxDistinct = 50;
const maxValues = 5;
const maxValueLength = 100;
const maxCellLength = 65_536;

const complexType = /^(?:array|map|struct|row|uniontype|binary|varbinary)\b/;
const stringType = /^(?:string|varchar|char)\b/;
const integerType = /^(?:tinyint|smallint|int|integer|bigint)$/;
const numericType = /^(?:tinyint|smallint|int|integer|bigint|double|float|real|decimal)\b/;
const fractionalType = /^(?:double|float|real|decimal)\b/;
const timeType = /^(?:date|timestamp)\b/;
const typeOf = column => column.type.trim().toLowerCase();

// Substring matches are deliberate. A false match such as hotel_name only loses its sample values.
const sensitiveName = new RegExp(['phone', 'mobile', 'tel', 'mail', 'id_?card', 'identity', 'passport', 'passw', 'pwd', 'secret',
  'token', 'credential', 'addr', 'ssn', 'bank', 'card', 'account', 'salary', 'birth', '(?:^|_)id_?(?:no|num|number)$'].join('|'), 'i');
const sensitiveComment = /手机|电话|邮箱|身份证|证件|护照|密码|密钥|令牌|住址|地址|银行|卡号|账号|账户|帐号|工资|薪资|薪酬|生日|出生/;
const isSensitive = column => sensitiveName.test(column.name) || sensitiveComment.test(column.description ?? '')
  || ['confidential', 'restricted'].includes(column.sensitivity);

const quote = name => '"' + name + '"';

function checkSource(source) {
  const columns = source?.columns;
  if (!Array.isArray(columns) || !columns.length || columns.length > 256
    || !columns.every(column => typeof column?.type === 'string')
    || ![source.database, source.table, ...columns.map(column => column.name)]
      .every(name => typeof name === 'string' && identifier.test(name))
    || new Set(columns.map(column => column.name)).size !== columns.length) fail('PROFILE_FAILED');
}

function count(value) {
  const number = /^\d+$/.test(value ?? '') ? Number(value) : NaN;
  if (!Number.isSafeInteger(number)) fail('PROFILE_FAILED');
  return number;
}

function parseValues(cell) {
  if (cell === undefined || cell.length > maxCellLength) return [];
  const values = JSON.parse(cell);
  return Array.isArray(values) ? values.filter(value => typeof value === 'string' && value.trim())
    .slice(0, maxValues).map(value => cap(value, maxValueLength)) : [];
}

export function createProfiler({ athena = new AthenaClient({ maxAttempts: 2 }), workgroup, catalog = 'AwsDataCatalog',
  sampleRows = 10_000, deadlineMs = 60_000, pollMs = 500 } = {}) {
  if (!workgroup) throw new Error('A governed Athena workgroup is required for profiling.');
  if (!Number.isInteger(sampleRows) || sampleRows < 1 || sampleRows > 1_000_000) throw new Error('sampleRows must be between 1 and 1000000.');

  // Runs one aggregate query and returns its single row by alias.
  async function run(sql, aliases, database, signal, usage) {
    const options = { abortSignal: signal };
    let id;
    let terminal = false;
    try {
      ({ QueryExecutionId: id } = await athena.send(new StartQueryExecutionCommand({
        QueryString: sql, WorkGroup: workgroup, QueryExecutionContext: { Catalog: catalog, Database: database },
        ClientRequestToken: randomUUID()
      }), options));
      if (!id) fail('PROFILE_FAILED');
      usage.queryExecutionIds.push(id);
      while (true) {
        signal.throwIfAborted();
        const { QueryExecution } = await athena.send(new GetQueryExecutionCommand({ QueryExecutionId: id }), options);
        const state = QueryExecution?.Status?.State;
        terminal = ['SUCCEEDED', 'FAILED', 'CANCELLED'].includes(state);
        if (terminal) usage.bytesScanned += QueryExecution.Statistics?.DataScannedInBytes ?? 0;
        if (state === 'SUCCEEDED') break;
        if (!['QUEUED', 'RUNNING'].includes(state)) fail('PROFILE_FAILED');
        await delay(pollMs, undefined, { signal });
      }
      const { ResultSet } = await athena.send(new GetQueryResultsCommand({ QueryExecutionId: id, MaxResults: 2 }), options);
      const [header, row] = (ResultSet?.Rows ?? []).map(({ Data }) => (Data ?? []).map(cell => cell.VarCharValue));
      if (!row || JSON.stringify(header) !== JSON.stringify(aliases)) fail('PROFILE_FAILED');
      return Object.fromEntries(aliases.map((alias, index) => [alias, row[index]]));
    } finally {
      if (id && !terminal) {
        await athena.send(new StopQueryExecutionCommand({ QueryExecutionId: id }), { abortSignal: AbortSignal.timeout(750) })
          .catch(() => {});
      }
    }
  }

  async function profileSource(source, { sampleValues = true, signal: caller } = {}) {
    checkSource(source);
    const timeout = AbortSignal.timeout(deadlineMs);
    const signal = caller ? AbortSignal.any([caller, timeout]) : timeout;
    const { database, table, columns } = source;
    const sample = ' FROM (SELECT * FROM ' + quote(database) + '.' + quote(table) + ' LIMIT ' + sampleRows + ') AS sample';
    const usage = { queryExecutionIds: [], bytesScanned: 0 };
    const query = selections => run('SELECT ' + selections.map(([alias, expression]) => expression + ' AS ' + alias).join(', ') + sample,
      selections.map(([alias]) => alias), database, signal, usage);
    try {
      signal.throwIfAborted();
      const statistics = await query([['n', 'count(*)'], ...columns.flatMap((column, index) => [
        ['c' + index + '_nn', 'count(' + quote(column.name) + ')'],
        ...(complexType.test(typeOf(column)) ? [] : [['c' + index + '_nd', 'approx_distinct(' + quote(column.name) + ')']])
      ])]);
      const measured = columns.map((column, index) => ({
        column, alias: 'c' + index + '_top', nonNull: count(statistics['c' + index + '_nn']),
        distinct: complexType.test(typeOf(column)) ? null : count(statistics['c' + index + '_nd'])
      }));
      const eligible = sampleValues ? measured.filter(({ column, distinct }) => distinct >= 1 && distinct <= maxDistinct
        && (stringType.test(typeOf(column)) || integerType.test(typeOf(column))) && !isSensitive(column)) : [];
      const top = eligible.length ? await query(eligible.map(({ column, alias }) => [alias,
        'CAST(map_keys(approx_most_frequent(' + maxValues + ', CAST(' + quote(column.name) + ' AS varchar), 1000)) AS JSON)'])) : {};
      return {
        sampledRows: count(statistics.n),
        // fromEntries defines own properties, so a column named __proto__ stays plain data.
        columns: Object.fromEntries(measured.map(({ column, alias, nonNull, distinct }) => {
          const values = parseValues(top[alias]);
          return [column.name, { nonNull, distinct, ...(values.length ? { sampleValues: values } : {}) }];
        })),
        ...usage
      };
    } catch {
      // The first signal to abort supplies the reason, so an explicit cancellation is not reported as a timeout.
      fail(signal.aborted && signal.reason?.name === 'TimeoutError' ? 'PROFILE_TIMEOUT' : 'PROFILE_FAILED');
    }
  }

  return { profileSource };
}

// Common words that end in "id" without naming an identifier.
const notIdentifier = /(?:^|_)(?:un)?(?:paid|prepaid|valid|invalid|void|bid|grid|mid|solid|liquid|fluid|hybrid|android)$/;

function inferRole(column, { distinct } = {}, sampledRows) {
  const type = typeOf(column);
  if (timeType.test(type)) return 'time';
  if ((column.name.endsWith('id') && !notIdentifier.test(column.name))
    || (!fractionalType.test(type) && sampledRows >= 20 && distinct != null && distinct >= sampledRows * 0.95)) return 'identifier';
  if (numericType.test(type)) return 'measure';
  if (stringType.test(type) && distinct != null && distinct <= maxDistinct) return 'dimension';
  return 'attribute';
}

export function applyProfile(source, profile) {
  return {
    ...source,
    columns: source.columns.map(column => {
      // A column without its own origin inherits the origin of its source.
      if ((column.origin ?? source.origin) === 'human') return column;
      const measured = Object.hasOwn(profile.columns, column.name) ? profile.columns[column.name] : undefined;
      return {
        ...column,
        role: column.role ?? inferRole(column, measured, profile.sampledRows),
        ...(measured?.sampleValues?.length ? { sampleValues: [...measured.sampleValues] } : {})
      };
    })
  };
}
