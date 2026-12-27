import assert from 'node:assert/strict';
import { test } from 'node:test';
import { configureT8Preparation } from './t8-prepare.mjs';
import { inventoryExample, inventoryQuery } from './t8-prepare-inventory.mjs';
import { configDigest } from './t8-prepare-ontop.mjs';
import { sha256 } from './t6-sample.mjs';
import { supplyColumns, supplyMapping, supplyOperation, supplyOwl, supplyQuery } from './t9-supply.mjs';
import { fail } from './t4-aws.mjs';

const domainId = 'replenishment';
const candidateId = 'ontology';
const plant = 'EAST';
const scope = { domainId, candidateId, plant };
const dataAsOf = '2026-06-15T01:00:00.000Z';
const snapshotId = 'replenishment-east-2026-06-15t0100z';
const qualSnapshot = 't6-qual-1';
const qualificationDate = '2026-06-15T02:00:00.000Z';
const provision = { domainId, candidateId, plant, sourceId: 'qualification' };
const xsd = 'http://www.w3.org/2001/XMLSchema#';
const env = {
  SAGE_T8_BINDINGS_JSON: JSON.stringify([{ ...scope, sopId: 'release-sop' }]),
  SAGE_T8_CUBE_URL: 'http://candidate.metrics:14000'
};
const { mapping, columns } = inventoryExample('inventory_db', 'inventory');
const qualificationColumns = ['qualification_id', 'valid_from', 'valid_to'];
const qualificationMapping = '[] rr:logicalTable [ rr:tableName "qualification_db.qualification" ] .';
const mappingTurtle = mapping + '\n' + qualificationMapping;
const owlBytes = Buffer.from('<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"/>');

function registered(id, db, columns) {
  const source = { id, plant, database: db, table: id, sourceRevision: 2,
    scan: { readable: true, columns: [...new Set([...columns, 'plant_id'])].map(name => ({ name })) } };
  return { source, sha256: configDigest(source) };
}

function publication({ withSupply = false } = {}) {
  const inventory = registered('inventory', 'inventory_db', columns);
  const qualification = registered('qualification', 'qualification_db', qualificationColumns);
  const supply = registered('supply-east', 'supply_db', supplyColumns);
  supply.source.table = 'supply_snapshot';
  supply.sha256 = configDigest(supply.source);
  const cubeRevision = sha256('real model fixture');
  const approvalIris = ['urn:test:approved'];
  const pendingIris = ['urn:test:pending'];
  const version = { project: 'project', versionId: 'sealed', shardName: 'version-sealed', repositoryId: 'version-sealed', editable: false };
  const mappingRef = { revision: 3, sha256: sha256(mappingTurtle), bindings: [
    { sourceId: inventory.source.id, sourceRevision: inventory.source.sourceRevision, columns },
    { sourceId: qualification.source.id, sourceRevision: qualification.source.sourceRevision, columns: qualificationColumns }
  ] };
  const artifact = { sha256: sha256(owlBytes), mappingRevision: 3, byteLength: owlBytes.length, mediaType: 'application/rdf+xml',
    approvalIris, project: version.project, versionId: version.versionId, shardName: version.shardName, repository: version.repositoryId };
  const seal = {
    revision: 6, artifact, mapping: mappingRef, owlBytes, mappingTurtle,
    author: { issuer: 'https://identity.invalid', subject: 'editor' },
    review: { decision: 'approved', reviewedAt: dataAsOf, submitRevision: 4, pendingIris, approvalIris, version,
      reviewer: { issuer: 'https://identity.invalid', subject: 'reviewer' }, authorIri: 'urn:editor', reviewerIri: 'urn:reviewer' },
    submission: { authorIri: 'urn:editor', pendingIris, revision: 4 }
  };
  const sopText = '4.2 Sample procedure';
  const clauses = [{ number: '4.2', heading: 'Sample procedure', text: '', line: 1 }];
  const sop = { id: 'release-sop', revision: 2, plant, contentSha256: sha256(sopText), manifestId: sha256('manifest'), text: sopText, clauses };
  const initialReportId = sha256('validated report');
  const safeData = sha256('sample rows');
  const materialSha256 = sha256('T6 materials');
  const current = { seal, sop, receipts: 40, cubeMode: 'good', qualificationSource: qualification, reportId: initialReportId,
    liveGateCode: undefined, wrongSnapshot: false, productName: '成品甲' };
  const calls = [];

  const cubeRow = { plant, component: 'A', stockUnits: 80, availableUnits: 120, demandUnits: 120,
    shortageUnits: 0, shortageComponents: 0 };
  const t4 = async input => {
    assert.equal(input.domainId, domainId);
    assert.deepEqual(input.plants, [plant]);
    if (input.action === 'sources.read') return { managedSops: [current.sop] };
    if (input.action === 't6.source') return input.resourceId === supply.source.id ? supply : current.qualificationSource;
    if (input.action === 'sops.revision') return { sop: current.sop, manifest: { domainId, plant, id: sop.manifestId,
      sops: [{ id: current.sop.id, revision: current.sop.revision, clausesSha256: configDigest(current.sop.clauses) }] } };
    if (input.action === 't5.mappingSources') return [];
    if (input.action === 't8.pinnedSource') {
      const pinned = input.resourceId === supply.source.id ? supply : inventory;
      assert.deepEqual(input.payload, { sha256: pinned.sha256, revision: pinned.source.sourceRevision });
      return pinned;
    }
    assert.fail(input.action);
  };
  const t5 = async ({ payload }) => {
    if (!payload) return current.seal;
    assert.equal(payload.revision, 6);
    assert.equal(payload.sha256, artifact.sha256);
    return seal;
  };
  const t6 = {
    scope: () => provision,
    async liveGate(configured) {
      assert.equal(configured, provision);
      if (current.liveGateCode) fail(current.liveGateCode);
      return { reportId: current.reportId, revision: 8, materialSha256, dataSha256: safeData, report: {
        candidateId, reportId: current.reportId, materialSha256, revision: 8, status: 'passed', sampleCount: 1,
        targetCount: 1, checkedAt: dataAsOf, input: {
          source: { id: qualification.source.id, revision: qualification.source.sourceRevision, sha256: qualification.sha256 },
          ontology: { revision: 6, sha256: artifact.sha256 }, mapping: { revision: 3, sha256: mappingRef.sha256 },
          additionalSources: [{ id: inventory.source.id, sha256: inventory.sha256, revision: 2, database: 'inventory_db',
            table: 'inventory', columns }],
          sample: { snapshotId: qualSnapshot, snapshotAt: qualificationDate, range: { plant, limit: 100 }, dataSha256: safeData },
          rules: { sha256: sha256('rules') }
        }
      } };
    }
  };
  const t7 = {
    async releaseBinding() {
      return { ...inventory, snapshot: { id: snapshotId, dataAsOf }, revision: cubeRevision,
        definitionSha256: sha256('definition'), availableBasis: 'stock-and-scheduled-receipts' };
    },
    async queryRelease({ originOverride, groupBy = 'plant', ...query }) {
      calls.push(['cube', originOverride, groupBy]);
      assert.equal(query.revision, cubeRevision);
      assert.equal(query.snapshotId, snapshotId);
      assert.equal(query.dataAsOf, dataAsOf);
      if (current.cubeMode === 'offline' && originOverride) fail('TOOL_UNAVAILABLE');
      const { component, ...summary } = cubeRow;
      return groupBy === 'component' ? [{ ...cubeRow }]
        : [{ ...summary, shortageUnits: current.cubeMode === 'mismatch' ? 40 : 0 }];
    }
  };
  const literal = (value, datatype) => ({ type: 'literal', value, ...(datatype && { datatype: xsd + datatype }) });
  const ontop = async ({ config, revision, owlBytes: bytes, mappingTurtle: mapping, lane = 'consume' }) => {
    calls.push(['ontop', revision, lane]);
    assert.equal(configDigest(config), revision);
    if (config.operation === supplyOperation) {
      assert.deepEqual(bytes, supplyOwl);
      assert.equal(mapping, supplyMapping(supply.source));
      assert.equal(sha256(supplyQuery(config)), config.querySha256);
      const record = { plant_id: plant, snapshot_id: current.wrongSnapshot ? 'wrong' : snapshotId,
        snapshot_at_utc: dataAsOf, component_id: 'A', record_kind: 'bom', record_id: 'BOM-01',
        product_id: 'P-01', product_name: current.productName };
      return { results: { bindings: [{ row: { type: 'uri', value: 'https://example.org/sage/t9/supply/EAST/bom/BOM-01' },
        ...Object.fromEntries(Object.entries(record).map(([key, value]) => [key, literal(value)])) }] } };
    }
    assert.equal(sha256(inventoryQuery(config)), config.querySha256);
    assert.deepEqual(bytes, owlBytes);
    assert.equal(mapping, mappingTurtle);
    return { results: { bindings: [{ row: { type: 'uri', value: 'https://example.org/data/t8-inventory/X1' }, plant: literal(plant),
      snapshotId: literal(current.wrongSnapshot ? 'unexpected' : snapshotId), snapshotAt: literal(dataAsOf, 'dateTime'),
      component: literal('A'), stock: literal('80', 'integer'), demand: literal('120', 'integer'),
      receipts: literal(String(current.receipts), 'integer') }] } };
  };
  const config = withSupply ? { ...env,
    SAGE_T8_BINDINGS_JSON: JSON.stringify([{ ...scope, sopId: sop.id, supplySourceId: supply.source.id }]) } : env;
  const service = configureT8Preparation(config, { t4, t5, t6, t7 }, { ontop, now: () => dataAsOf });
  return { service, current, calls };
}

test('uses exact live T4–T7 inputs and binds reconciliation, validation and historical detail evidence', async () => {
  const { service, current, calls } = publication();
  const prepared = await service.prepare({ scope, requestId: 'prepare' });
  assert.equal(prepared.evidence.validation.sample.snapshotId, qualSnapshot);
  assert.equal(prepared.manifest.governance.validation.scope.snapshotId, qualSnapshot);
  assert.equal(prepared.manifest.governance.regression.scope.snapshotId, snapshotId);
  assert.equal(prepared.evidence.regression.totals.shortageUnits, 0);
  assert.equal(prepared.manifest.governance.regression.report.sha256, configDigest(prepared.evidence));
  assert.equal(prepared.manifest.governance.submittedBy.subject, 'editor');
  assert.equal(prepared.evidence.materials.approved.reviewer.subject, 'reviewer');
  await service.verify({ scope, prepared, requestId: 'verify' });
  assert.ok(calls.filter(([tool]) => tool === 'cube').every(([, origin]) => origin === env.SAGE_T8_CUBE_URL));
  current.seal = null;
  current.cubeMode = 'offline';
  const result = await service.execute({ manifest: prepared.manifest, plant, question: '组件 A 补货缺口是多少？' });
  assert.equal(result.numbers.shortage, 0);
  assert.equal(result.evidence[0].revision, prepared.evidence.regression.ontopRevision);
  assert.equal(calls.at(-1)[2], 'consume');
  assert.ok(calls.some(([tool, , lane]) => tool === 'ontop' && lane === 'prepare'));
  const summary = await service.execute({ manifest: prepared.manifest, plant, question: '补货缺口是多少？' });
  assert.equal(summary.numbers.affected, 0);
  assert.deepEqual(calls.at(-1), ['cube', undefined, 'plant']);
});

test('rejects artifact, approval, SOP, validation, data scope and engine drift', async () => {
  const { service, current } = publication();
  const prepared = await service.prepare({ scope });
  const original = { ...current };
  const tampered = structuredClone(prepared);
  tampered.manifest.governance.validation.scope.snapshotId = 'unreviewed-snapshot';
  await assert.rejects(() => service.verify({ scope, prepared: tampered }), { code: 'RELEASE_STALE' });
  for (const [change, code] of [
    [{ seal: { ...original.seal, owlBytes: Buffer.from('other') } }, 'RELEASE_STALE'],
    [{ seal: { ...original.seal, review: { ...original.seal.review, reviewer: original.seal.author } } }, 'RELEASE_STALE'],
    [{ sop: { ...original.sop, revision: 3 } }, 'RELEASE_STALE'],
    [{ reportId: sha256('new passed report') }, 'RELEASE_STALE'],
    [{ liveGateCode: 'VALIDATION_STALE' }, 'VALIDATION_STALE'],
    [{ receipts: 0 }, 'RELEASE_STALE'],
    [{ wrongSnapshot: true }, 'TOOL_UNAVAILABLE'],
    [{ cubeMode: 'mismatch' }, 'RELEASE_STALE'],
    [{ cubeMode: 'offline' }, 'TOOL_UNAVAILABLE']
  ]) {
    Object.assign(current, original, change);
    await assert.rejects(() => service.verify({ scope, prepared }), { code });
  }
  Object.assign(current, original, { cubeMode: 'mismatch' });
  await assert.rejects(() => service.prepare({ scope }), { code: 'RECONCILIATION_FAILED' });
});


test('T9 supply prepare and replay verify exact source rows, generated mapping, pinned SOP and query scope', async () => {
  const { service, current } = publication({ withSupply: true });
  const prepared = await service.prepare({ scope });
  const tool = prepared.manifest.tools.find(item => item.operationId === supplyOperation);
  assert.equal(tool.revision, prepared.evidence.regression.supply.revision);
  assert.match(tool.config.uri, new RegExp(prepared.evidence.regression.supply.dataSha256 + '$'));
  assert.equal(prepared.manifest.sources.at(-1).id, 'supply-east');
  await service.verify({ scope, prepared });
  const input = { manifest: prepared.manifest, plant };
  const result = await service.querySupply(input);
  assert.equal(result.sop.clause, '4.2');
  assert.equal(result.rows[0].product_name, '成品甲');
  current.productName = '改动的成品名称';
  await assert.rejects(() => service.querySupply(input), { code: 'TOOL_UNAVAILABLE' });
  await assert.rejects(() => service.verify({ scope, prepared }), { code: 'RELEASE_STALE' });
  current.productName = '成品甲';
  current.sop = { ...current.sop, text: 'wrong revision bytes' };
  await assert.rejects(() => service.querySupply(input), { code: 'TOOL_UNAVAILABLE' });
  current.receipts = 20;
  await assert.rejects(() => service.queryInventory(input), { code: 'TOOL_UNAVAILABLE' });
});
