// Turns an approved semantic model into Lake Formation permissions: one data cells filter per access group and
// table, and SELECT for the group's IAM role. planAccess is pure; applyAccess reconciles the account with the plan.
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  BatchGrantPermissionsCommand, BatchRevokePermissionsCommand, CreateDataCellsFilterCommand, DeleteDataCellsFilterCommand,
  LakeFormationClient, ListDataCellsFilterCommand, ListPermissionsCommand, UpdateDataCellsFilterCommand
} from '@aws-sdk/client-lakeformation';
import { fail } from '../errors.mjs';
import { permits } from './identity.mjs';

const ownedPrefix = 'sage_';
const groupId = /^[a-z][a-z0-9-]{0,31}$/;
const roleArn = /^arn:aws[a-z-]*:iam::[0-9]{12}:role\/[\w+=,.@/-]+$/;
const scopeValue = /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,63}$/;
const identifier = /^[a-z_][a-z0-9_]*$/;
const batchSize = 20;
const attempts = 4;
const listConcurrency = 5;
const retryable = new Set(['ConcurrentModificationException', 'ThrottlingException', 'ThrottledException', 'Throttling',
  'TooManyRequestsException', 'RequestLimitExceeded']);

const sorted = values => [...new Set(values)].sort();
const groupPrefix = id => ownedPrefix + id.replaceAll('-', '_') + '_';

function filterName(id, table) {
  const name = groupPrefix(id) + table;
  if (name.length <= 255) return name;
  return name.slice(0, 242) + '_' + createHash('sha256').update(name).digest('hex').slice(0, 12);
}

// Two groups on one role would each receive the union of both groups' rows, so a role belongs to one group.
function checkGroups(groups) {
  if (!Array.isArray(groups) || !groups.every(group => groupId.test(group?.id) && roleArn.test(group.roleArn))
    || new Set(groups.map(group => group.id)).size !== groups.length
    || new Set(groups.map(group => group.roleArn)).size !== groups.length) fail('ACCESS_GROUPS_INVALID');
}

// Returns { databases, tables, filters, grants }. A null rowFilter means all rows.
export function planAccess({ model, groups, catalogId }) {
  checkGroups(groups);
  const members = groups.flatMap(group => {
    const grants = group.grants.filter(({ role, domainId }) => domainId === model.domain.id
      && ['ask', 'metrics.read'].some(permission => permits({ role }, permission)));
    const values = sorted(grants.flatMap(grant => grant.plants));
    if (!values.every(value => typeof value === 'string' && scopeValue.test(value))) fail('ACCESS_SCOPE_INVALID');
    return grants.length ? [{ groupId: group.id, roleArn: group.roleArn, values }] : [];
  }).sort((a, b) => a.groupId < b.groupId ? -1 : 1);
  const sources = model.sources.map(source => ({ ...source, catalogId: source.catalogId ?? catalogId }))
    .sort((a, b) => [a.catalogId, a.database, a.table].join('.') < [b.catalogId, b.database, b.table].join('.') ? -1 : 1);
  const tables = sources.map(({ catalogId, database, table }) => ({ catalogId, database, table }));
  const databases = [...new Map(tables.map(({ catalogId, database }) =>
    [catalogId + '.' + database, { catalogId, database }])).values()];

  const filters = [];
  const grants = [];
  for (const { values, ...member } of members) {
    for (const { catalogId, database } of databases) {
      grants.push({ ...member, resource: { Database: { CatalogId: catalogId, Name: database } }, permissions: ['DESCRIBE'] });
    }
    for (const { catalogId, database, table, rowScopes, columns } of sources) {
      const scopeColumns = sorted(Object.values(rowScopes ?? {}));
      if (!scopeColumns.every(column => identifier.test(column))) fail('ACCESS_SCOPE_INVALID');
      if (scopeColumns.length && !values.length) continue;
      const excludedColumns = sorted(columns.filter(column => column.sensitivity === 'restricted').map(column => column.name));
      const filtered = scopeColumns.length > 0 || excludedColumns.length > 0;
      grants.push({ ...member, resource: { Table: { CatalogId: catalogId, DatabaseName: database, Name: table } },
        permissions: filtered ? ['DESCRIBE'] : ['DESCRIBE', 'SELECT'] });
      if (!filtered) continue;
      const name = filterName(member.groupId, table);
      const list = values.map(value => `'${value.replaceAll("'", "''")}'`).join(', ');
      filters.push({ name, catalogId, database, table,
        rowFilter: scopeColumns.length ? scopeColumns.map(column => `${column} IN (${list})`).join(' AND ') : null,
        excludedColumns });
      grants.push({ ...member, permissions: ['SELECT'], resource: cellsResource({ catalogId, database, table, name }) });
    }
  }
  return { databases, tables, filters, grants };
}

const uniqueBy = (items, key) => [...new Map(items.map(item => [key(item), item])).values()];

// The plan for one model of a Context, given everything else that must hold on its tables. previous is the revision it
// replaces, so tables that left the model lose their grants and filters. others are the approved models of the other
// Contexts: a group has one filter per table, so a table two Contexts share needs the permissions of both.
export function planContexts({ model, previous, others = [], groups, catalogId }) {
  const plans = [model, ...(previous ? [previous] : [])].map(item => planAccess({ model: item, groups, catalogId }));
  const [{ filters, grants }] = plans;
  const databaseKey = item => item.catalogId + '.' + item.database;
  const tableKey = item => databaseKey(item) + '.' + item.table;
  const databases = uniqueBy(plans.flatMap(plan => plan.databases), databaseKey);
  const tables = uniqueBy(plans.flatMap(plan => plan.tables), tableKey);
  const managed = new Set([...databases.map(databaseKey), ...tables.map(tableKey)]);
  const merged = new Map(filters.map(filter => [filterKey(filter), filter]));
  const shared = [];
  for (const other of others) {
    if (!other.sources.some(source => managed.has(databaseKey({ ...source, catalogId: source.catalogId ?? catalogId })))) continue;
    const plan = planAccess({ model: other, groups, catalogId });
    shared.push(...plan.grants.filter(({ resource }) => {
      const { catalog, database, table } = describeResource(resource, catalogId);
      return managed.has(table ? tableKey({ catalogId: catalog, database, table }) : databaseKey({ catalogId: catalog, database }));
    }));
    for (const filter of plan.filters.filter(item => managed.has(tableKey(item)))) {
      const known = merged.get(filterKey(filter));
      merged.set(filterKey(filter), known ? combineFilters(known, filter) : filter);
    }
  }
  return { databases, tables, filters: [...merged.values()], grants: [...grants, ...shared] };
}

// The rows of both filters. A column that either model restricts stays hidden.
function combineFilters(a, b) {
  const rows = [a.rowFilter, b.rowFilter];
  return { ...a, excludedColumns: sorted([...a.excludedColumns, ...b.excludedColumns]),
    rowFilter: rows.includes(null) ? null : sorted(rows).length === 1 ? rows[0] : sorted(rows).map(row => `(${row})`).join(' OR ') };
}

// Reduces a resource to one comparable form, or undefined when this module does not manage it. Lake Formation lists
// SELECT on a whole table as TableWithColumns with an empty column wildcard.
function describeResource(resource, catalogId) {
  const { Database: db, DataCellsFilter: cells } = resource ?? {};
  if (db) {
    const catalog = db.CatalogId ?? catalogId;
    return { catalog, database: db.Name, label: db.Name, resource: { Database: { CatalogId: catalog, Name: db.Name } } };
  }
  if (cells) {
    if (!cells.Name?.startsWith(ownedPrefix)) return;
    const { TableCatalogId: catalog = catalogId, DatabaseName, TableName, Name } = cells;
    return { catalog, database: DatabaseName, table: TableName, filter: Name, label: `${DatabaseName}.${TableName}/${Name}`,
      resource: { DataCellsFilter: { TableCatalogId: catalog, DatabaseName, TableName, Name } } };
  }
  const table = resource?.Table ?? resource?.TableWithColumns;
  if (!table) return;
  const { CatalogId: catalog = catalogId, DatabaseName, Name, ColumnNames, ColumnWildcard, TableWildcard } = table;
  const base = { CatalogId: catalog, DatabaseName };
  const excluded = ColumnWildcard?.ExcludedColumnNames ?? [];
  if (ColumnNames?.length || excluded.length) {
    return { catalog, database: DatabaseName, table: Name, label: `${DatabaseName}.${Name} (columns)`,
      resource: { TableWithColumns: { ...base, Name, ...(ColumnNames?.length ? { ColumnNames: sorted(ColumnNames) }
        : { ColumnWildcard: { ExcludedColumnNames: sorted(excluded) } }) } } };
  }
  const all = TableWildcard || Name === 'ALL_TABLES';
  return { catalog, database: DatabaseName, table: all ? '*' : Name, label: `${DatabaseName}.${all ? '*' : Name}`,
    resource: { Table: { ...base, ...(all ? { TableWildcard: {} } : { Name }) } } };
}

const filterKey = ({ catalogId, database, table, name }) => [catalogId, database, table, name].join('/');
const cellsResource = ({ catalogId, database, table, name }) => ({ DataCellsFilter: {
  TableCatalogId: catalogId, DatabaseName: database, TableName: table, Name: name } });
const filterLabel = ({ database, table, name }) => `${database}.${table}/${name}`;
const cellsKey = item => filterKey({ catalogId: item.catalog, database: item.database, table: item.table, name: item.filter });

function sameFilter(filter, current) {
  const expression = current.RowFilter?.FilterExpression;
  const rows = !expression || /^true$/i.test(expression) ? null : expression;
  return rows === filter.rowFilter && !current.ColumnNames?.length
    && JSON.stringify(sorted(current.ColumnWildcard?.ExcludedColumnNames ?? [])) === JSON.stringify(filter.excludedColumns);
}

const tableData = ({ catalogId, database, table, name, rowFilter, excludedColumns }) => ({
  TableCatalogId: catalogId, DatabaseName: database, TableName: table, Name: name,
  RowFilter: rowFilter === null ? { AllRowsWildcard: {} } : { FilterExpression: rowFilter },
  ColumnWildcard: { ExcludedColumnNames: excludedColumns }
});

// AWS messages can carry ARNs, so only the error name leaves this module.
const errorName = value => typeof value === 'string' && /^\w{1,100}$/.test(value) ? value : 'UnknownError';

// Reads and changes only plan.databases and plan.tables. To clean up a table that left the model, add it to plan.tables
// (and its database to plan.databases): Lake Formation cannot list every permission of a role.
export async function applyAccess({ lakeformation = new LakeFormationClient({ maxAttempts: 3 }), plan, groups, catalogId,
  dryRun = false, signal, retryDelayMs = 200 }) {
  checkGroups(groups);
  const report = { created: [], updated: [], deleted: [], granted: [], revoked: [], unchanged: [], errors: [] };
  const failed = (operation, entry, error) => report.errors.push({ operation, entry, error });
  const backoff = attempt => delay(retryDelayMs * 2 ** attempt * (0.5 + Math.random() / 2), undefined, { signal });

  async function send(command) {
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted();
      const timeout = AbortSignal.timeout(15_000);
      try {
        return await lakeformation.send(command, { abortSignal: signal ? AbortSignal.any([signal, timeout]) : timeout });
      } catch (error) {
        signal?.throwIfAborted();
        if (!retryable.has(error?.name) || attempt + 1 >= attempts) throw error;
      }
      await backoff(attempt);
    }
  }
  // Runs one step; returns undefined and records the error name when it fails.
  async function step(operation, entry, action) {
    try {
      return await action() ?? true;
    } catch (error) {
      signal?.throwIfAborted();
      failed(operation, entry, errorName(error?.name));
    }
  }
  async function listAll(Command, input, field) {
    const items = [];
    let token;
    do {
      const page = await send(new Command({ ...input, MaxResults: 100, ...(token ? { NextToken: token } : {}) }));
      items.push(...page[field] ?? []);
      token = page.NextToken;
    } while (token);
    return items;
  }

  const inModel = new Set(plan.databases.map(({ catalogId, database }) => catalogId + '.' + database));
  const tables = [...new Map(plan.tables.map(table =>
    [[table.catalogId, table.database, table.table].join('.'), table])).values()];
  const planned = new Set(plan.filters.map(filterKey));

  // Existing filters per table; undefined where they could not be listed.
  const current = new Map();
  for (const table of tables) {
    const items = await step('list', `${table.database}.${table.table} filters`, () => listAll(ListDataCellsFilterCommand,
      { Table: { CatalogId: table.catalogId, DatabaseName: table.database, Name: table.table } }, 'DataCellsFilters'));
    current.set(table, items && new Map(items.map(item => [item.Name, item])));
  }

  // ListPermissions needs a resource when it names a principal, and a table does not report grants on its filters.
  // Listing a table also returns its column grants.
  const resources = [
    ...plan.databases.flatMap(({ catalogId, database }) => [{ Database: { CatalogId: catalogId, Name: database } },
      { Table: { CatalogId: catalogId, DatabaseName: database, TableWildcard: {} } }]),
    ...tables.map(({ catalogId, database, table }) =>
      ({ Table: { CatalogId: catalogId, DatabaseName: database, Name: table } })),
    ...tables.flatMap(table => [...current.get(table)?.keys() ?? []].filter(name => name.startsWith(ownedPrefix))
      .map(name => cellsResource({ ...table, name })))
  ].map(resource => describeResource(resource, catalogId));

  // Difference between granted and planned permissions, one entry per role and resource.
  const toGrant = [];
  const toRevoke = [];
  const unlisted = new Set();
  for (const group of groups) {
    const skipped = new Set();
    const items = [];
    for (let start = 0; start < resources.length; start += listConcurrency) {
      const pages = await Promise.all(resources.slice(start, start + listConcurrency).map(async described => {
        const page = await step('list', `${group.id} permissions ${described.label}`, () => listAll(ListPermissionsCommand,
          { CatalogId: catalogId, Principal: { DataLakePrincipalIdentifier: group.roleArn }, Resource: described.resource },
          'PrincipalResourcePermissions'));
        if (page) return page;
        // Unknown grants: change nothing on this resource for this role, and keep the filter.
        skipped.add(JSON.stringify(described.resource));
        if (described.filter) unlisted.add(cellsKey(described));
        return [];
      }));
      items.push(...pages.flat());
    }
    const entries = new Map();
    const entry = described => {
      const key = JSON.stringify(described.resource);
      if (!entries.has(key)) entries.set(key, { group, ...described, has: new Set(), grantable: new Set(), wants: new Set() });
      return entries.get(key);
    };
    for (const item of items) {
      if (item.Principal?.DataLakePrincipalIdentifier !== group.roleArn) continue;
      const described = describeResource(item.Resource, catalogId);
      if (!described || !inModel.has(described.catalog + '.' + described.database)) continue;
      const { has, grantable } = entry(described);
      for (const permission of item.Permissions ?? []) has.add(permission);
      for (const permission of item.PermissionsWithGrantOption ?? []) has.add(permission) && grantable.add(permission);
    }
    for (const grant of plan.grants) {
      if (grant.roleArn !== group.roleArn) continue;
      const { wants } = entry(describeResource(grant.resource, catalogId));
      for (const permission of grant.permissions) wants.add(permission);
    }
    for (const [key, { has, grantable, wants, ...item }] of entries) {
      if (skipped.has(key)) continue;
      const missing = sorted(wants).filter(permission => !has.has(permission));
      const extra = sorted(has).filter(permission => !wants.has(permission));
      const kept = sorted(wants).filter(permission => has.has(permission));
      const line = permissions => `${group.id} ${permissions.join('+')} ${item.label}`;
      if (missing.length) toGrant.push({ ...item, permissions: missing, line: line(missing) });
      if (extra.length) toRevoke.push({ ...item, permissions: extra, line: line(extra),
        grantable: extra.filter(permission => grantable.has(permission)) });
      if (kept.length) report.unchanged.push(line(kept));
    }
  }

  // Filters: create and update now, delete last.
  const stale = [];
  const blocked = new Set();
  const prefixes = groups.map(group => groupPrefix(group.id));
  for (const table of tables) {
    const wanted = plan.filters.filter(filter => filter.catalogId === table.catalogId
      && filter.database === table.database && filter.table === table.table);
    const existingFilters = current.get(table);
    if (!existingFilters) {
      for (const filter of wanted) blocked.add(filterKey(filter));
      continue;
    }
    for (const name of existingFilters.keys()) {
      const filter = { ...table, name };
      if (prefixes.some(prefix => name.startsWith(prefix)) && !planned.has(filterKey(filter))) stale.push(filter);
    }
    for (const filter of wanted) {
      const existing = existingFilters.get(filter.name);
      const label = filterLabel(filter);
      if (existing && sameFilter(filter, existing)) {
        report.unchanged.push(label);
        continue;
      }
      const [operation, list, Command] = existing ? ['update', report.updated, UpdateDataCellsFilterCommand]
        : ['create', report.created, CreateDataCellsFilterCommand];
      if (dryRun || await step(operation, label, () => send(new Command({ TableData: tableData(filter) })))) list.push(label);
      else blocked.add(filterKey(filter));
    }
  }

  // Returns the items that failed. Retries only the entries that hit a transient error.
  async function batch(Command, operation, items, done) {
    const failures = [];
    for (let start = 0; start < items.length; start += batchSize) {
      let pending = items.slice(start, start + batchSize).map((item, index) => ({ item, id: String(start + index) }));
      for (let attempt = 0; pending.length; attempt++) {
        let errors = new Map();
        if (!dryRun) {
          try {
            const { Failures = [] } = await send(new Command({ CatalogId: catalogId, Entries: pending.map(({ item, id }) => ({
              Id: id, Principal: { DataLakePrincipalIdentifier: item.group.roleArn }, Resource: item.resource,
              Permissions: item.permissions, ...(item.grantable?.length ? { PermissionsWithGrantOption: item.grantable } : {})
            })) }));
            errors = new Map(Failures.map(({ RequestEntry, Error: error }) => [RequestEntry?.Id, errorName(error?.ErrorCode)]));
            // A failure that names no entry could be any of them.
            const unknown = [...errors].find(([id]) => !pending.some(entry => entry.id === id));
            if (unknown) for (const { id } of pending) if (!errors.has(id)) errors.set(id, unknown[1]);
          } catch (error) {
            signal?.throwIfAborted();
            errors = new Map(pending.map(({ id }) => [id, errorName(error?.name)]));
            attempt = attempts; // send already retried the whole call
          }
        }
        const retry = [];
        for (const entry of pending) {
          const error = errors.get(entry.id);
          if (!error) done.push(entry.item.line);
          else if (retryable.has(error) && attempt + 1 < attempts) retry.push(entry);
          else {
            failed(operation, entry.item.line, error);
            failures.push(entry.item);
          }
        }
        pending = retry;
        if (pending.length) await backoff(attempt);
      }
    }
    return failures;
  }

  // Do not grant a filter whose definition is missing or outdated.
  await batch(BatchGrantPermissionsCommand, 'grant', toGrant.filter(item => !item.filter || !blocked.has(cellsKey(item))),
    report.granted);
  const stillGranted = new Set((await batch(BatchRevokePermissionsCommand, 'revoke', toRevoke, report.revoked))
    .filter(item => item.filter).map(cellsKey));
  for (const filter of stale) {
    if (stillGranted.has(filterKey(filter)) || unlisted.has(filterKey(filter))) continue;
    const label = filterLabel(filter);
    if (dryRun || await step('delete', label, () => send(new DeleteDataCellsFilterCommand({
      TableCatalogId: filter.catalogId, DatabaseName: filter.database, TableName: filter.table, Name: filter.name
    })))) report.deleted.push(label);
  }

  const { errors, ...outcomes } = report;
  if (errors.length && errors.every(({ error }) => error === 'AccessDeniedException')
    && Object.values(outcomes).every(list => !list.length)) fail('ACCESS_SYNC_DENIED');
  return report;
}
