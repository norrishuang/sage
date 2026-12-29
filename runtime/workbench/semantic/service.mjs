// Semantic model lifecycle for one domain: scan the configured Glue databases, induce a candidate,
// let editors revise it, and let an independent reviewer approve the revision that releases pin.
import { createHash, randomUUID } from 'node:crypto';
import { createS3Store } from '../sources/aws.mjs';
import { fail, SageError } from '../errors.mjs';
import { checkSemanticModel } from './model.mjs';

const operationPattern = /^[a-zA-Z0-9._-]{1,128}$/;
const revisionPattern = /^[a-f0-9]{64}$/;
const identifier = /^[a-z_][a-z0-9_]{0,127}$/;
const glob = /^[a-z0-9_*]{1,128}$/;
const scanStaleMs = 30 * 60 * 1000;
const historyLimit = 200;
const scanLimit = 20;
// The S3 state store is keyed by domain and plant. The semantic model is domain-wide.
const domainScope = domainId => ({ domainId, plant: 'domain' });

export const semanticFields = {
  'semantic.scan': ['operationId', 'databases', 'include', 'exclude', 'profile', 'induce', 'shareSampleValues'],
  'semantic.draft': ['operationId', 'expectedVersion', 'model'],
  'semantic.adopt': ['operationId', 'expectedVersion', 'revision'],
  'semantic.submit': ['operationId', 'expectedVersion'],
  'semantic.review': ['operationId', 'revision', 'decision', 'reason']
};

const sortKeys = value => Array.isArray(value) ? value.map(sortKeys)
  : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, sortKeys(value[key])]))
    : value;
export const canonicalJson = model => JSON.stringify(sortKeys(model));
export const modelRevision = model => createHash('sha256').update(canonicalJson(model)).digest('hex');

const validGlobs = value => value === undefined || (Array.isArray(value) && value.length <= 50
  && value.every(item => typeof item === 'string' && glob.test(item)));

// One semantic domain: the Glue databases it scans, with optional table patterns and row scope column per database,
// and its row scopes. The older form lists databases only and binds each scope to one column in every table.
export function normalizeDomainConfig(config) {
  const scopes = config?.scopes ?? [];
  const sources = config?.sources ?? (Array.isArray(config?.databases)
    ? config.databases.map(database => ({ database })) : undefined);
  if (!Array.isArray(sources) || !sources.length || sources.length > 50
    || !sources.every(source => identifier.test(source?.database ?? '') && validGlobs(source.include)
      && validGlobs(source.exclude) && (source.scopeColumn === undefined || identifier.test(source.scopeColumn)))
    || new Set(sources.map(source => source.database)).size !== sources.length
    || !Array.isArray(scopes) || scopes.length > 16
    || !scopes.every(scope => /^[a-z][A-Za-z0-9]{0,63}$/.test(scope?.id) && typeof scope.label === 'string'
      && scope.label.trim() && scope.label.length <= 200
      && (config.sources ? scope.column === undefined || identifier.test(scope.column) : identifier.test(scope.column)))) {
    throw new Error('Semantic domain configuration is invalid');
  }
  return { databases: sources.map(source => source.database),
    sources: sources.map(({ database, include, exclude, scopeColumn, access }) => ({ database,
      ...(include?.length ? { include } : {}), ...(exclude?.length ? { exclude } : {}),
      ...(scopeColumn ? { scopeColumn } : {}), ...(access ? { access } : {}) })),
    scopes: scopes.map(({ id, label, column }) => ({ id, label, ...(column ? { column } : {}) })) };
}

function readDomains(json) {
  if (!json) return {};
  let value;
  try { value = JSON.parse(json); } catch { throw new Error('Semantic domain configuration is invalid'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Semantic domain configuration is invalid');
  const domains = {};
  for (const [domainId, config] of Object.entries(value)) {
    if (!/^[a-z][a-z0-9-]{0,63}$/.test(domainId)) throw new Error('Semantic domain configuration is invalid');
    domains[domainId] = normalizeDomainConfig(config);
  }
  return domains;
}

// Binds the row scope of each scanned table to the scope column configured for its database. The first scope of the
// domain is the one a per-database column names; a scope with its own column applies to every table that has it.
export function bindSourceScopes(sources, config) {
  const [first] = config.scopes;
  if (!first) return sources;
  const columns = new Map(config.sources.filter(source => source.scopeColumn)
    .map(source => [source.database, source.scopeColumn]));
  return sources.map(source => {
    const column = columns.get(source.database);
    if (!column || !source.columns.some(item => item.name === column)) return source;
    return { ...source, rowScopes: { ...source.rowScopes, [first.id]: column } };
  });
}

// Keeps reviewer-owned content when a fresh scan replaces scan and LLM content.
export function overlayHuman(fresh, current) {
  if (!current) return fresh;
  const human = item => item?.origin === 'human';
  const merge = (key, freshItems = [], currentItems = []) => {
    const kept = currentItems.filter(human);
    const ids = new Set(kept.map(item => item.id));
    return [...freshItems.filter(item => !ids.has(item.id)), ...kept];
  };
  const currentSources = new Map(current.sources.map(source => [source.database + '.' + source.table, source]));
  const sources = fresh.sources.map(source => {
    const previous = currentSources.get(source.database + '.' + source.table);
    if (!previous) return source;
    if (human(previous)) return { ...previous, columns: source.columns.map(column =>
      previous.columns.find(item => item.name === column.name) ?? column) };
    const columns = source.columns.map(column => {
      const old = previous.columns.find(item => item.name === column.name);
      return human(old) ? { ...old, type: column.type } : column;
    });
    return { ...source, id: previous.id, columns, ...(previous.rowScopes ? { rowScopes: previous.rowScopes } : {}) };
  });
  const sourceIds = new Map(fresh.sources.map((source, index) => [source.id, sources[index].id]));
  const remap = item => item.source && sourceIds.has(item.source) ? { ...item, source: sourceIds.get(item.source) } : item;
  const model = {
    ...fresh,
    domain: human(current.domain) ? current.domain : fresh.domain,
    scopes: current.scopes?.length ? current.scopes : fresh.scopes,
    sources,
    concepts: merge('concepts', fresh.concepts?.map(remap), current.concepts),
    relationships: merge('relationships', fresh.relationships, current.relationships),
    metrics: merge('metrics', fresh.metrics?.map(remap), current.metrics),
    verifiedQueries: merge('verifiedQueries', fresh.verifiedQueries?.map(query => ({
      ...query, sources: query.sources.map(id => sourceIds.get(id) ?? id) })), current.verifiedQueries),
    // Documents are registered by people (SOPs and glossaries), so the current set always wins.
    documents: current.documents?.length ? current.documents : fresh.documents
  };
  for (const key of ['scopes', 'relationships', 'metrics', 'verifiedQueries', 'documents']) {
    if (!model[key]?.length) delete model[key];
  }
  // Human elements may point at tables the new scan no longer finds. Keep the fresh model then.
  return checkSemanticModel(model).length ? fresh : model;
}

const initialState = () => ({ sequence: 0, version: 0, draft: null, review: null, approved: null,
  scans: [], history: [], operations: {} });

export function configureSemantic(env, catalog, dependencies = {}) {
  const { SAGE_SEMANTIC_BUCKET: bucket, SAGE_SEMANTIC_DOMAINS_JSON: domainsJson,
    SAGE_SEMANTIC_BASE_IRI: baseIri } = env;
  if (!bucket && !dependencies.store) return null;
  const domains = readDomains(domainsJson);
  for (const domainId of Object.keys(domains)) {
    if (!catalog.domains.some(domain => domain.id === domainId)) throw new Error('Semantic domain is not in the catalog');
  }
  const store = dependencies.store ?? createS3Store({ bucket, prefix: 'semantic', initialState });
  // lookup resolves domains that are not in the static catalog (managed domains) with their semantic configuration.
  // documents returns the current governed documents of a domain; accessGroups the access groups with their effective
  // grants for Lake Formation sync.
  const { scanner, profiler, chat, draftModel, induceModel, graphStore, toTurtle, graphIri, verifyQuery, syncAccess,
    lookup, documents: currentDocuments, accessGroups,
    now = () => new Date(), schedule = task => { task().catch(() => {}); } } = dependencies;

  const read = async domainId => (await store.load(domainScope(domainId))).state;

  async function update(domainId, change) {
    for (let attempt = 0; attempt < 5; attempt++) {
      const { state, etag } = await store.load(domainScope(domainId));
      const result = await change(state);
      if (result === undefined) return state;
      state.sequence += 1;
      state.history = state.history.slice(-historyLimit + 1);
      state.scans = state.scans.slice(-scanLimit);
      const keys = Object.keys(state.operations);
      for (const key of keys.slice(0, Math.max(0, keys.length - historyLimit))) delete state.operations[key];
      if (await store.save(domainScope(domainId), etag, state)) return result;
    }
    fail('REVISION_CONFLICT');
  }

  async function putModel(domainId, model) {
    const errors = checkSemanticModel(model);
    if (errors.length) {
      throw Object.assign(new SageError('SEMANTIC_MODEL_INVALID'), { details: errors.slice(0, 50) });
    }
    if (model.domain.id !== domainId) fail('BAD_REQUEST');
    const revision = modelRevision(model);
    await store.putArtifact(domainScope(domainId), 'model', revision, canonicalJson(model));
    return revision;
  }

  async function getModel(domainId, revision) {
    if (!revisionPattern.test(revision ?? '')) fail('NOT_FOUND');
    const text = await store.getArtifact(domainScope(domainId), 'model', revision, { missing: true });
    if (!text) fail('NOT_FOUND');
    return JSON.parse(text);
  }

  function replay(state, operationId, fingerprint) {
    if (!operationPattern.test(operationId ?? '')) fail('BAD_REQUEST');
    const previous = state.operations[operationId];
    if (!previous) return undefined;
    if (previous.fingerprint !== fingerprint) fail('OPERATION_CONFLICT');
    return previous.result;
  }

  function view(state) {
    const at = now().getTime();
    const scans = state.scans.map(scan => scan.status === 'running' && at - Date.parse(scan.startedAt) > scanStaleMs
      ? { ...scan, status: 'failed', errorCode: 'SCAN_ABANDONED' } : scan);
    const { version, draft, review, approved, history } = state;
    return { version, draft, review, approved, scans: scans.toReversed(), history: history.slice(-50).toReversed() };
  }

  // Static domains keep their deployment configuration. Managed domains are resolved for each request.
  async function resolve(domainId) {
    const domain = catalog.domains.find(item => item.id === domainId);
    if (domain) return { domain, config: domains[domainId] };
    const managed = lookup ? await lookup(domainId) : null;
    if (!managed?.domain) fail('NOT_FOUND');
    return { domain: managed.domain, config: managed.config ? normalizeDomainConfig(managed.config) : undefined };
  }

  async function runScan({ domainId, scanId, request, actor, baseVersion, domain, config }) {
    const finish = fields => update(domainId, state => {
      const scan = state.scans.find(item => item.id === scanId);
      if (!scan) return undefined;
      Object.assign(scan, fields, { finishedAt: now().toISOString() });
      if (fields.revision && fields.status === 'succeeded' && state.version === baseVersion && !state.review) {
        state.version += 1;
        state.draft = { revision: fields.revision, version: state.version, updatedBy: actor, updatedAt: scan.finishedAt,
          via: 'scan', scanId };
        scan.adopted = true;
        state.history.push({ event: 'draft.scan', revision: fields.revision, actor, at: scan.finishedAt, scanId });
      }
      return scan;
    });
    try {
      const filters = Object.fromEntries(config.sources.filter(source => source.include || source.exclude)
        .map(({ database, include, exclude }) => [database, { include, exclude }]));
      const scanned = await scanner.scanDatabases({ databases: request.databases, include: request.include,
        exclude: request.exclude, ...(Object.keys(filters).length ? { filters } : {}) });
      if (!scanned.sources.length) fail('SCAN_EMPTY');
      let sources = scanned.sources;
      const profiled = [];
      if (request.profile !== false && profiler) {
        sources = [];
        for (const source of scanned.sources) {
          try {
            const profile = await profiler.profileSource(source, { sampleValues: request.shareSampleValues !== false });
            sources.push(profiler.applyProfile(source, profile));
            profiled.push({ sourceId: source.id, bytesScanned: profile.bytesScanned ?? 0 });
          } catch (error) {
            sources.push(source);
            profiled.push({ sourceId: source.id, errorCode: error instanceof SageError ? error.code : 'PROFILE_FAILED' });
          }
        }
      }
      const { draft: currentDraft } = await read(domainId);
      const current = currentDraft ? await getModel(domainId, currentDraft.revision) : null;
      // Registered documents replace the documents of the current draft, so induction reads their latest revisions.
      const registered = currentDocuments ? await currentDocuments(domainId) : [];
      const fresh = draftModel({
        domain: { id: domain.id, name: domain.name, aliases: domain.aliases.slice(0, 64) },
        sources: bindSourceScopes(sources, config), scopes: config.scopes ?? []
      });
      if (registered.length) fresh.documents = registered;
      const draft = overlayHuman(fresh, current);
      if (registered.length) draft.documents = registered;
      let model = draft;
      let induction = null;
      if (request.induce !== false && chat) {
        const result = await induceModel({ draft, chat, documents: draft.documents ?? [],
          shareSampleValues: request.shareSampleValues !== false });
        model = result.model;
        induction = { model: result.report.model, accepted: result.report.accepted, dropped: result.report.dropped.length,
          repaired: result.report.repaired };
      }
      const revision = await putModel(domainId, model);
      await finish({ status: 'succeeded', revision, skipped: scanned.skipped.slice(0, 100), truncated: scanned.truncated,
        profiled, induction, counts: { sources: model.sources.length, concepts: model.concepts.length,
          relationships: model.relationships?.length ?? 0, metrics: model.metrics?.length ?? 0 } });
    } catch (error) {
      await finish({ status: 'failed', errorCode: error instanceof SageError ? error.code : 'SCAN_FAILED' }).catch(() => {});
    }
  }

  // Compiles every verified query with Athena before a reviewer can approve the revision.
  async function verifyQueries(domainId, revision) {
    if (!verifyQuery) return;
    const model = await getModel(domainId, revision);
    const errors = [];
    for (const query of model.verifiedQueries ?? []) {
      try {
        await verifyQuery(query.sql, model);
      } catch (error) {
        const code = error instanceof SageError ? error.code : 'SQL_FAILED';
        errors.push(`verified query ${query.id}: ${code}${error?.detail ? ' ' + error.detail : ''}`
          + (error?.tables ? ' ' + error.tables.join(', ') : ''));
      }
    }
    if (errors.length) throw Object.assign(new SageError('SEMANTIC_MODEL_INVALID'), { details: errors });
  }

  async function applyAccessSync(domainId, revision) {
    const model = await getModel(domainId, revision);
    const { approved } = await read(domainId);
    const previous = approved && approved.revision !== revision ? await getModel(domainId, approved.revision) : null;
    let report;
    try {
      report = await syncAccess(model, previous, accessGroups ? { groups: await accessGroups() } : undefined);
    } catch (error) {
      throw Object.assign(new SageError('ACCESS_SYNC_FAILED'),
        { details: [error instanceof SageError ? error.code : 'ACCESS_SYNC_FAILED'] });
    }
    if (report.errors.length) {
      throw Object.assign(new SageError('ACCESS_SYNC_FAILED'),
        { details: report.errors.slice(0, 50).map(({ operation, entry, error }) => `${operation} ${entry}: ${error}`) });
    }
    const count = key => report[key].length;
    return { syncedAt: now().toISOString(), created: count('created'), updated: count('updated'), deleted: count('deleted'),
      granted: count('granted'), revoked: count('revoked'), unchanged: count('unchanged') };
  }

  async function approveGraph(domainId, revision) {
    if (!graphStore) return null;
    const model = await getModel(domainId, revision);
    const iri = graphIri({ baseIri, domainId, revision });
    await graphStore.ensureRepository();
    await graphStore.putGraph(iri, toTurtle(model, { baseIri }));
    return iri;
  }

  // Everything a revision must pass before agents can use it.
  async function prepareApproval(domainId, revision) {
    await verifyQueries(domainId, revision);
    // Lake Formation must enforce the new revision's tables and scopes before agents can use it.
    const access = syncAccess ? await applyAccessSync(domainId, revision) : null;
    return { access, graph: await approveGraph(domainId, revision) };
  }
  const approval = (revision, actor, at, { access, graph }) => ({ revision, approvedBy: actor, approvedAt: at, graphIri: graph,
    ...(access ? { access } : {}) });

  // Approves the first revision of a domain without a reviewer. An approved revision is never replaced.
  async function bootstrap({ domainId, model, actor, event }) {
    await resolve(domainId);
    const { approved } = await read(domainId);
    if (approved) return { installed: false, approved };
    const revision = await putModel(domainId, model);
    const prepared = await prepareApproval(domainId, revision);
    let installed;
    const state = await update(domainId, state => {
      installed = !state.approved;
      if (!installed) return undefined;
      const at = now().toISOString();
      state.approved = approval(revision, actor, at, prepared);
      state.history.push({ event, revision, actor, at });
      return state;
    });
    return { installed, approved: state.approved };
  }

  const actions = {
    async 'semantic.state'({ domainId, config }) {
      const state = await read(domainId);
      return { configured: Boolean(config), databases: config?.databases ?? [],
        sources: (config?.sources ?? []).map(({ access, ...source }) => source), ...view(state) };
    },
    async 'semantic.revision'({ domainId, resourceId }) {
      return { revision: resourceId, model: await getModel(domainId, resourceId) };
    },
    async 'semantic.scan.detail'({ domainId, resourceId }) {
      const scan = view(await read(domainId)).scans.find(item => item.id === resourceId);
      if (!scan) fail('NOT_FOUND');
      return { scan };
    },
    async 'semantic.scan'({ domainId, domain, config, actor, payload }) {
      if (!config || !scanner || !draftModel) fail('NOT_IMPLEMENTED');
      const databases = payload.databases ?? config.databases;
      const patterns = [payload.include, payload.exclude].filter(value => value !== undefined);
      if (!Array.isArray(databases) || !databases.length || !databases.every(name => config.databases.includes(name))
        || patterns.some(list => !Array.isArray(list) || list.length > 50 || !list.every(item => glob.test(item)))
        || ['profile', 'induce', 'shareSampleValues'].some(key => payload[key] !== undefined && typeof payload[key] !== 'boolean')) {
        fail('BAD_REQUEST');
      }
      // A managed source records whether the Workbench role can read it. Scanning a database it cannot read fails.
      const blocked = config.sources.filter(source => databases.includes(source.database) && source.access === 'needs_grant');
      if (blocked.length) {
        throw Object.assign(new SageError('SOURCE_ACCESS_REQUIRED'), { details: blocked.map(source => source.database) });
      }
      const request = { databases, include: payload.include, exclude: payload.exclude, profile: payload.profile,
        induce: payload.induce, shareSampleValues: payload.shareSampleValues };
      const fingerprint = canonicalJson(request);
      let started;
      const result = await update(domainId, state => {
        const previous = replay(state, payload.operationId, fingerprint);
        if (previous) return previous;
        const at = now();
        if (state.scans.some(scan => scan.status === 'running' && at - Date.parse(scan.startedAt) <= scanStaleMs)) {
          fail('SCAN_BUSY');
        }
        const scan = { id: randomUUID(), status: 'running', startedAt: at.toISOString(), startedBy: actor,
          databases, baseVersion: state.version };
        state.scans.push(scan);
        state.operations[payload.operationId] = { fingerprint, result: { scan } };
        started = scan;
        return { scan };
      });
      if (started) {
        schedule(() => runScan({ domainId, scanId: started.id, request, actor, baseVersion: started.baseVersion,
          domain, config }));
      }
      return result;
    },
    async 'semantic.draft'({ domainId, actor, payload }) {
      if (!payload.model || typeof payload.model !== 'object') fail('BAD_REQUEST');
      const revision = await putModel(domainId, payload.model);
      return setDraft(domainId, actor, payload, revision, 'edit');
    },
    async 'semantic.adopt'({ domainId, actor, payload }) {
      await getModel(domainId, payload.revision);
      return setDraft(domainId, actor, payload, payload.revision, 'adopt');
    },
    async 'semantic.submit'({ domainId, actor, payload }) {
      return update(domainId, state => {
        const previous = replay(state, payload.operationId, canonicalJson({ expectedVersion: payload.expectedVersion }));
        if (previous) return previous;
        if (!state.draft) fail('WORKFLOW_CONFLICT');
        if (payload.expectedVersion !== state.version) fail('REVISION_CONFLICT');
        const at = now().toISOString();
        state.review = { revision: state.draft.revision, submittedBy: actor, submittedAt: at };
        state.history.push({ event: 'review.submitted', revision: state.draft.revision, actor, at });
        const result = { review: state.review, version: state.version };
        state.operations[payload.operationId] = { fingerprint: canonicalJson({ expectedVersion: payload.expectedVersion }), result };
        return result;
      });
    },
    async 'semantic.review'({ domainId, actor, payload }) {
      const { revision, decision, reason } = payload;
      if (!['approve', 'reject'].includes(decision) || (reason !== undefined
        && (typeof reason !== 'string' || reason.length > 1000))) fail('BAD_REQUEST');
      const fingerprint = canonicalJson({ revision, decision, reason });
      const check = state => {
        const previous = replay(state, payload.operationId, fingerprint);
        if (previous) return { previous };
        if (state.review?.revision !== revision) fail('WORKFLOW_CONFLICT');
        const author = state.review.submittedBy;
        if (author.issuer === actor.issuer && author.subject === actor.subject) fail('FORBIDDEN');
        return {};
      };
      const first = check(await read(domainId));
      if (first.previous) return first.previous;
      const prepared = decision === 'approve' ? await prepareApproval(domainId, revision) : null;
      return update(domainId, state => {
        const { previous } = check(state);
        if (previous) return previous;
        const at = now().toISOString();
        if (decision === 'approve') state.approved = approval(revision, actor, at, prepared);
        state.history.push({ event: 'review.' + decision, revision, actor, at, ...(reason ? { reason } : {}) });
        state.review = null;
        const result = { decision, revision, approved: state.approved };
        state.operations[payload.operationId] = { fingerprint, result };
        return result;
      });
    }
  };

  function setDraft(domainId, actor, payload, revision, via) {
    const fingerprint = canonicalJson({ expectedVersion: payload.expectedVersion, revision });
    return update(domainId, state => {
      const previous = replay(state, payload.operationId, fingerprint);
      if (previous) return previous;
      if (payload.expectedVersion !== state.version) fail('REVISION_CONFLICT');
      const at = now().toISOString();
      state.version += 1;
      state.draft = { revision, version: state.version, updatedBy: actor, updatedAt: at, via };
      if (state.review) state.history.push({ event: 'review.withdrawn', revision: state.review.revision, actor, at });
      state.review = null;
      state.history.push({ event: 'draft.' + via, revision, actor, at });
      if (via === 'adopt') for (const scan of state.scans) if (scan.revision === revision) scan.adopted = true;
      const result = { draft: state.draft, version: state.version };
      state.operations[payload.operationId] = { fingerprint, result };
      return result;
    });
  }

  return {
    domains: () => Object.keys(domains),
    config: domainId => domains[domainId],
    getModel,
    bootstrap,
    approved: async domainId => {
      const { approved } = await read(domainId);
      return approved ? { ...approved, model: await getModel(domainId, approved.revision) } : null;
    },
    handle: async ({ action, ...input }) => {
      const { domain, config } = await resolve(input.domainId);
      return actions[action]({ ...input, domain, config });
    }
  };
}
