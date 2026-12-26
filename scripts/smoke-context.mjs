import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const base = process.argv[2] ?? 'http://127.0.0.1:8082';
async function call(path, payload, status = 200) {
  const options = { signal: AbortSignal.timeout(155_000) };
  if (payload !== undefined) Object.assign(options, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
  });
  const response = await fetch(new URL(path, base), options);
  const result = await response.json();
  assert.equal(response.status, status, JSON.stringify(result));
  return result;
}

const source = await call('/api/catalog');
assert.equal(source.database, 'replenishment_poc');
assert.equal(source.workgroup, 'sage-context');
assert.equal(source.tables.length, 4);
const oldPublished = (await call('/api/versions')).published;
const [ontology, mapping] = await Promise.all([
  '../runtime/ontop/replenishment-ontology.ttl', '../runtime/ontop/replenishment.r2rml.ttl',
].map(path => readFile(new URL(path, import.meta.url), 'utf8')));
const input = { database: source.database, tables: source.tables.map(table => table.name), ontology, mapping };
const question = '华东工厂组件 A 未来七天缺多少件？';

async function ask(previewId, expectedId, expectedShortage) {
  const answer = await call('/api/playground', { question, previewId });
  assert.equal(answer.backend, 'agentcore');
  assert.equal(answer.context.id, expectedId);
  assert.equal(answer.snapshot.snapshotId, 'I-001');
  assert.equal(answer.shortage, expectedShortage);
  assert.equal(answer.snapshot.demand, '120');
  assert.equal(answer.snapshot.available, expectedShortage === 40 ? '80' : '120');
  return answer.elapsedMs;
}

const first = await call('/api/versions', { ...input, name: '验收 · 标准补货映射' }, 201);
const changed = mapping.replace('rr:column "available_units"', 'rr:column "net_demand_7d_units"');
assert.notEqual(changed, mapping);
const second = await call('/api/versions', { ...input, mapping: changed, name: '验收 · 模拟库存等于需求' }, 201);
let current = oldPublished?.id ?? null;
const timings = [];
async function publish(id) {
  await call('/api/publish', { id, expectedCurrent: current });
  current = id;
}
try {
  await call('/api/publish', { id: first.id, expectedCurrent: current }, 409);
  timings.push(await ask(first.id, first.id, 40));
  await publish(first.id);
  timings.push(await ask(second.id, second.id, 0));
  timings.push(await ask(undefined, first.id, 40));
  await publish(second.id);
  timings.push(await ask(undefined, second.id, 0));
  await publish(first.id);
  timings.push(await ask(undefined, first.id, 40));
  const state = await call('/api/versions');
  assert.equal(state.versions.find(v => v.id === first.id).validationQuestion, question);
} finally {
  if (oldPublished && current !== oldPublished.id) await publish(oldPublished.id);
}
console.log(JSON.stringify({ question, shortages: [40, 0, 40, 0, 40], timings,
  restored: current, backend: 'agentcore', versions: [first.id, second.id] }, null, 2));
