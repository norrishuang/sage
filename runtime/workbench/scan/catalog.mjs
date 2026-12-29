// Lists Glue tables and maps them to semantic model sources. Catalog metadata is untrusted input.
import { GetDatabaseCommand, GetTablesCommand, GlueClient } from '@aws-sdk/client-glue';
import { fail, SageError } from '../errors.mjs';

export const identifier = /^[a-z_][a-z0-9_]{0,127}$/;
const glob = /^[a-z0-9_*]{1,128}$/i;
const tableTypes = new Set(['EXTERNAL_TABLE', 'GOVERNED', 'VIRTUAL_VIEW']);
const maxColumns = 256;
const maxSources = 256;

// Caps text without leaving half of a surrogate pair at the end.
export const cap = (text, length) => text.length <= length ? text : text.slice(0, length).replace(/[\uD800-\uDBFF]$/, '');

const isTimeout = error => ['AbortError', 'TimeoutError', 'RequestTimeout', 'OperationTimeoutException'].includes(error?.name);
const isThrottled = error => Boolean(error?.$retryable?.throttling) || error?.$metadata?.httpStatusCode === 429
  || /throttl|toomanyrequests|requestlimitexceeded/i.test(error?.name ?? '');
const isUnavailable = error => ['EntityNotFoundException', 'AccessDeniedException'].includes(error?.name);

// Linear matching: a regular expression built from many wildcards could backtrack for a very long time.
export function matches(pattern, name) {
  const [head, ...rest] = pattern.toLowerCase().split('*');
  if (!rest.length) return name === head;
  const tail = rest.pop();
  if (name.length < head.length + tail.length || !name.startsWith(head) || !name.endsWith(tail)) return false;
  const end = name.length - tail.length;
  let position = head.length;
  for (const part of rest) {
    const found = name.indexOf(part, position);
    if (found < 0 || found + part.length > end) return false;
    position = found + part.length;
  }
  return true;
}

function sourceId(database, table, used) {
  const slug = (database + '-' + table).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  const base = /^[a-z]/.test(slug) ? slug : slug ? 't-' + slug : 't';
  const fit = length => base.slice(0, length).replace(/-$/, '');
  let id = fit(64);
  for (let count = 2; used.has(id); count++) id = fit(64 - ('-' + count).length) + '-' + count;
  used.add(id);
  return id;
}

export function tableFormat(table) {
  if (table.TableType === 'VIRTUAL_VIEW') return 'view';
  const parameters = table.Parameters ?? {};
  const storage = table.StorageDescriptor ?? {};
  const declared = [parameters.table_type, parameters['spark.sql.sources.provider']]
    .map(value => String(value ?? '').toLowerCase()).find(value => ['iceberg', 'hudi', 'delta'].includes(value));
  if (declared) return declared;
  const hints = [parameters.classification, storage.Parameters?.classification, storage.InputFormat,
    storage.SerdeInfo?.SerializationLibrary].join(' ').toLowerCase();
  const known = [['hudi', /hudi|hoodie/], ['delta', /delta/], ['parquet', /parquet/], ['orc', /\borc|orcserde/],
    ['avro', /avro/], ['json', /json/], ['csv', /csv|lazysimpleserde/]];
  return known.find(([, pattern]) => pattern.test(hints))?.[0] ?? 'unknown';
}

// The schema allows 256 characters. A wide nested type keeps its outer kind only.
function columnType(value) {
  if (typeof value !== 'string' || !value.trim() || /\p{Cc}/u.test(value)) return null;
  const type = value.trim();
  if (type.length <= 256) return type;
  const outer = /^(array|map|struct|uniontype)</i.exec(type);
  return outer && outer[1].toLowerCase() + '<...>';
}

const described = text => {
  const description = typeof text === 'string' ? cap(text.trim(), 4000) : '';
  return description ? { description } : {};
};

function readTable(table) {
  if (table.TargetTable) return { reason: 'resource_link' };
  if (table.FederatedTable) return { reason: 'federated' };
  if (!tableTypes.has(table.TableType)) return { reason: 'unsupported_type' };
  // Glue keeps dropped Iceberg columns and marks them as not current. Athena cannot query them.
  const regular = (table.StorageDescriptor?.Columns ?? [])
    .filter(column => column.Parameters?.['iceberg.field.current'] !== 'false');
  const raw = [...regular.map(column => [column, false]), ...(table.PartitionKeys ?? []).map(column => [column, true])];
  if (!raw.length || raw.length > maxColumns) return { reason: 'unsupported_shape' };
  if (![table.Name, ...raw.map(([column]) => column.Name)].every(name => typeof name === 'string' && identifier.test(name))
    || new Set(raw.map(([column]) => column.Name)).size !== raw.length) return { reason: 'unsupported_identifier' };
  const columns = raw.map(([column, partitionKey]) => ({
    name: column.Name, type: columnType(column.Type), ...described(column.Comment),
    ...(partitionKey ? { partitionKey } : {}), origin: 'scan'
  }));
  return columns.every(column => column.type) ? { columns } : { reason: 'unsupported_shape' };
}

export function createCatalogScanner({ glue = new GlueClient({ maxAttempts: 2 }), catalogId } = {}) {
  if (catalogId !== undefined && !/^[0-9]{12}$/.test(catalogId)) throw new Error('catalogId must be a 12-digit account ID.');
  const catalog = catalogId ? { CatalogId: catalogId } : {};

  // filters: optional include and exclude patterns per database, applied in addition to include and exclude.
  async function scanDatabases({ databases, include, exclude, filters = {}, maxTables = 200, signal } = {}) {
    const validGlobs = value => value === undefined || (Array.isArray(value) && value.length <= 100
      && value.every(pattern => typeof pattern === 'string' && glob.test(pattern)));
    if (!Array.isArray(databases) || !databases.length
      || !databases.every(name => typeof name === 'string' && identifier.test(name))
      || !validGlobs(include) || !validGlobs(exclude)
      || !filters || typeof filters !== 'object' || Array.isArray(filters)
      || !Object.values(filters).every(filter => validGlobs(filter?.include) && validGlobs(filter?.exclude))
      || !Number.isInteger(maxTables) || maxTables < 1 || maxTables > maxSources) fail('BAD_REQUEST');
    const passes = (name, include, exclude) => (!include?.length || include.some(pattern => matches(pattern, name)))
      && !exclude?.some(pattern => matches(pattern, name));
    const selected = (name, database) => passes(name, include, exclude)
      && (!Object.hasOwn(filters, database) || passes(name, filters[database].include, filters[database].exclude));
    const send = command => {
      const timeout = AbortSignal.timeout(10_000);
      return glue.send(command, { abortSignal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    };

    const sources = [];
    const details = {};
    const skipped = [];
    const used = new Set();
    const names = [...new Set(databases)];
    const result = truncated => ({ sources, details, skipped, truncated });

    async function scan(database, last) {
      await send(new GetDatabaseCommand({ ...catalog, Name: database }));
      let token;
      do {
        const page = await send(new GetTablesCommand({
          ...catalog, DatabaseName: database, MaxResults: 100, ...(token ? { NextToken: token } : {})
        }));
        const next = page.NextToken || undefined;
        if (next && next === token) fail('CATALOG_UNAVAILABLE');
        token = next;
        const tables = page.TableList ?? [];
        for (const [index, table] of tables.entries()) {
          const name = String(table.Name ?? '');
          if (!selected(name, database)) continue;
          const { reason, columns } = readTable(table);
          if (reason) {
            skipped.push({ database, table: cap(name, 255), reason });
            continue;
          }
          const id = sourceId(database, name, used);
          sources.push({ id, kind: 'glue-table', ...(catalogId ? { catalogId } : {}), database, table: name,
            ...described(table.Description), columns, origin: 'scan' });
          const location = table.StorageDescriptor?.Location;
          details[id] = { tableType: table.TableType, format: tableFormat(table),
            ...(location ? { location: cap(String(location), 1024) } : {}) };
          // Truncated means that tables remain unexamined, not that all of them qualify.
          if (sources.length === maxTables) return { full: true, more: index < tables.length - 1 || Boolean(token) || !last };
        }
      } while (token);
      return { full: false };
    }

    for (const [index, database] of names.entries()) {
      try {
        signal?.throwIfAborted();
        const { full, more } = await scan(database, index === names.length - 1);
        if (full) return result(more);
      } catch (error) {
        if (error instanceof SageError) throw error;
        if (isUnavailable(error)) skipped.push({ database, reason: 'database_unavailable' });
        // An explicit caller cancellation is not a catalog timeout.
        else if (signal?.aborted && signal.reason?.name !== 'TimeoutError') fail('CATALOG_UNAVAILABLE');
        else fail(isTimeout(error) || isThrottled(error) ? 'CATALOG_TIMEOUT' : 'CATALOG_UNAVAILABLE');
      }
    }
    return result(false);
  }

  return { scanDatabases };
}
