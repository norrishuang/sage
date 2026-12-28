import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

function readJson(path) {
  return JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
}

function freeze(value) {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

function orderedJson(value) {
  if (Array.isArray(value)) return '[' + value.map(orderedJson).join(',') + ']';
  if (!value || typeof value !== 'object') return JSON.stringify(value);
  return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + orderedJson(value[key])).join(',') + '}';
}

export function contentDigest(manifest) {
  const { schemaVersion, domainId, scope, snapshot, sources, ontology, mapping, sops, shacl, cubeModel, toolContract, tools } = manifest;
  const body = { schemaVersion, domainId, scope, snapshot, sources, ontology, mapping, sops, shacl, cubeModel, toolContract, tools };
  return createHash('sha256').update(orderedJson(body)).digest('hex');
}

const ajv = new Ajv2020({ strictRequired: false, strictTypes: false });
addFormats(ajv);
const validate = ajv.compile(readJson('../manifest.schema.json'));

export function checkManifest(manifest) {
  if (!validate(manifest)) throw new Error('Invalid release manifest: ' + ajv.errorsText(validate.errors));
  const { effectiveAt, governance, scope, contentSha256 } = manifest;
  const matchesEvidenceScope = evidence => manifest.kind === 'product' && evidence === governance.validation
    ? orderedJson(evidence.scope.plants) === orderedJson(scope.plants)
    : orderedJson(evidence.scope) === orderedJson(scope);
  if (contentDigest(manifest) !== contentSha256
    || governance.approvals.some(({ reviewer, submittedRevisionDigest, decidedAt }) =>
      (reviewer.issuer === governance.submittedBy.issuer && reviewer.subject === governance.submittedBy.subject)
      || submittedRevisionDigest !== contentSha256
      || Date.parse(decidedAt) < Date.parse(governance.submittedAt)
      || (effectiveAt && Date.parse(decidedAt) > Date.parse(effectiveAt))
    )
    || [governance.validation, governance.regression].some(evidence => evidence
      && (evidence.contentSha256 !== contentSha256 || !matchesEvidenceScope(evidence)
        || (effectiveAt && Date.parse(evidence.ranAt) > Date.parse(effectiveAt))))
    || !manifest.sources.every(source => source.columns.includes(source.plantColumn))
    || manifest.tools.some(tool => tool.kind === 'cube' && tool.revision !== manifest.cubeModel.sha256)
    || [manifest.sources, manifest.sops, manifest.tools].some(items =>
      new Set(items.map(item => item.id)).size !== items.length)) {
    throw new Error('Release evidence, scope or artifact revision mismatch');
  }
}

function checkFixtureArtifacts(manifest, artifacts) {
  const { scope, snapshot, sources, ontology, mapping, sops, shacl, cubeModel, toolContract, tools, governance } = manifest;
  if (snapshot.revision !== scope.snapshotId
    || orderedJson(JSON.parse(artifacts[snapshot.uri]).scope) !== orderedJson(scope)) {
    throw new Error('Fixture snapshot scope mismatch');
  }
  const refs = [
    snapshot, ...sources.map(source => source.binding), ontology, mapping, ...sops.map(sop => sop.artifact),
    shacl, cubeModel, toolContract, ...tools.map(tool => tool.config),
    governance.validation?.report, governance.regression?.report
  ].filter(Boolean);
  for (const { uri, sha256 } of refs) {
    if (!Object.hasOwn(artifacts, uri) || createHash('sha256').update(artifacts[uri]).digest('hex') !== sha256) {
      throw new Error('Fixture artifact digest mismatch');
    }
  }
}

const fixtureArtifacts = freeze(readJson('../manifests/artifact-fixtures.json'));

export function fixtureMetadata(manifest, module) {
  if (manifest.kind !== 'fixture') return undefined;
  const read = ref => JSON.parse(fixtureArtifacts[ref.uri] ?? 'null');
  if (module === 'metrics') {
    const model = read(manifest.cubeModel);
    return model && { measure: model.measure, availableBasis: model.availableBasis };
  }
  const ontology = read(manifest.ontology);
  const mapping = read(manifest.mapping);
  return {
    ontology: ontology && { format: ontology.format, rootClass: ontology.rootClass },
    mapping: mapping && { format: mapping.format, plantColumn: mapping.plantColumn }
  };
}

const scopeValue = /^[A-Z][A-Z0-9-]{0,31}$/;
const domainId = /^[a-z][a-z0-9-]{0,63}$/;
const label = value => typeof value === 'string' && value.trim().length > 0 && value.length <= 100;
const aliases = value => Array.isArray(value) && value.length <= 64 && value.every(label);

// Adds deployment-defined business domains and scope values (for example plants or regions) to the catalog.
export function extendCatalog(catalog, json) {
  if (!json) return catalog;
  let extension;
  try { extension = JSON.parse(json); } catch { throw new Error('Domain configuration is invalid'); }
  const plants = extension?.plants ?? [];
  const domains = extension?.domains ?? [];
  if (!Array.isArray(plants) || !Array.isArray(domains)
    || !plants.every(item => scopeValue.test(item?.id) && label(item.name) && aliases(item.aliases ?? []))
    || !domains.every(item => domainId.test(item?.id) && label(item.name) && aliases(item.aliases ?? [])
      && Array.isArray(item.plants) && item.plants.length > 0 && item.plants.every(plant => scopeValue.test(plant))
      && (item.exampleQuestions ?? []).every(question => typeof question === 'string' && question.length <= 200))) {
    throw new Error('Domain configuration is invalid');
  }
  const plantIds = new Set(catalog.plants.map(({ id }) => id));
  const domainIds = new Set(catalog.domains.map(({ id }) => id));
  for (const plant of plants) {
    if (plantIds.has(plant.id)) throw new Error('Domain configuration repeats scope ' + plant.id);
    plantIds.add(plant.id);
  }
  for (const domain of domains) {
    if (domainIds.has(domain.id)) throw new Error('Domain configuration repeats domain ' + domain.id);
    if (!domain.plants.every(plant => plantIds.has(plant))) throw new Error('Domain configuration uses an unknown scope');
    domainIds.add(domain.id);
  }
  return {
    plants: [...catalog.plants, ...plants.map(({ id, name, aliases: names = [] }) => ({ id, name, aliases: names }))],
    domains: [...catalog.domains, ...domains.map(({ id, name, aliases: names = [], plants: scope, exampleQuestions = [] }) => ({
      id, name, plants: scope, aliases: [name, ...names], activeReleaseId: null, candidates: [], exampleQuestions }))]
  };
}

export function loadRegistry({ production = false, domains } = {}) {
  let catalog = readJson('../catalog.json');
  // Question matching recognises every known domain and plant, including those a production catalog leaves out.
  const known = { plants: catalog.plants, domains: catalog.domains };
  if (production) {
    catalog.plants = catalog.plants.filter(({ id }) => id === 'EAST');
    catalog.domains = catalog.domains.filter(({ id }) => id === 'replenishment')
      .map(domain => ({ ...domain, plants: ['EAST'], activeReleaseId: null, candidates: [], exampleQuestions: [] }));
  }
  catalog = extendCatalog(catalog, domains);
  freeze(catalog);
  const byId = items => [...new Map(items.map(item => [item.id, item])).values()];
  const scopeCatalog = freeze({ plants: byId([...known.plants, ...catalog.plants]), domains: byId([...known.domains, ...catalog.domains]) });
  const manifests = new Map();
  for (const domain of catalog.domains) {
    for (const id of [domain.activeReleaseId, ...domain.candidates.map(({ revisionId }) => revisionId)].filter(Boolean)) {
      const manifest = readJson('../manifests/' + id + '.json');
      checkManifest(manifest);
      const expectedState = id === domain.activeReleaseId ? 'effective' : 'candidate';
      if (manifests.has(id) || manifest.releaseId !== id || manifest.domainId !== domain.id
        || manifest.state !== expectedState || !manifest.scope.plants.every(plant => domain.plants.includes(plant))) {
        throw new Error('Release registry scope does not match its manifest');
      }
      if (manifest.kind === 'fixture') checkFixtureArtifacts(manifest, fixtureArtifacts);
      manifests.set(id, freeze(manifest));
    }
  }
  return { catalog, scopeCatalog, getManifest: id => manifests.get(id) };
}

export function queryFixture({ manifest, plant, question }) {
  if (manifest.kind !== 'fixture' || !manifest.scope.plants.includes(plant)) throw new Error('Fixture snapshot unavailable');

  const { data: snapshot } = JSON.parse(fixtureArtifacts[manifest.snapshot.uri]);
  const detail = question.match(/(?:组件|component)\s*([a-z0-9-]+)\b/i);
  const operationId = manifest.domainId === 'quality' ? 'inspection-summary'
    : detail ? 'component-detail' : 'replenishment-summary';
  const tool = manifest.tools.find(item => item.operationId === operationId);
  if (!tool) throw new Error('Fixture capability unavailable');
  const evidence = [{ toolId: tool.id, toolKind: tool.kind, revision: tool.revision,
    snapshotId: manifest.scope.snapshotId, dataAsOf: manifest.scope.dataAsOf }];
  const definition = fixtureMetadata(manifest, 'metrics');
  const base = { mode: 'fixture', dataAsOf: manifest.scope.dataAsOf, evidence, definition };

  if (manifest.domainId === 'quality') {
    return { ...base, status: 'answered', answer: '检查 20 批，合格 18 批。', numbers: snapshot };
  }
  const available = ({ stock, scheduledReceipts }) =>
    definition.availableBasis === 'stock-and-scheduled-receipts' ? stock + scheduledReceipts : stock;
  const shortageFor = component => Math.max(component.demand - available(component), 0);
  if (detail) {
    const key = detail[1].toUpperCase();
    if (!Object.hasOwn(snapshot.components, key)) {
      return { ...base, status: 'no_records', answer: '在该工厂和样例时点没有找到该组件记录。' };
    }
    const component = snapshot.components[key];
    const { stock, demand } = component;
    const shortage = shortageFor(component);
    return { ...base, status: 'answered', answer: '组件 ' + key + ' 缺口 ' + shortage + ' 件。',
      numbers: { stock, available: available(component), demand, shortage, unit: '件' } };
  }
  const shortages = Object.values(snapshot.components).map(shortageFor);
  const shortage = shortages.reduce((total, value) => total + value, 0);
  const affected = shortages.filter(value => value > 0).length;
  return { ...base, status: 'answered', answer: affected + ' 种组件缺料，共缺 ' + shortage + ' 件。',
    numbers: { shortage, affected, unit: '件' } };
}
