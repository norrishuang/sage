// Lists Glue databases and tables for administrators with the Workbench task role, checks the Lake Formation
// permissions and data location registrations the role needs to scan a database, grants them when the role is a data
// lake administrator, and otherwise returns the exact commands for a Lake Formation administrator.
import { GetDatabaseCommand, GetDatabasesCommand, GetTablesCommand, GlueClient } from '@aws-sdk/client-glue';
import {
  DescribeResourceCommand, GetDataLakeSettingsCommand, GrantPermissionsCommand, LakeFormationClient, ListPermissionsCommand,
  ListResourcesCommand
} from '@aws-sdk/client-lakeformation';
import { fail, SageError } from '../errors.mjs';
import { tableFormat } from '../scan/catalog.mjs';

const database = /^[a-z_][a-z0-9_]{0,127}$/;
const roleArnPattern = /^arn:aws[a-z-]*:iam::[0-9]{12}:role\/[\w+=,.@/-]{1,512}$/;
const maxDatabases = 200;
const maxTables = 500;
const concurrency = 5;
const notFound = error => error?.name === 'EntityNotFoundException';
const denied = error => error?.name === 'AccessDeniedException';

async function mapLimit(items, limit, action) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await action(items[index], index);
    }
  }));
  return results;
}

// s3://bucket/path/ -> arn:<partition>:s3:::bucket/path
export function locationArn(uri, partition = 'aws') {
  // Only characters that need no shell quoting, because the ARN appears in printed commands.
  const match = /^s3[an]?:\/\/([a-z0-9][a-z0-9.-]{1,61}[a-z0-9])(\/[\w.\-=/+,~%@:]*)?$/.exec(uri ?? '');
  if (!match) return null;
  const path = (match[2] ?? '').replace(/\/+$/, '');
  return `arn:${partition}:s3:::${match[1]}${path}`;
}

const covers = (prefix, arn) => {
  const base = prefix.replace(/\/+$/, '');
  return arn === base || arn.startsWith(base + '/');
};

// Commands a Lake Formation administrator runs so that the Workbench role can read and share a database.
export function grantInstructions(roleArn, name) {
  return [
    `aws lakeformation grant-permissions --principal DataLakePrincipalIdentifier=${roleArn} `
      + `--resource '{"Database":{"Name":"${name}"}}' --permissions DESCRIBE --permissions-with-grant-option DESCRIBE`,
    `aws lakeformation grant-permissions --principal DataLakePrincipalIdentifier=${roleArn} `
      + `--resource '{"Table":{"DatabaseName":"${name}","TableWildcard":{}}}' --permissions DESCRIBE SELECT `
      + '--permissions-with-grant-option DESCRIBE SELECT'
  ];
}

export function registerInstruction(arn) {
  return `aws lakeformation register-resource --resource-arn ${arn} --use-service-linked-role`;
}

// roleArn: the Workbench task role. grantOption: whether the role must be able to pass its permissions on (true when
// access groups are configured, because Lake Formation sync grants the group roles).
export function createGlueBrowser({ glue = new GlueClient({ maxAttempts: 2 }), lakeformation = new LakeFormationClient({ maxAttempts: 2 }),
  roleArn, catalogId, grantOption = false, timeoutMs = 10_000 }) {
  if (!roleArnPattern.test(roleArn ?? '')) throw new Error('SAGE_WORKBENCH_ROLE_ARN must be an IAM role ARN');
  if (catalogId !== undefined && !/^[0-9]{12}$/.test(catalogId)) throw new Error('SAGE_AWS_ACCOUNT_ID must be a 12-digit account ID');
  const partition = roleArn.split(':')[1];
  const catalog = catalogId ? { CatalogId: catalogId } : {};
  const principal = { DataLakePrincipalIdentifier: roleArn };
  const send = (client, command) => client.send(command, { abortSignal: AbortSignal.timeout(timeoutMs) });
  const unavailable = error => {
    if (error instanceof SageError) throw error;
    fail('GLUE_UNAVAILABLE');
  };

  async function settings() {
    try {
      const { DataLakeSettings: lake = {} } = await send(lakeformation, new GetDataLakeSettingsCommand({ ...catalog }));
      const listed = list => (list ?? []).some(item => item.DataLakePrincipalIdentifier === roleArn);
      return { workbenchIsAdmin: listed(lake.DataLakeAdmins), readOnlyAdmin: listed(lake.ReadOnlyAdmins) };
    } catch {
      return { workbenchIsAdmin: false, readOnlyAdmin: false };
    }
  }

  async function listPermissions(resource) {
    const items = [];
    let token;
    let pages = 0;
    do {
      const page = await send(lakeformation, new ListPermissionsCommand({ ...catalog, Principal: principal,
        Resource: resource, MaxResults: 100, ...(token ? { NextToken: token } : {}) }));
      items.push(...(page.PrincipalResourcePermissions ?? [])
        .filter(item => item.Principal?.DataLakePrincipalIdentifier === roleArn));
      token = page.NextToken;
    } while (token && ++pages < 20);
    return items;
  }

  // Whether the listed permissions include every requested permission (ALL includes all of them).
  const holds = (items, wanted, withGrant) => wanted.every(permission => items.some(item =>
    [...item.PermissionsWithGrantOption ?? [], ...withGrant ? [] : item.Permissions ?? []]
      .some(value => value === permission || value === 'ALL')));

  // Permissions of the role on a database and on all of its tables. null where Lake Formation refused the listing.
  async function permissions(name, tables) {
    const read = resource => listPermissions(resource).catch(error => {
      if (denied(error) || notFound(error)) return null;
      throw error;
    });
    const [onDatabase, onTables] = await Promise.all([read({ Database: { ...catalog, Name: name } }),
      read({ Table: { ...catalog, DatabaseName: name, TableWildcard: {} } })]);
    const describe = Boolean(onDatabase) && holds(onDatabase, ['DESCRIBE'], grantOption);
    let select = Boolean(onTables) && holds(onTables, ['DESCRIBE', 'SELECT'], grantOption);
    // Without a wildcard grant every table needs its own grant.
    if (!select && tables?.length) {
      const each = await mapLimit(tables, concurrency, table => read({ Table: { ...catalog, DatabaseName: name, Name: table } }));
      select = each.every(items => items && holds(items, ['DESCRIBE', 'SELECT'], grantOption));
    }
    return { describe, select };
  }

  // Registered data locations. null when they cannot be listed; isRegistered then asks per prefix.
  async function registeredLocations() {
    try {
      const arns = [];
      let token;
      let pages = 0;
      do {
        const page = await send(lakeformation, new ListResourcesCommand({ MaxResults: 100, ...(token ? { NextToken: token } : {}) }));
        arns.push(...(page.ResourceInfoList ?? []).map(item => item.ResourceArn).filter(Boolean));
        token = page.NextToken;
      } while (token && ++pages < 20);
      return arns;
    } catch {
      return null;
    }
  }

  function registrationChecker() {
    let listed;
    const described = new Map();
    // Looks up each prefix of the location, longest first: the location is registered when one of them is.
    async function describePrefixes(arn) {
      const [head, ...parts] = arn.split('/');
      const prefixes = parts.map((_, index) => [head, ...parts.slice(0, parts.length - index)].join('/')).concat(head);
      for (const prefix of prefixes.slice(0, 8)) {
        if (!described.has(prefix)) {
          described.set(prefix, send(lakeformation, new DescribeResourceCommand({ ResourceArn: prefix }))
            .then(() => true, error => notFound(error) ? false : null));
        }
        const result = await described.get(prefix);
        if (result !== false) return result;
      }
      return false;
    }
    return async uri => {
      const arn = locationArn(uri, partition);
      if (!arn) return null;
      listed ??= registeredLocations();
      const arns = await listed;
      if (arns) return arns.some(prefix => covers(prefix, arn));
      return describePrefixes(arn);
    };
  }

  async function getDatabase(name) {
    try {
      return (await send(glue, new GetDatabaseCommand({ ...catalog, Name: name }))).Database ?? null;
    } catch (error) {
      if (notFound(error) || denied(error)) return null;
      return unavailable(error);
    }
  }

  async function getTables(name) {
    const tables = [];
    let token;
    do {
      const page = await send(glue, new GetTablesCommand({ ...catalog, DatabaseName: name, MaxResults: 100,
        ...(token ? { NextToken: token } : {}) }));
      tables.push(...page.TableList ?? []);
      const next = page.NextToken || undefined;
      if (next && next === token) break;
      token = next;
    } while (token && tables.length < maxTables);
    return { tables: tables.slice(0, maxTables), truncated: Boolean(token) || tables.length > maxTables };
  }

  async function listDatabases() {
    const lake = await settings();
    const items = [];
    try {
      let token;
      do {
        const page = await send(glue, new GetDatabasesCommand({ ...catalog, MaxResults: 100, ...(token ? { NextToken: token } : {}) }));
        items.push(...page.DatabaseList ?? []);
        token = page.NextToken;
      } while (token && items.length < maxDatabases);
    } catch (error) {
      unavailable(error);
    }
    const visible = items.filter(item => typeof item.Name === 'string' && database.test(item.Name)).slice(0, maxDatabases);
    const databases = await mapLimit(visible, concurrency, async item => {
      let access = 'describe_only';
      try {
        const { describe, select } = await permissions(item.Name);
        access = describe && select ? 'ready' : describe || !lake.workbenchIsAdmin && !lake.readOnlyAdmin ? 'describe_only' : 'none';
      } catch {
        // Unknown permissions: the database is visible, so the role can at least describe it.
      }
      return { name: item.Name, description: typeof item.Description === 'string' ? item.Description.slice(0, 1000) : '',
        locationUri: item.LocationUri ?? null, access };
    });
    return { databases, lakeFormation: { workbenchIsAdmin: lake.workbenchIsAdmin } };
  }

  async function listTables(name) {
    if (!database.test(name ?? '')) fail('BAD_REQUEST');
    const found = await getDatabase(name);
    if (!found) fail('NOT_FOUND');
    let result;
    try {
      result = await getTables(name);
    } catch (error) {
      if (denied(error)) {
        throw Object.assign(new SageError('SOURCE_ACCESS_REQUIRED'), { details: grantInstructions(roleArn, name) });
      }
      return unavailable(error);
    }
    const registered = registrationChecker();
    const tables = await mapLimit(result.tables, concurrency, async table => {
      const location = table.StorageDescriptor?.Location ?? null;
      const columns = [...table.StorageDescriptor?.Columns ?? [], ...table.PartitionKeys ?? []]
        .map(column => ({ name: String(column.Name ?? ''), type: String(column.Type ?? '') }));
      return { name: String(table.Name ?? ''), type: table.TableType ?? null, format: tableFormat(table), columns, location,
        locationRegistered: location && table.TableType !== 'VIRTUAL_VIEW' ? await registered(location) : null };
    });
    return { database: name, tables, ...(result.truncated ? { truncated: true } : {}) };
  }

  async function grant(name) {
    // With grant option, so Lake Formation sync can pass the permissions on to access group roles.
    const permissionsWithGrant = list => ({ PermissionsWithGrantOption: list });
    await send(lakeformation, new GrantPermissionsCommand({ ...catalog, Principal: principal,
      Resource: { Database: { ...catalog, Name: name } }, Permissions: ['DESCRIBE'], ...permissionsWithGrant(['DESCRIBE']) }));
    await send(lakeformation, new GrantPermissionsCommand({ ...catalog, Principal: principal,
      Resource: { Table: { ...catalog, DatabaseName: name, TableWildcard: {} } }, Permissions: ['DESCRIBE', 'SELECT'],
      ...permissionsWithGrant(['DESCRIBE', 'SELECT']) }));
  }

  // Decides whether a database can back a domain source: ready, needs_grant or location_unregistered, with the
  // commands that fix it. Grants the Workbench role itself when it is a data lake administrator and grant is set.
  async function assess(name, { grant: mayGrant = true } = {}) {
    if (!database.test(name ?? '')) fail('BAD_REQUEST');
    const lake = await settings();
    const found = await getDatabase(name);
    // An administrator sees every database, so a missing database does not exist.
    if (!found && (lake.workbenchIsAdmin || lake.readOnlyAdmin)) fail('NOT_FOUND');
    let tables = [];
    if (found) {
      try {
        tables = (await getTables(name)).tables;
      } catch (error) {
        if (!denied(error)) unavailable(error);
      }
    }
    const tableNames = tables.map(table => table.Name).filter(Boolean);
    const check = async () => {
      try {
        return await permissions(name, tableNames);
      } catch (error) {
        return unavailable(error);
      }
    };
    let current = found ? await check() : { describe: false, select: false };
    let granted = false;
    let grantError;
    if (!(current.describe && current.select) && lake.workbenchIsAdmin && mayGrant) {
      try {
        await grant(name);
        granted = true;
        current = await check();
        if (!tables.length) tables = (await getTables(name).catch(() => ({ tables: [] }))).tables;
      } catch (error) {
        grantError = typeof error?.name === 'string' && /^\w{1,100}$/.test(error.name) ? error.name : 'UnknownError';
      }
    }
    const checkedAt = new Date().toISOString();
    if (!(current.describe && current.select)) {
      return { access: 'needs_grant', instructions: grantInstructions(roleArn, name), granted, checkedAt,
        ...(grantError ? { grantError } : {}) };
    }
    const registered = registrationChecker();
    const locations = [...new Set(tables.filter(table => table.TableType !== 'VIRTUAL_VIEW')
      .map(table => table.StorageDescriptor?.Location).filter(Boolean))];
    const unregistered = [];
    for (const location of locations) {
      if (await registered(location) === false) unregistered.push(location);
    }
    // The columns of each table, for the check of the permission column. The caller does not store them.
    const columns = tables.map(table => ({ name: String(table.Name ?? ''), columns: [...table.StorageDescriptor?.Columns ?? [],
      ...table.PartitionKeys ?? []].map(column => String(column.Name ?? '').toLowerCase()) }));
    if (!unregistered.length) return { access: 'ready', granted, checkedAt, tables: columns };
    // Suggests the database location when it covers the tables, else the first path segment of each table location.
    const databaseArn = locationArn(found?.LocationUri, partition);
    const targets = [...new Set(unregistered.map(location => {
      const arn = locationArn(location, partition);
      if (databaseArn && covers(databaseArn, arn)) return databaseArn;
      const [bucket, first] = arn.slice(`arn:${partition}:s3:::`.length).split('/');
      return `arn:${partition}:s3:::${bucket}${first ? '/' + first : ''}`;
    }))].slice(0, 20);
    return { access: 'location_unregistered', instructions: targets.map(registerInstruction), granted, checkedAt, tables: columns,
      unregisteredLocations: unregistered.length };
  }

  return { settings, listDatabases, listTables, assess };
}
