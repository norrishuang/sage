import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SageError } from '../errors.mjs';
import { loadRegistry } from '../release/registry.mjs';
import { withDemoModel } from './demo.mjs';
import { loadSemanticModel } from './model.mjs';
import { configureSemantic, modelRevision } from './service.mjs';

const { catalog } = loadRegistry();
const json = JSON.stringify({ domainId: 'replenishment', database: 'sage_test_demo' });
const report = { created: ['f'], updated: [], deleted: [], granted: ['g'], revoked: [], unchanged: [], errors: [] };

function storage() {
  const artifacts = new Map();
  let state = JSON.stringify({ sequence: 0, version: 0, draft: null, review: null, approved: null, scans: [], history: [], operations: {} });
  let etag = 0;
  return {
    load: async () => ({ state: JSON.parse(state), etag }),
    save: async (scope, tag, next) => {
      if (tag !== etag) return false;
      state = JSON.stringify(next);
      etag += 1;
      return true;
    },
    putArtifact: async (scope, kind, id, value) => { artifacts.set(id, value); },
    getArtifact: async (scope, kind, id) => artifacts.get(id) ?? null
  };
}

function task(store, dependencies = {}, options = {}) {
  const audits = [];
  const graphs = [];
  const semantic = configureSemantic({ SAGE_SEMANTIC_BASE_IRI: 'https://data.example.com/' }, catalog, { store,
    graphStore: { ensureRepository: async () => {}, putGraph: async iri => { graphs.push(iri); } },
    toTurtle: () => '', graphIri: ({ baseIri, revision }) => baseIri + revision, ...dependencies });
  return { base: semantic, audits, graphs,
    semantic: withDemoModel(semantic, { json, catalog, audit: event => audits.push(event), ...options }) };
}
const stateOf = semantic => semantic.handle({ action: 'semantic.state', domainId: 'replenishment' });

test('a fresh deployment installs the demo model through the approval checks', async () => {
  const checked = [];
  const { semantic, audits, graphs } = task(storage(), { verifyQuery: async sql => { checked.push(sql); }, syncAccess: async () => report });
  const { approved, history, draft, review } = await stateOf(semantic);
  assert.deepEqual(approved.approvedBy, { issuer: 'urn:sage', subject: 'demo-bootstrap' });
  assert.deepEqual([approved.access.created, approved.access.granted, graphs.length], [1, 1, 1]);
  assert.deepEqual([history.length, history[0].event, history[0].revision], [1, 'bootstrap.demo', approved.revision]);
  assert.deepEqual([draft, review], [null, null]);
  assert.equal(checked.length, 2);
  assert.ok(checked.every(sql => sql.includes('"sage_test_demo"') && !sql.includes('"sage_demo"')));
  const { model } = await semantic.approved('replenishment');
  assert.ok(model.sources.every(source => source.database === 'sage_test_demo'));
  assert.deepEqual(audits, [{ event: 'sage.semantic.bootstrap', domainId: 'replenishment', outcome: 'installed', revision: approved.revision }]);
});

test('an approved revision is never replaced', async () => {
  const store = storage();
  const actor = { issuer: 'i', subject: 'reviewer' };
  const existing = configureSemantic({}, catalog, { store });
  const model = structuredClone(loadSemanticModel(new URL('../../../fixtures/demo/replenishment/semantic-model.json', import.meta.url)));
  await existing.bootstrap({ domainId: 'replenishment', model, actor, event: 'test' });
  const { semantic, audits } = task(store, { verifyQuery: async () => assert.fail('No check is needed') });
  const { approved, history } = await stateOf(semantic);
  assert.deepEqual([approved.revision, approved.approvedBy, history.length], [modelRevision(model), actor, 1]);
  assert.equal(audits[0].outcome, 'already_approved');
});

test('two tasks starting together install one revision', async () => {
  const store = storage();
  const waiting = [];
  // Both tasks have seen the empty state before either one writes.
  const verifyQuery = () => new Promise(resolve => {
    waiting.push(resolve);
    if (waiting.length >= 2) waiting.splice(0).forEach(release => release());
  });
  const tasks = [task(store, { verifyQuery }), task(store, { verifyQuery })];
  const states = await Promise.all(tasks.map(({ semantic }) => stateOf(semantic)));
  assert.equal(states[0].approved.revision, states[1].approved.revision);
  assert.equal(states[1].history.filter(({ event }) => event === 'bootstrap.demo').length, 1);
  assert.deepEqual(tasks.flatMap(({ audits }) => audits.map(({ outcome }) => outcome)).sort(), ['already_approved', 'installed']);
});

test('a failed check leaves no approval, and use retries it with a pause between later attempts', async () => {
  let failing = true;
  let calls = 0;
  let time = 0;
  const { semantic, base, audits } = task(storage(), { verifyQuery: async () => {
    calls += 1;
    if (failing) throw Object.assign(new SageError('SQL_INVALID'), { detail: 'TABLE_NOT_FOUND' });
  } }, { now: () => time });
  while (!audits.length) await new Promise(setImmediate);
  assert.equal((await base.handle({ action: 'semantic.state', domainId: 'replenishment' })).approved, null);
  assert.equal(audits[0].errorCode, 'SEMANTIC_MODEL_INVALID');
  assert.match(audits[0].details[0], /SQL_INVALID TABLE_NOT_FOUND/);

  assert.equal(await semantic.approved('replenishment'), null);
  assert.equal(audits.length, 2);
  failing = false;
  const before = calls;
  assert.equal((await stateOf(semantic)).approved, null);
  assert.equal(calls, before);
  time += 30_000;
  assert.equal((await semantic.approved('replenishment')).approvedBy.subject, 'demo-bootstrap');
  assert.deepEqual(audits.map(({ outcome }) => outcome), ['failed', 'failed', 'installed']);
});

test('invalid configuration stops the start', () => {
  const { base } = task(storage());
  for (const value of ['{', '{}', '{"domainId":"unknown","database":"a"}', '{"domainId":"replenishment","database":"a;b"}']) {
    assert.throws(() => withDemoModel(base, { json: value, catalog }), /Demo semantic model configuration is invalid/);
  }
  assert.throws(() => withDemoModel(null, { json, catalog }), /requires semantic model storage/);
});
