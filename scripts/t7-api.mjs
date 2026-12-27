import { freshDatabase, freshStack } from './t10-fresh-target.mjs';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import models from '../extensions/cube/t7-models.cjs';
import { chinaAws, withTunnel } from './t4-tunnel.mjs';
import { signTestIdentity, signerKeyArn } from './t2-identity.mjs';

const action = process.argv[2] ?? 'verify';
assert(['register', 'verify', 'pointer'].includes(action), 'Usage: node scripts/t7-api.mjs [register|verify|pointer]');
assert(!process.env.NODE_DEBUG && !process.env.NODE_DEBUG_NATIVE, 'Disable Node.js debug logging before using the test identity.');
process.env.AWS_PROFILE = 'cn';
process.env.AWS_REGION = 'cn-northwest-1';
process.env.SAGE_T2_SIGNING_KEY_ARN ??= chinaAws('cloudformation', 'describe-stacks',
  '--stack-name', freshStack('Identity', 'SageDomainsTestIdentity'),
  '--query', "Stacks[0].Outputs[?OutputKey=='SigningKeyArn'].OutputValue | [0]", '--output', 'text');

const root = '/v1/domains/replenishment';
const [latest, older] = models.snapshots;
const [effective, draft] = models.loadModels();
const log = (scenario, values) => console.log(JSON.stringify({ scenario, at: new Date().toISOString(), ...values }));

await withTunnel(async base => {
  const key = signerKeyArn();
  const sessions = new Map();
  async function call(scenario, path, { actor = 'planner-east', body, status = 200, fields = () => ({}) } = {}) {
    const session = sessions.get(actor);
    if (!session || session.expiresAt <= Date.now()) {
      sessions.set(actor, { token: signTestIdentity(key, actor), expiresAt: Date.now() + 170_000 });
    }
    const response = await fetch(base + root + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: 'Bearer ' + sessions.get(actor).token, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(60_000),
    });
    const data = await response.json();
    assert.match(data.requestId, /^[a-f0-9-]{36}$/);
    assert.equal(data.requestId, response.headers.get('x-request-id'));
    log(scenario, { actor, requestId: data.requestId, status: response.status, code: data.error?.code, ...fields(data) });
    assert.equal(response.status, status, scenario);
    return data;
  }
  const pointer = () => call('Formal release pointer', '/manifest', { fields: data => ({
    releaseId: data.releaseId, manifestSha256: createHash('sha256').update(JSON.stringify(data.manifest)).digest('hex'),
  }) });
  const sourceFields = data => ({ id: data.source?.id, revision: data.source?.sourceRevision,
    readable: data.source?.scan?.readable, columns: data.source?.scan?.columns?.map(column => column.name) });

  if (action === 'pointer') {
    assert.equal((await pointer()).releaseId, 'replenishment-2026-12-26.1');
    return;
  }

  if (action === 'register') {
    const actor = 'data-owner-east';
    const { managedSources } = await call('Read T4 source registry', '/sources', { actor });
    const existing = managedSources.find(source => source.id === models.sourceId);
    let source = existing ?? (await call('Register inventory through T4', '/sources', {
      actor, body: { operationId: 't7-register-inventory-v1', sourceBinding: { id: models.sourceId, ...models.source, database: freshDatabase(models.source.database) } },
      fields: sourceFields,
    })).source;
    assert.equal(source.database, freshDatabase(models.source.database));
    assert.equal(source.table, models.source.table);
    if (!source.scan.readable) {
      source = (await call('Rescan the dedicated T7 source', '/sources/' + models.sourceId + '/scan', {
        actor, body: { operationId: 't7-rescan-' + randomUUID(), expectedSourceRevision: source.sourceRevision },
        fields: sourceFields,
      })).source;
    }
    assert.equal(source.scan.readable, true);
    assert(['snapshot_id', 'stock_units', 'scheduled_receipt_units', 'demand_units'].every(name =>
      source.scan.columns.some(column => column.name === name)));
    log('T4 inventory source active', sourceFields({ source }));
    return;
  }

  const before = await pointer();
  const catalog = await call('Authorized metric catalog', '/metrics');
  assert.deepEqual(catalog.catalog.scopes.map(scope => scope.plant), ['EAST']);
  assert.deepEqual(catalog.catalog.scopes[0].snapshots.map(snapshot => snapshot.id).sort(), [latest.id, older.id].sort());
  const fields = data => ({ outcome: data.status, rows: data.rows, provenance: data.provenance, groupBy: data.groupBy });
  const summary = { plant: 'EAST', snapshotId: latest.id, groupBy: 'plant' };
  const detail = { ...summary, groupBy: 'component' };
  async function query(name, body, expected, options = {}) {
    const { actor, view = 'published' } = options;
    const chosen = view === 'draft' ? draft : effective;
    const data = await call(name, view === 'draft' ? '/metrics/draft/query' : '/metrics/query',
      { actor, body, fields: data => ({ ...fields(data), component: body.component }) });
    assert.equal(data.status, expected.length ? 'answered' : 'no_records');
    assert.equal(data.snapshotId, body.snapshotId);
    assert.equal(data.dataAsOf, models.snapshots.find(snapshot => snapshot.id === body.snapshotId).dataAsOf);
    assert.equal(data.provenance.modelRevision, chosen.revision);
    assert.equal(data.provenance.modelDigest, chosen.modelDigest);
    assert.equal(data.provenance.source.id, models.sourceId);
    assert.equal(data.provenance.source.database, freshDatabase(models.source.database));
    assert.equal(data.provenance.source.table, models.source.table);
    assert.deepEqual(data.rows.map(row => [row.plant, row.component ?? null, row.stockUnits, row.availableUnits,
      row.demandUnits, row.shortageUnits, row.shortageComponents]).sort(), expected.sort());
    return data;
  }

  const total = [['EAST', null, 115, 115, 155, 40, 1]];
  const planner = await query('Planner current plant aggregate', summary, total);
  const bi = await query('BI current plant aggregate', summary, total, { actor: 'bi-east' });
  assert.deepEqual(bi.rows, planner.rows);
  assert.deepEqual(bi.provenance, planner.provenance);
  await query('Current component totals reconcile against the Cube aggregate', detail,
    [['EAST', 'A', 80, 80, 120, 40, 1], ['EAST', 'B', 35, 35, 35, 0, 0]]);
  await query('Current A 80 stock and 120 demand', { ...detail, component: 'A' }, [['EAST', 'A', 80, 80, 120, 40, 1]]);
  await query('Current B has a measured zero', { ...detail, component: 'B' }, [['EAST', 'B', 35, 35, 35, 0, 0]]);
  await query('No matching component', { ...detail, component: 'Z' }, []);
  await query('Older snapshot totals exclude the current snapshot', { ...summary, snapshotId: older.id },
    [['EAST', null, 35, 35, 535, 500, 1]]);
  await query('Trusted draft A includes receipts', { ...detail, component: 'A' }, [['EAST', 'A', 80, 120, 120, 0, 0]],
    { actor: 'editor-east', view: 'draft' });
  await query('Trusted draft plant aggregate includes receipts', summary, [['EAST', null, 115, 155, 155, 0, 0]],
    { actor: 'editor-east', view: 'draft' });
  await query('Current aggregate after draft', summary, total, { actor: 'editor-east' });
  for (const actor of ['planner-east', 'bi-east']) {
    await call('EAST identity denied SOUTH', '/metrics/query', { actor, body: { ...summary, plant: 'SOUTH' }, status: 403 });
    await call('Read-only identity denied draft', '/metrics/draft/query', { actor, body: summary, status: 403 });
  }
  await call('Public query refuses caller model selection', '/metrics/query', {
    body: { ...summary, modelRevision: draft.revision }, status: 400,
  });
  await call('Public query refuses a snapshot range', '/metrics/query', {
    body: { ...summary, snapshotIds: [older.id, latest.id] }, status: 400,
  });
  await call('Unknown snapshot rejected before Cube', '/metrics/query', {
    body: { ...summary, snapshotId: 'unknown-snapshot' }, status: 404,
  });
  const after = await pointer();
  assert.deepEqual(after.manifest, before.manifest);
  assert.equal(after.releaseId, 'replenishment-2026-12-26.1');
});
