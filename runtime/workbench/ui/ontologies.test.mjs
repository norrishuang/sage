import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { proxy } from '../test-support/workbench-proxy.mjs';
import { ontologyPath, parseRoute } from './routes.mjs';

test('T5 workspace, editor, history and digest links keep the same plant and Context on refresh', () => {
  const digest = 'a'.repeat(64);
  for (const [suffix, view, hash] of [
    ['', undefined, undefined],
    ['editor', 'editor', undefined],
    ['history', 'history', undefined],
    ['artifacts/' + digest, undefined, digest]
  ]) {
    const url = new URL(ontologyPath('replenishment', 'EAST', suffix), 'http://localhost');
    assert.equal(url.searchParams.get('context'), 'replenishment');
    assert.deepEqual(parseRoute(url.pathname), { module: 'ontologies', plant: 'EAST', view, digest: hash });
  }
  assert.equal(parseRoute('/advanced/ontologies/workspaces/EAST/artifacts/invalid'), null);
});

test('T5 launcher restricts ontology writes by path, method, origin and launcher role', async t => {
  const listen = async server => {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections();
    }));
    return server.address().port;
  };
  const forwarded = [];
  const upstream = await listen(createServer(async (req, res) => {
    for await (const _ of req) { /* Drain the JSON body before forwarding the response. */ }
    forwarded.push(req.method + ' ' + req.url);
    res.writeHead(204).end();
  }));
  const [editor, reviewer, planner] = await Promise.all(['editor-east', 'reviewer-east', 'planner-east']
    .map(subject => listen(proxy(upstream, undefined, subject))));
  const east = '/v1/contexts/replenishment/ontologies/workspaces/EAST/';
  async function write(port, method, path, { body = '{}', origin } = {}) {
    const base = 'http://127.0.0.1:' + port;
    const response = await fetch(base + path, { method, body, headers: {
      origin: origin ?? base, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin'
    } });
    await response.arrayBuffer();
    return response.status;
  }
  for (const suffix of ['import', 'edit', 'editor', 'submit', 'export']) {
    assert.equal(await write(editor, 'POST', east + suffix), 204);
    assert.equal(await write(reviewer, 'POST', east + suffix), 405);
    assert.equal(await write(planner, 'POST', east + suffix), 405);
  }
  assert.equal(await write(editor, 'PUT', east + 'mapping'), 204);
  assert.equal(await write(editor, 'POST', east + 'mapping'), 405);
  assert.equal(await write(reviewer, 'PUT', east + 'mapping'), 405);
  assert.equal(await write(reviewer, 'POST', east + 'review'), 204);
  assert.equal(await write(editor, 'POST', east + 'review'), 405);
  assert.equal(await write(editor, 'POST', east.replace('EAST', 'SOUTH') + 'edit'), 405);
  assert.equal(await write(editor, 'POST', east.replace('replenishment', 'quality') + 'edit'), 405);
  assert.equal(await write(editor, 'POST', east + 'editor?project=other'), 405);
  assert.equal(await write(editor, 'PUT', east + 'mapping', { origin: 'http://localhost:5555' }), 403);
  assert.equal(await write(editor, 'POST', east + 'import', { body: 'x'.repeat(512 * 1024 + 1) }), 413);
  assert.deepEqual(forwarded, [
    ...['import', 'edit', 'editor', 'submit', 'export'].map(suffix => 'POST ' + east + suffix),
    'PUT ' + east + 'mapping', 'POST ' + east + 'review'
  ]);
});
