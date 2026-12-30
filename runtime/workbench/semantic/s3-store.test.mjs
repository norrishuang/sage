import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createS3Store } from './s3-store.mjs';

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
        return { Body: { transformToString: async () => existing.bytes.toString() }, ETag: existing.etag };
      }
      assert.equal(command.constructor.name, 'PutObjectCommand');
      assert.ok(IfMatch || IfNoneMatch === '*');
      if ((IfNoneMatch && existing) || (IfMatch && existing?.etag !== IfMatch)) throw error(412);
      objects.set(Key, { bytes: Body, etag: '"' + (++revision) + '"' });
      return {};
    }
  };
  return { objects, store: createS3Store({ bucket: 'private-test', client, prefix: 'semantic', initialState: () => ({ sequence: 0 }) }) };
}

const scope = { domainId: 'replenishment', plant: 'EAST' };

test('S3 state initialization and CAS work without ListBucket and immutable writes cannot replace content', async () => {
  const { store, objects } = syntheticS3();
  const [left, right] = await Promise.all([store.load(scope), store.load(scope)]);
  assert.equal(left.etag, right.etag);
  const writes = await Promise.all([store.save(scope, left.etag, { sequence: 1 }), store.save(scope, right.etag, { sequence: 2 })]);
  assert.deepEqual(writes, [true, false]);
  assert.equal((await store.load(scope)).state.sequence, 1);
  await store.putArtifact(scope, 'model', 'digest', '{"name":"中文"}');
  await store.putArtifact(scope, 'model', 'digest', '{"name":"中文"}');
  await assert.rejects(store.putArtifact(scope, 'model', 'digest', '{}'), /Immutable object/);
  assert.equal(await store.getArtifact(scope, 'model', 'digest'), '{"name":"中文"}');
  assert.equal(await store.getArtifact(scope, 'model', 'missing', { missing: true }), null);
  // Existing deployments keep their objects under these keys.
  assert.deepEqual([...objects.keys()].sort(), ['semantic/replenishment/EAST/model/digest.json', 'semantic/replenishment/EAST/state.json']);
});
