import { contentDigest, checkManifest } from './registry.mjs';
import { fail, T4Error } from './t4-aws.mjs';
import { sha256 } from './t6-sample.mjs';
import { checkInventoryMapping, inventoryColumns, inventoryQuery, inventoryRows, inventorySqlBindings, reconcile } from './t8-prepare-inventory.mjs';
import { supplyColumns, supplyOperation, supplyRows, supplySqlBindings, supplyRuntime } from './t9-supply.mjs';
import { configDigest, createOntopAdapter, defaultOntopOrigin, ontopVersion } from './t8-prepare-ontop.mjs';

const digest = /^[a-f0-9]{64}$/;
const id = /^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/;
const operation = 't8-inventory-v1';
const defaultBasis = 'stock-and-scheduled-receipts';
const bases = ['stock', defaultBasis];
const hasFields = (value, fields) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).every(key => fields.includes(key));
const matches = (value, pattern) => typeof value === 'string' && pattern.test(value);
const revisionNumber = value => Number.isSafeInteger(value) && value > 0;
const dateTime = value => typeof value === 'string' && Number.isFinite(Date.parse(value));
const artifact = (uri, revision, sha256, mediaType = 'application/json') => ({ uri, revision: String(revision), sha256, mediaType });
const ident = identity => identity && ({ issuer: identity.issuer, subject: identity.subject });
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const scopePath = ({ domainId, plant, candidateId }) => domainId + '/' + plant + '/' + candidateId;
const regressionDigest = ({ ranAt, requestId, ...result }) => configDigest(result);

function configuration(json, t6) {
  try {
    const entries = JSON.parse(json);
    const keys = new Set();
    if (!Array.isArray(entries) || !entries.length) throw new Error();
    return entries.map(entry => {
      const { domainId, plant, candidateId, sopId, sopRevision, supplySourceId, availableBasis } = entry;
      const t6Scope = t6?.scope(domainId, candidateId);
      const key = scopePath(entry);
      if (!hasFields(entry, ['domainId', 'plant', 'candidateId', 'sopId', 'sopRevision', 'supplySourceId', 'availableBasis'])
        || domainId !== 'replenishment' || !matches(candidateId, id) || !matches(sopId, id)
        || (availableBasis !== undefined && !bases.includes(availableBasis))
        || (supplySourceId !== undefined && !matches(supplySourceId, id))
        || (sopRevision !== undefined && !revisionNumber(sopRevision)) || t6Scope?.plant !== plant || keys.has(key)) {
        throw new Error();
      }
      keys.add(key);
      return Object.freeze({ ...entry, t6Scope });
    });
  } catch {
    throw new Error('Invalid T8 preparation bindings');
  }
}

function sealedEvidence(sealed) {
  const { revision, artifact: owl, mapping, review, author, submission } = sealed;
  const { version } = review ?? {};
  if (!revisionNumber(revision) || !owl || !mapping || !review || !submission
    || !author?.issuer || !author.subject || !review.reviewer?.issuer || !review.reviewer.subject
    || same(ident(author), ident(review.reviewer)) || review.decision !== 'approved' || !dateTime(review.reviewedAt)
    || !review.authorIri || !review.reviewerIri || review.authorIri === review.reviewerIri
    || review.authorIri !== submission.authorIri || !revisionNumber(review.submitRevision)
    || review.submitRevision !== submission.revision || revision <= submission.revision
    || !Array.isArray(review.pendingIris) || !review.pendingIris.length
    || !same(review.pendingIris, submission.pendingIris) || !Array.isArray(review.approvalIris)
    || review.approvalIris.length !== review.pendingIris.length || new Set(review.approvalIris).size !== review.approvalIris.length
    || !review.approvalIris.every(value => typeof value === 'string' && URL.canParse(value))
    || !same(review.approvalIris, owl.approvalIris) || version?.editable !== false || version.project !== owl.project
    || version.versionId !== owl.versionId || version.shardName !== 'version-' + owl.versionId
    || version.shardName !== owl.shardName || version.repositoryId !== owl.repository || owl.repository !== owl.shardName
    || owl.mappingRevision !== mapping.revision || !revisionNumber(mapping.revision) || mapping.revision >= submission.revision
    || owl.mediaType !== 'application/rdf+xml' || !Buffer.isBuffer(sealed.owlBytes)
    || owl.byteLength !== sealed.owlBytes.length || !owl.byteLength || !matches(owl.sha256, digest)
    || sha256(sealed.owlBytes) !== owl.sha256 || typeof sealed.mappingTurtle !== 'string'
    || !matches(mapping.sha256, digest) || sha256(sealed.mappingTurtle) !== mapping.sha256) fail('RELEASE_STALE');
  return { revision, owl, mapping, applicant: ident(author), reviewer: ident(review.reviewer), review, submission };
}

function readSource(binding, { source, sha256: bindingSha256 }, plant) {
  if (source.id !== binding.sourceId || source.plant !== plant || source.sourceRevision !== binding.sourceRevision
    || !source.scan.readable || !source.scan.columns.some(({ name }) => name === 'plant_id')
    || !matches(bindingSha256, digest) || sha256(JSON.stringify(source)) !== bindingSha256
    || !binding.columns.every(column => source.scan.columns.some(item => item.name === column))) fail('RELEASE_STALE');
  return { id: source.id, revision: source.sourceRevision, database: source.database, table: source.table,
    columns: binding.columns, sha256: bindingSha256 };
}

function engineConfig({ source, scope, approvalSha256, owlSha256, mappingSha256, availableBasis = defaultBasis }) {
  const queryScope = { plant: scope.plants[0], snapshotId: scope.snapshotId, dataAsOf: scope.dataAsOf };
  return { engineVersion: ontopVersion, operation, ...queryScope, database: source.database, table: source.table,
    bindingSha256: source.sha256, querySha256: sha256(inventoryQuery(queryScope)), availableBasis,
    approvalSha256, owlSha256, mappingSha256 };
}

function toolEvidence(manifest, tool) {
  const { snapshotId, dataAsOf } = manifest.scope;
  return { toolId: tool.id, toolKind: tool.kind, revision: tool.revision, snapshotId, dataAsOf };
}

export function configureT8Preparation(env, { t4, t5, t6, t7 }, { ontop, fetcher = fetch,
  now = () => new Date().toISOString() } = {}) {
  if (!env.SAGE_T8_BINDINGS_JSON) return null;
  if (!t4 || !t5 || !t6?.liveGate || !t7?.queryRelease || !t7.releaseBinding) throw new Error('T8 requires T4 through T7');
  const scopes = configuration(env.SAGE_T8_BINDINGS_JSON, t6);
  const cubeOrigin = env.SAGE_T8_CUBE_URL;
  if (cubeOrigin) {
    const url = new URL(cubeOrigin);
    if (!['http:', 'https:'].includes(url.protocol) || url.pathname !== '/' || url.username || url.password || url.search || url.hash) {
      throw new Error('Invalid T8 Cube origin');
    }
  }
  ontop ??= createOntopAdapter(env.SAGE_T8_ONTOP_URL ?? defaultOntopOrigin, fetcher);

  function selected(scope) {
    const configured = scopes.find(item => scopePath(item) === scopePath(scope));
    if (!configured) fail('NOT_FOUND');
    return configured;
  }

  async function current(scope) {
    const context = { domainId: scope.domainId, plant: scope.plant, plants: [scope.plant] };
    const availableBasis = scope.availableBasis ?? defaultBasis;
    const [sealed, cube, { managedSops }] = await Promise.all([
      t5({ ...context, action: 't8.sealed', candidateId: scope.candidateId }),
      t7.releaseBinding(scope.domainId, scope.plant, availableBasis === 'stock' ? 'published' : 'draft'),
      t4({ ...context, action: 'sources.read' })
    ]);
    const approved = sealedEvidence(sealed);
    const qualificationId = scope.t6Scope.sourceId;
    if (cube.availableBasis !== availableBasis || !matches(cube.revision, digest) || !matches(cube.definitionSha256, digest)
      || !Array.isArray(approved.mapping.bindings) || approved.mapping.bindings.length !== 2
      || cube.source.id === qualificationId) fail('RELEASE_STALE');
    const inventoryBinding = approved.mapping.bindings.find(binding => binding.sourceId === cube.source.id);
    const qualificationBinding = approved.mapping.bindings.find(binding => binding.sourceId === qualificationId);
    if (!inventoryBinding || !qualificationBinding || !same(inventoryBinding.columns, inventoryColumns)) fail('INVALID_MAPPING_BINDING');
    const releaseSop = managedSops.find(item => item.id === scope.sopId && item.plant === scope.plant);
    if (!releaseSop || (scope.sopRevision !== undefined && scope.sopRevision !== releaseSop.revision)) fail('RELEASE_STALE');
    const [qualificationSource, sopData, supplySource] = await Promise.all([
      t4({ ...context, action: 't6.source', resourceId: qualificationId }),
      t4({ ...context, action: 'sops.revision', resourceId: scope.sopId, revision: releaseSop.revision }),
      scope.supplySourceId && t4({ ...context, action: 't6.source', resourceId: scope.supplySourceId })
    ]);
    const source = readSource(inventoryBinding, cube, scope.plant);
    const qualification = readSource(qualificationBinding, qualificationSource, scope.plant);
    const { sop, manifest: sopManifest } = sopData;
    const sopRef = sopManifest.sops.find(item => item.id === sop.id && item.revision === sop.revision);
    if (sop.id !== scope.sopId || sop.plant !== scope.plant || sop.revision !== releaseSop.revision
      || !sopRef || sopManifest.domainId !== scope.domainId || sopManifest.plant !== scope.plant
      || sop.contentSha256 !== releaseSop.contentSha256 || sha256(sop.text) !== sop.contentSha256
      || sopRef.clausesSha256 !== configDigest(sop.clauses)) fail('RELEASE_STALE');
    const supply = supplySource && readSource({ sourceId: scope.supplySourceId,
      sourceRevision: supplySource.source.sourceRevision, columns: supplyColumns }, supplySource, scope.plant);
    if (supply && (supply.id === source.id || supply.id === qualification.id
      || !sop.clauses.some(clause => clause.number === '4.2'))) fail('RELEASE_STALE');
    const proof = {
      scope: { plants: [scope.plant], snapshotId: cube.snapshot.id, dataAsOf: cube.snapshot.dataAsOf,
        recordSet: '工厂、组件、单一库存快照' },
      qualification, source, ...(supply ? { supply } : {}), approvalSha256: configDigest(approved), approved,
      sop: { id: sop.id, revision: sop.revision, sha256: sop.contentSha256,
        manifestId: sop.manifestId, clausesSha256: sopRef.clausesSha256, clauses: sop.clauses.map(clause => clause.number) },
      cube: { revision: cube.revision, definitionSha256: cube.definitionSha256,
        ...(availableBasis === 'stock' ? { availableBasis } : {}) }
    };
    return { proof, sealed };
  }

  async function compare(scope, material, requestId) {
    const { proof, sealed } = material;
    const config = engineConfig({ source: proof.source, scope: proof.scope, approvalSha256: proof.approvalSha256,
      owlSha256: proof.approved.owl.sha256, mappingSha256: proof.approved.mapping.sha256,
      availableBasis: proof.cube.availableBasis });
    const ontopRevision = configDigest(config);
    const query = { revision: proof.cube.revision, source: proof.source, plant: scope.plant,
      snapshotId: proof.scope.snapshotId, dataAsOf: proof.scope.dataAsOf, originOverride: config.availableBasis === 'stock' ? undefined : cubeOrigin, requestId };
    const supply = proof.supply && supplyRuntime(proof.supply, proof.scope, proof.sop);
    const outcomes = await Promise.allSettled([
      t7.queryRelease(query),
      t7.queryRelease({ ...query, groupBy: 'component' }),
      ontop({ config, revision: ontopRevision, owlBytes: sealed.owlBytes, mappingTurtle: sealed.mappingTurtle, lane: 'prepare', requestId })
    ]);
    for (const outcome of outcomes) {
      if (outcome.status === 'rejected') throw outcome.reason;
    }
    const [summary, byComponent, result] = outcomes.map(({ value }) => value);
    let details;
    try {
      details = inventoryRows(result, config, config.availableBasis);
    } catch (error) {
      const sample = result?.results?.bindings?.[0];
      const terms = Object.fromEntries(['row', 'plant', 'snapshotId', 'snapshotAt', 'component', 'stock', 'receipts', 'demand']
        .map(key => {
          const term = sample?.[key];
          const datatype = term?.datatype;
          const standard = /^http:\/\/www\.w3\.org\/2001\/XMLSchema#[A-Za-z]+$/.test(datatype) ? datatype : undefined;
          return [key, { kind: ['literal', 'uri', 'bnode'].includes(term?.type) ? term.type : undefined, datatype: standard }];
        }));
      console.warn(JSON.stringify({ event: 'sage.t8.invalid_ontop_result', requestId, terms }));
      throw error;
    }
    const totals = reconcile(scope.plant, summary, byComponent, details);
    const supplyResult = supply && await ontop({ ...supply, lane: 'prepare', requestId });
    return { outcome: 'passed', scope: proof.scope, requestId, ranAt: now(), ontopRevision,
      ...(supply ? { supply: { revision: supply.revision,
        dataSha256: configDigest(supplyRows(supplyResult, supply.config)) } } : {}),
      cubeRevision: proof.cube.revision, inventoryRows: details.length, totals,
      dataSha256: configDigest(details), componentSha256: configDigest([...byComponent].sort((a, b) => a.component.localeCompare(b.component))) };
  }

  function gateEvidence(proof, { report, reportId, materialSha256, revision, dataSha256 }) {
    const input = report?.input;
    const [extra] = input?.additionalSources ?? [];
    if (report?.status !== 'passed' || report.reportId !== reportId || report.materialSha256 !== materialSha256
      || !matches(reportId, digest) || !matches(materialSha256, digest) || !matches(dataSha256, digest)
      || !dateTime(report.checkedAt) || report.revision !== revision || !revisionNumber(report.sampleCount)
      || report.targetCount !== report.sampleCount || !input?.source || !input.ontology || !input.mapping
      || !input.sample?.range || input.source.sha256 !== proof.qualification.sha256 || input.source.id !== proof.qualification.id
      || input.source.revision !== proof.qualification.revision || input.ontology.revision !== proof.approved.revision
      || input.ontology.sha256 !== proof.approved.owl.sha256 || input.mapping.sha256 !== proof.approved.mapping.sha256
      || input.mapping.revision !== proof.approved.mapping.revision || !matches(input.rules?.sha256, digest)
      || !dateTime(input.sample.snapshotAt) || typeof input.sample.snapshotId !== 'string'
      || input.sample.dataSha256 !== dataSha256 || input.sample.range.plant !== proof.scope.plants[0]
      || input.additionalSources?.length !== 1 || !extra || !Object.entries(proof.source).every(([key, value]) => same(extra[key], value))) {
      fail('VALIDATION_STALE');
    }
    return { candidateId: report.candidateId, reportId, materialSha256, revision, dataSha256, checkedAt: report.checkedAt, sample: input.sample,
      sampleCount: report.sampleCount, targetCount: report.targetCount, rulesSha256: input.rules.sha256 };
  }

  function manifestFor(scope, material, validation, regression, proofSha256) {
    const { approved, cube, sop } = material;
    const prefix = '/' + scopePath(scope);
    const cubeModel = artifact('sage://t7/executable/' + cube.revision, cube.revision, cube.revision, 'application/yaml');
    const ontopConfig = artifact('sage://t8-ontop' + prefix + '/' + material.approvalSha256,
      regression.ontopRevision, regression.ontopRevision);
    const cubeConfigSha = configDigest({ source: material.source, scope: material.scope, cube });
    const contractSha = configDigest({ operation, cubeConfigSha, ontopRevision: regression.ontopRevision,
      ...(regression.supply ? { supply: regression.supply } : {}) });
    const supply = regression.supply && {
      id: 'ontop-supply-detail', operationId: supplyOperation, kind: 'ontop', readOnly: true,
      revision: regression.supply.revision,
      config: artifact('sage://t9-supply' + prefix + '/' + material.supply.id + '/' + regression.supply.dataSha256,
        regression.supply.revision, configDigest(regression.supply))
    };
    const validationScope = { plants: [scope.plant], snapshotId: validation.sample.snapshotId,
      dataAsOf: validation.sample.snapshotAt, recordSet: '工厂供应商资质校验样本' };
    const manifest = {
      schemaVersion: 1, kind: 'product', domainId: scope.domainId, releaseId: scope.candidateId,
      state: 'candidate', effectiveAt: null, scope: material.scope,
      snapshot: artifact('sage://t8-snapshot' + prefix + '/' + regression.dataSha256,
        material.scope.snapshotId, regression.dataSha256),
      sources: [material.source, material.qualification, ...(material.supply ? [material.supply] : [])].map(source => ({
        id: source.id, kind: 'glue', database: source.database, table: source.table, plantColumn: 'plant_id',
        columns: [...new Set([...source.columns, 'plant_id'])],
        binding: artifact('sage://t4' + prefix + '/sources/' + source.id + '/' + source.sha256, source.revision, source.sha256)
      })),
      ontology: artifact('sage://t5' + prefix + '/owl/' + approved.owl.sha256,
        approved.revision, approved.owl.sha256, approved.owl.mediaType),
      mapping: artifact('sage://t5' + prefix + '/mapping/' + approved.mapping.sha256,
        approved.mapping.revision, approved.mapping.sha256, 'text/turtle'),
      sops: [{ id: sop.id, clauses: sop.clauses,
        artifact: artifact('sage://t4' + prefix + '/sops/' + sop.id + '/' + sop.manifestId, sop.revision, sop.sha256, 'text/plain') }],
      shacl: artifact('sage://t6/rules/' + validation.rulesSha256, validation.rulesSha256, validation.rulesSha256, 'text/turtle'),
      cubeModel, toolContract: artifact('sage://t8-tool-contract/' + contractSha, operation, contractSha),
      tools: [
        { id: 'cube-replenishment-summary', operationId: 'replenishment-summary', kind: 'cube', readOnly: true,
          revision: cube.revision, config: artifact('sage://t8-cube' + prefix + '/' + cubeConfigSha, cube.revision, cubeConfigSha) },
        { id: 'ontop-component-detail', operationId: 'component-detail', kind: 'ontop', readOnly: true,
          revision: regression.ontopRevision, config: ontopConfig },
        ...(supply ? [supply] : [])
      ],
      t1References: { vocbench: { project: approved.owl.project, sealedShard: approved.owl.shardName,
        revision: approved.owl.versionId, approvalHistoryId: approved.review.approvalIris[0],
        exportSha256: approved.owl.sha256, evidence: 'sage://t5' + prefix + '/approvals/' + material.approvalSha256 } },
      governance: {
        submittedBy: approved.applicant, submittedAt: approved.submission.submittedAt ?? approved.review.reviewedAt,
        approvals: [],
        validation: { engine: 'rdf4j-shacl', ranAt: validation.checkedAt, scope: validationScope, outcome: 'passed',
          report: artifact('sage://t6' + prefix + '/reports/' + validation.reportId, validation.revision, validation.reportId) },
        regression: { ranAt: regression.ranAt, scope: material.scope, outcome: 'passed',
          report: artifact('sage://t8-proof' + prefix + '/' + proofSha256, proofSha256, proofSha256) }
      }
    };
    manifest.contentSha256 = contentDigest(manifest);
    manifest.governance.validation.contentSha256 = manifest.contentSha256;
    manifest.governance.regression.contentSha256 = manifest.contentSha256;
    checkManifest(manifest);
    return manifest;
  }

  async function inspect({ scope: input, prepared, requestId, probes = () => {} }) {
    const scope = selected(input);
    try {
      const material = await current(scope);
      const { proof, sealed } = material;
      const materialSha256 = configDigest(proof);
      if (prepared && materialSha256 !== prepared.evidence.materialSha256) fail('RELEASE_STALE');
      checkInventoryMapping(sealed.mappingTurtle, proof.source, proof.qualification);
      await t4({ domainId: scope.domainId, plants: [scope.plant], action: 't5.mappingSources',
        payload: proof.approved.mapping.bindings, audit: probes });
      const regression = await compare(scope, material, requestId);
      const validation = gateEvidence(proof, await t6.liveGate(scope.t6Scope, probes));
      if (materialSha256 !== configDigest((await current(scope)).proof)) fail('RELEASE_STALE');
      const resultSha256 = regressionDigest(regression);
      if (prepared) {
        const pinned = prepared.evidence;
        if (pinned.resultSha256 !== resultSha256 || regressionDigest(pinned.regression) !== resultSha256
          || !same(pinned.validation, validation) || !same(pinned.materials, proof)) fail('RELEASE_STALE');
        const manifest = manifestFor(scope, proof, validation, pinned.regression, configDigest(pinned));
        if (!same(prepared.manifest, manifest)) fail('RELEASE_STALE');
        return { manifest, evidence: pinned };
      }
      const evidence = { materialSha256, resultSha256, validation, regression, materials: proof };
      return { manifest: manifestFor(scope, proof, validation, regression, configDigest(evidence)), evidence };
    } catch (error) {
      if (error instanceof T4Error) {
        if (prepared && ['NOT_FOUND', 'INVALID_MAPPING_BINDING', 'VALIDATION_INPUT_UNAVAILABLE',
          'RECONCILIATION_FAILED'].includes(error.code)) fail('RELEASE_STALE');
        throw error;
      }
      fail('TOOL_UNAVAILABLE');
    }
  }

  function pinnedScope(manifest, plant) {
    const route = new URL(manifest.ontology.uri);
    const [domainId, releasePlant, candidateId] = route.pathname.slice(1).split('/');
    if (manifest.kind !== 'product' || !same(manifest.scope.plants, [plant]) || route.host !== 't5'
      || domainId !== manifest.domainId || releasePlant !== plant) fail('TOOL_UNAVAILABLE');
    return { domainId, plant, candidateId, plants: [plant] };
  }

  async function pinnedSource(manifest, scope, declared = manifest.sources[0]) {
    const pinned = await t4({ ...scope, action: 't8.pinnedSource', resourceId: declared.id,
      payload: { sha256: declared.binding.sha256, revision: Number(declared.binding.revision) } });
    const { source } = pinned;
    if (source.database !== declared.database || source.table !== declared.table) fail('TOOL_UNAVAILABLE');
    return readSource({ sourceId: declared.id, sourceRevision: Number(declared.binding.revision), columns: declared.columns }, pinned, scope.plant);
  }

  async function readOntop(manifest, scope, source, requestId, readSql) {
    const sealed = await t5({ ...scope, action: 't8.sealed',
      payload: { revision: Number(manifest.ontology.revision), sha256: manifest.ontology.sha256 } });
    const approved = sealedEvidence(sealed);
    if (approved.mapping.sha256 !== manifest.mapping.sha256 || String(approved.mapping.revision) !== manifest.mapping.revision) {
      fail('TOOL_UNAVAILABLE');
    }
    const tool = manifest.tools.find(item => item.kind === 'ontop' && item.operationId === 'component-detail');
    if (!tool || tool.config.sha256 !== tool.revision) fail('TOOL_UNAVAILABLE');
    const config = bases.map(availableBasis => engineConfig({ scope: manifest.scope, source, approvalSha256: configDigest(approved),
      owlSha256: manifest.ontology.sha256, mappingSha256: manifest.mapping.sha256, availableBasis }))
      .find(candidate => configDigest(candidate) === tool.revision);
    if (!config) fail('TOOL_UNAVAILABLE');
    const raw = readSql ? inventorySqlBindings(await readSql(source))
      : await ontop({ config, revision: tool.revision, owlBytes: sealed.owlBytes, mappingTurtle: sealed.mappingTurtle, requestId });
    const rows = inventoryRows(raw, config, config.availableBasis);
    if (configDigest(rows) !== manifest.snapshot.sha256) fail('TOOL_UNAVAILABLE');
    return rows;
  }

  async function queryInventory({ manifest, plant, requestId, readSql }) {
    const scope = pinnedScope(manifest, plant);
    return readOntop(manifest, scope, await pinnedSource(manifest, scope), requestId, readSql);
  }

  async function querySupply({ manifest, plant, requestId, readSql }) {
    const scope = pinnedScope(manifest, plant);
    const tool = manifest.tools.find(item => item.kind === 'ontop' && item.operationId === supplyOperation);
    if (!tool) fail('TOOL_UNAVAILABLE');
    const location = new URL(tool.config.uri);
    const [domainId, releasePlant, candidateId, sourceId, dataSha256] = location.pathname.slice(1).split('/');
    const declared = manifest.sources.find(source => source.id === sourceId);
    if (location.host !== 't9-supply' || domainId !== scope.domainId || releasePlant !== plant
      || candidateId !== scope.candidateId || !matches(dataSha256, digest) || !declared
      || !same(declared.columns, supplyColumns)) fail('TOOL_UNAVAILABLE');
    const [sopRef] = manifest.sops;
    if (manifest.sops.length !== 1 || !sopRef.clauses.includes('4.2')) fail('TOOL_UNAVAILABLE');
    const [source, { sop, manifest: sourceManifest }] = await Promise.all([
      pinnedSource(manifest, scope, declared),
      t4({ ...scope, action: 'sops.revision', resourceId: sopRef.id, revision: Number(sopRef.artifact.revision) })
    ]);
    const ref = sourceManifest.sops.find(item => item.id === sopRef.id && item.revision === sop.revision);
    const clause = sop.clauses.find(item => item.number === '4.2');
    if (!clause || !ref || sourceManifest.domainId !== domainId || sop.plant !== plant || sop.id !== sopRef.id
      || String(sop.revision) !== sopRef.artifact.revision || sop.contentSha256 !== sopRef.artifact.sha256
      || sha256(sop.text) !== sopRef.artifact.sha256 || ref.clausesSha256 !== configDigest(sop.clauses)
      || !sopRef.artifact.uri.endsWith('/sops/' + sop.id + '/' + sourceManifest.id)) fail('TOOL_UNAVAILABLE');
    const runtime = supplyRuntime(source, manifest.scope, { id: sop.id, revision: sop.revision, sha256: sop.contentSha256 });
    if (runtime.revision !== tool.revision || tool.config.revision !== tool.revision
      || configDigest({ revision: runtime.revision, dataSha256 }) !== tool.config.sha256) fail('TOOL_UNAVAILABLE');
    const raw = readSql ? supplySqlBindings(await readSql(source)) : await ontop({ ...runtime, requestId });
    const rows = supplyRows(raw, runtime.config);
    if (configDigest(rows) !== dataSha256) fail('TOOL_UNAVAILABLE');
    return { rows, source: declared.binding, dataSha256,
      sop: { id: sop.id, title: sop.title, revision: String(sop.revision), sha256: sop.contentSha256,
        clause: clause.number, heading: clause.heading, text: clause.text } };
  }

  async function queryMetrics({ manifest, plant, payload, requestId }) {
    if (!hasFields(payload, ['plant', 'snapshotId', 'groupBy', 'component']) || (payload.plant !== undefined && payload.plant !== plant)) {
      fail('BAD_REQUEST');
    }
    const scope = pinnedScope(manifest, plant);
    const { snapshotId, dataAsOf } = manifest.scope;
    if (payload.snapshotId !== undefined && payload.snapshotId !== snapshotId) fail('NOT_FOUND');
    const source = await pinnedSource(manifest, scope);
    const { groupBy = 'plant', component } = payload;
    const revision = manifest.cubeModel.sha256;
    const rows = await t7.queryRelease({ revision, source, plant, snapshotId, dataAsOf, groupBy, component, requestId });
    const { columns: _columns, ...sourceRef } = source;
    return { domainId: scope.domainId, plant, snapshotId, dataAsOf, groupBy,
      view: manifest.state === 'candidate' ? 'draft' : 'published', status: rows.length ? 'answered' : 'no_records', rows,
      provenance: { modelRevision: revision, modelDigest: revision, definitionReleaseId: manifest.releaseId,
        definitionContentSha256: manifest.contentSha256, source: sourceRef, snapshotId, dataAsOf } };
  }

  async function execute({ manifest, plant, question, requestId }) {
    const { dataAsOf } = manifest.scope;
    const component = question.match(/(?:组件|component)\s*([a-z0-9-]{1,40})\b/i)?.[1].toUpperCase();
    if (component) {
      const scope = pinnedScope(manifest, plant);
      const source = await pinnedSource(manifest, scope);
      const rows = await readOntop(manifest, scope, source, requestId);
      const row = rows.find(row => row.component === component);
      const evidence = [toolEvidence(manifest, manifest.tools.find(tool => tool.kind === 'ontop'))];
      if (!row) return { status: 'no_records', answer: '在该工厂和快照未找到该组件记录。', dataAsOf, evidence };
      return { status: 'answered', answer: '组件 ' + component + ' 缺口 ' + row.shortageUnits + ' 件。', dataAsOf, evidence,
        numbers: { stock: row.stockUnits, available: row.availableUnits, demand: row.demandUnits, shortage: row.shortageUnits, unit: '件' } };
    }
    const { rows } = await queryMetrics({ manifest, plant, payload: {}, requestId });
    const evidence = [toolEvidence(manifest, manifest.tools.find(tool => tool.kind === 'cube'))];
    if (!rows.length) return { status: 'no_records', answer: '在该工厂和快照未找到库存记录。', dataAsOf, evidence };
    const [{ shortageComponents: affected, shortageUnits: shortage }] = rows;
    return { status: 'answered', answer: affected + ' 种组件缺料，共缺 ' + shortage + ' 件。', dataAsOf, evidence,
      numbers: { shortage, affected, unit: '件' } };
  }

  return { scopes, prepare: inspect, async verify(input) {
    const { manifest } = await inspect(input);
    if (manifest.contentSha256 !== input.prepared.manifest.contentSha256) fail('RELEASE_STALE');
  }, execute, queryMetrics, queryInventory, querySupply };
}
