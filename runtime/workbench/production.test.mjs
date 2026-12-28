import assert from 'node:assert/strict';
import test from 'node:test';
import { loadRegistry } from './release/registry.mjs';
import { configureMetrics } from './metrics/service.mjs';

test('production can prepare its first metrics binding without exposing a fixture release', async () => {
  const registry = loadRegistry({ production: true });
  const [domain] = registry.catalog.domains;
  assert.deepEqual(registry.catalog.domains.map(({ id }) => id), ['replenishment']);
  assert.deepEqual(domain.plants, ['EAST']);
  assert.equal(domain.activeReleaseId, null);
  assert.equal(registry.getManifest('replenishment-2026-12-26.1'), undefined);

  const snapshot = { id: 'inventory-2026-12-27', dataAsOf: '2026-12-27T01:00:00.000Z' };
  const modelRevision = 'a'.repeat(64);
  const definitionDigest = 'b'.repeat(64);
  const database = 'sage_prod_metrics';
  const table = 'inventory_snapshot';
  const source = { id: 'production-inventory', database, table, plant: 'EAST', sourceRevision: 1,
    scan: { columns: ['inventory_snapshot_id', 'snapshot_id', 'plant_id', 'component_id',
      'snapshot_at_utc', 'stock_units', 'scheduled_receipt_units', 'demand_units'].map(name => ({ name })) } };
  const metrics = configureMetrics({
    SAGE_PRODUCTION: 'true',
    SAGE_T7_CUBE_URL: 'http://cube.sage.internal:14000',
    SAGE_T7_BINDINGS_JSON: JSON.stringify([{
      domainId: domain.id, plant: 'EAST', database, table, sourceId: source.id,
      modelRevision, definitionDigest, defaultSnapshotId: snapshot.id, snapshots: [snapshot]
    }]),
  }, registry, async () => ({ source, sha256: 'c'.repeat(64) }));

  assert.deepEqual(await metrics.releaseBinding(domain.id, 'EAST', 'published'), {
    source, sha256: 'c'.repeat(64), snapshot, revision: modelRevision, definitionSha256: definitionDigest,
    availableBasis: 'stock'
  });
  assert.throws(() => metrics.list({ domainId: domain.id,
    grants: [{ role: 'planner', domainId: domain.id, plants: ['EAST'] }] }), { code: 'NO_ACTIVE_RELEASE' });
});
