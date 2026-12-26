import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { AthenaClient, GetQueryExecutionCommand, StartQueryExecutionCommand, StopQueryExecutionCommand } from '@aws-sdk/client-athena';
import { GetTableCommand, GlueClient } from '@aws-sdk/client-glue';
import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';

export const tableName = /^[a-z_][a-z0-9_]{0,127}$/;
const catalogColumn = /^[a-z_][a-z0-9_]{0,254}$/;
const isConditionalFailure = error => [409, 412].includes(error?.$metadata?.httpStatusCode);

export class T4Error extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

export function fail(code) {
  throw new T4Error(code);
}

export function createS3Store({ bucket, client = new S3Client({ maxAttempts: 2 }), prefix = 't4',
  initialState = () => ({ sequence: 0, sources: [], sops: [], operations: {} }) }) {
  const stateKey = ({ domainId, plant }) => prefix + '/' + domainId + '/' + plant + '/state.json';
  const artifactKey = ({ domainId, plant }, kind, digest) =>
    prefix + '/' + domainId + '/' + plant + '/' + kind + '/' + digest
      + ({ text: '.txt', owl: '.owl', mapping: '.ttl' }[kind] ?? '.json');

  async function read(key, binary = false) {
    const response = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }), {
      abortSignal: AbortSignal.timeout(5000)
    });
    const value = binary ? Buffer.from(await response.Body.transformToByteArray()) : await response.Body.transformToString();
    return { value, etag: response.ETag };
  }

  async function write(key, value, contentType, condition) {
    try {
      await client.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: value,
        ContentType: contentType, ...condition }), { abortSignal: AbortSignal.timeout(5000) });
      return true;
    } catch (error) {
      if (isConditionalFailure(error)) return false;
      throw error;
    }
  }

  return {
    async load(scope) {
      const key = stateKey(scope);
      let data;
      try {
        data = await read(key);
      } catch (error) {
        if (![403, 404].includes(error?.$metadata?.httpStatusCode)) throw error;
        // A missing S3 object can return 403 when the role lacks ListBucket.
        const empty = JSON.stringify(initialState(scope));
        await write(key, empty, 'application/json', { IfNoneMatch: '*' });
        data = await read(key);
      }
      if (!data.etag) throw new Error('Missing state ETag');
      return { state: JSON.parse(data.value), etag: data.etag };
    },
    save: (scope, etag, state) => write(stateKey(scope), JSON.stringify(state), 'application/json', { IfMatch: etag }),
    async putArtifact(scope, kind, id, value, { keepFirst = false } = {}) {
      const key = artifactKey(scope, kind, id);
      const contentType = { text: 'text/plain; charset=utf-8', owl: 'application/rdf+xml', mapping: 'text/turtle; charset=utf-8' }[kind]
        ?? 'application/json';
      for (let attempt = 0; attempt < 3; attempt++) {
        if (await write(key, value, contentType, { IfNoneMatch: '*' })) return value;
        // A competing write may have created this immutable object.
        try {
          const existing = (await read(key, Buffer.isBuffer(value))).value;
          if (keepFirst || (Buffer.isBuffer(value) ? value.equals(existing) : existing === value)) return existing;
          throw new Error('Immutable object contents differ');
        } catch (error) {
          if (![403, 404].includes(error?.$metadata?.httpStatusCode)) throw error;
        }
      }
      throw new Error('Immutable object write did not settle');
    },
    async getArtifact(scope, kind, id, { missing = false } = {}) {
      try {
        return (await read(artifactKey(scope, kind, id), kind === 'owl')).value;
      } catch (error) {
        if (missing && [403, 404].includes(error?.$metadata?.httpStatusCode)) return null;
        throw error;
      }
    }
  };
}

const scanFailure = reason => ({ readable: false, reason });
const timeoutError = error => error?.name === 'AbortError' || error?.name === 'TimeoutError';

export function createAwsProbe({ workgroup, glue = new GlueClient({ maxAttempts: 1 }),
  athena = new AthenaClient({ maxAttempts: 1 }), deadlineMs = 14000, pollMs = 250 }) {
  return async function probe({ database, table }, audit = () => {}) {
    const signal = AbortSignal.timeout(deadlineMs);
    const options = { abortSignal: signal };
    let columns;
    try {
      const response = await glue.send(new GetTableCommand({ DatabaseName: database, Name: table }), options);
      const metadata = response.Table;
      // Limit this operation to external tables from the default Glue catalog.
      if (metadata?.TableType !== 'EXTERNAL_TABLE' || metadata.TargetTable || metadata.FederatedTable) {
        return scanFailure('catalog_unavailable');
      }
      const regular = metadata.StorageDescriptor?.Columns ?? [];
      const partition = metadata.PartitionKeys ?? [];
      if (regular.length === 0 || regular.length + partition.length > 256) return scanFailure('catalog_unavailable');
      const format = (column, partitionKey) => ({ name: column.Name, type: column.Type, partitionKey });
      columns = [...regular.map(column => format(column, false)), ...partition.map(column => format(column, true))];
      if (columns.some(({ name, type }) => typeof name !== 'string' || !catalogColumn.test(name)
        || typeof type !== 'string' || type.length === 0 || type.length > 256 || /[\p{Cc}]/u.test(type))
        || new Set(columns.map(({ name }) => name)).size !== columns.length) return scanFailure('catalog_unavailable');
    } catch (error) {
      return scanFailure(timeoutError(error) || signal.aborted ? 'query_timeout' : 'catalog_unavailable');
    }

    let queryId;
    let terminal = false;
    let lastState;
    let statistics;
    try {
      // The outer aggregate returns a single count across the fields of at
      // most one row. It forces authorization on every column, and reads
      // physical data on the nonempty synthetic table.
      const quoted = columns.map(({ name }) => '"' + name + '"');
      const counts = quoted.map(name => 'count(' + name + ')').join(' + ');
      const sql = 'SELECT ' + counts + ' AS probe_count FROM (SELECT ' + quoted.join(', ') + ' FROM "'
        + database + '"."' + table + '" LIMIT 1) AS probe_sample';
      const result = await athena.send(new StartQueryExecutionCommand({
        QueryString: sql, QueryExecutionContext: { Catalog: 'AwsDataCatalog', Database: database },
        WorkGroup: workgroup, ClientRequestToken: randomUUID(),
        ResultReuseConfiguration: { ResultReuseByAgeConfiguration: { Enabled: false } }
      }), options);
      queryId = result.QueryExecutionId;
      if (!queryId) return scanFailure('query_failed');
      while (!signal.aborted) {
        const { QueryExecution } = await athena.send(new GetQueryExecutionCommand({ QueryExecutionId: queryId }), options);
        lastState = QueryExecution?.Status?.State;
        statistics = QueryExecution?.Statistics;
        switch (lastState) {
          case 'SUCCEEDED':
            terminal = true;
            return QueryExecution.Statistics?.ResultReuseInformation?.ReusedPreviousResult
              ? scanFailure('query_failed') : { readable: true, columns };
          case 'FAILED':
          case 'CANCELLED':
            terminal = true;
            return scanFailure('query_failed');
          case 'QUEUED':
          case 'RUNNING':
            await delay(pollMs, undefined, { signal });
            break;
          default:
            return scanFailure('query_failed');
        }
      }
      return scanFailure('query_timeout');
    } catch (error) {
      return scanFailure(timeoutError(error) || signal.aborted ? 'query_timeout' : 'query_failed');
    } finally {
      if (queryId) {
        audit({ queryExecutionId: queryId, state: terminal ? lastState : signal.aborted ? 'TIMED_OUT' : 'STATUS_UNAVAILABLE',
          reusedPreviousResult: statistics?.ResultReuseInformation?.ReusedPreviousResult ?? null,
          dataScannedInBytes: statistics?.DataScannedInBytes ?? null });
      }
      if (queryId && !terminal) {
        // The query uses a scoped workgroup with an independent scan cutoff.
        await athena.send(new StopQueryExecutionCommand({ QueryExecutionId: queryId }), {
          abortSignal: AbortSignal.timeout(750)
        }).catch(() => {});
      }
    }
  };
}
