import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chinaAws, withTunnel } from './t4-tunnel.mjs';
import { signTestIdentity, signerKeyArn } from './t2-identity.mjs';

const [phase = 'baseline'] = process.argv.slice(2);
assert(['baseline', 'rename', 'revoke', 'restored', 't2'].includes(phase), 'Expected baseline, rename, revoke, restored, or t2.');
assert(!process.env.NODE_DEBUG && !process.env.NODE_DEBUG_NATIVE, 'Disable Node.js debug logging for the signed smoke test.');
process.env.AWS_PROFILE ??= 'cn';
process.env.AWS_REGION = 'cn-northwest-1';
process.env.SAGE_T2_SIGNING_KEY_ARN ??= chinaAws('cloudformation', 'describe-stacks',
  '--stack-name', 'SageDomainsTestIdentity',
  '--query', "Stacks[0].Outputs[?OutputKey=='SigningKeyArn'].OutputValue | [0]", '--output', 'text');
const key = signerKeyArn();
const resource = '/v1/domains/replenishment';
const owner = 'data-owner-east';
const tokens = new Map();
const operationId = () => 't4-acceptance-' + randomUUID();
const database = 'sage_t4_replenishment';
const table = 'inventory';
const oldColumn = 'net_demand_7d_units';
const newColumn = 'planned_demand_7d_units';
const activeRelease = 'replenishment-2026-12-26.1';

await withTunnel(async base => {
  if (phase === 't2') {
    const child = spawn(process.execPath, ['scripts/smoke-t2.mjs', base], { stdio: ['ignore', 'inherit', 'ignore'] });
    const [status] = await once(child, 'exit');
    assert.equal(status, 0, 'T2 regression');
    return;
  }

  async function api(scenario, path, { subject = owner, expected = 200, code, payload, report = () => ({}) } = {}) {
    if (!tokens.has(subject)) tokens.set(subject, signTestIdentity(key, subject));
    const headers = { authorization: 'Bearer ' + tokens.get(subject) };
    if (payload) headers['content-type'] = 'application/json';
    const method = payload ? 'POST' : 'GET';
    const response = await fetch(base + path, {
      method, headers, body: payload && JSON.stringify(payload), redirect: 'error', signal: AbortSignal.timeout(40_000),
    });
    const body = await response.json();
    const requestId = response.headers.get('x-request-id');
    assert.match(requestId ?? '', /^[\da-f-]{36}$/);
    assert.equal(requestId, body.requestId);
    const passed = expected === response.status && (!code || body.error?.code === code);
    console.log(JSON.stringify({ scenario, phase, requestId, path, method, status: response.status, passed,
      at: new Date().toISOString(), errorCode: body.error?.code, ...report(body) }));
    assert(passed, scenario + ': unexpected HTTP status or error code');
    return body;
  }

  const options = await api('AWS-readable table options', resource + '/source-options', { report: body => ({ databases: body.databases }) });
  assert.deepEqual(options.databases, phase === 'revoke' ? [] : [{ name: database, tables: [table] }]);
  const list = await api('published and managed records', resource + '/sources');
  assert.equal(list.releaseId, activeRelease);
  assert(Array.isArray(list.sources) && Array.isArray(list.sops));
  const current = list.managedSources.find(source => source.database === database && source.table === table);
  assert(current, 'Register the isolated table in the workbench before running the API checks.');

  const path = resource + '/sources/' + current.id + '/scan';
  const payload = { operationId: operationId(), expectedSourceRevision: current.sourceRevision };
  const result = await api('fresh source scan', path, { payload, report: b => ({ source: b.source }) });
  assert.equal(result.source.sourceRevision, current.sourceRevision + 1);
  assert.equal(result.source.scan.readable, phase !== 'revoke');
  if (phase === 'revoke') {
    assert.equal(result.source.scan.reason, 'query_failed');
    assert.deepEqual(result.source.scan.columns, []);
  } else {
    const expectedColumn = phase === 'rename' ? newColumn : oldColumn;
    assert(result.source.scan.columns.some(column => column.name === expectedColumn), 'expected live Glue column');
    if (phase === 'rename') {
      const { changes, impact } = result.source.scan;
      assert(changes.removed.some(column => column.name === oldColumn));
      assert(changes.added.some(column => column.name === newColumn));
      assert(changes.possibleRenames.some(item => item.from === oldColumn && item.to === newColumn));
      for (const id of ['inventory-inventory_snapshot', 'inventory.shortage_units', 'inventory.shortage_components']) {
        assert(impact.some(item => item.id === id && item.columns.includes(oldColumn)));
      }
    }
  }
  const replay = await api('same operation replay', path, { payload, report: b => ({ replayed: b.replayed }) });
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.source, result.source);
  await api('operation payload conflict', path, { payload: { ...payload, expectedSourceRevision: result.source.sourceRevision },
    expected: 409, code: 'OPERATION_CONFLICT' });
  await api('stale expected revision', path, { payload: { ...payload, operationId: operationId() },
    expected: 409, code: 'REVISION_CONFLICT' });

  if (phase === 'baseline') {
    const registration = { operationId: operationId(),
      sourceBinding: { id: 't4-scope-denied', database, table } };
    await api('planner cannot write', resource + '/sources', {
      subject: 'planner-east', payload: registration, expected: 403, code: 'FORBIDDEN',
    });
    await api('editor cannot write', resource + '/sources', {
      subject: 'editor-east', payload: registration, expected: 403, code: 'FORBIDDEN',
    });
    await api('cross-domain discovery denied', '/v1/domains/quality/source-options', {
      expected: 403, code: 'FORBIDDEN',
    });
    await api('cross-domain write denied', '/v1/domains/quality/sources', {
      payload: registration, expected: 403, code: 'FORBIDDEN',
    });
    await api('shared table outside exact allowlist', resource + '/sources', {
      payload: { ...registration, sourceBinding: { ...registration.sourceBinding, database: 'replenishment_poc', table: 'inventory_snapshot' } },
      expected: 403, code: 'FORBIDDEN',
    });
  }

  if (phase === 'restored') {
    const sop = list.managedSops.filter(item => item.title.startsWith('宁夏 T4 验收 SOP') && item.revision >= 2)
      .sort((a, b) => b.revisions[0].uploadedAt.localeCompare(a.revisions[0].uploadedAt))[0];
    assert(sop, 'Upload both acceptance SOP versions in the workbench first.');
    const resolved = [];
    for (const revision of [1, 2]) {
      const answer = await api('dereference immutable SOP revision ' + revision,
        resource + '/sops/' + sop.id + '/revisions/' + revision, {
          subject: 'editor-east',
          report: b => ({ manifestId: b.manifest?.id, clauses: b.sop?.clauses.map(({ number }) => number),
            contentSha256: b.sop?.contentSha256 }),
        });
      assert.equal(answer.sop.revision, revision);
      assert.equal(answer.manifest.id, answer.sop.manifestId);
      assert.equal(answer.manifest.sops[0].id, sop.id);
      assert.equal(answer.manifest.sops[0].revision, revision);
      assert.equal(answer.manifest.sops[0].contentSha256, answer.sop.contentSha256);
      assert.deepEqual(answer.sop.clauses.map(({ number }) => number), [revision === 1 ? '4.2' : '4.3']);
      resolved.push(answer);
    }
    assert.notEqual(resolved[0].manifest.id, resolved[1].manifest.id);
    assert.notEqual(resolved[0].sop.contentSha256, resolved[1].sop.contentSha256);
    const release = await api('active release after T4 operations', resource + '/manifest');
    assert.equal(release.releaseId, activeRelease);
  }
});
