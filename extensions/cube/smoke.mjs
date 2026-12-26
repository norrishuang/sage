import assert from 'node:assert/strict';

const endpoint = new URL('/cubejs-api/v1/load', process.argv[2] ?? 'http://127.0.0.1:14000');
const snapshot = '2026-06-15T01:00:00.000';
const measures = ['inventory.shortage_units', 'inventory.shortage_components'];
const timeDimensions = [{ dimension: 'inventory.snapshot_at', dateRange: [snapshot, snapshot] }];
const timezone = 'UTC';

async function load(dimensions, filters = []) {
  endpoint.searchParams.set('query', JSON.stringify({ measures, dimensions, filters, timeDimensions, timezone }));
  const response = await fetch(endpoint, { signal: AbortSignal.timeout(45_000) });
  const payload = await response.json();
  assert.ok(response.ok && Array.isArray(payload.data), payload.error ?? `HTTP ${response.status}`);
  return payload.data;
}

const total = await load(['inventory.plant']);
assert.equal(total.length, 1);
assert.equal(total[0]['inventory.plant'], 'EAST');
assert.equal(Number(total[0]['inventory.shortage_units']), 40);
assert.equal(Number(total[0]['inventory.shortage_components']), 1);
const components = await load(['inventory.component']);
assert.deepEqual(Object.fromEntries(components.map(row => [
  row['inventory.component'], Number(row['inventory.shortage_units']),
])), { A: 40, B: 0 });
assert.deepEqual(await load(['inventory.plant'], [
  { member: 'inventory.plant', operator: 'equals', values: ['SOUTH'] },
]), []);
console.log(JSON.stringify({ total, components, south: [] }, null, 2));
