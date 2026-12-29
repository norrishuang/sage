import assert from 'node:assert/strict';
import test from 'node:test';
import { SageError } from '../errors.mjs';
import { loadRegistry } from '../release/registry.mjs';
import { loadSemanticModel } from './model.mjs';
import { checkItems, conceptLayer, proposeChanges, relevantSections, suggestionPrompt } from './ontology-suggest.mjs';
import { configureSemantic } from './service.mjs';

const demo = () => structuredClone(loadSemanticModel(new URL('../../../fixtures/demo/replenishment/semantic-model.json', import.meta.url)));
const by = (items, id) => items?.find(item => item.id === id);
const synonym = (concept, term) => ({ op: 'addSynonym', target: { concept }, synonym: term });
const stock = { op: 'addConcept', concept: { id: 'Stock', label: '库存', source: 'inventory-snapshot', key: ['inventory_snapshot_id'] } };
const stockLink = { op: 'addRelationship', relationship: { id: 'stockForBom', label: '库存用于', from: 'Stock', to: 'BomEntry',
  cardinality: 'many-to-many', join: [{ from: 'component_id', to: 'component_id' }] } };

// A chat model that answers with value, and records what it was asked.
function fakeChat(answer) {
  const calls = [];
  return { calls, model: 'fake-model', async completeJson(request) {
    calls.push(request);
    const value = typeof answer === 'function' ? await answer(request, calls.length) : answer;
    return { value, usage: {}, model: 'fake-model' };
  } };
}

test('the model sees the concept layer and related sections, never sample values', () => {
  const model = demo();
  model.sources[0].columns[1].sampleValues = ['SECRET-PLANT'];
  model.sources[0].columns[1].description = 'column note';
  const layer = conceptLayer(model);
  assert.deepEqual(layer.sources[0].columns[1], { name: 'plant_id', type: 'string' });
  assert.equal(layer.sources[0].table, 'sage_demo.inventory_snapshot');
  assert.deepEqual(Object.keys(layer).sort(), ['concepts', 'domain', 'relationships', 'sources']);
  const { system, user } = suggestionPrompt(model, '补充供应商资质的有效期说明');
  assert.ok(!user.includes('SECRET-PLANT') && !user.includes('column note') && !user.includes('sampleValues'));
  const input = JSON.parse(user);
  assert.deepEqual(Object.keys(input.operations).length, 11);
  assert.match(system, /JSON object/);
  // The intent names 资质, so the sections about qualifications come first.
  assert.deepEqual(input.documents.map(section => section.section).slice(0, 2).sort(), ['4.1', '4.2']);
  assert.deepEqual(relevantSections(model, 'zzz'), []);
  assert.deepEqual(relevantSections({ ...model, documents: undefined }, '资质'), []);
});

test('each proposed operation is checked after the valid ones before it', async () => {
  const model = demo();
  const answer = { rationale: '补充库存概念', changes: [
    { op: stock, reason: '库存是独立的业务实体' },
    { op: stockLink },
    { op: { op: 'deleteConcept', id: 'Nobody' }, reason: 'x' },
    { op: synonym('Nobody', '某物') },
    { op: { ...synonym('BomEntry', 'BOM'), extra: true } },
    'not an object',
    { op: synonym('BomEntry', '用料') }
  ] };
  const chat = fakeChat(answer);
  const result = await proposeChanges({ chat, model, intent: '增加库存' });
  assert.equal(chat.calls.length, 1);
  assert.equal(result.rationale, '补充库存概念');
  assert.deepEqual(result.items.map(item => item.valid), [true, true, false, false, false, false, true]);
  assert.deepEqual(result.items.map(item => item.index), [0, 1, 2, 3, 4, 5, 6]);
  assert.equal(result.items[0].summary, '新增概念「库存」（Stock）');
  assert.equal(result.items[0].reason, '库存是独立的业务实体');
  assert.match(result.items[2].errors[0], /^deleteConcept: concept Nobody does not exist/);
  assert.match(result.items[4].errors.join('\n'), /additional properties: extra/);
  assert.match(result.items[5].errors.join('\n'), /op must be one of/);
  // The model passed in is never changed.
  assert.deepEqual(model, demo());
  // A relationship to a concept the model no longer adds fails with it.
  assert.deepEqual(checkItems(demo(), [{ op: { ...stock, concept: { ...stock.concept, key: ['nope'] } } }, { op: stockLink }])
    .map(item => item.valid), [false, false]);

  const many = await proposeChanges({ chat: fakeChat({ changes: Array.from({ length: 60 }, (_, i) => ({ op: synonym('BomEntry', 'x' + i) })) }),
    model, intent: 'x' });
  assert.deepEqual([many.items.length, many.items.every(item => item.valid), many.warnings.length, many.rationale], [50, true, 1, '']);
  assert.deepEqual((await proposeChanges({ chat: fakeChat({ rationale: '无需修改', changes: [] }), model, intent: 'x' })).items, []);
});

test('a model that fails, answers badly or runs out of time stops the request', async () => {
  const model = demo();
  for (const value of [{}, { changes: 'x' }, { rationale: 'x' }]) {
    await assert.rejects(proposeChanges({ chat: fakeChat(value), model, intent: 'x' }), { code: 'MODEL_UNAVAILABLE' });
  }
  const failing = code => ({ model: 'm', completeJson: async () => { throw new SageError(code); } });
  await assert.rejects(proposeChanges({ chat: failing('MODEL_TIMEOUT'), model, intent: 'x' }), { code: 'MODEL_TIMEOUT' });
  await assert.rejects(proposeChanges({ chat: failing('MODEL_UNAVAILABLE'), model, intent: 'x' }), { code: 'MODEL_UNAVAILABLE' });
  await assert.rejects(proposeChanges({ chat: { completeJson: async () => { throw new Error('boom'); } }, model, intent: 'x' }),
    { code: 'MODEL_UNAVAILABLE' });
  // A slow model is cut off by the suggestion's own time limit.
  const slow = { model: 'm', completeJson: ({ signal }) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason));
  }) };
  await assert.rejects(proposeChanges({ chat: slow, model, intent: 'x', timeoutMs: 20 }), { code: 'MODEL_TIMEOUT' });
});

function memoryStore() {
  let state = { sequence: 0, version: 0, draft: null, review: null, approved: null, scans: [], history: [], operations: {} };
  const artifacts = new Map();
  return {
    state: () => state,
    load: async () => ({ state: structuredClone(state), etag: String(state.sequence) }),
    save: async (scope, etag, next) => { if (etag !== String(state.sequence)) return false; state = structuredClone(next); return true; },
    putArtifact: async (scope, kind, id, value) => { artifacts.set(kind + '/' + id, value); return value; },
    getArtifact: async (scope, kind, id) => artifacts.get(kind + '/' + id) ?? null
  };
}

function setup(answer) {
  const store = memoryStore();
  const chat = fakeChat(answer);
  const semantic = configureSemantic({}, loadRegistry().catalog, { store, chat });
  const actor = { issuer: 'idp', subject: 'editor' };
  const call = (action, payload, resourceId) => semantic.handle({ action, domainId: 'replenishment', actor, payload, resourceId });
  return { store, chat, semantic, call, actor };
}

test('a suggestion is stored as pending, and the picked items apply as one undoable ontology edit', async () => {
  const answer = { rationale: '补充库存', changes: [{ op: stock }, { op: stockLink }, { op: { op: 'deleteConcept', id: 'Nobody' } },
    { op: synonym('BomEntry', '用料') }] };
  const { store, chat, semantic, call, actor } = setup(answer);
  const suggest = (operationId, expectedVersion, intent = '增加库存概念') => call('semantic.ontology.suggest', { operationId, expectedVersion, intent });
  await assert.rejects(suggest('s', 0), { code: 'WORKFLOW_CONFLICT' });
  const { draft: { revision: original } } = await call('semantic.draft', { operationId: 'draft', expectedVersion: 0, model: demo() });
  for (const intent of ['', '  ', 'x'.repeat(1001), 3]) await assert.rejects(suggest('s', 1, intent), { code: 'BAD_REQUEST' });
  await assert.rejects(suggest('s', '1'), { code: 'BAD_REQUEST' });
  await assert.rejects(suggest('s', 0), { code: 'REVISION_CONFLICT' });
  assert.equal(chat.calls.length, 0);

  const { suggestion } = await suggest('s', 1);
  assert.equal(chat.calls.length, 1);
  assert.deepEqual([suggestion.status, suggestion.stale, suggestion.revision, suggestion.intent, suggestion.model, suggestion.counts],
    ['pending', false, original, '增加库存概念', 'fake-model', { items: 4, valid: 3 }]);
  assert.equal(suggestion.items.length, 4);
  assert.deepEqual(store.state().version, 1);
  assert.deepEqual(store.state().history.at(-1), { event: 'suggestion.created', suggestion: suggestion.id, actor,
    at: store.state().history.at(-1).at });
  // A retry returns the stored suggestion without asking the model again.
  assert.deepEqual((await suggest('s', 1)).suggestion, suggestion);
  assert.equal(chat.calls.length, 1);
  await assert.rejects(suggest('s', 1, '别的'), { code: 'OPERATION_CONFLICT' });

  const list = await call('semantic.ontology.suggestions');
  assert.deepEqual([list.revision, list.suggestions.map(item => item.id), list.suggestions[0].items, list.suggestions[0].artifact],
    [original, [suggestion.id], undefined, undefined]);
  assert.deepEqual((await call('semantic.ontology.suggestion', undefined, suggestion.id)).suggestion, suggestion);
  await assert.rejects(call('semantic.ontology.suggestion', undefined, 'nope'), { code: 'NOT_FOUND' });
  await assert.rejects(call('semantic.ontology.suggestion', undefined, '00000000-0000-0000-0000-000000000000'), { code: 'NOT_FOUND' });

  const apply = (operationId, items, expectedVersion = 1) => call('semantic.ontology.suggestion.apply', { operationId, expectedVersion, items }, suggestion.id);
  for (const items of [[], [9], [-1], [0, 0], ['0'], undefined]) await assert.rejects(apply('a', items), { code: 'BAD_REQUEST' });
  await assert.rejects(apply('a', [0, 2]), error => error.code === 'ONTOLOGY_OPS_INVALID' && /^\/items\/2 /.test(error.details[0]));
  // Item 1 needs item 0: without it, nothing applies and the error names the item of the suggestion.
  await assert.rejects(apply('a', [3, 1]), error => error.code === 'ONTOLOGY_OPS_INVALID' && /^\/items\/1 addRelationship/.test(error.details[0]));
  await assert.rejects(apply('a', [0], 0), { code: 'REVISION_CONFLICT' });
  assert.equal(store.state().version, 1);

  const applied = await apply('a', [3, 0]);
  assert.deepEqual([applied.version, applied.draft.via, applied.change.suggestion, applied.change.summary],
    [2, 'ops', suggestion.id, ['新增概念「库存」（Stock）', '为 BomEntry 添加同义词「用料」']]);
  assert.deepEqual([applied.suggestion.status, applied.suggestion.appliedItems, applied.suggestion.change, applied.suggestion.appliedRevision,
    applied.suggestion.stale], ['applied', [0, 3], applied.change.id, applied.draft.revision, false]);
  assert.deepEqual(await apply('a', [3, 0]), applied);
  await assert.rejects(apply('b', [1], 2), { code: 'SUGGESTION_CLOSED' });
  const model = await semantic.getModel('replenishment', applied.draft.revision);
  assert.deepEqual([by(model.concepts, 'Stock').origin, by(model.concepts, 'BomEntry').origin, by(model.concepts, 'BomEntry').synonyms.at(-1)],
    ['human', 'human', '用料']);
  assert.deepEqual(store.state().history.slice(-2).map(item => item.event), ['draft.ops', 'suggestion.applied']);
  const history = await call('semantic.ontology.history');
  assert.deepEqual([history.undo[0].suggestion, history.undo[0].change], [suggestion.id, applied.change.id]);
  const undone = await call('semantic.ontology.undo', { operationId: 'u', expectedVersion: 2 });
  assert.equal(undone.draft.revision, original);
  await assert.rejects(call('semantic.ontology.suggestion.discard', { operationId: 'd' }, suggestion.id), { code: 'SUGGESTION_CLOSED' });
});

test('a suggestion goes stale when the draft changes, and can be checked again or discarded', async () => {
  const { store, call } = setup({ rationale: '', changes: [{ op: synonym('BomEntry', '用料') }, { op: synonym('SupplierQuote', '报价单') }] });
  await call('semantic.draft', { operationId: 'draft', expectedVersion: 0, model: demo() });
  const { suggestion } = await call('semantic.ontology.suggest', { operationId: 's', expectedVersion: 1, intent: '补充同义词' });
  // Another edit adds one of the synonyms, so that item no longer applies.
  await call('semantic.ontology.ops', { operationId: 'o', expectedVersion: 1, ops: [synonym('BomEntry', '用料')] });
  const listed = (await call('semantic.ontology.suggestions')).suggestions[0];
  assert.equal(listed.stale, true);
  const apply = (operationId, expectedVersion) => call('semantic.ontology.suggestion.apply', { operationId, expectedVersion, items: [1] }, suggestion.id);
  await assert.rejects(apply('a', 2), { code: 'SUGGESTION_STALE' });
  await assert.rejects(call('semantic.ontology.suggestion.check', { operationId: 'c', expectedVersion: 1 }, suggestion.id), { code: 'REVISION_CONFLICT' });
  const checked = await call('semantic.ontology.suggestion.check', { operationId: 'c', expectedVersion: 2 }, suggestion.id);
  assert.deepEqual([checked.suggestion.stale, checked.suggestion.revision, checked.suggestion.items.map(item => item.valid), checked.suggestion.counts],
    [false, store.state().draft.revision, [false, true], { items: 2, valid: 1 }]);
  assert.match(checked.suggestion.items[0].errors[0], /already has synonym 用料/);
  assert.deepEqual(await call('semantic.ontology.suggestion.check', { operationId: 'c', expectedVersion: 2 }, suggestion.id), checked);
  const applied = await apply('a', 2);
  assert.equal(applied.suggestion.status, 'applied');

  const second = (await call('semantic.ontology.suggest', { operationId: 's2', expectedVersion: 3, intent: '再补充' })).suggestion;
  const discarded = await call('semantic.ontology.suggestion.discard', { operationId: 'd' }, second.id);
  assert.deepEqual([discarded.suggestion.status, discarded.suggestion.discardedBy.subject, store.state().history.at(-1).event, store.state().version],
    ['discarded', 'editor', 'suggestion.discarded', 3]);
  assert.deepEqual(await call('semantic.ontology.suggestion.discard', { operationId: 'd' }, second.id), discarded);
  await assert.rejects(call('semantic.ontology.suggestion.discard', { operationId: 'd2' }, second.id), { code: 'SUGGESTION_CLOSED' });
  await assert.rejects(call('semantic.ontology.suggestion.check', { operationId: 'c2', expectedVersion: 3 }, second.id), { code: 'SUGGESTION_CLOSED' });
  await assert.rejects(call('semantic.ontology.suggestion.apply', { operationId: 'a2', expectedVersion: 3, items: [0] }, second.id),
    { code: 'SUGGESTION_CLOSED' });
});

test('without a chat model, suggestions are not available', async () => {
  const store = memoryStore();
  const semantic = configureSemantic({}, loadRegistry().catalog, { store });
  const call = (action, payload) => semantic.handle({ action, domainId: 'replenishment', actor: { issuer: 'idp', subject: 'e' }, payload });
  await call('semantic.draft', { operationId: 'draft', expectedVersion: 0, model: demo() });
  await assert.rejects(call('semantic.ontology.suggest', { operationId: 's', expectedVersion: 1, intent: 'x' }), { code: 'NOT_IMPLEMENTED' });
  assert.deepEqual((await call('semantic.ontology.suggestions')).suggestions, []);
});

test('a suggestion cannot change business rules', () => {
  const [item] = checkItems(demo(), [{ op: { op: 'deleteRule', id: 'anything' }, reason: 'x' }]);
  assert.equal(item.valid, false);
  assert.match(item.errors[0], /op must be one of/);
  assert.doesNotMatch(item.errors[0], /Rule/);
});
