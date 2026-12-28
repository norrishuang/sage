import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAwsProbe, createS3Store } from './aws.mjs';
import { schemaDiff } from './service.mjs';

function syntheticS3() {
  const objects = new Map();
  let revision = 0;
  const error = httpStatusCode => Object.assign(new Error('private S3 failure'), { $metadata: { httpStatusCode } });
  const client = {
    async send(command) {
      const { Key, Body, IfMatch, IfNoneMatch } = command.input;
      const existing = objects.get(Key);
      if (command.constructor.name === 'GetObjectCommand') {
        if (!existing) throw error(403);
        return { Body: { transformToString: async () => existing.bytes.toString(),
          transformToByteArray: async () => Uint8Array.from(Buffer.from(existing.bytes)) }, ETag: existing.etag };
      }
      assert.equal(command.constructor.name, 'PutObjectCommand');
      assert.ok(IfMatch || IfNoneMatch === '*');
      if ((IfNoneMatch && existing) || (IfMatch && existing?.etag !== IfMatch)) throw error(412);
      objects.set(Key, { bytes: Body, etag: '"' + (++revision) + '"' });
      return {};
    }
  };
  return { client, objects, store: createS3Store({ bucket: 'private-test', client }) };
}

const scope = { domainId: 'replenishment', plant: 'EAST' };
const column = (name, type = 'string', partitionKey = false) => ({ name, type, partitionKey });

test('S3 state initialization and CAS work without ListBucket and immutable writes cannot replace content', async () => {
  const { store } = syntheticS3();
  const [left, right] = await Promise.all([store.load(scope), store.load(scope)]);
  assert.equal(left.etag, right.etag);
  const writes = await Promise.all([store.save(scope, left.etag, { sequence: 1 }), store.save(scope, right.etag, { sequence: 2 })]);
  assert.deepEqual(writes, [true, false]);
  assert.equal((await store.load(scope)).state.sequence, 1);
  await store.putArtifact(scope, 'text', 'digest', 'original 中文');
  await store.putArtifact(scope, 'text', 'digest', 'original 中文');
  await assert.rejects(store.putArtifact(scope, 'text', 'digest', 'changed'), /Immutable object/);
  assert.equal(await store.getArtifact(scope, 'text', 'digest'), 'original 中文');
});

test('S3 stores T5 OWL as immutable binary independently of T4 state', async () => {
  const { client, store: t4 } = syntheticS3();
  const store = createS3Store({ bucket: 'private-test', client, prefix: 't5', initialState: () => ({ history: [] }) });
  const original = Buffer.from([0xff, 0xfe, 0x4f, 0x00]);
  assert.deepEqual((await store.load(scope)).state, { history: [] });
  assert.equal((await t4.load(scope)).state.sequence, 0);
  await store.putArtifact(scope, 'owl', 'digest', original);
  await store.putArtifact(scope, 'owl', 'digest', Buffer.from(original));
  await assert.rejects(store.putArtifact(scope, 'owl', 'digest', Buffer.from([0xff, 0xfe, 0x40])), /Immutable object/);
  assert.deepEqual(await store.getArtifact(scope, 'owl', 'digest'), original);
});

test('Athena probes every Glue column with fresh bounded aggregate queries and records safe execution evidence', async () => {
  const executions = [];
  const events = [];
  let deny = false;
  let reuse = false;
  const glue = { async send(command) {
    assert.deepEqual(command.input, { DatabaseName: 'sage_t4_replenishment', Name: 'inventory' });
    return { Table: { TableType: 'EXTERNAL_TABLE',
      StorageDescriptor: { Columns: [{ Name: 'component_id', Type: 'string' }, { Name: 'units', Type: 'int' }] },
      PartitionKeys: [{ Name: 'plant_id', Type: 'string' }] } };
  } };
  const athena = { async send(command) {
    if (command.constructor.name === 'StartQueryExecutionCommand') {
      executions.push(command.input);
      return { QueryExecutionId: 'query-' + executions.length };
    }
    assert.equal(command.constructor.name, 'GetQueryExecutionCommand');
    assert.equal(command.input.QueryExecutionId, 'query-' + executions.length);
    return { QueryExecution: { Status: { State: deny ? 'FAILED' : 'SUCCEEDED', StateChangeReason: 'private exception' },
      Statistics: { DataScannedInBytes: deny ? 0 : 17, ResultReuseInformation: { ReusedPreviousResult: reuse } } } };
  } };
  const probe = createAwsProbe({ workgroup: 'sage-t4-probe', glue, athena });
  const binding = { database: 'sage_t4_replenishment', table: 'inventory' };
  const record = item => events.push(item);
  assert.deepEqual(await probe(binding, record),
    { readable: true, columns: [column('component_id'), column('units', 'int'), column('plant_id', 'string', true)] });
  deny = true;
  assert.deepEqual(await probe(binding, record), { readable: false, reason: 'query_failed' });
  deny = false;
  reuse = true;
  assert.deepEqual(await probe(binding, record), { readable: false, reason: 'query_failed' });
  assert.equal(new Set(executions.map(execution => execution.ClientRequestToken)).size, 3);
  for (const execution of executions) {
    assert.equal(execution.WorkGroup, 'sage-t4-probe');
    assert.deepEqual(execution.ResultReuseConfiguration, { ResultReuseByAgeConfiguration: { Enabled: false } });
    assert.equal(execution.QueryString, 'SELECT count("component_id") + count("units") + count("plant_id") AS probe_count '
      + 'FROM (SELECT "component_id", "units", "plant_id" FROM "sage_t4_replenishment"."inventory" LIMIT 1) AS probe_sample');
  }
  assert.deepEqual(events[0], { queryExecutionId: 'query-1', state: 'SUCCEEDED', dataScannedInBytes: 17, reusedPreviousResult: false });
  assert.deepEqual(events[1], { queryExecutionId: 'query-2', state: 'FAILED', dataScannedInBytes: 0, reusedPreviousResult: false });
});

test('an Athena timeout cancels the scoped execution and GetTable access denial never starts a query', async () => {
  let deny = false;
  let stopped = false;
  let calls = 0;
  const glue = { async send() {
    if (deny) throw new Error('private Glue failure');
    return { Table: { TableType: 'EXTERNAL_TABLE', StorageDescriptor: { Columns: [{ Name: 'plant', Type: 'string' }] } } };
  } };
  const athena = { async send(command) {
    calls++;
    if (command.constructor.name === 'StartQueryExecutionCommand') return { QueryExecutionId: 'long-query' };
    if (command.constructor.name === 'GetQueryExecutionCommand') return { QueryExecution: { Status: { State: 'RUNNING' } } };
    assert.equal(command.constructor.name, 'StopQueryExecutionCommand');
    assert.equal(command.input.QueryExecutionId, 'long-query');
    stopped = true;
    return {};
  } };
  const probe = createAwsProbe({ workgroup: 'sage-t4-probe', glue, athena, deadlineMs: 20, pollMs: 40 });
  const binding = { database: 'sage_t4_replenishment', table: 'inventory' };
  assert.deepEqual(await probe(binding), { readable: false, reason: 'query_timeout' });
  assert.equal(stopped, true);
  deny = true;
  const before = calls;
  assert.deepEqual(await probe(binding), { readable: false, reason: 'catalog_unavailable' });
  assert.equal(calls, before);
});

test('schema changes expose facts and only unambiguous possible rename pairs', () => {
  const before = [column('old_demand', 'int'), column('size'), column('old_a'), column('old_b')];
  const after = [column('planned_demand', 'int'), column('size', 'bigint', true), column('new_a'), column('new_b')];
  const diff = schemaDiff(before, after, [
    { kind: 'mapping', id: 'inventory', columns: ['old_demand', 'new_a'] },
    { kind: 'metric', id: 'availability', columns: ['size'] },
    { kind: 'metric', id: 'unaffected', columns: ['unknown'] }
  ]);
  assert.deepEqual(diff.changes.added, [after[0], after[2], after[3]]);
  assert.deepEqual(diff.changes.removed, [before[0], before[2], before[3]]);
  assert.deepEqual(diff.changes.changed, [{ name: 'size', before: before[1], after: after[1] }]);
  assert.deepEqual(diff.changes.possibleRenames,
    [{ from: 'old_demand', to: 'planned_demand', basis: 'same_type_and_partition_role' }]);
  assert.deepEqual(diff.impact, [
    { kind: 'mapping', id: 'inventory', columns: ['old_demand'] },
    { kind: 'metric', id: 'availability', columns: ['size'] }
  ]);
});
