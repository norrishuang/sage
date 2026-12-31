// Semantic model lifecycle for one domain: scan the configured Glue databases, induce a candidate,
// let editors revise it, and let an independent reviewer approve the revision that releases pin.
import { createHash, randomUUID } from 'node:crypto';
import { createS3Store } from './s3-store.mjs';
import { fail, SageError } from '../errors.mjs';
import { checkSemanticModel, confirmed, dropDangling } from './model.mjs';
import { mergeInferredRules } from './induce-rules.mjs';
import { importOntology } from './ontology-import.mjs';
import { applyInverse, applyOperations, inverseOf } from './ontology-ops.mjs';
import { suggestionActions } from './ontology-suggest.mjs';
import { modelToTurtle } from './rdf.mjs';
import { diffModels, listRevisions } from './revisions.mjs';
import { guardRevision } from './draft-guard.mjs';
import { coverageReport } from './coverage.mjs';

const operationPattern = /^[a-zA-Z0-9._-]{1,128}$/;
const revisionPattern = /^[a-f0-9]{64}$/;
const identifier = /^[a-z_][a-z0-9_]{0,127}$/;
const glob = /^[a-z0-9_*]{1,128}$/;
const scanStaleMs = 30 * 60 * 1000;
const historyLimit = 200;
const scanLimit = 20;
const trialLimit = 100;
const changeLimit = 50;
const ruleRunLimit = 50;
const inferenceLimit = 20;
const evaluationRunLimit = 50;
// A run that has not finished by then was lost with its task.
export const evaluationStaleMs = 60 * 60 * 1000;
// The S3 state store is keyed by domain and plant. The semantic model is domain-wide.
const domainScope = domainId => ({ domainId, plant: 'domain' });

export const semanticFields = {
  'semantic.scan': ['operationId', 'databases', 'include', 'exclude', 'profile', 'induce', 'shareSampleValues'],
  'semantic.draft': ['operationId', 'expectedVersion', 'model'],
  'semantic.adopt': ['operationId', 'expectedVersion', 'revision', 'inference'],
  'semantic.ontology.import': ['operationId', 'expectedVersion', 'format', 'text', 'mappings'],
  'semantic.ontology.ops': ['operationId', 'expectedVersion', 'ops'],
  'semantic.ontology.undo': ['operationId', 'expectedVersion'],
  'semantic.ontology.redo': ['operationId', 'expectedVersion'],
  'semantic.ontology.suggest': ['operationId', 'expectedVersion', 'intent'],
  'semantic.ontology.suggestion.check': ['operationId', 'expectedVersion'],
  'semantic.ontology.suggestion.apply': ['operationId', 'expectedVersion', 'items'],
  'semantic.ontology.suggestion.discard': ['operationId'],
  'semantic.submit': ['operationId', 'expectedVersion'],
  'semantic.review': ['operationId', 'revision', 'decision', 'reason'],
  'semantic.trial': ['revision', 'kind', 'id', 'sql', 'dimensions', 'grain', 'timeRange'],
  'semantic.rules.run': ['revision', 'ruleIds'],
  'semantic.rules.dryRun': ['revision'],
  'semantic.inferRules': ['operationId', 'expectedVersion', 'shareSampleValues'],
  'semantic.evaluations.run': ['revision', 'evaluationIds'],
  'semantic.evaluations.runOne': ['revision'],
  'semantic.evaluations.generate': ['operationId', 'expectedVersion', 'verifiedQuery', 'id'],
  'semantic.qualityGate.run': ['revision']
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

// Keeps content that people confirmed or imported when a fresh scan replaces scan and LLM content.
export function overlayHuman(fresh, current) {
  if (!current) return fresh;
  const human = confirmed;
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
    rules: merge('rules', fresh.rules?.map(rule => rule.params?.reference ? { ...remap(rule), params: { ...rule.params,
      reference: { ...rule.params.reference, source: sourceIds.get(rule.params.reference.source) ?? rule.params.reference.source } } }
      : remap(rule)), current.rules),
    // Documents are registered by people (SOPs and glossaries), so the current set always wins.
    documents: current.documents?.length ? current.documents : fresh.documents,
    // Scans never write standard questions, so the current ones always stay.
    evaluations: current.evaluations
  };
  for (const key of ['scopes', 'relationships', 'metrics', 'verifiedQueries', 'documents', 'rules', 'evaluations']) {
    if (!model[key]?.length) delete model[key];
  }
  if (!checkSemanticModel(model).length) return model;
  // Kept elements may point at tables or columns the new scan no longer finds. Only those are lost.
  const trimmed = dropDangling(model);
  for (const key of ['relationships', 'metrics', 'verifiedQueries', 'rules']) if (!trimmed[key]?.length) delete trimmed[key];
  return checkSemanticModel(trimmed).length ? fresh : trimmed;
}

// The catalog decides the row-level dimension of a managed Context, so a scan drops the one an earlier draft had.
// Column bindings that people edited stay while their dimension exists.
export function alignScopes(model, fresh) {
  const ids = new Set((fresh.scopes ?? []).map(({ id }) => id));
  const bound = new Map(fresh.sources.map(source => [source.database + '.' + source.table, source.rowScopes]));
  const { scopes, ...rest } = model;
  return { ...rest, ...(ids.size ? { scopes: fresh.scopes } : {}), sources: model.sources.map(({ rowScopes = {}, ...source }) => {
    const kept = Object.entries(rowScopes).filter(([id]) => ids.has(id));
    const columns = kept.length ? Object.fromEntries(kept) : bound.get(source.database + '.' + source.table);
    return { ...source, ...(columns ? { rowScopes: columns } : {}) };
  }) };
}

const hasDimension = domain => !domain.managed || domain.plants.length > 0;
function checkDimension(domain, model) {
  if (hasDimension(domain) || (!model.scopes?.length && !model.sources?.some(source => Object.keys(source?.rowScopes ?? {}).length))) return;
  throw Object.assign(new SageError('SEMANTIC_MODEL_INVALID'),
    { details: ['/scopes and rowScopes must be absent: the Context has no row-level dimension'] });
}

// The undo and redo stacks of ontology edits belong to the draft they lead to. Any other draft write ends them.
const changesOf = (state, revision = state.draft?.revision) => state.ontologyChanges && state.draft
  && state.ontologyChanges.revision === revision ? state.ontologyChanges : { undo: [], redo: [] };

// What a scan or rule inference keeps of a rule induction report: counts and the first dropped proposals.
const ruleReport = ({ accepted, dropped, repaired }) => ({ accepted, dropped: dropped.length, repaired,
  ...(dropped.length ? { droppedRules: dropped.slice(0, 20).map(({ id, reason }) => ({ id: String(id).slice(0, 128),
    reason: String(reason).slice(0, 300) })) } : {}) });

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
  // grants for Lake Formation sync; contexts the IDs of every Context whose approved model can share tables with
  // another; recordAccess keeps the outcome of the sync that an approval ran.
  const { scanner, profiler, chat, draftModel, induceModel, induceRules, graphStore, toTurtle, graphIri, verifyQuery, syncAccess,
    lookup, documents: currentDocuments, accessGroups, recordAccess, suggestTimeoutMs,
    contexts = async () => catalog.domains.map(({ id }) => id),
    now = () => new Date(), schedule = task => { task().catch(() => {}); } } = dependencies;
  // The release gate needs rule and evaluation runners that are built on this service, so it is set afterwards.
  let qualityGate;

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
    const ruleInferences = (state.ruleInferences ?? []).map(job => job.status === 'running' && at - Date.parse(job.startedAt) > scanStaleMs
      ? { ...job, status: 'failed', errorCode: 'RULE_INFERENCE_ABANDONED' } : job);
    // The latest scheduled rule check, for the overview.
    const { results: _, ...scheduled } = (state.ruleRuns ?? []).findLast(run => run.trigger === 'schedule') ?? {};
    return { version, draft, review, approved, scans: scans.toReversed(), history: history.slice(-50).toReversed(),
      ruleInferences: ruleInferences.toReversed(), ...(scheduled.id ? { scheduledCheck: scheduled } : {}) };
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
      const overlaid = overlayHuman(fresh, current);
      const draft = domain.managed ? alignScopes(overlaid, fresh) : overlaid;
      if (registered.length) draft.documents = registered;
      let model = draft;
      let induction = null;
      if (request.induce !== false && chat) {
        const induce = () => induceModel({ draft, chat, documents: draft.documents ?? [],
          shareSampleValues: request.shareSampleValues !== false });
        try {
          // A slow model answer is retried once; a model that still fails leaves the scanned draft in place.
          const result = await induce().catch(error => error?.code === 'MODEL_TIMEOUT' ? induce() : Promise.reject(error));
          model = result.model;
          induction = { model: result.report.model, accepted: result.report.accepted, dropped: result.report.dropped.length,
            repaired: result.report.repaired };
        } catch (error) {
          if (!(error instanceof SageError) || !['MODEL_TIMEOUT', 'MODEL_UNAVAILABLE'].includes(error.code)) throw error;
          induction = { model: chat.model, errorCode: error.code };
        }
        if (induceRules && !induction.errorCode) {
          try {
            const result = await induceRules({ model, chat, documents: model.documents ?? [],
              shareSampleValues: request.shareSampleValues !== false });
            model = result.model;
            induction.rules = ruleReport(result.report);
          } catch (error) {
            if (!(error instanceof SageError) || !['MODEL_TIMEOUT', 'MODEL_UNAVAILABLE'].includes(error.code)) throw error;
            induction.rules = { errorCode: error.code };
          }
        }
      }
      const revision = await putModel(domainId, model);
      await finish({ status: 'succeeded', revision, skipped: scanned.skipped.slice(0, 100), truncated: scanned.truncated,
        profiled, induction, counts: { sources: model.sources.length, concepts: model.concepts.length,
          relationships: model.relationships?.length ?? 0, metrics: model.metrics?.length ?? 0, rules: model.rules?.length ?? 0 } });
    } catch (error) {
      await finish({ status: 'failed', errorCode: error instanceof SageError ? error.code : 'SCAN_FAILED' }).catch(() => {});
    }
  }

  async function runRuleInference({ domainId, job, actor, shareSampleValues }) {
    const finish = fields => update(domainId, state => {
      const entry = state.ruleInferences?.find(item => item.id === job.id);
      if (!entry) return undefined;
      Object.assign(entry, fields, { finishedAt: now().toISOString() });
      if (fields.revision && state.version === job.baseVersion && !state.review) {
        state.version += 1;
        state.draft = { revision: fields.revision, version: state.version, updatedBy: actor, updatedAt: entry.finishedAt,
          via: 'rules', inferenceId: job.id };
        entry.adopted = true;
        state.history.push({ event: 'draft.rules', revision: fields.revision, actor, at: entry.finishedAt, inferenceId: job.id });
      }
      return entry;
    });
    try {
      const model = await getModel(domainId, job.baseRevision);
      const { model: next, report } = await induceRules({ model, chat, documents: model.documents ?? [], shareSampleValues });
      // Nothing new leaves the draft as it is.
      const revision = report.accepted ? await putModel(domainId, next) : undefined;
      await finish({ status: 'succeeded', ...(revision ? { revision } : {}), model: report.model, ...ruleReport(report) });
    } catch (error) {
      await finish({ status: 'failed', errorCode: error instanceof SageError ? error.code : 'RULE_INFERENCE_FAILED' }).catch(() => {});
    }
  }

  // Compiles every verified query with Athena before a reviewer can approve the revision.
  async function verifyQueries(domainId, revision) {
    if (!verifyQuery) return { status: 'skipped' };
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
    return { status: errors.length ? 'failed' : 'passed', queries: model.verifiedQueries?.length ?? 0,
      checkedAt: now().toISOString(), ...(errors.length ? { errors } : {}) };
  }

  // Brings Lake Formation in line with one revision, by default the approved one. Grants or the approved revision can
  // change while a sync runs, and the slower sync would leave its older result, so it then runs again.
  async function syncLakeFormation(domainId, target) {
    const started = Date.now();
    const inputs = async () => ({ groups: accessGroups ? await accessGroups() : undefined,
      approved: (await read(domainId)).approved?.revision });
    const total = { created: [], updated: [], deleted: [], granted: [], revoked: [], unchanged: [], errors: [] };
    let current = await inputs();
    for (let attempt = 1; ; attempt++) {
      const revision = target ?? current.approved;
      if (!revision) return null;
      const model = await getModel(domainId, revision);
      const previous = current.approved && current.approved !== revision ? await getModel(domainId, current.approved) : null;
      // An unreadable model of another Context stops the sync: without it, shared tables would lose its permissions.
      const others = (await Promise.all((await contexts()).filter(id => id !== domainId).map(async id => {
        const { approved } = await read(id);
        return approved ? getModel(id, approved.revision) : null;
      }))).filter(Boolean);
      const report = await syncAccess(model, previous, { ...(current.groups ? { groups: current.groups } : {}),
        ...(others.length ? { others } : {}) });
      for (const key of Object.keys(total)) if (key !== 'errors') total[key].push(...report[key]);
      total.errors = report.errors;
      const latest = await inputs();
      if (canonicalJson(latest) === canonicalJson(current)) return total;
      if (attempt === 3 || Date.now() - started > 20_000) {
        total.errors = [...report.errors, { operation: 'sync', entry: domainId, error: 'ACCESS_CHANGED' }];
        return total;
      }
      current = latest;
    }
  }
  const accessCounts = report => ({ syncedAt: now().toISOString(), ...Object.fromEntries(['created', 'updated', 'deleted', 'granted',
    'revoked', 'unchanged'].map(key => [key, report[key].length])) });

  // Applies the current grants of a Context, archived ones included, to the tables of its approved revision.
  async function syncContextAccess(domainId) {
    const report = syncAccess ? await syncLakeFormation(domainId) : null;
    if (!report) return null;
    const { unchanged, ...counts } = accessCounts(report);
    return { ...counts, errors: report.errors.slice(0, 100) };
  }

  async function applyAccessSync(domainId, revision) {
    let report;
    try {
      report = await syncLakeFormation(domainId, revision);
    } catch (error) {
      throw Object.assign(new SageError('ACCESS_SYNC_FAILED'),
        { details: [error instanceof SageError ? error.code : 'ACCESS_SYNC_FAILED'] });
    }
    if (report.errors.length) {
      throw Object.assign(new SageError('ACCESS_SYNC_FAILED'),
        { details: report.errors.slice(0, 50).map(({ operation, entry, error }) => `${operation} ${entry}: ${error}`) });
    }
    const access = accessCounts(report);
    const { unchanged, ...counts } = access;
    // The approval stands without this copy for the access page.
    await recordAccess?.(domainId, { ...counts, errors: [] })?.catch(() => {});
    return access;
  }

  async function approveGraph(domainId, revision) {
    if (!graphStore) return null;
    const model = await getModel(domainId, revision);
    const iri = graphIri({ baseIri, domainId, revision });
    await graphStore.ensureRepository();
    await graphStore.putGraph(iri, toTurtle(model, { baseIri }));
    return iri;
  }

  // Everything a revision must pass before agents can use it. checks collects the results, also when one of them fails.
  async function prepareApproval(domainId, revision, checks = {}) {
    checks.verification = await verifyQueries(domainId, revision);
    if (checks.verification.errors) {
      throw Object.assign(new SageError('SEMANTIC_MODEL_INVALID'), { details: checks.verification.errors });
    }
    // Lake Formation must enforce the new revision's tables and scopes before agents can use it.
    if (syncAccess) {
      try {
        checks.access = await applyAccessSync(domainId, revision);
      } catch (error) {
        checks.access = { status: 'failed', errorCode: error instanceof SageError ? error.code : 'ACCESS_SYNC_FAILED',
          ...(error.details ? { errors: error.details } : {}) };
        throw error;
      }
    }
    checks.graph = await approveGraph(domainId, revision);
    return checks;
  }
  const approval = (revision, actor, at, { verification, access, graph, quality }) => ({ revision, approvedBy: actor, approvedAt: at,
    graphIri: graph, verification, ...(access ? { access } : {}), ...(quality ? { quality: shortGate(quality) } : {}) });
  const shortGate = ({ blocking = [], warnings = [], ...gate }) => ({ ...gate, blocking: blocking.slice(0, 10), warnings: warnings.slice(0, 10) });
  // The check results kept with a history event. Long error lists stay in the response of the failed approval only.
  const recorded = ({ verification, access, quality }) => {
    const short = result => result?.errors
      ? { ...result, errors: result.errors.slice(0, 10).map(text => String(text).slice(0, 500)) } : result;
    return { ...(quality ? { quality: shortGate(quality) } : {}), ...(verification ? { verification: short(verification) } : {}),
      ...(access ? { access: short(access) } : {}) };
  };

  // An approval that fails its checks leaves the submission pending. Its result is kept for the revision list.
  async function approvalChecks(domainId, revision, actor) {
    const checks = {};
    try {
      // Rules and standard questions of this revision come first. A reviewer cannot skip them.
      if (qualityGate) {
        try {
          checks.quality = await qualityGate.require({ domainId, revision, actor });
        } catch (error) {
          if (error.gate) checks.quality = error.gate;
          throw error;
        }
      }
      return await prepareApproval(domainId, revision, checks);
    } catch (error) {
      if (checks.verification?.errors || checks.access?.errorCode || checks.quality?.status === 'failed') {
        await update(domainId, state => {
          if (state.review?.revision !== revision) return undefined;
          state.history.push({ event: 'review.failed', revision, actor, at: now().toISOString(), ...recorded(checks) });
          return state;
        }).catch(() => {});
      }
      throw error;
    }
  }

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
      state.history.push({ event, revision, actor, at, ...recorded(prepared) });
      return state;
    });
    return { installed, approved: state.approved };
  }

  // One stored revision as a caller with these scope values may query it. The approved revision needs no limits beyond
  // its own; any other one is limited by what the approved revision and the Context configuration confirm.
  // values '*' stands for every scope value of the Context, as the service identity reads for rule checks.
  async function guarded(domainId, revision, scopeValues) {
    const { domain, config } = await resolve(domainId);
    const values = scopeValues === '*' ? domain.plants ?? [] : scopeValues;
    const { approved, scans } = await read(domainId);
    const stored = await getModel(domainId, revision);
    const base = { revision, stored, plants: domain.plants ?? [] };
    if (approved?.revision === revision) return { ...base, model: stored, blocked: [], unbound: [] };
    const scan = scans.findLast(item => item.status === 'succeeded' && item.revision);
    const [current, scanned] = await Promise.all([approved, scan].map(item => item ? getModel(domainId, item.revision) : null));
    return { ...base, ...guardRevision(stored, { approved: current, config, scanned, domain, values }) };
  }

  // The current draft for a trial question. Never the source of what agents and other users see.
  async function draftFor(domainId, values) {
    const { draft } = await read(domainId);
    return draft ? { ...await guarded(domainId, draft.revision, values), updatedAt: draft.updatedAt } : null;
  }

  // Trials belong to elements, not to the draft, so they leave its version alone.
  const recordTrial = (domainId, trial) => update(domainId, state => {
    const key = trial.kind + ':' + trial.id;
    const { [key]: _previous, ...others } = state.trials ?? {};
    state.trials = Object.fromEntries([...Object.entries(others).slice(-trialLimit + 1), [key, trial]]);
    return state;
  });

  // Changes what the release gate tracks for the submitted revision. change(gate) returns the next one, or undefined to
  // leave it. Nothing changes once the revision is no longer the one under review.
  async function recordGate(domainId, revision, change) {
    let changed = false;
    const state = await update(domainId, state => {
      if (state.review?.revision !== revision) return undefined;
      const next = change(state.review.gate ?? null);
      if (next === undefined) return undefined;
      state.review.gate = next;
      changed = true;
      return state;
    });
    return { gate: state.review?.revision === revision ? state.review.gate ?? null : null, changed };
  }

  // Rule runs keep their summary in the state and their per-rule results in an immutable artifact.
  async function recordRuleRun(domainId, { results, ...summary }) {
    const text = canonicalJson(results);
    const digest = createHash('sha256').update(text).digest('hex');
    await store.putArtifact(domainScope(domainId), 'rule-run', digest, text);
    const run = { ...summary, results: digest };
    await update(domainId, state => {
      state.ruleRuns = [...(state.ruleRuns ?? []), run].slice(-ruleRunLimit);
      return state;
    });
    return run;
  }

  async function ruleRuns(domainId) {
    await resolve(domainId);
    return ((await read(domainId)).ruleRuns ?? []).toReversed();
  }

  async function ruleRun(domainId, id) {
    const run = (await ruleRuns(domainId)).find(item => item.id === id);
    if (!run) fail('NOT_FOUND');
    return { ...run, results: JSON.parse(await store.getArtifact(domainScope(domainId), 'rule-run', run.results)) };
  }

  // Evaluation runs are recorded when they start and again when they finish, with their results in an artifact.
  // exclusive: refuse the run while another one of the Context is still running.
  async function recordEvaluationRun(domainId, { results, ...summary }, { exclusive = false } = {}) {
    let digest;
    if (results) {
      const text = canonicalJson(results);
      digest = createHash('sha256').update(text).digest('hex');
      await store.putArtifact(domainScope(domainId), 'evaluation-run', digest, text);
    }
    const run = { ...summary, ...(digest ? { results: digest } : {}) };
    await update(domainId, state => {
      const runs = state.evaluationRuns ?? [];
      const at = now().getTime();
      if (exclusive && runs.some(item => item.id !== run.id && item.status === 'running'
        && at - Date.parse(item.at) < evaluationStaleMs)) fail('EVALUATION_BUSY');
      const index = runs.findIndex(item => item.id === run.id);
      state.evaluationRuns = (index < 0 ? [...runs, run] : runs.with(index, run)).slice(-evaluationRunLimit);
      return state;
    });
    return run;
  }

  async function evaluationRuns(domainId) {
    await resolve(domainId);
    const at = now().getTime();
    return ((await read(domainId)).evaluationRuns ?? []).map(run => run.status === 'running'
      && at - Date.parse(run.at) >= evaluationStaleMs ? { ...run, status: 'failed', errorCode: 'EVALUATION_ABANDONED' } : run).toReversed();
  }

  async function evaluationRun(domainId, id) {
    const run = (await evaluationRuns(domainId)).find(item => item.id === id);
    if (!run) fail('NOT_FOUND');
    return { ...run, results: run.results
      ? JSON.parse(await store.getArtifact(domainScope(domainId), 'evaluation-run', run.results)) : [] };
  }

  async function trials(domainId) {
    await resolve(domainId);
    const { trials: recorded = {}, draft, review, approved } = await read(domainId);
    const list = Object.values(recorded);
    const pointers = Object.entries({ draft, review, approved }).filter(([, item]) => item && list.length);
    return { trials: list, pointers: Object.fromEntries(await Promise.all(pointers
      .map(async ([name, { revision }]) => [name, await getModel(domainId, revision)]))) };
  }

  const actions = {
    async 'semantic.state'({ domainId, config }) {
      const state = await read(domainId);
      return { configured: Boolean(config), databases: config?.databases ?? [],
        // access: whether the Workbench role can read a managed source, as the last check recorded it.
        sources: config?.sources ?? [], ...view(state) };
    },
    async 'semantic.revision'({ domainId, resourceId }) {
      return { revision: resourceId, model: await getModel(domainId, resourceId) };
    },
    // Competency question coverage of one revision: retrieval only, no SQL and no model call.
    async 'semantic.coverage'({ domainId, resourceId }) {
      return { revision: resourceId, ...coverageReport(await getModel(domainId, resourceId)) };
    },
    async 'semantic.revisions'({ domainId }) {
      return { revisions: listRevisions(await read(domainId)) };
    },
    async 'semantic.diff'({ domainId, query: { from, to } }) {
      const [before, after] = await Promise.all([from ? getModel(domainId, from) : null, getModel(domainId, to)]);
      return { from: from ?? null, to, changes: diffModels(before, after) };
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
    async 'semantic.draft'({ domainId, domain, actor, payload }) {
      if (!payload.model || typeof payload.model !== 'object') fail('BAD_REQUEST');
      if (Array.isArray(payload.model.sources)) checkDimension(domain, payload.model);
      const revision = await putModel(domainId, payload.model);
      return setDraft(domainId, actor, payload, revision, 'edit');
    },
    // revision replaces the draft with that revision. inference adds the rules of a finished inference to the draft.
    async 'semantic.adopt'({ domainId, actor, payload }) {
      if (payload.inference !== undefined) return adoptInference(domainId, actor, payload);
      await getModel(domainId, payload.revision);
      return setDraft(domainId, actor, payload, payload.revision, 'adopt');
    },
    // Proposes rules for the draft, or the approved revision when there is no draft, in the background. The result
    // becomes the next draft when nothing else changed the draft meanwhile; otherwise it can be adopted.
    async 'semantic.inferRules'({ domainId, actor, payload }) {
      const { operationId, expectedVersion, shareSampleValues } = payload;
      if (!Number.isSafeInteger(expectedVersion) || (shareSampleValues !== undefined && typeof shareSampleValues !== 'boolean')) {
        fail('BAD_REQUEST');
      }
      if (!chat || !induceRules) fail('NOT_IMPLEMENTED');
      const fingerprint = canonicalJson({ expectedVersion, shareSampleValues });
      let started;
      const result = await update(domainId, state => {
        const previous = replay(state, operationId, fingerprint);
        if (previous) return previous;
        if (expectedVersion !== state.version) fail('REVISION_CONFLICT');
        const base = state.draft ?? state.approved;
        if (!base) fail('WORKFLOW_CONFLICT');
        const at = now();
        if ((state.ruleInferences ?? []).some(job => job.status === 'running' && at - Date.parse(job.startedAt) <= scanStaleMs)) {
          fail('RULE_INFERENCE_BUSY');
        }
        const job = { id: randomUUID(), status: 'running', startedAt: at.toISOString(), startedBy: actor,
          baseRevision: base.revision, baseVersion: state.version };
        state.ruleInferences = [...(state.ruleInferences ?? []), job].slice(-inferenceLimit);
        state.operations[operationId] = { fingerprint, result: { inference: job } };
        started = job;
        return { inference: job };
      });
      if (started) schedule(() => runRuleInference({ domainId, job: started, actor, shareSampleValues: shareSampleValues !== false }));
      return result;
    },
    // Merges an OWL ontology into the draft, or into the approved revision when there is no draft. Elements without a
    // table or column mapping come back in pending. The report is an artifact, so a retry returns the same one.
    async 'semantic.ontology.import'({ domainId, domain, actor, payload }) {
      const { operationId, expectedVersion, ...input } = payload;
      if (!Number.isSafeInteger(expectedVersion)) fail('BAD_REQUEST');
      const scope = domainScope(domainId);
      const respond = async ({ report, ...result }) => ({ ...result,
        ...JSON.parse(await store.getArtifact(scope, 'import-report', report)) });
      const fingerprint = modelRevision({ expectedVersion, ...input });
      const state = await read(domainId);
      const previous = replay(state, operationId, fingerprint);
      if (previous) return respond(previous);
      if (expectedVersion !== state.version) fail('REVISION_CONFLICT');
      const base = state.draft ?? state.approved;
      if (!base) fail('WORKFLOW_CONFLICT');
      const { model, ...report } = importOntology({ ...input, model: await getModel(domainId, base.revision), baseIri });
      // Nothing had a complete mapping, so the draft stays as it is.
      if (!model) return { draft: state.draft, version: state.version, ...report };
      checkDimension(domain, model);
      const revision = await putModel(domainId, model);
      const id = modelRevision(report);
      await store.putArtifact(scope, 'import-report', id, canonicalJson(report));
      return respond(await setDraft(domainId, actor, payload, revision, 'import', { fingerprint, extra: { report: id } }));
    },
    // Typed ontology edits on the draft, or on the approved revision when there is no draft. A request is one change:
    // all its operations apply or none. Its record, with the inverse, is an artifact that undo and redo read.
    async 'semantic.ontology.ops'({ domainId, domain, actor, payload }) {
      return changeOntology(domainId, domain, actor, payload, 'ops');
    },
    async 'semantic.ontology.undo'({ domainId, domain, actor, payload }) {
      return changeOntology(domainId, domain, actor, payload, 'undo');
    },
    async 'semantic.ontology.redo'({ domainId, domain, actor, payload }) {
      return changeOntology(domainId, domain, actor, payload, 'redo');
    },
    async 'semantic.ontology.history'({ domainId }) {
      const state = await read(domainId);
      const { undo, redo } = changesOf(state);
      return { revision: state.draft?.revision ?? null, version: state.version, undo: undo.toReversed(), redo: redo.toReversed() };
    },
    async 'semantic.ontology.change'({ domainId, resourceId }) {
      if (!revisionPattern.test(resourceId ?? '')) fail('NOT_FOUND');
      const text = await store.getArtifact(domainScope(domainId), 'ontology-change', resourceId, { missing: true });
      if (!text) fail('NOT_FOUND');
      const { inverse, ...change } = JSON.parse(text);
      return { change: { id: resourceId, ...change } };
    },
    async 'semantic.ontology.export'({ domainId, resourceId }) {
      if (!baseIri) fail('NOT_IMPLEMENTED');
      const model = await getModel(domainId, resourceId);
      try {
        return { revision: resourceId, turtle: modelToTurtle(model, { baseIri }) };
      } catch (error) {
        throw Object.assign(new SageError('SEMANTIC_MODEL_INVALID'), { details: [error.code ?? error.message] });
      }
    },
    async 'semantic.submit'({ domainId, domain, actor, payload }) {
      if (!hasDimension(domain)) {
        const { draft } = await read(domainId);
        if (draft) checkDimension(domain, await getModel(domainId, draft.revision));
      }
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
      const prepared = decision === 'approve' ? await approvalChecks(domainId, revision, actor) : null;
      return update(domainId, state => {
        const { previous } = check(state);
        if (previous) return previous;
        const at = now().toISOString();
        if (decision === 'approve') state.approved = approval(revision, actor, at, prepared);
        state.history.push({ event: 'review.' + decision, revision, actor, at, ...(reason ? { reason } : {}),
          ...(prepared ? recorded(prepared) : {}) });
        state.review = null;
        const result = { decision, revision, approved: state.approved };
        state.operations[payload.operationId] = { fingerprint, result };
        return result;
      });
    }
  };

  Object.assign(actions, suggestionActions({ read, update, store, scope: domainScope, getModel, replay,
    fingerprintOf: modelRevision, changeOntology, chat, now, timeoutMs: suggestTimeoutMs }));

  // record runs in the same state update and returns more fields of the result.
  function setDraft(domainId, actor, payload, revision, via, {
    fingerprint = canonicalJson({ expectedVersion: payload.expectedVersion, revision }), extra, record } = {}) {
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
      if (via === 'adopt') for (const job of [...state.scans, ...state.ruleInferences ?? []]) if (job.revision === revision) job.adopted = true;
      const result = { draft: state.draft, version: state.version, ...extra, ...record?.(state, at) };
      state.operations[payload.operationId] = { fingerprint, result };
      return result;
    });
  }

  // Merges the rules of an inference that did not become the draft by itself into the draft as it is now.
  async function adoptInference(domainId, actor, payload) {
    const { operationId, expectedVersion, inference: id, revision: replacement } = payload;
    if (typeof id !== 'string' || replacement !== undefined || !Number.isSafeInteger(expectedVersion)) fail('BAD_REQUEST');
    const fingerprint = canonicalJson({ expectedVersion, inference: id });
    const state = await read(domainId);
    const previous = replay(state, operationId, fingerprint);
    if (previous) return previous;
    if (expectedVersion !== state.version) fail('REVISION_CONFLICT');
    const job = state.ruleInferences?.find(item => item.id === id) ?? fail('NOT_FOUND');
    const current = state.draft ?? state.approved;
    if (job.status !== 'succeeded' || !job.revision || job.adopted || !current) fail('WORKFLOW_CONFLICT');
    const [model, base, inferred] = await Promise.all([current, { revision: job.baseRevision }, job]
      .map(({ revision }) => getModel(domainId, revision)));
    const { model: next, merged, skipped } = mergeInferredRules({ model, base, inferred });
    const record = latest => {
      const entry = latest.ruleInferences?.find(item => item.id === id);
      if (!entry || entry.adopted) fail('WORKFLOW_CONFLICT');
      Object.assign(entry, { adopted: true, merged: merged.length, skipped });
      return { inference: structuredClone(entry) };
    };
    if (merged.length) {
      return setDraft(domainId, actor, payload, await putModel(domainId, next), 'rules', { fingerprint, record });
    }
    // Nothing to add: the draft and a review of it stay as they are.
    return update(domainId, latest => {
      const repeated = replay(latest, operationId, fingerprint);
      if (repeated) return repeated;
      if (expectedVersion !== latest.version) fail('REVISION_CONFLICT');
      const result = { draft: latest.draft, version: latest.version, ...record(latest) };
      latest.operations[operationId] = { fingerprint, result };
      return result;
    });
  }

  // Applies ops, or undoes or redoes the latest change, and writes the result as the next draft. The version check
  // also guards the stacks: they change only together with the draft. An AI suggestion that is applied names itself
  // in suggestion; check and mark are its hooks (see ontology-suggest.mjs).
  async function changeOntology(domainId, domain, actor, payload, via, { suggestion, check, mark } = {}) {
    const { operationId, expectedVersion, ops } = payload;
    if (!Number.isSafeInteger(expectedVersion)) fail('BAD_REQUEST');
    const scope = domainScope(domainId);
    const fingerprint = modelRevision({ expectedVersion, via, ...(via === 'ops' ? { ops: ops ?? null } : {}),
      ...(suggestion ? { suggestion } : {}) });
    const respond = async ({ change, ...result }) => {
      const { inverse, ops: _, ...described } = JSON.parse(await store.getArtifact(scope, 'ontology-change', change));
      return { ...result, change: { id: change, ...described } };
    };
    const state = await read(domainId);
    const previous = replay(state, operationId, fingerprint);
    if (previous) return respond(previous);
    check?.(state, (state.draft ?? state.approved)?.revision);
    if (expectedVersion !== state.version) fail('REVISION_CONFLICT');
    const base = state.draft ?? state.approved;
    if (!base) fail('WORKFLOW_CONFLICT');
    const model = await getModel(domainId, base.revision);
    let entry;
    let change;
    let next;
    if (via === 'ops') {
      const applied = applyOperations(model, ops);
      next = applied.model;
      change = { ops, inverse: inverseOf(model, next), summary: applied.summary, warnings: applied.warnings,
        ...(suggestion ? { suggestion } : {}) };
    } else {
      entry = changesOf(state)[via].at(-1);
      if (!entry) fail('ONTOLOGY_HISTORY_EMPTY');
      change = JSON.parse(await store.getArtifact(scope, 'ontology-change', entry.change));
      next = via === 'undo' ? applyInverse(model, change.inverse) : applyOperations(model, change.ops).model;
    }
    checkDimension(domain, next);
    const revision = await putModel(domainId, next);
    const id = entry?.change ?? modelRevision(change);
    if (!entry) await store.putArtifact(scope, 'ontology-change', id, canonicalJson(change));
    return respond(await setDraft(domainId, actor, payload, revision, via, { fingerprint, record(current, at) {
      check?.(current, base.revision);
      // setDraft has moved the draft on; the stacks still end at the revision the change started from.
      const { undo, redo } = changesOf(current, base.revision);
      const [from, to] = via === 'redo' ? [redo, undo] : [undo, redo];
      if (via === 'ops') {
        undo.push({ change: id, before: base.revision, after: revision, actor, at, count: ops.length,
          summary: change.summary.slice(0, 5), ...(suggestion ? { suggestion } : {}) });
        redo.length = 0;
      } else {
        to.push(from.pop());
      }
      current.ontologyChanges = { revision, undo: undo.slice(-changeLimit), redo: redo.slice(-changeLimit) };
      return { change: id, history: { undo: current.ontologyChanges.undo.length, redo: current.ontologyChanges.redo.length },
        ...mark?.(current, at, id) };
    } }));
  }

  return {
    domains: () => Object.keys(domains),
    config: domainId => domains[domainId],
    getModel,
    syncAccess: syncContextAccess,
    bootstrap,
    guarded,
    draft: draftFor,
    recordTrial,
    trials,
    recordGate,
    setQualityGate: gate => { qualityGate = gate; },
    recordRuleRun,
    ruleRuns,
    ruleRun,
    recordEvaluationRun,
    evaluationRuns,
    evaluationRun,
    // Every scope value of the Context now, for rule samples.
    plants: async domainId => (await resolve(domainId)).domain.plants ?? [],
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
