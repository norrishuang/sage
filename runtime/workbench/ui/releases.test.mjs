import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { proxy } from '../test-support/workbench-proxy.mjs';
import { canRelease, releaseChanges, releasePath, releasePayload, releaseRetryable } from './releases.mjs';
import { allowedDomains, parseRoute } from './routes.mjs';

test('T8 releases preserve the route and restrict each write to its authorized factory', () => {
  const retained = new URL(releasePath('release-1', 'replenishment', true), 'http://localhost');
  assert.deepEqual(parseRoute(retained.pathname), { module: 'releases', id: 'release-1' });
  assert.equal(retained.searchParams.get('context'), 'replenishment');
  assert.equal(retained.searchParams.get('record'), 'release');
  assert.deepEqual(parseRoute('/advanced/releases/ontology/preview'), { module: 'preview', id: 'ontology' });
  const roles = { editor: 'prepare', reviewer: 'review', publisher: 'publish', planner: null, quality_owner: null };
  for (const [role, allowed] of Object.entries(roles)) {
    const domain = { id: 'replenishment', grants: [{ role, plants: ['EAST'] }] };
    assert.equal(allowedDomains([domain], 'releases').length, role === 'planner' ? 0 : 1);
    for (const action of ['prepare', 'review', 'publish', 'rollback']) {
      assert.equal(canRelease(domain, ['EAST'], action), allowed === action || (role === 'publisher' && action === 'rollback'));
      assert.equal(canRelease(domain, ['SOUTH'], action), false);
      assert.equal(canRelease(domain, ['EAST', 'SOUTH'], action), false);
    }
  }
});

test('T8 write bodies bind the reviewed preparation or rendered pointer version and distinguish recoverable errors', () => {
  const displayed = { preparationId: 'a'.repeat(64), pointerVersion: 3 };
  const id = 'original-operation';
  assert.deepEqual(releasePayload('prepare', displayed, id), { operationId: id, expectedPointerVersion: 3 });
  assert.deepEqual(releasePayload('publish', displayed, id), {
    operationId: id, preparationId: displayed.preparationId, expectedPointerVersion: 3
  });
  assert.deepEqual(releasePayload('review', displayed, id, 'rejected', '核对来源'), {
    operationId: id, preparationId: displayed.preparationId, decision: 'rejected', reason: '核对来源'
  });
  assert.deepEqual(releasePayload('rollback', displayed, id), { operationId: id, expectedPointerVersion: 3 });
  assert.equal(releaseRetryable(new TypeError('network')), true);
  assert.equal(releaseRetryable({ status: 503, code: 'TOOL_UNAVAILABLE' }), true);
  assert.equal(releaseRetryable({ status: 409, code: 'RELEASE_BUSY' }), true);
  for (const code of ['RELEASE_CONFLICT', 'RELEASE_STALE', 'VALIDATION_STALE', 'OPERATION_CONFLICT']) {
    assert.equal(releaseRetryable({ status: 409, code }), false);
  }
});

test('T8 release comparison includes removed sources and changed SOP revisions', () => {
  const old = { sha256: 'a'.repeat(64), revision: '1' };
  const next = { ...old, revision: '2' };
  assert.deepEqual(releaseChanges({
    ontology: old, sops: [{ id: 'sop', clauses: ['4.2'], artifact: next }]
  }, {
    ontology: old, sops: [{ id: 'sop', clauses: ['4.2'], artifact: old }],
    sources: [{ id: 'source', database: 'db', table: 'table', binding: old }]
  }).map(({ label, change }) => [label, change]), [
    ['OWL 本体', '相同'], ['SOP sop', '变更'], ['数据源 source', '移除']
  ]);
});

test('T8 launcher permits only same-origin writes for the scoped fixture identity', async t => {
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
    calls.push({ path: req.url, body });
    res.writeHead(204).end();
  }));
  const actors = ['editor-east', 'reviewer-east', 'publisher-east', 'planner-east', 'admin'];
  const [editor, reviewer, publisher, planner, admin] = await Promise.all(actors.map(actor => listen(proxy(upstream, undefined, actor))));
  const candidate = '/v1/contexts/replenishment/candidates/ontology';
  const rollback = '/v1/contexts/replenishment/releases/release-1/rollback';
  const body = JSON.stringify({ operationId: 'replay', expectedPointerVersion: 0 });
  async function post(port, path, { site = 'same-origin', method = 'POST' } = {}) {
    const base = 'http://127.0.0.1:' + port;
    const response = await fetch(base + path, { method, body,
      headers: { origin: base, 'sec-fetch-site': site, 'content-type': 'application/json' } });
    await response.arrayBuffer();
    return response.status;
  }
  for (const [port, path] of [[editor, candidate + '/prepare'], [reviewer, candidate + '/review'],
    [publisher, candidate + '/publish'], [publisher, rollback], [admin, rollback]]) {
    assert.equal(await post(port, path), 204);
    assert.deepEqual(calls.at(-1), { path, body });
  }
  for (const [port, path] of [[publisher, candidate + '/prepare'], [editor, candidate + '/review'], [reviewer, rollback],
    [planner, candidate + '/publish'], [publisher, rollback.replace('replenishment', 'quality')],
    [publisher, rollback + '?scope=other'], [publisher, rollback.replace('release-1', '%2fother')]]) {
    assert.ok([400, 405].includes(await post(port, path)));
  }
  assert.equal(await post(publisher, rollback, { site: 'same-site' }), 403);
  assert.equal(await post(admin, rollback, { method: 'PUT' }), 405);
  assert.equal(calls.length, 5);
});
