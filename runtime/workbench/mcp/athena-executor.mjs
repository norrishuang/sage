// Runs agent-written SQL only after the guard has approved the plan that Athena resolved for it.
import { setTimeout as delay } from 'node:timers/promises';
import {
  AthenaClient, GetQueryExecutionCommand, GetQueryResultsCommand, StartQueryExecutionCommand, StopQueryExecutionCommand
} from '@aws-sdk/client-athena';
import { SageError } from '../errors.mjs';
import { checkPlan, lexicalCheck, parseIoPlan } from './sql-guard.mjs';

const pageSize = 1000;
const scanLimit = /(?:bytes|data) scanned.*(?:limit|cutoff|exceed)|(?:limit|cutoff|exceed).*(?:bytes|data) scanned/i;
const runtimeError = new RegExp('^(?:' + ['DIVISION_BY_ZERO', 'INVALID_CAST_ARGUMENT', 'INVALID_FUNCTION_ARGUMENT', 'INVALID_ARGUMENTS',
  'NUMERIC_VALUE_OUT_OF_RANGE', 'SUBQUERY_MULTIPLE_ROWS', 'TYPE_MISMATCH', 'NOT_SUPPORTED', 'PERMISSION_DENIED',
  'EXCEEDED_[A-Z_]*LIMIT', 'HIVE_[A-Z_]+', 'ICEBERG_[A-Z_]+', 'GENERIC_USER_ERROR', 'GENERIC_INTERNAL_ERROR',
  'Query exhausted resources at this scale factor'].join('|') + ')(?=$|[:\\s.])');

const error = (code, fields) => Object.assign(new SageError(code), fields);

function sanitize(message) {
  return String(message ?? '').trim().split(/[\r\n]/, 1)[0]
    .replace(/\b(?:s3[an]?|https?):\/\/[^\s'"<>)\]]+/gi, '[redacted-url]')
    .replace(/\barn:[^\s'"<>)\],]+/gi, '[redacted-arn]')
    .replace(/(?<!\d)\d{12}(?!\d)/g, '[redacted-account]')
    .slice(0, 300);
}

// The engine may evaluate an expression on rows outside the caller's scope before it applies the scope filter, and
// messages such as "Cannot cast 'x' to INT" quote the row. Runtime failures therefore expose only a known error name.
const runtimeDetail = reason => runtimeError.exec(String(reason ?? ''))?.[0] ?? 'The query failed while running.';

function decimal(value) {
  const [, whole, fraction = ''] = /^-?0*(\d*)(?:\.(\d*?)0*)?$/.exec(value) ?? [];
  if (whole === undefined) return value;
  const number = Number(value);
  // Every decimal with at most 15 significant digits survives a round trip through a double.
  return (whole + fraction).replace(/^0+/, '').length <= 15 || (!fraction && Number.isSafeInteger(number)) ? number : value;
}

function convert(value, type) {
  if (value === undefined || value === null) return null;
  if (/^(?:tinyint|smallint|int|integer|bigint)$/.test(type)) return Number.isSafeInteger(Number(value)) ? Number(value) : value;
  if (/^(?:double|float|real)$/.test(type)) return Number.isFinite(Number(value)) ? Number(value) : value;
  if (type.startsWith('decimal')) return decimal(value);
  if (type === 'boolean') return value === 'true' ? true : value === 'false' ? false : value;
  return value;
}

// Joins commonly select two columns with one name. Suffixes keep both values in the row object.
function uniqueNames(names) {
  const used = new Set(names);
  const seen = new Set();
  return names.map(name => {
    let unique = name;
    for (let index = 2; seen.has(unique) || (unique !== name && used.has(unique)); index++) unique = name + '_' + index;
    seen.add(unique);
    return unique;
  });
}

const cells = row => (row.Data ?? []).map(cell => cell.VarCharValue);

export function createSqlExecutor({ athena: defaultAthena = new AthenaClient({ maxAttempts: 2 }), workgroup: defaultWorkgroup, catalog = 'AwsDataCatalog',
  maxRows = 1000, deadlineMs = 30_000, explainDeadlineMs = 10_000, pollMs = 300 } = {}) {
  if (!defaultWorkgroup) throw new Error('A governed Athena workgroup is required for agent SQL.');
  if (!Number.isInteger(maxRows) || maxRows < 1) throw new Error('maxRows must be a positive integer.');

  // athena and workgroup default to the service identity. A caller can replace both for one statement.
  // Runs one statement and passes a page reader and the finished execution to read().
  async function run(sql, { database, signal: caller, timeoutMs, failure, athena = defaultAthena, workgroup = defaultWorkgroup }, read) {
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = caller ? AbortSignal.any([caller, timeout]) : timeout;
    const options = { abortSignal: signal };
    let id;
    let terminal = false;
    const send = async command => {
      signal.throwIfAborted();
      const response = await athena.send(command, options);
      signal.throwIfAborted();
      return response;
    };
    try {
      signal.throwIfAborted();
      // The id is kept before the next abort check, so a query that starts at the deadline is still stopped.
      ({ QueryExecutionId: id } = await athena.send(new StartQueryExecutionCommand({
        QueryString: sql, WorkGroup: workgroup, QueryExecutionContext: { Catalog: catalog, Database: database },
        ResultReuseConfiguration: { ResultReuseByAgeConfiguration: { Enabled: false } }
      }), options));
      if (!id) throw error('SQL_FAILED', { detail: 'Athena did not start the query.' });
      let execution;
      while (true) {
        ({ QueryExecution: execution } = await send(new GetQueryExecutionCommand({ QueryExecutionId: id })));
        const { State: state, StateChangeReason: reason } = execution?.Status ?? {};
        terminal = ['SUCCEEDED', 'FAILED', 'CANCELLED'].includes(state);
        if (state === 'SUCCEEDED') break;
        if (terminal) throw scanLimit.test(reason ?? '') ? error('SQL_SCAN_LIMIT') : failure(state, reason);
        if (!['QUEUED', 'RUNNING'].includes(state)) throw error('SQL_FAILED', { detail: 'Athena returned an unknown query state.' });
        await delay(pollMs, undefined, { signal });
      }
      return await read((size, token) => send(new GetQueryResultsCommand({
        QueryExecutionId: id, MaxResults: Math.min(size, pageSize), ...(token ? { NextToken: token } : {})
      })), id, execution);
    } catch (cause) {
      const mapped = cause instanceof SageError ? cause
        : signal.aborted ? (signal.reason === timeout.reason ? error('SQL_TIMEOUT')
          : error('SQL_FAILED', { detail: 'The request was cancelled.' }))
          : !id && cause?.name === 'InvalidRequestException' ? error('SQL_INVALID', { detail: sanitize(cause.message) })
            : error('SQL_FAILED', { detail: sanitize(cause?.message) });
      throw id ? Object.assign(mapped, { queryExecutionId: id }) : mapped;
    } finally {
      if (id && !terminal) {
        await athena.send(new StopQueryExecutionCommand({ QueryExecutionId: id }), { abortSignal: AbortSignal.timeout(750) })
          .catch(() => {});
      }
    }
  }

  function explain(sql, { database, signal, athena, workgroup } = {}) {
    return run('EXPLAIN (TYPE IO, FORMAT JSON) ' + sql, {
      database, signal, athena, workgroup, timeoutMs: explainDeadlineMs,
      // EXPLAIN reads no rows, so its message can only describe the SQL and the catalog.
      failure: (state, reason) => error(state === 'FAILED' ? 'SQL_INVALID' : 'SQL_FAILED', { detail: sanitize(reason) })
    }, async page => {
      const lines = [];
      let header;
      let token;
      do {
        const { ResultSet, NextToken } = await page(pageSize, token);
        header ??= ResultSet?.ResultSetMetadata?.ColumnInfo?.[0]?.Name ?? '';
        lines.push(...(ResultSet?.Rows ?? []).map(row => cells(row)[0] ?? ''));
        token = NextToken;
      } while (token);
      if (header && lines[0] === header) lines.shift();
      // JSON strings never contain raw line breaks, so this is safe wherever Athena split the text.
      return lines.join('');
    });
  }

  async function validate(sql, { database, allowedTables, grants, signal, athena, workgroup }) {
    const checked = lexicalCheck(sql);
    const plan = parseIoPlan(await explain(checked, { database, signal, athena, workgroup }));
    // A statement that reads from something must show input tables; otherwise the plan hides them.
    if (!plan.tables.length && /\bfrom\b/i.test(checked.replace(/'(?:[^']|'')*'|"(?:[^"]|"")*"/g, ' '))) {
      throw new SageError('SQL_PLAN_INVALID');
    }
    return { sql: checked, plan, check: checkPlan(plan, { allowedTables, grants }) };
  }

  // Validation always runs with the executor's own (service) identity: Lake Formation data cells filters make
  // EXPLAIN (TYPE IO) list no input tables for a filtered principal, which would skip the table and scope checks.
  // The statement itself then runs with the caller's athena client and workgroup, where Lake Formation applies.
  // A caller can lower the row limit for one statement.
  async function execute(sql, { database, allowedTables, grants, signal, athena, workgroup, maxRows: requested = maxRows }) {
    const rowLimit = Math.min(requested, maxRows);
    const { sql: checked, check } = await validate(sql, { database, allowedTables, grants, signal });
    return run(checked, {
      database, signal, athena, workgroup, timeoutMs: deadlineMs,
      failure: (state, reason) => error('SQL_FAILED', {
        detail: state === 'CANCELLED' ? 'The query was cancelled.' : runtimeDetail(reason)
      })
    }, async (page, queryExecutionId, execution) => {
      const invalid = () => error('SQL_FAILED', { detail: 'Athena returned an unexpected result.' });
      // The first page starts with a header row. One extra row shows whether the result was truncated.
      let { ResultSet, NextToken: token } = await page(rowLimit + 2);
      const info = ResultSet?.ResultSetMetadata?.ColumnInfo;
      const [header, ...data] = (ResultSet?.Rows ?? []).map(cells);
      if (!info?.length || !header || info.some(({ Name }, index) => header[index] !== Name)) throw invalid();
      while (token && data.length < rowLimit) {
        ({ ResultSet, NextToken: token } = await page(rowLimit + 1 - data.length, token));
        data.push(...(ResultSet?.Rows ?? []).map(cells));
      }
      const names = uniqueNames(info.map(({ Name }) => Name));
      const columns = info.map(({ Type }, index) => ({ name: names[index], type: String(Type ?? 'varchar').toLowerCase() }));
      return {
        columns,
        rows: data.slice(0, rowLimit).map(row =>
          Object.fromEntries(columns.map(({ name, type }, index) => [name, convert(row[index], type)]))),
        truncated: data.length > rowLimit || Boolean(token),
        queryExecutionId,
        bytesScanned: execution.Statistics?.DataScannedInBytes ?? 0,
        executionMs: execution.Statistics?.TotalExecutionTimeInMillis ?? execution.Statistics?.EngineExecutionTimeInMillis ?? null,
        check
      };
    });
  }

  return { explain, validate, execute };
}
