import { createHash, randomUUID } from 'node:crypto';
import { createS3Store } from '../sources/aws.mjs';
import { fail, SageError } from '../errors.mjs';
import { validateMapping } from '../ontology/mapping.mjs';

const digestPattern = /^[a-f0-9]{64}$/;
const idPattern = /^[a-z0-9][a-z0-9.-]{0,127}$/;
const operationPattern = /^[a-z0-9][a-z0-9._-]{0,127}$/;
const sha256 = value => createHash('sha256').update(value).digest('hex');
const digestJson = value => sha256(JSON.stringify(value));
const initialState = () => ({ revision: 0, pending: null, reports: [], operations: {}, invalidatedReportId: null });
const maxReports = 256;
const maxOperations = 512;

function candidateScopes(config, catalog) {
  const invalid = () => { throw new Error('Invalid T6 candidate configuration'); };
  let entries;
  try {
    entries = JSON.parse(config);
  } catch {
    invalid();
  }
  if (!Array.isArray(entries) || entries.length < 1 || entries.length > 16) invalid();
  const scopes = new Map();
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object' || Object.keys(entry).length !== 6) invalid();
    const { domainId, plant, candidateId, sourceId, sampleIds, defaultSampleId } = entry;
    const domain = catalog.domains.find(({ id }) => id === domainId);
    const key = domainId + '/' + candidateId;
    if (!domain?.plants.includes(plant) || ![candidateId, sourceId].every(id => typeof id === 'string' && idPattern.test(id))
      || !Array.isArray(sampleIds) || !sampleIds.length || sampleIds.length > 16
      || !sampleIds.every(id => typeof id === 'string' && idPattern.test(id))
      || new Set(sampleIds).size !== sampleIds.length || !sampleIds.includes(defaultSampleId)
      || scopes.has(key) || domain.candidates.some(({ id }) => id === candidateId)) invalid();
    scopes.set(key, { domainId, plant, candidateId, sourceId, sampleIds, defaultSampleId });
  }
  return scopes;
}

// Reuse the conditional S3 store. Every candidate gets its own state key and artifact namespace.
const storageScope = ({ domainId, plant, candidateId }) => ({ domainId, plant: plant + '/' + candidateId });
const link = (scope, path) => path + '?' + new URLSearchParams({ context: scope.domainId });
const reportError = (code, message) => ({ code, message });
const emptySample = () => reportError('EMPTY_SAMPLE', '该范围未读到资质记录。');
const noTargets = () => reportError('NO_TARGETS', 'SHACL 未覆盖本次资质样本。');
const errorDetails = error => {
  switch (error?.code) {
    case 'T6_SOURCE_UNREADABLE':
    case 'INVALID_MAPPING_BINDING':
      return reportError('SOURCE_UNAVAILABLE', 'T4 来源不可读或修订和列与封存映射不匹配。');
    case 'VALIDATION_INPUT_UNAVAILABLE':
      return reportError(error.code, '当前候选缺少可用于校验的 T5 封存制品。');
    case 'VALIDATION_STALE':
      return reportError(error.code, '校验运行期间候选输入已变化。');
    case 'EMPTY_SAMPLE':
    case 'T6_SAMPLE_EMPTY':
      return emptySample();
    case 'NO_TARGETS':
    case 'T6_NO_TARGETS':
      return noTargets();
    case 'T6_SAMPLE_STRUCTURE':
      return reportError(error.code, '来源表或样本字段与资质结构约定不匹配。');
    case 'T6_SAMPLE_LIMIT':
      return reportError(error.code, '该快照超出本次校验的记录上限。');
    case 'T6_ARTIFACT_INVALID':
      return reportError(error.code, '封存的本体或映射与资质目标和规则不匹配。');
    default:
      return reportError('VALIDATION_UNAVAILABLE', '无法完成样本读取或 SHACL 校验。');
  }
};

export function configureValidation(env, catalog, t4, t5, { store, sampler, validator, rulesSha256,
  now = Date.now, leaseMs = 120_000 } = {}) {
  const { SAGE_T6_BUCKET: bucket, SAGE_T6_CANDIDATES_JSON: config } = env;
  if (!bucket && !config) return null;
  if (!bucket || !config || !t4 || !t5) throw new Error('T6 requires storage, candidates, T4 and T5');
  const scopes = candidateScopes(config, catalog);
  store ??= createS3Store({ bucket, prefix: 't6', initialState });
  let adapters;
  async function dependencies() {
    if (sampler && validator && rulesSha256) return { sampler, validator, rulesSha256 };
    adapters ??= Promise.all([import('./sample.mjs'), import('./rdf4j.mjs')])
      .then(([sample, rdf]) => ({
        sampler: sample.createQualificationSampler({ env }),
        validator: rdf.createShaclValidator({ env }),
        rulesSha256: rdf.SHACL_RULES_SHA256
      }));
    return adapters;
  }

  async function materials(scope) {
    const context = { domainId: scope.domainId, plant: scope.plant, plants: [scope.plant] };
    const [{ source, sha256: sourceSha256 }, sealed] = await Promise.all([
      t4({ ...context, action: 't6.source', resourceId: scope.sourceId }),
      t5({ ...context, action: 't6.sealed', candidateId: scope.candidateId })
    ]);
    const { revision, artifact, mapping } = sealed;
    const binding = mapping.bindings?.find(item => item.sourceId === source.id);
    if (!binding || binding.sourceRevision !== source.sourceRevision
      || binding.columns.some(name => !source.scan.columns.some(column => column.name === name))) fail('INVALID_MAPPING_BINDING');
    const extras = await Promise.all(mapping.bindings.filter(item => item !== binding).map(async item => {
      const { source: registered, sha256 } = await t4({ ...context, action: 't6.source', resourceId: item.sourceId });
      if (registered.sourceRevision !== item.sourceRevision
        || item.columns.some(name => !registered.scan.columns.some(column => column.name === name))) fail('INVALID_MAPPING_BINDING');
      return { id: registered.id, database: registered.database, table: registered.table, revision: registered.sourceRevision,
        sha256, columns: item.columns };
    }));
    if (extras.length) validateMapping(sealed.mappingTurtle, [{ id: source.id, database: source.database, table: source.table,
      columns: binding.columns }, ...extras]);
    const artifactHref = link(scope, '/advanced/ontologies/workspaces/' + scope.plant + '/artifacts/' + artifact.sha256);
    return { source, sealed, refs: {
      source: { id: source.id, revision: source.sourceRevision, sha256: sourceSha256, database: source.database,
        table: source.table, href: link(scope, '/advanced/sources/glue/' + source.id) },
      ontology: { revision, sha256: artifact.sha256, href: artifactHref },
      mapping: { revision: mapping.revision, sha256: mapping.sha256, href: artifactHref },
      ...(extras.length && { additionalSources: extras })
    } };
  }

  function materialKey(scope, refs, sampleId, ruleDigest) {
    return digestJson([scope.domainId, scope.plant, scope.candidateId, refs, sampleId, ruleDigest]);
  }

  async function capture(scope, source, sampleId, sampleSource, audit) {
    const sample = await sampleSource({ domainId: scope.domainId, plant: scope.plant, source, sampleId }, audit);
    const { evidence, rows } = sample;
    const { snapshotId, snapshotAt, queriedAt, sampleLimit, sampleCount, sampleSha256, queryExecutionId } = evidence;
    if (evidence.domainId !== scope.domainId || evidence.plant !== scope.plant || evidence.sourceId !== source.id
      || evidence.sourceRevision !== source.sourceRevision || evidence.database !== source.database || evidence.table !== source.table
      || snapshotId !== sampleId || typeof snapshotAt !== 'string' || !Number.isFinite(Date.parse(snapshotAt))
      || typeof queriedAt !== 'string' || !Number.isFinite(Date.parse(queriedAt)) || !digestPattern.test(sampleSha256)
      || !Array.isArray(rows) || !Number.isSafeInteger(sampleLimit) || sampleLimit < 1 || sampleLimit > 100
      || typeof queryExecutionId !== 'string' || !queryExecutionId
      || sampleCount !== rows.length || sampleCount > sampleLimit) fail('VALIDATION_UNAVAILABLE');
    return { sample, count: sampleCount, evidence: { id: sampleId, snapshotId, snapshotAt, sampledAt: queriedAt,
      dataSha256: sampleSha256, range: { plant: scope.plant, limit: sampleLimit }, queryExecutionId } };
  }

  const sampleKey = ({ id, snapshotId, snapshotAt, dataSha256, range }) => digestJson([id, snapshotId, snapshotAt, dataSha256, range]);

  async function readReport(scope, reportId) {
    const bytes = await store.getArtifact(storageScope(scope), 'reports', reportId);
    if (sha256(bytes) !== reportId) fail('TOOL_UNAVAILABLE');
    const report = JSON.parse(bytes);
    if (report.plant !== scope.plant || report.domainId !== scope.domainId || report.candidateId !== scope.candidateId) {
      fail('TOOL_UNAVAILABLE');
    }
    return { reportId, ...report };
  }

  async function candidateView(scope, state, checkCurrent = true) {
    const { candidateId, plant, sampleIds, defaultSampleId } = scope;
    const { revision, pending, reports: [latestReport = null] } = state;
    let gateStatus = pending ? (pending.expiresAt > now() ? 'running' : 'stale') : (latestReport?.status ?? 'missing');
    if (latestReport && state.invalidatedReportId === latestReport.reportId && !pending) gateStatus = 'stale';
    if (checkCurrent && gateStatus === 'passed') {
      try {
        const { refs } = await materials(scope);
        const { rulesSha256: digest } = await dependencies();
        if (!sampleIds.includes(latestReport.sampleId)
          || materialKey(scope, refs, latestReport.sampleId, digest) !== latestReport.materialSha256) gateStatus = 'stale';
      } catch {
        gateStatus = 'stale';
      }
    }
    return { candidateId, plant, revision, sampleIds, defaultSampleId, latestReport, gateStatus };
  }

  async function buildReport(scope, attempt, probes) {
    const { revision, sampleId } = attempt;
    const { domainId, plant, candidateId } = scope;
    const report = { schemaVersion: 1, domainId, plant, candidateId, revision, sampleId,
      status: 'error', checkedAt: null, sampleCount: null, targetCount: null, input: null, materialSha256: null,
      violations: [], error: null };
    let lastProbe;
    try {
      const { sampler, validator, rulesSha256: digest } = await dependencies();
      if (!digestPattern.test(digest)) fail('VALIDATION_UNAVAILABLE');
      const { source, sealed, refs } = await materials(scope);
      report.materialSha256 = materialKey(scope, refs, sampleId, digest);
      report.input = { ...refs, sample: null, rules: { sha256: digest } };
      const captured = await capture(scope, source, sampleId, sampler, probe => {
        lastProbe = probe;
        probes(probe);
      });
      report.sampleCount = captured.count;
      report.input.sample = captured.evidence;
      if (captured.count === 0) fail('EMPTY_SAMPLE');
      const result = await validator({ sample: captured.sample, owlBytes: sealed.owlBytes,
        owlSha256: refs.ontology.sha256, mappingTurtle: sealed.mappingTurtle, mappingSha256: refs.mapping.sha256 });
      if (result.rulesSha256 !== digest || !Number.isSafeInteger(result.targetCount) || result.targetCount < 0
        || typeof result.conforms !== 'boolean' || !Array.isArray(result.issues)
        || result.conforms !== (result.issues.length === 0)) fail('VALIDATION_UNAVAILABLE');
      report.targetCount = result.targetCount;
      if (result.targetCount !== captured.count) fail('NO_TARGETS');
      const refreshed = await materials(scope);
      if (materialKey(scope, refreshed.refs, sampleId, digest) !== report.materialSha256) fail('VALIDATION_STALE');
      report.violations = result.issues.map(issue => ({
        object: issue.object, field: issue.path, rule: issue.rule, sourceField: issue.sourceField,
        sourceHref: refs.source.href, termHref: refs.ontology.href
      }));
      report.status = result.conforms ? 'passed' : 'failed';
    } catch (error) {
      report.error = errorDetails(error);
      if (report.error.code === 'EMPTY_SAMPLE') report.sampleCount = 0;
      if (report.input && !report.input.sample && lastProbe) {
        report.input.sample = { id: sampleId, snapshotId: sampleId, range: { plant: scope.plant },
          queryExecutionId: lastProbe.queryExecutionId };
      }
    }
    report.checkedAt = new Date(now()).toISOString();
    return report;
  }

  async function reserve(scope, actor, payload) {
    const { operationId, expectedRevision, sampleId = scope.defaultSampleId } = payload;
    if (typeof operationId !== 'string' || !operationPattern.test(operationId)
      || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0 || !scope.sampleIds.includes(sampleId)) {
      fail('BAD_REQUEST');
    }
    const key = digestJson([actor.issuer, actor.subject, operationId]);
    const fingerprint = digestJson([expectedRevision, sampleId]);
    const storage = storageScope(scope);
    for (let attempt = 0; attempt < 4; attempt++) {
      const { state, etag } = await store.load(storage);
      const operation = state.operations[key];
      if (operation && operation.fingerprint !== fingerprint) fail('OPERATION_CONFLICT');
      if (operation?.reportId) {
        return { candidate: await candidateView(scope, state), report: await readReport(scope, operation.reportId), replayed: true };
      }
      if (operation?.abandoned) fail('REVISION_CONFLICT');
      const pending = state.pending;
      if (pending?.expiresAt > now()) fail('VALIDATION_BUSY');
      const retry = pending?.key === key;
      if (!retry && state.revision !== expectedRevision) fail('REVISION_CONFLICT');
      if (!retry && (state.reports.length >= maxReports || Object.keys(state.operations).length >= maxOperations)) {
        fail('LIMIT_EXCEEDED');
      }
      if (pending && !retry) state.operations[pending.key].abandoned = true;
      if (!retry) {
        state.revision++;
        state.operations[key] = { fingerprint };
      }
      state.pending = { key, sampleId, revision: state.revision, leaseId: randomUUID(), expiresAt: now() + leaseMs };
      if (await store.save(storage, etag, state)) return { attempt: state.pending };
    }
    fail('REVISION_CONFLICT');
  }

  async function finish(scope, attempt, report) {
    const storage = storageScope(scope);
    const bytes = JSON.stringify(report);
    const reportId = sha256(bytes);
    const ref = { reportId, revision: report.revision, sampleId: report.sampleId, status: report.status,
      checkedAt: report.checkedAt, sampleCount: report.sampleCount, targetCount: report.targetCount,
      violationCount: report.violations.length,
      materialSha256: report.materialSha256 };
    await store.putArtifact(storage, 'reports', reportId, bytes);
    for (let retry = 0; retry < 4; retry++) {
      const { state, etag } = await store.load(storage);
      const operation = state.operations[attempt.key];
      if (operation?.reportId) {
        return { candidate: await candidateView(scope, state), report: await readReport(scope, operation.reportId), replayed: true };
      }
      if (state.pending?.leaseId !== attempt.leaseId || state.pending.expiresAt <= now()) fail('REVISION_CONFLICT');
      state.pending = null;
      operation.reportId = reportId;
      state.reports.unshift(ref);
      if (await store.save(storage, etag, state)) {
        return { candidate: await candidateView(scope, state, false), report: { reportId, ...report } };
      }
    }
    fail('REVISION_CONFLICT');
  }

  async function checkGate(scope, loaded, probes) {
    const { state } = loaded;
    const [latest] = state.reports;
    if (state.pending) fail(state.pending.expiresAt > now() ? 'VALIDATION_BUSY' : 'VALIDATION_STALE');
    if (!latest) fail('VALIDATION_REQUIRED');
    if (state.invalidatedReportId === latest.reportId) fail('VALIDATION_STALE');
    if (latest.status !== 'passed') fail('VALIDATION_FAILED');
    const report = await readReport(scope, latest.reportId);
    try {
      const { sampler, rulesSha256: digest } = await dependencies();
      const { sampleId, input } = report;
      if (report.status !== 'passed' || report.revision !== state.revision || !input?.sample || !scope.sampleIds.includes(sampleId)) {
        fail('VALIDATION_STALE');
      }
      const { source, refs } = await materials(scope);
      if (materialKey(scope, refs, sampleId, digest) !== report.materialSha256) fail('VALIDATION_STALE');
      const captured = await capture(scope, source, sampleId, sampler, probes);
      if (!captured.count || sampleKey(captured.evidence) !== sampleKey(input.sample)) fail('VALIDATION_STALE');
      const refreshed = await materials(scope);
      if (materialKey(scope, refreshed.refs, sampleId, digest) !== report.materialSha256
        || (await store.load(storageScope(scope))).etag !== loaded.etag) fail('VALIDATION_STALE');
      return { reportId: latest.reportId, revision: state.revision, materialSha256: report.materialSha256,
        dataSha256: captured.evidence.dataSha256, report };
    } catch {
      // A report observed against changed or unavailable inputs stays stale, even
      // if a later request sees the old contents. Never invalidate a newer batch.
      state.invalidatedReportId = latest.reportId;
      await store.save(storageScope(scope), loaded.etag, state);
      fail('VALIDATION_STALE');
    }
  }

  async function list(domainId, plants) {
    const visible = [...scopes.values()].filter(scope => scope.domainId === domainId && plants.includes(scope.plant));
    try {
      return await Promise.all(visible.map(async scope => candidateView(scope, (await store.load(storageScope(scope))).state)));
    } catch {
      fail('TOOL_UNAVAILABLE');
    }
  }

  async function handle({ scope, action, actor, payload, reportId, probes, auditResult }) {
    try {
      if (action === 'validation.run') {
        const reserved = await reserve(scope, actor, payload);
        const result = reserved.attempt
          ? await finish(scope, reserved.attempt, await buildReport(scope, reserved.attempt, probes))
          : reserved;
        auditResult({ plant: scope.plant, reportId: result.report.reportId, revision: result.report.revision,
          sampleCount: result.report.sampleCount, status: result.report.status, sampleId: result.report.sampleId,
          rulesSha256: result.report.input?.rules.sha256 });
        return result;
      }
      const loaded = await store.load(storageScope(scope));
      if (action === 'release.publish') {
        const { report, ...gate } = await checkGate(scope, loaded, probes);
        auditResult({ ...gate, plant: scope.plant, gate: 'passed' });
        return;
      }
      if (action === 'validation.report') {
        if (!digestPattern.test(reportId) || !loaded.state.reports.some(ref => ref.reportId === reportId)) fail('NOT_FOUND');
        return { report: await readReport(scope, reportId) };
      }
      return { candidate: await candidateView(scope, loaded.state),
        ...(action === 'validation.candidate' && { batches: loaded.state.reports }) };
    } catch (error) {
      if (error instanceof SageError) throw error;
      fail('TOOL_UNAVAILABLE');
    }
  }

  const managedDomains = new Set([...scopes.values()].map(scope => scope.domainId));
  return { scope: (domainId, candidateId) => scopes.get(domainId + '/' + candidateId),
    managesDomain: domainId => managedDomains.has(domainId), list, handle,
    async liveGate(scope, probes = () => {}) {
      if (scopes.get(scope.domainId + '/' + scope.candidateId) !== scope) fail('VALIDATION_REQUIRED');
      try {
        return await checkGate(scope, await store.load(storageScope(scope)), probes);
      } catch (error) {
        if (error instanceof SageError) throw error;
        fail('TOOL_UNAVAILABLE');
      }
    } };
}
