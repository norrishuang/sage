import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  AthenaClient, GetQueryExecutionCommand, GetQueryResultsCommand, StartQueryExecutionCommand, StopQueryExecutionCommand
} from '@aws-sdk/client-athena';
import { GetTableCommand, GlueClient } from '@aws-sdk/client-glue';

export const T6_SAMPLE_LIMIT = 100;

const sqlIdentifier = /^[a-z_][a-z0-9_]{0,254}$/;
const scopeToken = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const qualificationId = /^[A-Za-z0-9][A-Za-z0-9._~-]{0,95}$/;
const catalogTypes = {
  plant_id: 'string', snapshot_id: 'string', qualification_id: 'string', valid_from: 'date', valid_to: 'date'
};
const resultTypes = { qualification_id: 'varchar', valid_from: 'date', valid_to: 'date' };
const resultNames = Object.keys(resultTypes);
const errors = {
  T6_UNAVAILABLE: [501, 'Qualification validation is unavailable for this scope.'],
  T6_SOURCE_UNREADABLE: [409, 'The registered qualification source is unreadable.'],
  T6_SAMPLE_STRUCTURE: [409, 'The qualification source structure or rows are invalid.'],
  T6_SAMPLE_EMPTY: [409, 'The configured qualification snapshot has no records.'],
  T6_SAMPLE_LIMIT: [409, 'The qualification snapshot exceeds the validation sample limit.'],
  T6_SAMPLE_FAILED: [503, 'Could not read the qualification snapshot.'],
  T6_SAMPLE_TIMEOUT: [503, 'The qualification snapshot query timed out.'],
  T6_ARTIFACT_INVALID: [409, 'The sealed ontology and mapping do not match the qualification rules.'],
  T6_NO_TARGETS: [409, "RDF4J found no SHACL targets for the sample."],
  T6_RDF4J_FAILED: [503, 'RDF4J could not complete qualification validation.']
};

export class ValidationAdapterError extends Error {
  constructor(code) {
    const [status, message] = errors[code];
    super(message);
    this.code = code;
    this.status = status;
  }
}

export const sha256 = value => createHash('sha256').update(value).digest('hex');
const fail = code => { throw new ValidationAdapterError(code); };

function isIsoTime(value) {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}

function readBindings(env) {
  const raw = JSON.parse(env.SAGE_T6_SAMPLE_BINDINGS_JSON ?? '[]');
  if (!Array.isArray(raw) || raw.length > 32) fail('T6_UNAVAILABLE');
  const bindings = new Map();
  for (const binding of raw) {
    const { domainId, plant, database, table, snapshotId, snapshotAt } = binding ?? {};
    if (![domainId, plant, snapshotId].every(value => typeof value === 'string' && scopeToken.test(value))
      || ![database, table].every(value => typeof value === 'string' && sqlIdentifier.test(value))
      || !isIsoTime(snapshotAt)) fail('T6_UNAVAILABLE');
    const key = [domainId, plant, database, table, snapshotId].join('/');
    if (bindings.has(key)) fail('T6_UNAVAILABLE');
    bindings.set(key, { snapshotId, snapshotAt });
  }
  return bindings;
}

function checkTable(metadata) {
  if (metadata?.TableType !== 'EXTERNAL_TABLE' || metadata.TargetTable || metadata.FederatedTable
    || !Array.isArray(metadata.StorageDescriptor?.Columns)) fail('T6_SAMPLE_STRUCTURE');

  const columns = [...metadata.StorageDescriptor.Columns, ...(metadata.PartitionKeys ?? [])];
  for (const [name, type] of Object.entries(catalogTypes)) {
    const present = columns.filter(column => column.Name === name);
    if (present.length !== 1 || present[0].Type !== type) fail('T6_SAMPLE_STRUCTURE');
  }
}

function resultRows({ ResultSet, NextToken }) {
  const columns = ResultSet?.ResultSetMetadata?.ColumnInfo;
  const records = ResultSet?.Rows;
  if (NextToken || records?.length > T6_SAMPLE_LIMIT + 1) fail('T6_SAMPLE_LIMIT');
  if (columns?.length !== resultNames.length
    || !resultNames.every((name, i) => columns[i].Name === name && columns[i].Type === resultTypes[name])
    || !Array.isArray(records) || !resultNames.every((name, i) => records[0]?.Data?.[i]?.VarCharValue === name)) {
    fail('T6_SAMPLE_STRUCTURE');
  }
  const rows = records.slice(1).map(record => {
    if (!Array.isArray(record.Data) || record.Data.length !== resultNames.length
      || !record.Data.every(cell => cell && (cell.VarCharValue === undefined || typeof cell.VarCharValue === 'string'))) {
      fail('T6_SAMPLE_STRUCTURE');
    }
    const [id, validFrom, validTo] = record.Data.map(cell => cell.VarCharValue ?? null);
    return { id, validFrom, validTo };
  });
  return checkQualificationRows(rows);
}

export function checkQualificationRows(rows) {
  if (!Array.isArray(rows)) fail('T6_SAMPLE_STRUCTURE');
  if (!rows.length) fail('T6_SAMPLE_EMPTY');
  if (rows.length > T6_SAMPLE_LIMIT) fail('T6_SAMPLE_LIMIT');

  // Athena DATE has already checked the calendar value. The lexical check also
  // bounds serialization and protects the adapter from malformed result cells.
  const date = value => value === null || (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
    && !value.startsWith('0000') && isIsoTime(value + 'T00:00:00.000Z'));
  const ids = new Set();
  const canonical = rows.map(row => {
    const { id, validFrom, validTo } = row ?? {};
    if (typeof id !== 'string' || !qualificationId.test(id) || ids.has(id) || !date(validFrom) || !date(validTo)) {
      fail('T6_SAMPLE_STRUCTURE');
    }
    ids.add(id);
    return { id, validFrom, validTo };
  });
  return canonical.sort((left, right) => left.id < right.id ? -1 : Number(left.id > right.id));
}

export function createQualificationSampler({
  env = process.env, glue = new GlueClient({ maxAttempts: 1 }), athena = new AthenaClient({ maxAttempts: 1 }),
  deadlineMs = 14_000, pollMs = 250
} = {}) {
  let bindings;
  try { bindings = readBindings(env); } catch { bindings = new Map(); }
  const workgroup = env.SAGE_T6_WORKGROUP;
  return async ({ domainId, plant, source, sampleId }, audit = () => {}) => {
    if (source?.plant !== plant || source?.scan?.readable !== true || !Number.isSafeInteger(source?.sourceRevision)
      || source.sourceRevision < 1 || typeof source?.id !== 'string') fail('T6_SOURCE_UNREADABLE');
    const { database, table, sourceRevision, id: sourceId } = source;
    const binding = bindings.get([domainId, plant, database, table, sampleId].join('/'));
    if (!workgroup || !binding) fail('T6_UNAVAILABLE');
    const { snapshotId, snapshotAt } = binding;
    const signal = AbortSignal.timeout(deadlineMs);
    const options = { abortSignal: signal };
    const queriedAt = new Date().toISOString();
    let queryExecutionId;
    let lastState;
    let terminal = false;
    let statistics;
    try {
      // Binding components were validated before building the key; check the
      // call-side identifiers too, so delimiters cannot alias that key.
      if (!scopeToken.test(domainId) || !scopeToken.test(plant) || !scopeToken.test(sampleId) || !sqlIdentifier.test(database)
        || !sqlIdentifier.test(table)) fail('T6_UNAVAILABLE');
      const { Table } = await glue.send(new GetTableCommand({ DatabaseName: database, Name: table }), options);
      checkTable(Table);

      const QueryString = 'SELECT "qualification_id", "valid_from", "valid_to" FROM "'
        + database + '"."' + table + '" WHERE "plant_id" = \'' + plant + '\' AND "snapshot_id" = \'' + snapshotId
        + '\' ORDER BY "qualification_id" LIMIT ' + (T6_SAMPLE_LIMIT + 1);
      const started = await athena.send(new StartQueryExecutionCommand({
        QueryString, QueryExecutionContext: { Catalog: 'AwsDataCatalog', Database: database },
        WorkGroup: workgroup, ClientRequestToken: randomUUID(),
        ResultReuseConfiguration: { ResultReuseByAgeConfiguration: { Enabled: false } }
      }), options);
      queryExecutionId = started.QueryExecutionId;
      if (!queryExecutionId) fail('T6_SAMPLE_FAILED');

      do {
        const { QueryExecution } = await athena.send(new GetQueryExecutionCommand({
          QueryExecutionId: queryExecutionId
        }), options);
        lastState = QueryExecution?.Status?.State;
        statistics = QueryExecution?.Statistics;
        terminal = ['SUCCEEDED', 'FAILED', 'CANCELLED'].includes(lastState);
        if (terminal) break;
        if (!['QUEUED', 'RUNNING'].includes(lastState)) fail('T6_SAMPLE_FAILED');
        await delay(pollMs, undefined, { signal });
      } while (!signal.aborted);

      if (signal.aborted) fail('T6_SAMPLE_TIMEOUT');
      if (lastState !== 'SUCCEEDED' || statistics?.ResultReuseInformation?.ReusedPreviousResult === true) {
        fail('T6_SAMPLE_FAILED');
      }
      const result = await athena.send(new GetQueryResultsCommand({
        QueryExecutionId: queryExecutionId, MaxResults: T6_SAMPLE_LIMIT + 2
      }), options);
      const rows = resultRows(result);
      return { rows, evidence: {
        domainId, plant, sourceId, sourceRevision, database, table, snapshotId, snapshotAt, queriedAt, queryExecutionId,
        sampleLimit: T6_SAMPLE_LIMIT, sampleCount: rows.length, sampleSha256: sha256(JSON.stringify(rows))
      } };
    } catch (error) {
      if (error instanceof ValidationAdapterError) throw error;
      if (signal.aborted) fail('T6_SAMPLE_TIMEOUT');
      if (error?.name === 'AccessDeniedException') fail('T6_SOURCE_UNREADABLE');
      fail('T6_SAMPLE_FAILED');
    } finally {
      if (queryExecutionId && !terminal) {
        await athena.send(new StopQueryExecutionCommand({ QueryExecutionId: queryExecutionId }), {
          abortSignal: AbortSignal.timeout(750)
        }).catch(() => {});
      }
      if (queryExecutionId) audit({
        queryExecutionId, state: terminal ? lastState : signal.aborted ? 'TIMED_OUT' : 'STATUS_UNAVAILABLE',
        reusedPreviousResult: statistics?.ResultReuseInformation?.ReusedPreviousResult ?? null,
        dataScannedInBytes: statistics?.DataScannedInBytes ?? null
      });
    }
  };
}
