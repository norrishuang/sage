import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { proxy } from '../test-support/workbench-proxy.mjs';
import { managedPath, parseRoute } from './routes.mjs';
import { serveUi } from './static.mjs';

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  return server.address().port;
}

test('T4 details and immutable SOP links have independent browser entry points', async t => {
  const server = createServer((req, res) => {
    if (!serveUi(req, res, new URL(req.url, 'http://localhost').pathname)) res.writeHead(404).end();
  });
  const port = await listen(t, server);
  const revision = managedPath('sop', 'east-replenishment', 'replenishment', 1);
  const parsed = new URL(revision, 'http://localhost');
  assert.deepEqual(parseRoute(parsed.pathname), { module: 'sources', kind: 'sop', id: 'east-replenishment', revision: '1' });
  assert.equal(parsed.searchParams.get('context'), 'replenishment');
  for (const path of [revision, '/advanced/sources/glue/inventory-east?context=replenishment', '/advanced/sources/stock']) {
    const response = await fetch('http://127.0.0.1:' + port + path);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /^text\/html/);
    await response.arrayBuffer();
  }
  const module = await fetch('http://127.0.0.1:' + port + '/sage-ui/sources.mjs', { method: 'HEAD' });
  assert.equal(module.status, 200);
  assert.match(module.headers.get('content-type'), /^text\/javascript/);
  assert.equal(parseRoute('/advanced/sources/glue/inventory-east/revisions/1'), null);
  assert.equal(parseRoute('/advanced/sources/sop/east-replenishment/revisions/0'), null);
});

test('the Ningxia launcher forwards the three scoped writes only for authorized fixture roles', async t => {
  const forwarded = [];
  const upstreamPort = await listen(t, createServer(async (req, res) => {
    for await (const _ of req) { /* Consume the request before replying. */ }
    forwarded.push(req.url);
    res.writeHead(204).end();
  }));
  const owner = await listen(t, proxy(upstreamPort, undefined, 'data-owner-east'));
  const editor = await listen(t, proxy(upstreamPort, undefined, 'editor-east'));
  const planner = await listen(t, proxy(upstreamPort, undefined, 'planner-east'));
  const base = '/v1/contexts/replenishment/';
  const post = async (port, path, overrides = {}, body = '{}') => {
    const origin = 'http://127.0.0.1:' + port;
    const res = await fetch(origin + path, { method: 'POST', body, headers: {
      origin, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', ...overrides
    } });
    await res.arrayBuffer();
    return res.status;
  };
  for (const suffix of ['sources', 'sources/inventory-east/scan', 'sops']) {
    assert.equal(await post(owner, base + suffix), 204);
    assert.equal(await post(editor, base + suffix), 405);
    assert.equal(await post(planner, base + suffix), 405);
  }
  assert.equal(await post(owner, '/v1/contexts/quality/sources'), 405);
  assert.equal(await post(owner, base + 'candidates'), 405);
  assert.equal(await post(owner, base + 'sources?plant=EAST'), 405);
  assert.equal(await post(owner, base + 'sources', { origin: 'http://localhost:5000' }), 403);
  assert.equal(await post(owner, base + 'sources', { 'sec-fetch-site': 'none' }), 403);
  const longBody = JSON.stringify({ text: '补'.repeat(3000) });
  assert.equal(await post(owner, base + 'sops', {}, longBody), 204);
  assert.equal(await post(owner, base + 'sources', {}, longBody), 413);
  assert.equal(await post(editor, base + 'preview'), 204);
  assert.equal(await post(planner, '/v1/ask'), 204);
  assert.deepEqual(forwarded, [base + 'sources', base + 'sources/inventory-east/scan', base + 'sops',
    base + 'sops', base + 'preview', '/v1/ask']);
});
