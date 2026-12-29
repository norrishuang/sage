import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { proxy } from '../test-support/workbench-proxy.mjs';
import { allowedDomains, parseRoute } from './routes.mjs';
import { validationPath } from './validation.mjs';

test('T6 validation links restore the batch, Context and candidate; planners have no governance entry', () => {
  const digest = 'a'.repeat(64);
  const url = new URL(validationPath('replenishment', 'ontology', digest), 'http://localhost');
  assert.deepEqual(parseRoute(url.pathname), { module: 'validation', id: digest });
  assert.equal(url.searchParams.get('context'), 'replenishment');
  assert.equal(url.searchParams.get('candidate'), 'ontology');
  assert.deepEqual(parseRoute('/advanced/validation'), { module: 'validation' });
  for (const role of ['quality_owner', 'admin', 'editor', 'publisher', 'reviewer', 'planner']) {
    const domains = [{ id: 'replenishment', grants: [{ role, plants: ['EAST'] }] }];
    assert.equal(allowedDomains(domains, 'validation').length, role === 'planner' ? 0 : 1);
  }
});

test('T6 launcher forwards only same-origin, scoped validation and publish writes', async t => {
  const listen = async server => {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections();
    }));
    return server.address().port;
  };
  const calls = [];
  const upstream = await listen(createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    calls.push({ method: req.method, path: req.url, body });
    res.writeHead(204).end();
  }));
  const subjects = ['quality-owner-east', 'quality-owner-south', 'admin', 'publisher-east', 'editor-east', 'reviewer-east', 'planner-east'];
  const ports = await Promise.all(subjects.map(subject => listen(proxy(upstream, undefined, subject))));
  const [owner, south, admin, publisher, editor, reviewer, planner] = ports;
  const base = '/v1/contexts/replenishment/candidates/ontology';
  async function write(port, path, { method = 'POST', body = '{}', origin, site = 'same-origin' } = {}) {
    const local = 'http://127.0.0.1:' + port;
    const response = await fetch(local + path, { method, body, headers: {
      origin: origin ?? local, 'sec-fetch-site': site, 'content-type': 'application/json'
    } });
    await response.arrayBuffer();
    return response.status;
  }

  const input = JSON.stringify({ operationId: 'run', expectedRevision: 0, sampleId: 't6-valid-1' });
  assert.equal(await write(owner, base + '/validation', { body: input }), 204);
  assert.equal(await write(admin, base + '/validation'), 204);
  assert.equal(await write(publisher, base + '/publish'), 204);
  assert.equal(await write(admin, base + '/publish'), 204);
  assert.equal(await write(south, base.replace('replenishment', 'quality') + '/validation'), 204);
  for (const port of [south, publisher, editor, reviewer, planner]) {
    assert.equal(await write(port, base + '/validation'), 405);
  }
  for (const port of [owner, south, editor, reviewer, planner]) {
    assert.equal(await write(port, base + '/publish'), 405);
  }
  assert.equal(await write(owner, base.replace('replenishment', 'quality') + '/validation'), 405);
  assert.equal(await write(publisher, base.replace('replenishment', 'quality') + '/publish'), 405);
  assert.equal(await write(owner, base + '/validation?sampleId=other'), 405);
  assert.equal(await write(admin, base + '/publish', { method: 'PUT' }), 405);
  assert.equal(await write(admin, base + '/validation', { origin: 'https://example.invalid' }), 403);
  assert.equal(await write(admin, base + '/publish', { site: 'same-site' }), 403);
  assert.equal(await write(admin, base + '/validation', { body: 'x'.repeat(8193) }), 413);
  assert.deepEqual(calls, [
    { method: 'POST', path: base + '/validation', body: input },
    { method: 'POST', path: base + '/validation', body: '{}' },
    { method: 'POST', path: base + '/publish', body: '{}' },
    { method: 'POST', path: base + '/publish', body: '{}' },
    { method: 'POST', path: base.replace('replenishment', 'quality') + '/validation', body: '{}' }
  ]);
});
