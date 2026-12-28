import { createHash } from 'node:crypto';
import { createAwsProbe, createS3Store, fail, SageError, tableName } from './aws.mjs';

const idPattern = /^[a-z0-9][a-z0-9.-]{0,63}$/;
const operationPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const dependencyId = /^[A-Za-z0-9][A-Za-z0-9._:#-]{0,127}$/;
const columnName = /^[a-z_][a-z0-9_]{0,254}$/;
const digestPattern = /^[a-f0-9]{64}$/;
const limits = { tables: 8, sources: 16, sops: 24, revisions: 32, receipts: 2048, probes: 8 };
const sha256 = value => createHash('sha256').update(value).digest('hex');
const sameTable = (a, b) => a.database === b.database && a.table === b.table;
const matches = (value, pattern) => typeof value === 'string' && pattern.test(value);
const isRevision = value => Number.isSafeInteger(value) && value > 0;
const isObject = value => value && typeof value === 'object' && !Array.isArray(value);
const onlyKeys = (value, keys) => isObject(value) && Object.keys(value).every(key => keys.includes(key));

function readBindings(value, catalog) {
  const entries = JSON.parse(value);
  const scopes = new Map();
  const invalid = () => { throw new Error('Invalid T4 bindings configuration'); };
  if (!Array.isArray(entries) || entries.length === 0) invalid();
  for (const entry of entries) {
    if (!onlyKeys(entry, ['domainId', 'plant', 'tables'])) invalid();
    const { domainId, plant, tables } = entry;
    const domain = catalog.domains.find(domain => domain.id === domainId);
    if (!domain?.plants.includes(plant) || !Array.isArray(tables)) invalid();
    const peers = scopes.get(domainId) ?? [];
    if (peers.some(peer => peer.plant === plant)
      || peers.reduce((count, peer) => count + peer.tables.length, tables.length) > limits.tables) invalid();
    const seen = peers.flatMap(peer => peer.tables);
    for (const table of tables) {
      if (!onlyKeys(table, ['database', 'table', 'dependencies']) || !matches(table.database, tableName)
        || !matches(table.table, tableName) || seen.some(other => sameTable(table, other))) invalid();
      seen.push(table);
      if (!Object.hasOwn(table, 'dependencies')) continue;
      const { dependencies } = table;
      if (!Array.isArray(dependencies) || dependencies.length > 64) invalid();
      const dependencyKeys = new Set();
      for (const item of dependencies) {
        if (!onlyKeys(item, ['kind', 'id', 'columns']) || !['mapping', 'metric'].includes(item.kind)
          || !matches(item.id, dependencyId) || !Array.isArray(item.columns) || item.columns.length === 0
          || item.columns.length > 256 || item.columns.some(name => !matches(name, columnName))
          || new Set(item.columns).size !== item.columns.length
          || dependencyKeys.has(item.kind + ':' + item.id)) invalid();
        dependencyKeys.add(item.kind + ':' + item.id);
      }
    }
    scopes.set(domainId, [...peers, { domainId, plant, tables }]);
  }
  return scopes;
}

export function schemaDiff(previous, current, dependencies) {
  const oldColumns = new Map(previous.map(column => [column.name, column]));
  const nextColumns = new Map(current.map(column => [column.name, column]));
  const added = current.filter(column => !oldColumns.has(column.name));
  const removed = previous.filter(column => !nextColumns.has(column.name));
  const sameShape = (a, b) => a.type === b.type && a.partitionKey === b.partitionKey;
  const changed = current.flatMap(after => {
    const before = oldColumns.get(after.name);
    return before && !sameShape(before, after) ? [{ name: after.name, before, after }] : [];
  });
  const possibleRenames = removed.flatMap(before => {
    const matches = added.filter(after => sameShape(before, after));
    return matches.length === 1 && removed.filter(other => sameShape(other, matches[0])).length === 1
      ? [{ from: before.name, to: matches[0].name, basis: 'same_type_and_partition_role' }] : [];
  });
  const affected = new Set([...removed, ...changed].map(({ name }) => name));
  const impact = dependencies.flatMap(({ kind, id, columns }) => {
    const used = columns.filter(name => affected.has(name));
    return used.length ? [{ kind, id, columns: used }] : [];
  });
  return { changes: { added, removed, changed, possibleRenames }, impact };
}

export function parseClauses(text) {
  const lines = text.split(/\r\n|\r|\n/);
  const numeric = /^\s*(?:#{1,6}\s+)?([0-9]{1,3}(?:\.[0-9]{1,3}){0,5})\.?(?:[、：:]\s*|\s+)(.*)$/u;
  const chinese = /^\s*(?:#{1,6}\s+)?第\s*([0-9]{1,3}(?:\.[0-9]{1,3}){0,5})\s*条\s*(.*)$/u;
  const clauses = [];
  const numbers = new Set();
  let current;
  for (const [index, line] of lines.entries()) {
    const match = numeric.exec(line) ?? chinese.exec(line);
    if (!match) continue;
    const [, number, heading] = match;
    if (numbers.has(number) || clauses.length >= 128) fail('BAD_REQUEST');
    numbers.add(number);
    if (current) current.text = lines.slice(current.line, index).join('\n').trim();
    current = { number, heading: heading.trim(), text: '', line: index + 1 };
    clauses.push(current);
  }
  if (!current) fail('BAD_REQUEST');
  current.text = lines.slice(current.line).join('\n').trim();
  return clauses;
}

function sourcePayload(payload) {
  const binding = payload.sourceBinding;
  if (!onlyKeys(binding, ['id', 'database', 'table']) || !matches(binding.id, idPattern)
    || !matches(binding.database, tableName) || !matches(binding.table, tableName)) fail('BAD_REQUEST');
  return { id: binding.id, database: binding.database, table: binding.table };
}

function sopPayload(payload) {
  if (!onlyKeys(payload.sop, ['id', 'title', 'text', 'expectedRevision'])) fail('BAD_REQUEST');
  const { id, title, text, expectedRevision } = payload.sop;
  if (!matches(id, idPattern) || typeof title !== 'string' || !title.trim() || title.length > 160
    || !title.isWellFormed() || /\p{Cc}/u.test(title) || typeof text !== 'string' || !text.isWellFormed()
    || /[\p{Cc}]/u.test(text.replace(/[\t\r\n]/g, '')) || !(expectedRevision === null || isRevision(expectedRevision))) {
    fail('BAD_REQUEST');
  }
  if (Buffer.byteLength(text) > 64 * 1024) fail('BODY_TOO_LARGE');
  return { id, title: title.trim(), text, expectedRevision };
}

function unreadable(reason, checkedAt) {
  return { status: 'unreadable', readable: false, reason, checkedAt, columns: [], changes: null, impact: [] };
}

function publicSource(scope, source) {
  return source.scan.reason === 'binding_revoked' || scope.tables.some(table => sameTable(source, table)) ? source
    : { ...source, scan: unreadable('binding_revoked', null) };
}

function publicSop(sop) {
  const { id, plant, revisions } = sop;
  const [{ revision, title, contentSha256 }] = revisions;
  return { id, plant, title, revision, contentSha256, revisions };
}

export function configureSources(env, catalog, { store, probe, now = () => new Date().toISOString() } = {}) {
  const { SAGE_T4_BUCKET: bucket, SAGE_T4_WORKGROUP: workgroup, SAGE_T4_BINDINGS_JSON: bindings } = env;
  if (!bucket && !workgroup && !bindings) return null;
  if (!bucket || !workgroup || !bindings) throw new Error('T4 requires bucket, workgroup and bindings configuration');

  const domains = readBindings(bindings, catalog);
  store ??= createS3Store({ bucket });
  probe ??= createAwsProbe({ workgroup });
  let activeProbes = 0;

  async function inspect(binding, audit) {
    if (activeProbes >= limits.probes) fail('TOOL_UNAVAILABLE');
    activeProbes++;
    try {
      return await probe(binding, audit);
    } finally {
      activeProbes--;
    }
  }

  async function put(scope, kind, value) {
    const bytes = kind === 'text' ? value : JSON.stringify(value);
    const digest = sha256(bytes);
    await store.putArtifact(scope, kind, digest, bytes);
    return digest;
  }

  async function get(scope, kind, digest) {
    if (!matches(digest, digestPattern)) fail('TOOL_UNAVAILABLE');
    const bytes = await store.getArtifact(scope, kind, digest);
    if (sha256(bytes) !== digest) fail('TOOL_UNAVAILABLE');
    return kind === 'text' ? bytes : JSON.parse(bytes);
  }

  async function loadScopes(scopes) {
    return Promise.all(scopes.map(async scope => ({ scope, loaded: await store.load(scope) })));
  }

  async function findScope(scopes, collection, id, allowNew = false) {
    const visible = await loadScopes(scopes);
    const found = visible.filter(({ loaded }) => loaded.state[collection].some(item => item.id === id));
    if (found.length > 1 || (allowNew && found.length === 0 && visible.length > 1)) fail('SCOPE_CONFLICT');
    const entry = found[0] ?? (allowNew ? visible[0] : null);
    if (!entry) fail('NOT_FOUND');
    return entry;
  }

  async function mutate({ scope, loaded }, actor, operationId, request, apply, replay) {
    const key = sha256(JSON.stringify([actor.issuer, actor.subject, operationId]));
    const fingerprint = sha256(JSON.stringify(request));
    for (let attempt = 0; attempt < 4; attempt++) {
      if (attempt > 0 || !loaded) loaded = await store.load(scope);
      const { state, etag } = loaded;
      const existing = state.operations[key];
      if (existing) {
        if (existing.fingerprint !== fingerprint) fail('OPERATION_CONFLICT');
        return { ...await replay(scope, state, existing.receipt), replayed: true };
      }
      if (state.sequence >= limits.receipts) fail('LIMIT_EXCEEDED');
      const { response, receipt } = await apply(state);
      state.operations[key] = { fingerprint, receipt };
      state.sequence++;
      if (await store.save(scope, etag, state)) return response;
    }
    fail('REVISION_CONFLICT');
  }

  async function candidateOptions(scopes, audit) {
    const available = await Promise.all(scopes.flatMap(scope => scope.tables.map(async binding =>
      (await inspect(binding, audit)).readable ? binding : null)));
    const grouped = new Map();
    for (const { database, table } of available.filter(Boolean)) {
      grouped.set(database, [...(grouped.get(database) ?? []), table]);
    }
    return { databases: [...grouped.keys()].sort().map(name => ({ name, tables: grouped.get(name).sort() })) };
  }

  async function list(scopes) {
    const visible = await loadScopes(scopes);
    return {
      managedSources: visible.flatMap(({ scope, loaded }) => loaded.state.sources.map(({ source }) => publicSource(scope, source))),
      managedSops: visible.flatMap(({ loaded }) => loaded.state.sops.map(publicSop))
    };
  }

  async function scan(scope, binding, previous, audit) {
    const permitted = scope.tables.find(table => sameTable(table, binding));
    const result = permitted ? await inspect(permitted, audit) : { readable: false, reason: 'binding_revoked' };
    const checkedAt = now();
    if (!result.readable) return unreadable(result.reason, checkedAt);
    const oldColumns = previous?.lastReadableColumns ?? [];
    return { status: 'readable', readable: true, checkedAt, columns: result.columns,
      ...schemaDiff(oldColumns, result.columns, permitted.dependencies ?? []) };
  }

  async function mappingSources(scope, bindings, audit) {
    if (!scope) fail('FORBIDDEN');
    const { state } = await store.load(scope);
    return Promise.all(bindings.map(async ({ sourceId, sourceRevision, columns }) => {
      const entry = state.sources.find(item => item.id === sourceId);
      const source = entry && publicSource(scope, entry.source);
      if (!source?.scan.readable || source.sourceRevision !== sourceRevision
        || columns.some(name => !source.scan.columns.some(column => column.name === name))) fail('INVALID_MAPPING_BINDING');
      const fresh = await scan(scope, source, entry, audit);
      if (!fresh.readable || [...fresh.changes.removed, ...fresh.changes.changed].some(({ name }) => columns.includes(name))) {
        fail('INVALID_MAPPING_BINDING');
      }
      return { id: sourceId, database: source.database, table: source.table, columns };
    }));
  }

  async function writeSource({ entry, actor, operationId, action, binding, expectedSourceRevision, audit }) {
    const { scope } = entry;
    const { id } = binding;
    const isRegistration = action === 'sources.register';
    return mutate(entry, actor, operationId, { action, binding, expectedSourceRevision }, async state => {
      const index = state.sources.findIndex(item => item.id === id);
      const previous = state.sources[index];
      if (isRegistration) {
        if (previous || state.sources.some(({ source }) => sameTable(source, binding))) fail('REVISION_CONFLICT');
        if (state.sources.length >= limits.sources) fail('LIMIT_EXCEEDED');
      } else {
        if (!previous) fail('NOT_FOUND');
        if (previous.source.sourceRevision !== expectedSourceRevision) fail('REVISION_CONFLICT');
      }
      const sourceBinding = isRegistration ? binding
        : { id, database: previous.source.database, table: previous.source.table };
      const result = await scan(scope, sourceBinding, previous, audit);
      if (isRegistration && !result.readable) fail('TOOL_UNAVAILABLE');
      const source = { ...sourceBinding, plant: scope.plant, sourceRevision: (previous?.source.sourceRevision ?? 0) + 1, scan: result };
      const artifact = await put(scope, 'sources', source);
      const record = { id, source, artifact, lastReadableColumns: result.readable ? result.columns : previous?.lastReadableColumns ?? [] };
      if (previous) state.sources[index] = record;
      else state.sources.push(record);
      return { response: { source }, receipt: artifact };
    }, async (replayScope, state, artifact) => {
      const original = await get(replayScope, 'sources', artifact);
      const current = state.sources.find(item => item.id === original.id)?.source;
      return { source: publicSource(replayScope, current ?? original), operationSourceRevision: original.sourceRevision };
    });
  }

  async function writeSop(entry, actor, operationId, payload) {
    const { scope } = entry;
    const { id, title, text, expectedRevision } = payload;
    const clauses = parseClauses(text);
    return mutate(entry, actor, operationId, { action: 'sops.register', ...payload }, async state => {
      const index = state.sops.findIndex(sop => sop.id === id);
      const previous = state.sops[index];
      if ((previous?.revisions[0].revision ?? null) !== expectedRevision) fail('REVISION_CONFLICT');
      if ((!previous && state.sops.length >= limits.sops) || previous?.revisions.length >= limits.revisions) fail('LIMIT_EXCEEDED');

      const revision = (expectedRevision ?? 0) + 1;
      const uploadedAt = now();
      const [contentSha256, clausesSha256] = await Promise.all([
        put(scope, 'text', text), put(scope, 'clauses', clauses)
      ]);
      const manifest = { schemaVersion: 1, kind: 't4-source-artifacts', domainId: scope.domainId, plant: scope.plant,
        sources: state.sources.filter(({ source }) => scope.tables.some(table => sameTable(source, table)))
          .map(({ source, artifact }) => ({ id: source.id, sourceRevision: source.sourceRevision,
            readable: source.scan.readable, sha256: artifact })),
        sops: [{ id, title, revision, uploadedAt, contentSha256, clausesSha256 }] };
      const manifestId = await put(scope, 'manifests', manifest);
      const summary = { revision, title, contentSha256, uploadedAt, manifestId };
      const record = { id, plant: scope.plant, revisions: [summary, ...(previous?.revisions ?? [])] };
      if (previous) state.sops[index] = record;
      else state.sops.push(record);
      const sop = publicSop(record);
      const receipt = await put(scope, 'receipts', sop);
      return { response: { sop }, receipt };
    }, async (replayScope, _state, receipt) => ({ sop: await get(replayScope, 'receipts', receipt) }));
  }

  async function readSop(scopes, id, revision) {
    const { scope, loaded } = await findScope(scopes, 'sops', id);
    const record = loaded.state.sops.find(sop => sop.id === id);
    const summary = record.revisions.find(item => item.revision === revision);
    if (!summary) fail('NOT_FOUND');
    const manifest = await get(scope, 'manifests', summary.manifestId);
    const ref = manifest.sops.find(item => item.id === id && item.revision === revision);
    if (!ref || manifest.schemaVersion !== 1 || manifest.kind !== 't4-source-artifacts'
      || manifest.domainId !== scope.domainId || manifest.plant !== scope.plant
      || ref.contentSha256 !== summary.contentSha256 || ref.title !== summary.title || ref.uploadedAt !== summary.uploadedAt) {
      fail('TOOL_UNAVAILABLE');
    }
    const [text, clauses] = await Promise.all([
      get(scope, 'text', ref.contentSha256), get(scope, 'clauses', ref.clausesSha256)
    ]);
    return { sop: { id, plant: scope.plant, ...summary, text, clauses }, manifest: { ...manifest, id: summary.manifestId } };
  }

  return async function handleT4({ action, domainId, plants, actor, resourceId, revision, payload, audit }) {
    const scopes = (domains.get(domainId) ?? []).filter(scope => plants.includes(scope.plant));
    try {
      if (action === 'sources.read') return await list(scopes);
      if (action === 't6.source' || action === 't7.source') {
        if (scopes.length !== 1) fail('INVALID_MAPPING_BINDING');
        const [scope] = scopes;
        const { state } = await store.load(scope);
        const entries = state.sources.filter(entry => (
          ((action === 't7.source' && resourceId === undefined) || entry.id === resourceId)
          && (action !== 't7.source' || sameTable(entry.source, payload))
        ));
        const [entry] = entries;
        if (entries.length !== 1 || !publicSource(scope, entry.source).scan.readable) fail('INVALID_MAPPING_BINDING');
        const source = await get(scope, 'sources', entry.artifact);
        if (sha256(JSON.stringify(entry.source)) !== entry.artifact) fail('TOOL_UNAVAILABLE');
        return { source, sha256: entry.artifact };
      }
      if (action === 't8.pinnedSource') {
        if (scopes.length !== 1) fail('INVALID_MAPPING_BINDING');
        const [scope] = scopes;
        const source = await get(scope, 'sources', payload.sha256);
        if (source.id !== resourceId || source.sourceRevision !== payload.revision || !source.scan.readable
          || !scope.tables.some(binding => sameTable(binding, source))) fail('INVALID_MAPPING_BINDING');
        return { source, sha256: payload.sha256 };
      }
      if (action === 't5.mappingSources') return await mappingSources(scopes[0], payload, audit);
      if (action === 'sources.options') return await candidateOptions(scopes, audit);
      if (action === 'sops.revision') {
        if (!matches(resourceId, idPattern) || !isRevision(revision)) fail('BAD_REQUEST');
        return await readSop(scopes, resourceId, revision);
      }
      if (scopes.length === 0) fail('FORBIDDEN');
      const { operationId } = payload;
      if (!matches(operationId, operationPattern)) fail('BAD_REQUEST');
      if (action === 'sources.register') {
        const binding = sourcePayload(payload);
        const scope = scopes.find(scope => scope.tables.some(table => sameTable(binding, table)));
        if (!scope) fail('FORBIDDEN');
        return await writeSource({ entry: { scope }, actor, operationId, action, binding, audit });
      }
      if (action === 'sources.scan') {
        const { expectedSourceRevision } = payload;
        if (!matches(resourceId, idPattern) || !isRevision(expectedSourceRevision)) fail('BAD_REQUEST');
        const entry = await findScope(scopes, 'sources', resourceId);
        return await writeSource({ entry, actor, operationId, action, binding: { id: resourceId }, expectedSourceRevision, audit });
      }
      const sop = sopPayload(payload);
      return await writeSop(await findScope(scopes, 'sops', sop.id, true), actor, operationId, sop);
    } catch (error) {
      if (error instanceof SageError) throw error;
      fail('TOOL_UNAVAILABLE');
    }
  };
}
