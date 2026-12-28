import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { proxy } from '../../../scripts/open-t3.mjs';
import { queryBi } from '../../../scripts/t7-bi.mjs';
import { compareTotals } from './metrics.mjs';
import { allowedDomains, homeModule, parseRoute } from './routes.mjs';

const query = '/v1/domains/replenishment/metrics/query';

test('T7 deep links recognize metric identifiers and use metric-owner grants', () => {
  assert.deepEqual(parseRoute('/metrics/inventory.shortage_units'), { module: 'metrics', id: 'inventory.shortage_units' });
  assert.deepEqual(parseRoute('/metrics/cube-replenishment-summary'), { module: 'metrics', id: 'cube-replenishment-summary' });
  assert.equal(parseRoute('/sources/inventory.shortage_units'), null);
  const domains = [{ id: 'replenishment', grants: [{ role: 'metric_owner', plants: ['EAST'] }] }];
  assert.deepEqual(allowedDomains(domains, 'metrics'), domains);
  assert.equal(homeModule(domains), 'metrics');
  assert.deepEqual(allowedDomains(domains, 'releases'), []);
});

test('T7 totals reconcile zeros, detect differences and require matching bindings', () => {
  const metrics = ['inventory.shortage_units', 'inventory.shortage_components'].map(id => ({ id }));
  const a = { shortageUnits: 40, shortageComponents: 1 };
  const b = { shortageUnits: 0, shortageComponents: 0 };
  const summary = { plant: 'EAST', snapshotId: 'current', dataAsOf: '2026-06-15T01:00:00.000Z',
    status: 'answered', rows: [a], provenance: { modelRevision: 'r1', modelDigest: 'd1',
      definitionContentSha256: 'm1', source: { id: 'stock', revision: 1 } } };
  const detail = { ...summary, rows: [a, b] };
  assert.equal(compareTotals(summary, detail, metrics).status, 'matched');
  assert.equal(compareTotals(summary, { ...detail, rows: [b] }, metrics).status, 'mismatch');
  assert.equal(compareTotals(summary, { ...detail, status: 'no_records', rows: [] }, metrics).status, 'unavailable');
  assert.equal(compareTotals(summary, { ...detail, snapshotId: 'prior' }, metrics).status, 'scope_changed');
  for (const provenance of [{ ...detail.provenance, modelDigest: 'd2' },
    { ...detail.provenance, source: { id: 'stock', revision: 2 } }]) {
    assert.equal(compareTotals(summary, { ...detail, provenance }, metrics).status, 'scope_changed');
  }
});

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return server.address().port;
}

test('T7 loopback launcher allows read queries and constrains draft queries', async t => {
  const calls = [];
  const upstream = await listen(t, createServer(async (req, res) => {
    for await (const _chunk of req) {}
    calls.push(req.url);
    res.writeHead(204).end();
  }));
  const planner = await listen(t, proxy(upstream, undefined, 'planner-east'));
  const owner = await listen(t, proxy(upstream, undefined, 'metric-owner-east'));
  const draft = query.replace('/query', '/draft/query');
  async function send(port, path, { method = 'POST', site = 'same-origin', type = 'application/json' } = {}) {
    const base = 'http://127.0.0.1:' + port;
    const result = await fetch(base + path, { method, body: '{}', headers: {
      origin: base, 'sec-fetch-site': site, 'content-type': type
    } });
    await result.arrayBuffer();
    return result.status;
  }
  assert.equal(await send(planner, query), 204);
  assert.equal(await send(planner, draft), 405);
  assert.equal(await send(owner, draft), 204);
  assert.equal(await send(owner, draft.replace('replenishment', 'quality')), 405);
  assert.equal(await send(owner, draft, { method: 'PUT' }), 405);
  assert.equal(await send(owner, draft, { site: 'same-site' }), 403);
  assert.equal(await send(planner, query, { type: 'text/plain' }), 415);
  assert.equal(await send(planner, query + '?plant=SOUTH'), 405);
  assert.deepEqual(calls, [query, draft]);
});

test('BI uses the same published domain endpoint and keeps zero numeric', async t => {
  const requestId = '3f091a18-4e3f-4dab-bfb9-cecfede4e71e';
  const body = { requestId, view: 'published', status: 'answered', rows: [{ component: 'B', shortageUnits: 0 }] };
  const input = { plant: 'EAST', groupBy: 'component', component: 'B' };
  let received;
  const port = await listen(t, createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    received = { method: req.method, path: req.url, authorization: req.headers.authorization, input: JSON.parse(Buffer.concat(chunks)) };
    res.writeHead(200, { 'x-request-id': requestId, 'content-type': 'application/json' }).end(JSON.stringify(body));
  }));
  assert.deepEqual(await queryBi('http://127.0.0.1:' + port, input, () => 'synthetic-test-identity'), body);
  assert.deepEqual(received, { method: 'POST', path: query, authorization: 'Bearer synthetic-test-identity', input });
  await assert.rejects(queryBi('https://outside.invalid', {}, () => assert.fail('identity callback was called')), /local SAGE Domains tunnel/);
});
