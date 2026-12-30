// Where rules come from in the semantic lifecycle: inference during a scan or as its own action, and people's edits.
import assert from 'node:assert/strict';
import test from 'node:test';
import { SageError } from '../errors.mjs';
import { loadRegistry } from '../catalog.mjs';
import { loadSemanticModel } from './model.mjs';
import { configureSemantic } from './service.mjs';

const catalog = loadRegistry().catalog;
const demo = () => structuredClone(loadSemanticModel(new URL('../../../fixtures/demo/replenishment/semantic-model.json', import.meta.url)));
const env = { SAGE_SEMANTIC_DOMAINS_JSON: JSON.stringify({ replenishment: { databases: ['sage_demo'] } }) };
const editor = { issuer: 'https://idp', subject: 'editor' };
const proposal = { id: 'quoteKeyUnique', label: '报价编号唯一', kind: 'unique', source: 'supplier-quote', columns: ['supplier_quote_id'],
  severity: 'error', status: 'pending', documents: [{ document: 'expedited-replenishment', section: '4.1' }], origin: 'llm' };

function memoryStore() {
  let state = { sequence: 0, version: 0, draft: null, review: null, approved: null, scans: [], history: [], operations: {} };
  let etag = 0;
  const artifacts = new Map();
  return {
    state: () => state,
    load: async () => ({ state: structuredClone(state), etag: String(etag) }),
    save: async (scope, tag, next) => tag === String(etag) && Boolean((state = structuredClone(next)) && ++etag),
    putArtifact: async (scope, kind, id, value) => { artifacts.set(kind + ':' + id, value); },
    getArtifact: async (scope, kind, id) => artifacts.get(kind + ':' + id) ?? null
  };
}

function fixture(overrides = {}) {
  const tasks = [];
  const store = memoryStore();
  const inferences = [];
  const semantic = configureSemantic(env, catalog, {
    store,
    scanner: { scanDatabases: async () => ({ sources: demo().sources.map(({ rowScopes, ...source }) => ({ ...source, origin: 'scan' })),
      skipped: [], truncated: false }) },
    draftModel: ({ domain, sources }) => ({ ...demo(), domain: { ...demo().domain, ...domain }, sources, scopes: undefined }),
    chat: { model: 'fake' },
    induceModel: async ({ draft }) => ({ model: draft, report: { model: 'fake', accepted: {}, dropped: [], repaired: false } }),
    induceRules: async input => {
      inferences.push(input);
      // Like the real inference, it keeps people's rules.
      const kept = (input.model.rules ?? []).filter(rule => rule.id !== proposal.id || rule.origin === 'human');
      return { model: { ...input.model, rules: kept.some(rule => rule.id === proposal.id) ? kept : [...kept, proposal] },
        report: { model: 'fake', accepted: 1, rules: [proposal.id], dropped: [{ id: 'ghost', reason: 'references missing column' }], repaired: true } };
    },
    schedule: task => { tasks.push(task); },
    ...overrides
  });
  const call = (action, payload, resourceId) => semantic.handle({ action, domainId: 'replenishment', actor: editor, payload, resourceId });
  return { semantic, store, inferences, call, settle: () => Promise.all(tasks.splice(0).map(task => task())) };
}

test('a scan proposes pending rules after model induction and records what it dropped', async () => {
  const { semantic, store, inferences, call, settle } = fixture();
  await call('semantic.scan', { operationId: 'scan', shareSampleValues: false });
  await settle();
  const [scan] = (await call('semantic.state')).scans;
  assert.deepEqual(scan.induction.rules, { accepted: 1, dropped: 1, repaired: true,
    droppedRules: [{ id: 'ghost', reason: 'references missing column' }] });
  assert.equal(scan.counts.rules, 1);
  assert.equal(inferences[0].shareSampleValues, false);
  assert.deepEqual(inferences[0].documents, demo().documents);
  const model = await semantic.getModel('replenishment', store.state().draft.revision);
  assert.deepEqual(model.rules, [proposal]);

  // People confirm it; a rescan keeps their version and drops nothing else of theirs.
  const edited = await call('semantic.ontology.ops', { operationId: 'confirm', expectedVersion: 1,
    ops: [{ op: 'setRuleStatus', id: 'quoteKeyUnique', status: 'active' }] });
  assert.deepEqual([edited.draft.via, edited.change.summary], ['ops', ['启用规则 quoteKeyUnique']]);
  await call('semantic.scan', { operationId: 'rescan' });
  await settle();
  const rescanned = await semantic.getModel('replenishment', store.state().draft.revision);
  assert.deepEqual(inferences[1].model.rules, [{ ...proposal, status: 'active', origin: 'human' }]);
  assert.equal(rescanned.rules[0].origin, 'human');
});

test('a slow or failing rule model leaves the induced draft in place', async () => {
  for (const code of ['MODEL_TIMEOUT', 'MODEL_UNAVAILABLE']) {
    const { semantic, store, call, settle } = fixture({ induceRules: async () => { throw new SageError(code); } });
    await call('semantic.scan', { operationId: 'scan' });
    await settle();
    const [scan] = (await call('semantic.state')).scans;
    assert.deepEqual([scan.status, scan.induction.rules], ['succeeded', { errorCode: code }]);
    assert.equal((await semantic.getModel('replenishment', store.state().draft.revision)).rules, undefined);
  }
  const { call, settle } = fixture({ induceModel: async () => { throw new SageError('MODEL_TIMEOUT'); },
    induceRules: async () => assert.fail('rules are not inferred when model induction failed') });
  await call('semantic.scan', { operationId: 'scan' });
  await settle();
  assert.equal((await call('semantic.state')).scans[0].induction.rules, undefined);
});

test('rule inference runs in the background on the draft and becomes the next draft unless the draft moved on', async () => {
  const unavailable = fixture({ induceRules: undefined });
  await assert.rejects(unavailable.call('semantic.inferRules', { operationId: 'a', expectedVersion: 0 }), { code: 'NOT_IMPLEMENTED' });
  const { semantic, store, inferences, call, settle } = fixture();
  await assert.rejects(call('semantic.inferRules', { operationId: 'a', expectedVersion: 0 }), { code: 'WORKFLOW_CONFLICT' });
  await assert.rejects(call('semantic.inferRules', { operationId: 'a', expectedVersion: '0' }), { code: 'BAD_REQUEST' });
  await assert.rejects(call('semantic.inferRules', { operationId: 'a', expectedVersion: 0, shareSampleValues: 'no' }), { code: 'BAD_REQUEST' });
  const saved = await call('semantic.draft', { operationId: 'edit', expectedVersion: 0, model: demo() });
  await assert.rejects(call('semantic.inferRules', { operationId: 'a', expectedVersion: 0 }), { code: 'REVISION_CONFLICT' });

  const { inference } = await call('semantic.inferRules', { operationId: 'infer', expectedVersion: 1 });
  assert.deepEqual([inference.status, inference.baseRevision, inference.startedBy], ['running', saved.draft.revision, editor]);
  assert.deepEqual(await call('semantic.inferRules', { operationId: 'infer', expectedVersion: 1 }), { inference });
  await assert.rejects(call('semantic.inferRules', { operationId: 'other', expectedVersion: 1 }), { code: 'RULE_INFERENCE_BUSY' });
  await settle();
  const state = await call('semantic.state');
  const [done] = state.ruleInferences;
  assert.deepEqual([done.status, done.adopted, done.accepted, done.dropped, state.draft.via, state.draft.inferenceId, state.version],
    ['succeeded', true, 1, 1, 'rules', inference.id, 2]);
  assert.equal(state.history[0].event, 'draft.rules');
  assert.equal(inferences[0].shareSampleValues, true);
  assert.deepEqual((await semantic.getModel('replenishment', done.revision)).rules, [proposal]);

  // The draft changes while the model answers: the result waits to be adopted.
  await call('semantic.inferRules', { operationId: 'second', expectedVersion: 2 });
  const current = await semantic.getModel('replenishment', store.state().draft.revision);
  await call('semantic.draft', { operationId: 'edit-2', expectedVersion: 2, model: { ...current, domain: { ...current.domain, name: '补货计划' } } });
  await settle();
  const [late] = (await call('semantic.state')).ruleInferences;
  assert.deepEqual([late.status, late.adopted, store.state().version, store.state().draft.via], ['succeeded', undefined, 3, 'edit']);
  assert.ok(late.revision);
  // Adopting it is remembered, also after later edits of the draft.
  await call('semantic.adopt', { operationId: 'adopt', expectedVersion: 3, revision: late.revision });
  assert.equal((await call('semantic.state')).ruleInferences[0].adopted, true);
});

test('rule inference records failures and leaves the draft alone when nothing is new', async () => {
  const empty = fixture({ induceRules: async ({ model }) => ({ model, report: { model: 'fake', accepted: 0, rules: [], dropped: [], repaired: false } }) });
  await empty.call('semantic.draft', { operationId: 'edit', expectedVersion: 0, model: demo() });
  await empty.call('semantic.inferRules', { operationId: 'infer', expectedVersion: 1 });
  await empty.settle();
  const [nothing] = (await empty.call('semantic.state')).ruleInferences;
  assert.deepEqual([nothing.status, nothing.revision, nothing.accepted, empty.store.state().version], ['succeeded', undefined, 0, 1]);

  const failing = fixture({ induceRules: async () => { throw new SageError('MODEL_TIMEOUT'); } });
  await failing.call('semantic.draft', { operationId: 'edit', expectedVersion: 0, model: demo() });
  await failing.call('semantic.inferRules', { operationId: 'infer', expectedVersion: 1 });
  await failing.settle();
  const [failed] = (await failing.call('semantic.state')).ruleInferences;
  assert.deepEqual([failed.status, failed.errorCode, failing.store.state().version], ['failed', 'MODEL_TIMEOUT', 1]);
  // A new inference may start once the earlier one finished.
  await failing.call('semantic.inferRules', { operationId: 'again', expectedVersion: 1 });
});
