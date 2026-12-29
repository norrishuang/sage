// Managed Contexts (business domains), row-level dimension values and grants, kept as one JSON object in the Workbench state bucket.
// Every write is conditional on the object's ETag, checks the caller's expected version and appends to history.
// A repeated operationId with the same request returns the first result.
import { createHash } from 'node:crypto';
import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { fail, SageError } from '../errors.mjs';
import { rolePermissions } from '../authz/identity.mjs';

export const patterns = Object.freeze({
  domainId: /^[a-z][a-z0-9-]{0,63}$/,
  scopeValue: /^[A-Z][A-Z0-9-]{0,31}$/,
  scopeId: /^[a-z][A-Za-z0-9]{0,63}$/,
  database: /^[a-z_][a-z0-9_]{0,127}$/,
  glob: /^[a-z0-9_*]{1,128}$/,
  operationId: /^[a-zA-Z0-9._-]{1,128}$/
});
export const limits = Object.freeze({ domains: 200, plants: 500, plantsPerDomain: 64, sources: 20, grants: 200,
  history: 500, operations: 100, aliases: 64 });
export const sourceAccess = Object.freeze(['ready', 'needs_grant', 'location_unregistered']);

const isConditionalFailure = error => [409, 412].includes(error?.$metadata?.httpStatusCode);
const isMissing = error => [403, 404].includes(error?.$metadata?.httpStatusCode) || error?.name === 'NoSuchKey';
const sortKeys = value => Array.isArray(value) ? value.map(sortKeys)
  : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, sortKeys(value[key])]))
    : value;
export const fingerprintOf = value => createHash('sha256').update(JSON.stringify(sortKeys(value) ?? null)).digest('hex');

// One JSON object in S3 with conditional writes. load returns { value: null, etag: null } when it does not exist yet.
export function createS3Document({ bucket, key, client = new S3Client({ maxAttempts: 2 }), timeoutMs = 5000 }) {
  return {
    async load() {
      try {
        const response = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }),
          { abortSignal: AbortSignal.timeout(timeoutMs) });
        const text = await response.Body.transformToString();
        if (!response.ETag) throw new Error('Missing object ETag');
        return { value: JSON.parse(text), etag: response.ETag };
      } catch (error) {
        // A missing object can return 403 when the role lacks ListBucket.
        if (isMissing(error)) return { value: null, etag: null };
        throw error;
      }
    },
    async save(value, etag) {
      try {
        await client.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: JSON.stringify(value),
          ContentType: 'application/json', ...(etag ? { IfMatch: etag } : { IfNoneMatch: '*' }) }),
        { abortSignal: AbortSignal.timeout(timeoutMs) });
        return true;
      } catch (error) {
        if (isConditionalFailure(error)) return false;
        throw error;
      }
    }
  };
}

export const initialCatalog = () => ({ version: 0, plants: [], domains: [], history: [], operations: {} });

const label = (value, max = 100) => typeof value === 'string' && value.trim().length > 0 && value.length <= max
  && !/\p{Cc}/u.test(value);
const exactKeys = (value, required, optional = []) => value && typeof value === 'object' && !Array.isArray(value)
  && required.every(key => Object.hasOwn(value, key))
  && Object.keys(value).every(key => required.includes(key) || optional.includes(key));
const unique = values => new Set(values).size === values.length;
// Invalid admin input: 422 ADMIN_INPUT_INVALID with one message per field, so the UI can show field errors.
export function invalid(details) {
  throw Object.assign(new SageError('ADMIN_INPUT_INVALID'), { details: details.slice(0, 50) });
}
const bad = detail => invalid([detail]);
// Collects field errors and throws them together.
function checker() {
  const errors = [];
  return { check: (ok, detail) => { if (!ok) errors.push(detail); return ok; }, done: () => { if (errors.length) invalid(errors); } };
}
const keysOnly = (value, required, optional, field, { check }) => {
  if (!check(value && typeof value === 'object' && !Array.isArray(value), field + ' must be an object')) return false;
  const missing = required.filter(key => !Object.hasOwn(value, key));
  const extra = Object.keys(value).filter(key => !required.includes(key) && !optional.includes(key));
  check(!missing.length, field + ' is missing ' + missing.join(', '));
  check(!extra.length, field + ' has unknown fields ' + extra.join(', '));
  return !missing.length && !extra.length;
};

function readAliases(value, field, rules) {
  if (value === undefined) return [];
  rules.check(Array.isArray(value) && value.length <= limits.aliases && value.every(item => label(item)) && unique(value),
    `${field} must be up to ${limits.aliases} distinct names of 1-100 characters`);
  return Array.isArray(value) ? value.map(item => String(item).trim()) : [];
}

function readPlantEntries(entries) {
  if (entries === undefined) return [];
  const rules = checker();
  if (!rules.check(Array.isArray(entries) && entries.length <= limits.plantsPerDomain,
    `plants must be an array of up to ${limits.plantsPerDomain} dimension values`)) rules.done();
  const plants = entries.map((entry, index) => {
    const field = `plants[${index}]`;
    if (!keysOnly(entry, ['id', 'name'], ['aliases'], field, rules)) return null;
    rules.check(patterns.scopeValue.test(entry.id ?? ''), field + '.id must match ^[A-Z][A-Z0-9-]{0,31}$');
    rules.check(label(entry.name), field + '.name must be 1-100 characters');
    return { id: entry.id, name: String(entry.name).trim(), aliases: readAliases(entry.aliases, field + '.aliases', rules) };
  });
  rules.check(unique(entries.map(entry => entry?.id)), 'plants repeats a dimension value');
  rules.done();
  return plants;
}

// The editable fields of a domain. id is only part of a create request.
function readDomainInput(input, create) {
  const rules = checker();
  const { check } = rules;
  const fields = ['name', 'scope'];
  if (!keysOnly(input, create ? ['id', ...fields] : fields, ['aliases', 'description', 'plants'], 'context', rules)) rules.done();
  if (create) check(patterns.domainId.test(input.id ?? ''), 'context.id must match ^[a-z][a-z0-9-]{0,63}$');
  check(label(input.name), 'context.name must be 1-100 characters');
  check(input.description === undefined || (typeof input.description === 'string' && input.description.length <= 4000),
    'context.description must be text of up to 4000 characters');
  // scope: null is a Context without a row-level dimension. Its grants cover the whole Context.
  if (input.scope === null) {
    check(input.plants === undefined || (Array.isArray(input.plants) && !input.plants.length),
      'context.plants must be empty when context.scope is null');
  } else if (keysOnly(input.scope, ['id', 'label'], [], 'context.scope', rules)) {
    check(patterns.scopeId.test(input.scope.id ?? ''), 'context.scope.id must match ^[a-z][A-Za-z0-9]{0,63}$');
    check(label(input.scope.label), 'context.scope.label must be 1-100 characters');
  }
  if (input.scope !== null && check(Array.isArray(input.plants) && input.plants.length > 0 && input.plants.length <= limits.plantsPerDomain,
    `context.plants must list 1-${limits.plantsPerDomain} dimension values`)) {
    check(input.plants.every(plant => typeof plant === 'string' && patterns.scopeValue.test(plant)),
      'context.plants must contain dimension value ids such as NORTH');
    check(unique(input.plants), 'context.plants repeats a dimension value');
  }
  const aliases = readAliases(input.aliases, 'context.aliases', rules);
  rules.done();
  return { ...(create ? { id: input.id } : {}), name: input.name.trim(), aliases,
    description: input.description ?? '', scope: input.scope && { id: input.scope.id, label: input.scope.label.trim() },
    plants: input.scope ? input.plants : [] };
}

// Grants carry a principal, one role of the role table and dimension values of the domain; nothing else. A grant on a
// domain without a dimension has no values.
export function readGrants(grants, domain, accessGroupIds) {
  const rules = checker();
  const { check } = rules;
  if (!check(Array.isArray(grants) && grants.length <= limits.grants, `grants must be an array of up to ${limits.grants} grants`)) {
    rules.done();
  }
  const result = grants.map((grant, index) => {
    const field = `grants[${index}]`;
    if (!keysOnly(grant, domain.scope ? ['principal', 'role', 'plants'] : ['principal', 'role'], domain.scope ? [] : ['plants'],
      field, rules)) return null;
    check(Object.hasOwn(rolePermissions, grant.role), `${field}.role must be one of ${Object.keys(rolePermissions).join(', ')}`);
    if (!domain.scope) {
      check(grant.plants === undefined || (Array.isArray(grant.plants) && !grant.plants.length),
        `${field}.plants must be empty because the Context has no row-level dimension`);
    } else check(Array.isArray(grant.plants) && grant.plants.length > 0 && unique(grant.plants)
      && grant.plants.every(plant => typeof plant === 'string' && domain.plants.includes(plant)),
    `${field}.plants must be distinct dimension values of the Context (${domain.plants.join(', ')})`);
    if (keysOnly(grant.principal, ['type', 'id'], [], field + '.principal', rules)) {
      const { type, id } = grant.principal;
      if (type === 'group') check(typeof id === 'string' && accessGroupIds.includes(id), `${field}.principal.id is not a configured access group`);
      else if (check(type === 'subject', `${field}.principal.type must be group or subject`)) {
        check(typeof id === 'string' && id.length > 0 && id.length <= 256 && !/\p{Cc}/u.test(id),
          `${field}.principal.id must be an OIDC subject of 1-256 characters`);
      }
    }
    return grant.principal && { principal: { type: grant.principal.type, id: grant.principal.id }, role: grant.role,
      plants: Array.isArray(grant.plants) ? [...grant.plants] : [] };
  });
  check(unique(result.filter(Boolean).map(({ principal, role }) => principal.type + '\u0000' + principal.id + '\u0000' + role)),
    'grants repeats a principal and role');
  rules.done();
  return result;
}

export function readSourceInput(input) {
  const rules = checker();
  const { check } = rules;
  if (!keysOnly(input, ['database'], ['include', 'exclude', 'scopeColumn'], 'source', rules)) rules.done();
  check(patterns.database.test(input.database ?? ''), 'source.database must be a Glue database name (^[a-z_][a-z0-9_]{0,127}$)');
  for (const key of ['include', 'exclude']) {
    const list = input[key];
    check(list === undefined || (Array.isArray(list) && list.length <= 50
      && list.every(item => typeof item === 'string' && patterns.glob.test(item))),
    `source.${key} must be up to 50 table patterns of a-z, 0-9, _ and *`);
  }
  check(input.scopeColumn === undefined || (typeof input.scopeColumn === 'string' && patterns.database.test(input.scopeColumn)),
    'source.scopeColumn must be a column name (^[a-z_][a-z0-9_]{0,127}$)');
  rules.done();
  return { database: input.database, include: input.include ?? [], exclude: input.exclude ?? [],
    ...(input.scopeColumn ? { scopeColumn: input.scopeColumn } : {}) };
}

// staticCatalog: the deployment catalog (read-only). accessGroupIds: the configured access group ids.
export function createCatalogStore({ document, staticCatalog, accessGroupIds = [], now = () => new Date() }) {
  const staticDomains = new Set(staticCatalog.domains.map(({ id }) => id));
  const staticPlants = new Set(staticCatalog.plants.map(({ id }) => id));

  async function load() {
    const { value, etag } = await document.load();
    return { state: value ?? initialCatalog(), etag };
  }

  function trim(state) {
    state.history = state.history.slice(-limits.history);
    const keys = Object.keys(state.operations);
    for (const key of keys.slice(0, Math.max(0, keys.length - limits.operations))) delete state.operations[key];
  }

  // change(state, at) mutates the state and returns the result. versioned writes require expectedVersion.
  // Records about the catalog (bump: false) keep its version, so they never conflict with an open form.
  async function write({ operationId, expectedVersion, request, change, versioned = true, bump = true }) {
    if (operationId !== undefined && !patterns.operationId.test(operationId ?? '')) fail('BAD_REQUEST');
    if (versioned && (operationId === undefined || !Number.isInteger(expectedVersion) || expectedVersion < 0)) fail('BAD_REQUEST');
    const fingerprint = fingerprintOf({ ...request, expectedVersion });
    for (let attempt = 0; attempt < 5; attempt++) {
      const { state, etag } = await load();
      const previous = operationId && state.operations[operationId];
      if (previous) {
        if (previous.fingerprint !== fingerprint) fail('OPERATION_CONFLICT');
        return { ...structuredClone(previous.result), replayed: true };
      }
      if (versioned && expectedVersion !== state.version) fail('REVISION_CONFLICT');
      const at = now().toISOString();
      const result = change(state, at);
      if (bump) state.version += 1;
      result.version = state.version;
      if (operationId) state.operations[operationId] = { fingerprint, result };
      trim(state);
      if (await document.save(state, etag)) return structuredClone(result);
    }
    fail('REVISION_CONFLICT');
  }

  function managedDomain(state, domainId, { allowArchived = false } = {}) {
    if (staticDomains.has(domainId)) fail('CONTEXT_STATIC');
    const domain = state.domains.find(item => item.id === domainId);
    if (!domain) fail('NOT_FOUND');
    if (domain.archived && !allowArchived) fail('CONTEXT_ARCHIVED');
    return domain;
  }

  // Moves grants to the new dimension of a domain without ever widening one. A grant loses the values the domain no
  // longer has and is dropped without any left. Without a dimension a grant covers everything, so only grants that
  // covered every old value stay; when a dimension is added, whole-Context grants get every value.
  function moveGrants(record, { scope, plants }) {
    if (!scope) {
      return record.scope ? record.grants.filter(grant => record.plants.every(plant => grant.plants.includes(plant)))
        .map(grant => ({ ...grant, plants: [] })) : record.grants;
    }
    if (!record.scope) return record.grants.map(grant => ({ ...grant, plants: [...plants] }));
    return record.grants.map(grant => ({ ...grant, plants: grant.plants.filter(plant => plants.includes(plant)) }))
      .filter(grant => grant.plants.length);
  }

  // Adds new scope values and renames managed ones. Static values cannot be redefined.
  function applyPlants(state, entries) {
    const changed = [];
    for (const entry of entries) {
      if (staticPlants.has(entry.id)) fail('PLANT_EXISTS');
      const existing = state.plants.find(plant => plant.id === entry.id);
      if (existing) {
        if (existing.name !== entry.name || JSON.stringify(existing.aliases) !== JSON.stringify(entry.aliases)) {
          Object.assign(existing, entry);
          changed.push(entry.id);
        }
      } else {
        if (state.plants.length >= limits.plants) fail('LIMIT_EXCEEDED');
        state.plants.push(entry);
        changed.push(entry.id);
      }
    }
    return changed;
  }

  function checkPlants(state, plants) {
    const known = new Set([...staticPlants, ...state.plants.map(({ id }) => id)]);
    const unknown = plants.filter(plant => !known.has(plant));
    if (unknown.length) bad('context.plants uses unknown dimension values ' + unknown.join(', ') + '; add them under plants');
  }

  const history = (state, entry) => state.history.push(entry);
  const publicDomain = domain => structuredClone(domain);

  return {
    load,
    async read() {
      return (await load()).state;
    },
    // A managed domain, by default one that can still change.
    async domain(domainId, options) {
      return publicDomain(managedDomain((await load()).state, domainId, options));
    },

    // Keeps the last Lake Formation sync of a domain, also after it was archived. Only syncs an administrator caused
    // have an actor and enter the history; an approval has its own record in the semantic history.
    async recordAccessSync({ actor, domainId, access }) {
      return write({ versioned: false, bump: false, request: { action: 'access.sync', domainId },
        change(state, at) {
          const record = managedDomain(state, domainId, { allowArchived: true });
          record.accessSync = structuredClone(access);
          if (actor) {
            history(state, { event: 'access.synced', domainId, actor, at, ...access, errors: access.errors.slice(0, 10),
              ...(access.errors.length ? { failed: access.errors.length } : {}) });
          }
          return {};
        } });
    },

    async createDomain({ actor, operationId, expectedVersion, domain: input, plants: entries }) {
      const domain = readDomainInput(input, true);
      const plants = readPlantEntries(entries);
      return write({ operationId, expectedVersion, request: { action: 'domain.create', domain: input, plants: entries },
        change(state, at) {
          if (staticDomains.has(domain.id) || state.domains.some(item => item.id === domain.id)) fail('CONTEXT_EXISTS');
          if (state.domains.length >= limits.domains) fail('LIMIT_EXCEEDED');
          const added = applyPlants(state, plants);
          checkPlants(state, domain.plants);
          // The creator administers the new domain until the grants are changed.
          const record = { ...domain, sources: [], grants: [{ principal: { type: 'subject', id: actor.subject }, role: 'admin',
            plants: [...domain.plants] }], createdBy: actor, createdAt: at, updatedBy: actor, updatedAt: at, archived: false };
          state.domains.push(record);
          history(state, { event: 'domain.created', domainId: domain.id, actor, at, ...(added.length ? { plants: added } : {}) });
          return { domain: publicDomain(record) };
        } });
    },

    async updateDomain({ actor, operationId, expectedVersion, domainId, domain: input, plants: entries }) {
      const changes = readDomainInput(input, false);
      const plants = readPlantEntries(entries);
      return write({ operationId, expectedVersion, request: { action: 'domain.update', domainId, domain: input, plants: entries },
        change(state, at) {
          const record = managedDomain(state, domainId);
          const added = applyPlants(state, plants);
          checkPlants(state, changes.plants);
          const before = record.grants.length;
          const grants = moveGrants(record, changes);
          const accessChanged = fingerprintOf([record.scope, record.plants, record.grants])
            !== fingerprintOf([changes.scope, changes.plants, grants]);
          Object.assign(record, changes, { grants, updatedBy: actor, updatedAt: at });
          history(state, { event: 'domain.updated', domainId, actor, at, ...(added.length ? { plants: added } : {}),
            ...(before !== record.grants.length ? { droppedGrants: before - record.grants.length } : {}) });
          return { domain: publicDomain(record), accessChanged };
        } });
    },

    async archiveDomain({ actor, operationId, expectedVersion, domainId }) {
      return write({ operationId, expectedVersion, request: { action: 'domain.archive', domainId },
        change(state, at) {
          const record = managedDomain(state, domainId);
          Object.assign(record, { archived: true, archivedBy: actor, archivedAt: at, updatedBy: actor, updatedAt: at });
          history(state, { event: 'domain.archived', domainId, actor, at });
          return { domain: publicDomain(record) };
        } });
    },

    async setGrants({ actor, operationId, expectedVersion, domainId, grants: input }) {
      return write({ operationId, expectedVersion, request: { action: 'grants.update', domainId, grants: input },
        change(state, at) {
          const record = managedDomain(state, domainId);
          record.grants = readGrants(input, record, accessGroupIds);
          Object.assign(record, { updatedBy: actor, updatedAt: at });
          history(state, { event: 'grants.updated', domainId, actor, at, grants: record.grants.length });
          return { domain: publicDomain(record) };
        } });
    },

    // Checks a write before slow work (Lake Formation calls) runs. Returns the replayed result when there is one.
    async precheck({ operationId, expectedVersion, request, domainId }) {
      if (!patterns.operationId.test(operationId ?? '') || !Number.isInteger(expectedVersion)) fail('BAD_REQUEST');
      const { state } = await load();
      const previous = state.operations[operationId];
      if (previous) {
        if (previous.fingerprint !== fingerprintOf({ ...request, expectedVersion })) fail('OPERATION_CONFLICT');
        return { replay: { ...structuredClone(previous.result), replayed: true } };
      }
      if (expectedVersion !== state.version) fail('REVISION_CONFLICT');
      const record = managedDomain(state, domainId);
      return { domain: publicDomain(record) };
    },

    async attachSource({ actor, operationId, expectedVersion, domainId, source: input, assessment }) {
      const source = readSourceInput(input);
      return write({ operationId, expectedVersion, request: { action: 'source.attach', domainId, source: input },
        change(state, at) {
          const record = managedDomain(state, domainId);
          if (source.scopeColumn && !record.scope) bad('source.scopeColumn needs a row-level dimension on the Context');
          if (record.sources.some(item => item.database === source.database)) fail('SOURCE_EXISTS');
          if (record.sources.length >= limits.sources) fail('LIMIT_EXCEEDED');
          const entry = { ...source, ...assessment, addedBy: actor, addedAt: at };
          record.sources.push(entry);
          Object.assign(record, { updatedBy: actor, updatedAt: at });
          history(state, { event: 'source.attached', domainId, database: source.database, access: entry.access, actor, at });
          return { source: structuredClone(entry), domain: publicDomain(record) };
        } });
    },

    // Records the result of an access check. It does not depend on the caller's version.
    async recordSourceCheck({ actor, domainId, database, assessment }) {
      return write({ versioned: false, request: { action: 'source.check', domainId, database },
        change(state, at) {
          const record = managedDomain(state, domainId);
          const entry = record.sources.find(item => item.database === database);
          if (!entry) fail('NOT_FOUND');
          delete entry.instructions;
          delete entry.unscopedTables;
          Object.assign(entry, assessment);
          history(state, { event: 'source.checked', domainId, database, access: entry.access, actor, at });
          return { source: structuredClone(entry), domain: publicDomain(record) };
        } });
    },

    async removeSource({ actor, operationId, expectedVersion, domainId, database }) {
      return write({ operationId, expectedVersion, request: { action: 'source.remove', domainId, database },
        change(state, at) {
          const record = managedDomain(state, domainId);
          if (!record.sources.some(item => item.database === database)) fail('NOT_FOUND');
          record.sources = record.sources.filter(item => item.database !== database);
          Object.assign(record, { updatedBy: actor, updatedAt: at });
          history(state, { event: 'source.removed', domainId, database, actor, at });
          return { domain: publicDomain(record) };
        } });
    }
  };
}
