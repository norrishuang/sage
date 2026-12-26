import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import models from './t1-models.cjs';

const base = process.argv[2] ?? 'http://127.0.0.1:15461';
const [a, b] = models.map(model => model.revision);
const expected = new Map([[a, [40, 1]], [b, [55, 2]]]);
assert.notEqual(a, b);

async function load(revision, body, headers = {}) {
  const path = '/v1/revisions/' + revision + '/load';
  const expires = Date.now() + 120_000;
  do {
    const response = await fetch(new URL(path, base), {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });
    const payload = await response.json();
    if (response.status !== 503 || payload.error !== 'CONTINUE_WAIT') return { response, payload };
    await delay(750);
  } while (Date.now() < expires);
  throw new Error('Cube did not finish the query within 120 seconds');
}

function metrics(row) {
  return [row['inventory.shortage_units'], row['inventory.shortage_components']].map(Number);
}

async function authorized(revision, groupBy = 'plant', headers) {
  const { response, payload } = await load(revision, { plant: 'EAST', groupBy }, headers);
  assert.equal(response.status, 200, JSON.stringify(payload));
  assert.equal(response.headers.get('X-Cube-Model-Revision'), revision);
  assert.equal(payload.revision, revision);
  if (groupBy === 'plant') {
    assert.equal(payload.data.length, 1);
    assert.equal(payload.data[0]['inventory.plant'], 'EAST');
    assert.deepEqual(metrics(payload.data[0]), expected.get(revision));
  } else {
    assert.equal(payload.data.length, 2);
    assert.deepEqual(Object.fromEntries(payload.data.map(row => [row['inventory.component'], metrics(row)])),
      revision === a ? { A: [40, 1], B: [0, 0] } : { A: [50, 1], B: [5, 1] });
  }
  return { status: response.status, revision, groupBy, data: payload.data };
}

async function denied(revision, body, status, error, headers) {
  const { response, payload } = await load(revision, body, headers);
  assert.equal(response.status, status, JSON.stringify(payload));
  assert.equal(response.headers.get('X-Cube-Model-Revision'), null);
  assert.deepEqual(payload, { error });
  return { status, revision, ...payload };
}

const ready = await fetch(new URL('/ready', base), { signal: AbortSignal.timeout(10_000) });
assert.equal(ready.status, 204, 'Both model processes must be ready');
const interleaved = [];
for (const revision of [a, b, a, b]) interleaved.push(await authorized(revision));
const concurrent = await Promise.all([authorized(b, 'component'), authorized(a, 'component')]);
const conflictingHeader = await authorized(a, 'plant', { 'X-Cube-Model-Revision': b });
const denials = await Promise.all([
  denied(a, { plant: 'SOUTH', groupBy: 'plant' }, 403, 'PLANT_FORBIDDEN'),
  denied(b, { plant: 'SOUTH', groupBy: 'plant' }, 403, 'PLANT_FORBIDDEN', {
    'X-Plant': 'SOUTH', 'X-Role': 'admin', 'X-Cube-Model-Revision': a,
  }),
  denied('0'.repeat(64), { plant: 'EAST', groupBy: 'plant' }, 404, 'REVISION_UNAVAILABLE'),
  denied(a, { plant: 'EAST', groupBy: 'plant', filters: [] }, 400, 'INVALID_QUERY'),
]);
const rawEndpoint = await fetch(new URL('/cubejs-api/v1/load', base), { signal: AbortSignal.timeout(10_000) });
assert.equal(rawEndpoint.status, 404);
console.log(JSON.stringify({ ready: ready.status, interleaved, concurrent, conflictingHeader,
  denials, rawEndpoint: rawEndpoint.status }, null, 2));
