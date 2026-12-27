import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { chinaAws, withTunnel } from './t4-tunnel.mjs';
import { freshDatabase, freshNamespace } from './t10-fresh-target.mjs';
import { signTestIdentity, signerKeyArn } from './t2-identity.mjs';

const exec = promisify(execFile);
assert(freshNamespace, 'Set SAGE_FRESH_NAMESPACE.');
const tunnel = (target, check) => withTunnel(check, ['scripts/t10-fresh.sh', 'tunnel', target]);
const report = (check, fields) => console.log(JSON.stringify({ check, at: new Date().toISOString(), ...fields }));
const fetchJson = async (url, headers, body) => {
  const response = await fetch(url, {
    headers, method: body ? 'POST' : 'GET', body: body && JSON.stringify(body), signal: AbortSignal.timeout(150_000),
  });
  return [response.status, await response.json()];
};

const mode = process.argv[2];
assert([undefined, 'vocbench-ready', 'extensions'].includes(mode));
const turkey = '/semanticturkey/it.uniroma2.art.semanticturkey/st-core-services';

if (mode === 'vocbench-ready') {
  await tunnel('vocbench', async base => {
    const deadline = Date.now() + 120_000;
    while (Date.now() < deadline) {
      try {
        const response = await fetch(base + turkey + '/Users/getUser', { signal: AbortSignal.timeout(2500) });
        if (response.ok && (await response.json()).result) {
          report('VocBench Semantic Turkey ready', { status: response.status });
          return;
        }
      } catch (error) {
        if (!(error instanceof TypeError) && error.name !== 'TimeoutError' && !(error instanceof SyntaxError)) throw error;
      }
      await delay(2000);
    }
    throw new Error('VocBench did not return a valid Semantic Turkey response.');
  });
  process.exit(0);
}

if (mode !== 'extensions') await withTunnel(async base => {
  const key = signerKeyArn();
  const sources = base + '/v1/domains/replenishment/sources';
  const owner = { authorization: 'Bearer ' + signTestIdentity(key, 'data-owner-east'), 'content-type': 'application/json' };
  const [status, result] = await fetchJson(sources, owner);
  assert.equal(status, 200);
  const sourceIds = ['qualification-t6-east', 'inventory-t7-east', 'supply-t9-east'];
  for (const id of sourceIds) {
    const source = result.managedSources.find(item => item.id === id);
    assert(source?.scan.readable, 'Expected fresh source ' + id);
  }
  const databasePrefix = freshDatabase('');
  assert(result.managedSources.every(source => source.database.startsWith(databasePrefix)));
  const [rejected, rejectedResult] = await fetchJson(sources, owner, {
    operationId: 't10-isolation-' + randomUUID(),
    sourceBinding: { id: 'legacy-isolation', database: 'sage_t7_replenishment', table: 'inventory_snapshot' },
  });
  assert.equal(rejected, 403);
  assert.equal(rejectedResult.error?.code, 'FORBIDDEN');
  report('Isolated source bindings', { requestId: result.requestId, databases: result.managedSources.map(source => source.database),
    rejectedRequestId: rejectedResult.requestId, rejected });
});

await tunnel('vocbench', async base => {
  const probes = {
    ui: ['/vocbench3/', 200],
    getUser: [turkey + '/Users/getUser', 200],
    listProjects: [turkey + '/Projects/listProjects?consumer=SYSTEM', 401],
    listUsers: [turkey + '/Users/listUsers', 401],
  };
  const status = await Promise.all(Object.entries(probes).map(async ([name, [path, expected]]) => {
    const response = await fetch(base + path, { redirect: 'manual', signal: AbortSignal.timeout(12_000) });
    assert.equal(response.status, expected, name);
    return [name, response.status];
  }));
  report('Private VocBench and anonymous boundary', Object.fromEntries(status));
});
await tunnel('rdf4j', async base => {
  const { stdout } = await exec(process.execPath, ['extensions/rdf4j/smoke.mjs', base + '/rdf4j-server/']);
  report('RDF4J SHACL and persisted graph', JSON.parse(stdout));
});
await tunnel('cube', async base => {
  const metrics = JSON.parse(chinaAws('cloudformation', 'describe-stacks', '--stack-name', freshNamespace + '-Metrics',
    '--query', "Stacks[0].Outputs[?OutputKey=='ModelBindings'].OutputValue | [0]", '--output', 'text'));
  const readiness = await fetch(base + '/ready', { signal: AbortSignal.timeout(15_000) });
  assert.equal(readiness.status, 204);
  const [status, body] = await fetchJson(base + '/v1/revisions/' + metrics[0].revision + '/load',
    { 'content-type': 'application/json' }, { plant: 'EAST', snapshotId: 'replenishment-east-2026-06-15t0100z',
      snapshotAt: '2026-06-15T01:00:00.000Z', groupBy: 'plant' });
  assert.equal(status, 200);
  assert.equal(body.source.database, freshDatabase('sage_t7_replenishment'));
  assert.equal(Number(body.data[0]['inventory.shortage_units']), 40);
  assert.equal(Number(body.data[0]['inventory.shortage_components']), 1);
  report('Fresh private Cube', { status, source: body.source, revision: body.revision, shortage: 40, components: 1 });
});
await tunnel('ontop', async base => {
  const query = readFileSync(new URL('../runtime/agent/queries/inventory.rq', import.meta.url), 'utf8');
  const [status, body] = await fetchJson(base + '/sparql?' + new URLSearchParams({ query }),
    { accept: 'application/sparql-results+json' });
  assert.equal(status, 200);
  const [inventory] = body.results.bindings;
  assert.equal(inventory.available.value, '80');
  assert.equal(inventory.demand.value, '120');
  report('Private Ontop inventory mapping', { status, available: 80, demand: 120, shortage: 40 });
});
await tunnel('web', async base => {
  const { stdout } = await exec(process.execPath, ['scripts/smoke.mjs', base, '--agentcore'], { timeout: 240_000 });
  const { backend, component, shortage, bom, recommended } = JSON.parse(stdout);
  report('Fresh core Ontop through AgentCore', { backend, component, shortage, products: bom.map(item => item.productId),
    quote: recommended.quoteId });
});
