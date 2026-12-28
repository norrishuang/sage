const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

const source = Object.freeze({ database: 'sage_t7_replenishment', table: 'inventory_snapshot' });
const snapshots = Object.freeze([
  { id: 'replenishment-east-2026-06-15t0100z', dataAsOf: '2026-06-15T01:00:00.000Z' },
  { id: 'replenishment-east-2026-06-14t0100z', dataAsOf: '2026-06-14T01:00:00.000Z' },
]);
const sourceId = 'inventory-t7-east';
const digest = content => createHash('sha256').update(content).digest('hex');

function model(available) {
  return `cubes:
  - name: inventory
    sql: >
      SELECT inventory_snapshot_id, snapshot_id, plant_id, component_id, snapshot_at_utc,
             stock_units, ${available} AS available_units, demand_units,
             greatest(demand_units - (${available}), 0) AS shortage_units
      FROM ${source.database}.${source.table}
    measures:
      - name: stock_units
        sql: stock_units
        type: sum
      - name: available_units
        sql: available_units
        type: sum
      - name: demand_units
        sql: demand_units
        type: sum
      - name: shortage_units
        sql: shortage_units
        type: sum
      - name: shortage_components
        sql: 'CASE WHEN shortage_units > 0 THEN component_id END'
        type: count_distinct
      - name: record_count
        type: count
    dimensions:
      - name: row_id
        sql: inventory_snapshot_id
        type: string
        primary_key: true
      - name: snapshot_id
        sql: snapshot_id
        type: string
      - name: plant
        sql: plant_id
        type: string
      - name: component
        sql: component_id
        type: string
      - name: snapshot_at
        sql: snapshot_at_utc
        type: time
`;
}

function loadModels() {
  const manifests = join(__dirname, '../../runtime/workbench/manifests');
  const load = file => JSON.parse(readFileSync(join(manifests, file + '.json')));
  const fixtures = load('artifact-fixtures');
  const availableSql = {
    stock: 'stock_units',
    'stock-and-scheduled-receipts': 'stock_units + scheduled_receipt_units',
  };
  return ['replenishment-2026-12-26.1', 'replenishment-draft.1'].map((id, index) => {
    const { cubeModel, scope } = load(id);
    const definitionBytes = fixtures[cubeModel.uri];
    if (typeof definitionBytes !== 'string' || digest(definitionBytes) !== cubeModel.sha256 ||
        !scope.plants.includes('EAST') || scope.snapshotId !== snapshots[0].id ||
        scope.dataAsOf !== snapshots[0].dataAsOf) throw new Error('T7 fixture manifest binding mismatch');
    const { domainId, measure, availableBasis } = JSON.parse(definitionBytes);
    if (domainId !== 'replenishment' || measure !== 'shortageUnits' || !Object.hasOwn(availableSql, availableBasis)) {
      throw new Error('Unsupported T7 measure definition');
    }
    const content = model(availableSql[availableBasis]);
    const revision = digest(content);
    return { content, revision, modelDigest: revision, definitionDigest: cubeModel.sha256, port: 14101 + index };
  });
}

function serviceEnvironment() {
  const [effective, draft] = loadModels();
  return {
    SAGE_T7_CUBE_URL: 'http://cube.metrics.sage.internal:14000',
    SAGE_T7_BINDINGS_JSON: JSON.stringify([{
      domainId: 'replenishment', plant: 'EAST', ...source, sourceId,
      modelRevision: effective.revision, definitionDigest: effective.definitionDigest,
      draftModelRevision: draft.revision, draftDefinitionDigest: draft.definitionDigest,
      defaultSnapshotId: snapshots[0].id, snapshots,
    }]),
  };
}

module.exports = { source, sourceId, snapshots, loadModels, serviceEnvironment };
