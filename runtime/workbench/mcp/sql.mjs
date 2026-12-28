import { setTimeout as delay } from 'node:timers/promises';
import {
  AthenaClient, StartQueryExecutionCommand, GetQueryExecutionCommand, GetQueryResultsCommand, StopQueryExecutionCommand
} from '@aws-sdk/client-athena';
import { fail } from '../errors.mjs';
import { inventoryColumns } from '../release/inventory.mjs';
import { supplyColumns } from '../release/supply.mjs';

const identifier = /^[a-z_][a-z0-9_]{0,127}$/;
const sqlIdentifier = value => '"' + value + '"';
const definitions = {
  inventory: { columns: inventoryColumns, timestamp: 'CAST(? AS TIMESTAMP)' },
  supply: { columns: supplyColumns, timestamp: '?' }
};

export function statement(operation, { database, table, columns }) {
  const definition = Object.hasOwn(definitions, operation) && definitions[operation];
  if (!definition || !identifier.test(database) || !identifier.test(table)
    || definition.columns.some(column => !columns.includes(column))) fail('TOOL_UNAVAILABLE');
  return {
    operation, database, table, columns: definition.columns,
    sql: 'SELECT ' + definition.columns.map(sqlIdentifier).join(', ') + ' FROM '
      + sqlIdentifier(database) + '.' + sqlIdentifier(table)
      + ' WHERE "plant_id" = ? AND "snapshot_id" = ? AND "snapshot_at_utc" = ' + definition.timestamp + ' LIMIT 251'
  };
}

export function validateSql(sql, definition) {
  const normalize = value => value.trim().replace(/\s+/g, ' ').replace(/\s*,\s*/g, ',')
    .replace(/\s*=\s*/g, '=').toLowerCase();
  if (typeof sql !== 'string' || sql.length > 2048 || normalize(sql) !== normalize(definition.sql)) fail('BAD_REQUEST');
}

export function configureSql(env, audit, athena = new AthenaClient({ region: env.AWS_REGION, maxAttempts: 2 })) {
  const { SAGE_CONTEXT_ATHENA_WORKGROUP: workgroup } = env;
  if (!workgroup) throw new Error('A governed Athena workgroup is required for Context SQL.');

  return async function query(definition, { plant, snapshotId, dataAsOf }, requestId) {
    if (!/^[A-Z][A-Z0-9-]{0,31}$/.test(plant) || !/^[a-z0-9][a-z0-9.-]{0,127}$/.test(snapshotId)
      || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(dataAsOf)) fail('TOOL_UNAVAILABLE');
    const timestamp = definition.operation === 'inventory' ? dataAsOf.slice(0, -1).replace('T', ' ') : dataAsOf;
    // Scope values come from the release, and the parameter expressions are string literals.
    const ExecutionParameters = [plant, snapshotId, timestamp].map(value => "'" + value + "'");
    const options = { abortSignal: AbortSignal.timeout(22_000) };
    let queryExecutionId;
    let state;
    let statistics;
    try {
      ({ QueryExecutionId: queryExecutionId } = await athena.send(new StartQueryExecutionCommand({
        QueryString: definition.sql, ExecutionParameters, WorkGroup: workgroup,
        QueryExecutionContext: { Catalog: 'AwsDataCatalog', Database: definition.database },
        ResultReuseConfiguration: { ResultReuseByAgeConfiguration: { Enabled: false } }
      }), options));
      if (!queryExecutionId) fail('TOOL_UNAVAILABLE');
      do {
        const { QueryExecution } = await athena.send(new GetQueryExecutionCommand({
          QueryExecutionId: queryExecutionId
        }), options);
        state = QueryExecution?.Status?.State;
        statistics = QueryExecution?.Statistics;
        if (!['QUEUED', 'RUNNING'].includes(state)) break;
        await delay(350, undefined, { signal: options.abortSignal });
      } while (true);
      if (state !== 'SUCCEEDED' || statistics?.ResultReuseInformation?.ReusedPreviousResult) fail('TOOL_UNAVAILABLE');
      const { NextToken, ResultSet } = await athena.send(new GetQueryResultsCommand({
        QueryExecutionId: queryExecutionId, MaxResults: 252
      }), options);
      const columns = ResultSet?.ResultSetMetadata?.ColumnInfo?.map(column => column.Name);
      const [header, ...rows] = ResultSet?.Rows ?? [];
      if (!header || NextToken || rows.length > 250 || JSON.stringify(columns) !== JSON.stringify(definition.columns)
        || columns.some((column, index) => header.Data?.[index]?.VarCharValue !== column)) fail('TOOL_UNAVAILABLE');
      return {
        queryExecutionId, rows: rows.map(({ Data }) =>
          Object.fromEntries(columns.map((column, index) => [column, Data?.[index]?.VarCharValue])))
      };
    } finally {
      if (queryExecutionId && !['FAILED', 'CANCELLED', 'SUCCEEDED'].includes(state)) {
        await athena.send(new StopQueryExecutionCommand({ QueryExecutionId: queryExecutionId }),
          { abortSignal: AbortSignal.timeout(750) }).catch(() => {});
      }
      audit({ event: 'sage.context.sql', requestId, operation: definition.operation, queryExecutionId,
        state: state ?? 'NOT_STARTED', bytesScanned: statistics?.DataScannedInBytes });
    }
  };
}
