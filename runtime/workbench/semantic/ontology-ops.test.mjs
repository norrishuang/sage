import assert from 'node:assert/strict';
import test from 'node:test';
import Ajv2020 from 'ajv/dist/2020.js';
import { loadRegistry } from '../release/registry.mjs';
import { checkSemanticModel, loadSemanticModel } from './model.mjs';
import { applyInverse, applyOperations, inverseOf, operationListSchema, references } from './ontology-ops.mjs';
import { configureSemantic, modelRevision } from './service.mjs';

const demo = () => structuredClone(loadSemanticModel(new URL('../../../fixtures/demo/replenishment/semantic-model.json', import.meta.url)));
const by = (items, id) => items?.find(item => item.id === id);
const apply = (ops, model = demo(), options) => applyOperations(model, ops, options);
const rejects = (ops, pattern, model = demo()) => {
  const before = structuredClone(model);
  assert.throws(() => apply(ops, model), error => {
    assert.equal(error.code, 'ONTOLOGY_OPS_INVALID');
    assert.match(error.details.join('\n'), pattern);
    return true;
  });
  assert.deepEqual(model, before);
};
// Undo puts back exactly the model the change started from.
const reversible = (ops, model = demo()) => {
  const result = apply(ops, model);
  assert.deepEqual(checkSemanticModel(result.model), []);
  assert.deepEqual(applyInverse(result.model, inverseOf(model, result.model)), model);
  return result;
};

const stock = { id: 'Stock', label: '库存', source: 'inventory-snapshot', key: ['inventory_snapshot_id'],
  properties: [{ id: 'units', label: '件数', column: 'available_units' }] };

test('every operation shape is strict and the list schema stands alone', () => {
  const validate = new Ajv2020({ strictTypes: false }).compile(operationListSchema);
  assert.equal(validate([{ op: 'deleteRelationship', id: 'quotedBy' }]), true);
  assert.equal(validate([{ op: 'deleteRelationship', id: 'quotedBy', extra: 1 }]), false);
  rejects('x', /\/ops must be an array/);
  rejects([], /1 to 100/);
  rejects(Array(101).fill({ op: 'deleteRelationship', id: 'quotedBy' }), /1 to 100/);
  rejects([{ op: 'constructor' }], /\/ops\/0\/op must be one of addConcept/);
  rejects([null], /\/ops\/0\/op must be one of/);
  rejects([{ op: 'addSynonym', target: { concept: 'BomEntry' }, synonym: 'x' }, { op: 'deleteRelationship', id: 'quotedBy', force: true }],
    /\/ops\/1 must NOT have additional properties: force/);
  rejects([{ op: 'updateConcept', id: 'BomEntry' }], /\/ops\/0 must NOT have fewer than 3 properties/);
  rejects([{ op: 'addConcept', concept: { ...stock, id: 'stock' } }], /\/ops\/0\/concept\/id must match pattern/);
  rejects([{ op: 'addSynonym', target: { relationship: 'quotedBy', concept: 'BomEntry' }, synonym: 'x' }], /\/ops\/0\/target/);
  rejects([{ op: 'addSynonym', target: { concept: 'BomEntry' }, synonym: 'x'.repeat(101) }], /\/ops\/0\/synonym/);
});

test('concepts are added, updated and marked as confirmed', () => {
  const model = demo();
  model.concepts[1].origin = 'llm';
  const { model: result, summary } = reversible([{ op: 'addConcept', concept: stock },
    { op: 'updateConcept', id: 'BomEntry', label: '用料', description: null, synonyms: ['BOM'], labelColumn: null, key: ['bom_entry_id', 'product_id'] }], model);
  assert.deepEqual(by(result.concepts, 'Stock'), { ...stock, origin: 'human' });
  const bom = by(result.concepts, 'BomEntry');
  assert.deepEqual([bom.label, bom.description, bom.synonyms, bom.labelColumn, bom.key, bom.origin],
    ['用料', undefined, ['BOM'], undefined, ['bom_entry_id', 'product_id'], 'human']);
  assert.deepEqual(summary, ['新增概念「库存」（Stock）', '修改概念 BomEntry 的标签、说明、同义词、标签列、主键']);
  assert.equal(by(apply([{ op: 'updateConcept', id: 'BomEntry', synonyms: [] }]).model.concepts, 'BomEntry').synonyms, undefined);

  rejects([{ op: 'addConcept', concept: { ...stock, id: 'BomEntry' } }], /concept BomEntry already exists/);
  rejects([{ op: 'addConcept', concept: { ...stock, source: 'nowhere' } }], /source nowhere does not exist/);
  rejects([{ op: 'addConcept', concept: { ...stock, key: ['missing'] } }], /column missing does not exist in source inventory-snapshot/);
  rejects([{ op: 'addConcept', concept: { ...stock, properties: [...stock.properties, { id: 'more', label: '更多', column: 'available_units' }] } }],
    /properties units and more both map column available_units/);
  rejects([{ op: 'addConcept', concept: { ...stock, properties: [...stock.properties, { id: 'units', label: '其他', column: 'plant_id' }] } }],
    /repeats property units/);
  rejects([{ op: 'addConcept', concept: { ...stock, label: '  ' } }], /must not be blank/);
  rejects([{ op: 'updateConcept', id: 'Nobody', label: 'x' }], /\/ops\/0 updateConcept: concept Nobody does not exist/);
  rejects([{ op: 'updateConcept', id: 'BomEntry', labelColumn: 'available_units' }], /column available_units does not exist in source bill-of-materials/);
});

test('a concept with relationships is deleted only with cascade, and references to it go', () => {
  rejects([{ op: 'deleteConcept', id: 'SupplierQualification' }], /used by relationships qualifiedSupplier, quotedBy: delete them first or set cascade/);
  const { model, summary } = reversible([{ op: 'deleteConcept', id: 'SupplierQualification', cascade: true }]);
  assert.equal(by(model.concepts, 'SupplierQualification'), undefined);
  assert.deepEqual(model.relationships.map(item => item.id), ['usedInProduct']);
  assert.deepEqual(model.documents[0].concepts, ['InventoryPosition', 'BomEntry', 'SupplierQuote']);
  assert.deepEqual(summary, ['删除概念 SupplierQualification及其 2 个关系']);
  // A concept without relationships needs no cascade. The last relationship takes the list with it.
  const alone = reversible([{ op: 'deleteRelationship', id: 'usedInProduct' }, { op: 'deleteConcept', id: 'BomEntry' },
    { op: 'deleteRelationship', id: 'quotedBy' }, { op: 'deleteRelationship', id: 'qualifiedSupplier' }]).model;
  assert.equal(alone.relationships, undefined);
  rejects([{ op: 'deleteRelationship', id: 'quotedBy' }, { op: 'deleteRelationship', id: 'quotedBy' }], /\/ops\/1 deleteRelationship: relationship quotedBy does not exist/);
  // The model needs a concept.
  rejects(['InventoryPosition', 'BomEntry', 'SupplierQualification', 'SupplierQuote'].map(id => ({ op: 'deleteConcept', id, cascade: true })),
    /\/ops\/3 deleteConcept: \/concepts must NOT have fewer than 1 items/);
});

test('a merge turns the label into a synonym and moves relationships, properties and references', () => {
  const { model, warnings } = reversible([{ op: 'mergeConcepts', from: 'SupplierQuote', into: 'SupplierQualification' }]);
  const kept = by(model.concepts, 'SupplierQualification');
  assert.deepEqual(kept.synonyms, ['资质', '合格供应商', '供应商报价', '报价']);
  assert.equal(by(model.concepts, 'SupplierQuote'), undefined);
  // supplier_qualification has neither quote_version nor unit_price_cny.
  assert.deepEqual(kept.properties.map(item => item.id), ['supplier', 'validFrom', 'validTo']);
  assert.equal(warnings.length, 3);
  // The quote table no longer reaches SupplierQualification through one many-to-one path, so the dimension goes.
  assert.match(warnings[2], /lowestQuotePrice 去掉了无法关联的维度 SupplierQualification\.supplier_name/);
  assert.deepEqual([by(model.relationships, 'quotedBy').from, by(model.relationships, 'quotedBy').to], ['SupplierQualification', 'SupplierQualification']);
  assert.deepEqual(model.documents[0].concepts, ['InventoryPosition', 'BomEntry', 'SupplierQualification']);

  // Stock reads the same table as InventoryPosition, so its properties move and its relationship is a duplicate.
  const base = apply([{ op: 'addConcept', concept: { ...stock, properties: [...stock.properties, { id: 'plantName', label: '工厂名称', column: 'plant_name' }] } },
    { op: 'addRelationship', relationship: { id: 'stockUse', label: '用料', from: 'BomEntry', to: 'Stock', cardinality: 'many-to-one',
      join: [{ from: 'component_id', to: 'component_id' }, { from: 'plant_id', to: 'plant_id' }] } }]).model;
  base.documents[0].concepts.push('Stock');
  const seen = [];
  const handler = { target: 'relationship', owner: 'rule', find: () => [], rewrite: (_, renames) => seen.push(...renames) };
  const merged = applyOperations(base, [{ op: 'mergeConcepts', from: 'Stock', into: 'InventoryPosition' }], { references: [...references, handler] });
  assert.deepEqual(merged.model.relationships.map(item => item.id), ['usedInProduct', 'qualifiedSupplier', 'quotedBy']);
  assert.deepEqual(seen, [['stockUse', 'usedInProduct']]);
  const position = by(merged.model.concepts, 'InventoryPosition');
  assert.deepEqual(position.properties.map(item => item.id), ['plant', 'component', 'snapshotAt', 'availableUnits', 'netDemand7d', 'plantName']);
  assert.deepEqual(position.synonyms, ['库存', '缺料', '组件']);
  assert.deepEqual(merged.model.documents[0].concepts, ['InventoryPosition', 'BomEntry', 'SupplierQualification', 'SupplierQuote']);
  assert.deepEqual(applyInverse(merged.model, inverseOf(base, merged.model)), base);

  rejects([{ op: 'mergeConcepts', from: 'BomEntry', into: 'BomEntry' }], /cannot be merged into itself/);
  rejects([{ op: 'mergeConcepts', from: 'SupplierQualification', into: 'BomEntry' }],
    /relationship quotedBy joins on supplier_id, which source bill-of-materials does not have/);
});

test('references outside the ontology are rewritten, or block an operation when they are required', () => {
  const found = [{ owner: 'stock-rule', id: 'InventoryPosition.availableUnits' }];
  const rule = { target: 'property', owner: 'rule', required: true, find: () => found, rewrite: () => {} };
  const options = { references: [...references, rule] };
  assert.throws(() => applyOperations(demo(), [{ op: 'unmapProperty', concept: 'InventoryPosition', id: 'availableUnits' }], options),
    error => error.details[0] === '/ops/0 unmapProperty: property InventoryPosition.availableUnits is used by rule stock-rule');
  assert.throws(() => applyOperations(demo(), [{ op: 'deleteConcept', id: 'InventoryPosition', cascade: true }], options),
    { code: 'ONTOLOGY_OPS_INVALID' });
  // Metrics and verified queries name tables and columns, which stay.
  const { model } = reversible([{ op: 'deleteConcept', id: 'InventoryPosition', cascade: true }]);
  assert.deepEqual([model.metrics, model.verifiedQueries], [demo().metrics, demo().verifiedQueries]);
});

test('relationships are checked for their ends, column types and duplicate paths', () => {
  const relationship = { id: 'stockOf', label: '库存', from: 'BomEntry', to: 'InventoryPosition', cardinality: 'many-to-one',
    join: [{ from: 'product_id', to: 'component_id' }] };
  const { model, summary } = reversible([{ op: 'addRelationship', relationship },
    { op: 'updateRelationship', id: 'stockOf', cardinality: 'many-to-many', description: '说明', synonyms: ['存货'] },
    { op: 'updateRelationship', id: 'stockOf', description: null }]);
  assert.deepEqual(by(model.relationships, 'stockOf'), { ...relationship, cardinality: 'many-to-many', synonyms: ['存货'], origin: 'human' });
  assert.equal(summary[0], '新增关系「库存」（stockOf）：BomEntry → InventoryPosition');
  assert.equal(summary[1], '修改关系 stockOf 的基数、说明、同义词');

  rejects([{ op: 'addRelationship', relationship: { ...relationship, id: 'usedInProduct' } }], /relationship usedInProduct already exists/);
  rejects([{ op: 'addRelationship', relationship: { ...relationship, to: 'Nobody' } }], /concept Nobody does not exist/);
  rejects([{ op: 'addRelationship', relationship: { ...relationship, join: [{ from: 'product_id', to: 'available_units' }] } }],
    /joins bill-of-materials.product_id \(string\) to inventory-snapshot.available_units \(int\)/);
  rejects([{ op: 'addRelationship', relationship: { ...relationship, join: [{ from: 'nothing', to: 'component_id' }] } }],
    /column nothing does not exist in source bill-of-materials/);
  // The same join written in the other direction, or with its pairs in another order, is the same path.
  rejects([{ op: 'addRelationship', relationship: { ...relationship, join: [{ from: 'component_id', to: 'component_id' }, { from: 'plant_id', to: 'plant_id' }] } }],
    /repeats relationship usedInProduct/);
  rejects([{ op: 'addRelationship', relationship: { ...relationship, from: 'InventoryPosition', to: 'SupplierQualification',
    join: [{ from: 'component_id', to: 'component_id' }, { from: 'plant_id', to: 'plant_id' }] } }], /repeats relationship qualifiedSupplier/);
  rejects([{ op: 'updateRelationship', id: 'qualifiedSupplier', to: 'BomEntry' }], /repeats relationship usedInProduct/);
  rejects([{ op: 'updateRelationship', id: 'quotedBy', from: 'BomEntry' }], /column supplier_id does not exist in source bill-of-materials/);
  // Numbers of any width compare, so do character types.
  const widened = demo();
  widened.sources[0].columns.find(column => column.name === 'available_units').type = 'bigint';
  widened.sources[3].columns.find(column => column.name === 'unit_price_cny').type = 'DECIMAL(12, 4)';
  apply([{ op: 'addRelationship', relationship: { id: 'priced', label: '价格', from: 'InventoryPosition', to: 'SupplierQuote',
    cardinality: 'many-to-many', join: [{ from: 'available_units', to: 'unit_price_cny' }] } }], widened);
});

test('properties are mapped to columns of a compatible type and unmapped', () => {
  const { model, summary } = reversible([
    { op: 'mapProperty', concept: 'BomEntry', id: 'productName', column: 'product_name', label: '成品名称', synonyms: ['产品名'] },
    { op: 'mapProperty', concept: 'InventoryPosition', id: 'plant', column: 'plant_name', description: '名称' },
    { op: 'unmapProperty', concept: 'SupplierQuote', id: 'quoteVersion' },
    { op: 'unmapProperty', concept: 'SupplierQuote', id: 'unitPrice' }]);
  assert.deepEqual(by(by(model.concepts, 'BomEntry').properties, 'productName'),
    { id: 'productName', label: '成品名称', column: 'product_name', synonyms: ['产品名'] });
  assert.deepEqual(by(by(model.concepts, 'InventoryPosition').properties, 'plant'), { id: 'plant', label: '工厂', column: 'plant_name', description: '名称' });
  assert.equal(by(model.concepts, 'SupplierQuote').properties, undefined);
  assert.equal(by(model.concepts, 'SupplierQuote').origin, 'human');
  assert.deepEqual(summary.slice(0, 1), ['将 BomEntry.productName 映射到列 product_name']);

  rejects([{ op: 'mapProperty', concept: 'BomEntry', id: 'productName', column: 'product_name' }], /property productName is new and needs a label/);
  rejects([{ op: 'mapProperty', concept: 'BomEntry', id: 'x', column: 'missing', label: 'x' }], /column missing does not exist/);
  rejects([{ op: 'mapProperty', concept: 'InventoryPosition', id: 'availableUnits', column: 'plant_name' }],
    /property availableUnits maps available_units \(int\); plant_name \(string\) is not compatible: unmap it first/);
  rejects([{ op: 'mapProperty', concept: 'InventoryPosition', id: 'stock', column: 'available_units', label: '库存' }],
    /column available_units is already mapped by property availableUnits/);
  rejects([{ op: 'unmapProperty', concept: 'BomEntry', id: 'nothing' }], /concept BomEntry has no property nothing/);
  // Unmapping first lets the property take a column of another type.
  apply([{ op: 'unmapProperty', concept: 'InventoryPosition', id: 'availableUnits' },
    { op: 'mapProperty', concept: 'InventoryPosition', id: 'availableUnits', column: 'component_name', label: '组件名称' }]);
});

test('synonyms are added to and removed from concepts, properties and relationships', () => {
  const model = demo();
  model.relationships[2].origin = 'llm';
  const { model: result } = reversible([
    { op: 'addSynonym', target: { concept: 'SupplierQuote' }, synonym: '报价单' },
    { op: 'addSynonym', target: { concept: 'BomEntry', property: 'product' }, synonym: '产品' },
    { op: 'addSynonym', target: { relationship: 'quotedBy' }, synonym: '有报价' },
    { op: 'removeSynonym', target: { concept: 'SupplierQuote' }, synonym: '报价' }], model);
  assert.deepEqual(by(result.concepts, 'SupplierQuote').synonyms, ['报价单']);
  assert.deepEqual(by(by(result.concepts, 'BomEntry').properties, 'product').synonyms, ['产品']);
  assert.deepEqual([by(result.relationships, 'quotedBy').synonyms, by(result.relationships, 'quotedBy').origin], [['有报价'], 'human']);
  const none = apply([{ op: 'removeSynonym', target: { concept: 'SupplierQuote' }, synonym: '报价' }]).model;
  assert.equal(by(none.concepts, 'SupplierQuote').synonyms, undefined);

  rejects([{ op: 'addSynonym', target: { concept: 'SupplierQuote' }, synonym: '报价' }], /SupplierQuote already has synonym 报价/);
  rejects([{ op: 'removeSynonym', target: { relationship: 'quotedBy' }, synonym: '报价' }], /quotedBy has no synonym 报价/);
  rejects([{ op: 'addSynonym', target: { concept: 'BomEntry', property: 'nothing' }, synonym: 'x' }], /concept BomEntry has no property nothing/);
  rejects([{ op: 'addSynonym', target: { relationship: 'nothing' }, synonym: 'x' }], /relationship nothing does not exist/);
  rejects([{ op: 'addSynonym', target: { concept: 'BomEntry' }, synonym: ' ' }], /synonym must not be blank/);
});

test('a change applies completely or not at all, and its inverse fails once the model drifted', () => {
  rejects([{ op: 'addSynonym', target: { concept: 'BomEntry' }, synonym: '用料' }, { op: 'deleteConcept', id: 'BomEntry' }],
    /\/ops\/1 deleteConcept: concept BomEntry is used by relationships usedInProduct/);
  const before = demo();
  const { model } = apply([{ op: 'addSynonym', target: { concept: 'BomEntry' }, synonym: '用料' }], before);
  const inverse = inverseOf(before, model);
  assert.deepEqual(Object.keys(inverse.changes), ['concepts']);
  assert.deepEqual(inverse.changes.concepts.put.map(item => item.id), ['BomEntry']);
  model.concepts[1].label = '其他';
  assert.throws(() => applyInverse(model, inverse), { code: 'REVISION_CONFLICT' });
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

test('the service writes each change as a draft revision with undo, redo and history', async () => {
  const store = memoryStore();
  const semantic = configureSemantic({}, loadRegistry().catalog, { store });
  const actor = { issuer: 'idp', subject: 'editor' };
  const call = (action, payload, resourceId) => semantic.handle({ action, domainId: 'replenishment', actor, payload, resourceId });
  const ops = [{ op: 'addSynonym', target: { concept: 'BomEntry' }, synonym: '用料' }, { op: 'deleteRelationship', id: 'quotedBy' }];
  const editing = (operationId, expectedVersion, list = ops) => call('semantic.ontology.ops', { operationId, expectedVersion, ops: list });

  await assert.rejects(editing('a', 0), { code: 'WORKFLOW_CONFLICT' });
  const { draft: { revision: original } } = await call('semantic.draft', { operationId: 'draft', expectedVersion: 0, model: demo() });
  await assert.rejects(call('semantic.ontology.undo', { operationId: 'u0', expectedVersion: 1 }), { code: 'ONTOLOGY_HISTORY_EMPTY' });
  await assert.rejects(editing('a', 0), { code: 'REVISION_CONFLICT' });
  await assert.rejects(editing('a', '1'), { code: 'BAD_REQUEST' });
  await assert.rejects(editing('a', 1, [{ op: 'deleteConcept', id: 'BomEntry' }]), { code: 'ONTOLOGY_OPS_INVALID' });
  assert.equal(store.state().version, 1);

  const edited = await editing('a', 1);
  assert.deepEqual([edited.version, edited.draft.via, edited.history], [2, 'ops', { undo: 1, redo: 0 }]);
  assert.deepEqual(edited.change.summary, ['为 BomEntry 添加同义词「用料」', '删除关系 quotedBy']);
  assert.equal(edited.change.inverse, undefined);
  assert.deepEqual(await editing('a', 1), edited);
  await assert.rejects(editing('a', 1, ops.slice(0, 1)), { code: 'OPERATION_CONFLICT' });
  await assert.rejects(editing('b', 1), { code: 'REVISION_CONFLICT' });
  const changed = await semantic.getModel('replenishment', edited.draft.revision);
  assert.equal(by(changed.relationships, 'quotedBy'), undefined);
  assert.equal(store.state().history.at(-1).event, 'draft.ops');

  const history = await call('semantic.ontology.history');
  assert.deepEqual([history.revision, history.undo.length, history.redo.length], [edited.draft.revision, 1, 0]);
  assert.deepEqual([history.undo[0].before, history.undo[0].after, history.undo[0].count, history.undo[0].actor], [original, edited.draft.revision, 2, actor]);
  const detail = await call('semantic.ontology.change', undefined, edited.change.id);
  assert.deepEqual([detail.change.ops, detail.change.inverse], [ops, undefined]);
  await assert.rejects(call('semantic.ontology.change', undefined, 'f'.repeat(64)), { code: 'NOT_FOUND' });

  const undone = await call('semantic.ontology.undo', { operationId: 'u1', expectedVersion: 2 });
  assert.deepEqual([undone.draft.revision, undone.draft.via, undone.version, undone.history], [original, 'undo', 3, { undo: 0, redo: 1 }]);
  assert.deepEqual(await call('semantic.ontology.undo', { operationId: 'u1', expectedVersion: 2 }), undone);
  await assert.rejects(call('semantic.ontology.undo', { operationId: 'u2', expectedVersion: 3 }), { code: 'ONTOLOGY_HISTORY_EMPTY' });
  const redone = await call('semantic.ontology.redo', { operationId: 'r1', expectedVersion: 3 });
  assert.deepEqual([redone.draft.revision, redone.draft.via, redone.history], [edited.draft.revision, 'redo', { undo: 1, redo: 0 }]);
  await assert.rejects(call('semantic.ontology.redo', { operationId: 'r2', expectedVersion: 4 }), { code: 'ONTOLOGY_HISTORY_EMPTY' });

  // A new change after an undo drops what could be redone.
  await call('semantic.ontology.undo', { operationId: 'u3', expectedVersion: 4 });
  const other = await editing('c', 5, [{ op: 'addSynonym', target: { relationship: 'quotedBy' }, synonym: '有报价' }]);
  assert.deepEqual(other.history, { undo: 1, redo: 0 });
  // Another kind of draft write ends the history.
  const model = await semantic.getModel('replenishment', other.draft.revision);
  await call('semantic.draft', { operationId: 'edit', expectedVersion: 6, model: { ...model, domain: { ...model.domain, name: '补货计划' } } });
  assert.deepEqual((await call('semantic.ontology.history')).undo, []);
  await assert.rejects(call('semantic.ontology.undo', { operationId: 'u4', expectedVersion: 7 }), { code: 'ONTOLOGY_HISTORY_EMPTY' });
  assert.equal(modelRevision(model), other.draft.revision);
});

test('without a draft a change starts from the approved revision and withdraws nothing it should not', async () => {
  const store = memoryStore();
  const semantic = configureSemantic({}, loadRegistry().catalog, { store });
  const editor = { issuer: 'idp', subject: 'editor' };
  await semantic.bootstrap({ domainId: 'replenishment', model: demo(), actor: editor, event: 'bootstrap.demo' });
  const approved = store.state().approved.revision;
  const call = (action, payload, actor = editor) => semantic.handle({ action, domainId: 'replenishment', actor, payload });
  const edited = await call('semantic.ontology.ops', { operationId: 'a', expectedVersion: 0,
    ops: [{ op: 'updateConcept', id: 'BomEntry', label: '用料' }] });
  assert.deepEqual([edited.version, edited.draft.via], [1, 'ops']);
  await call('semantic.submit', { operationId: 's', expectedVersion: 1 });
  // Undoing withdraws the submission, like any draft change, and returns to the approved content.
  const undone = await call('semantic.ontology.undo', { operationId: 'u', expectedVersion: 1 });
  assert.deepEqual([undone.draft.revision, store.state().review], [approved, null]);
});

test('metric references to other concepts follow merges, drop lost dimensions and keep filters from widening', () => {
  const model = demo();
  const metric = by(model.metrics, 'lowestQuotePrice');
  metric.filters = [{ column: 'SupplierQualification.supplier_name', op: '!=', value: '停用供应商' }];
  assert.deepEqual(checkSemanticModel(model), []);
  assert.throws(() => apply([{ op: 'deleteConcept', id: 'SupplierQualification', cascade: true }], model),
    error => error.code === 'ONTOLOGY_OPS_INVALID' && /used by metric filter lowestQuotePrice/.test(error.details.join(' ')));

  delete metric.filters;
  const { model: deleted, warnings } = apply([{ op: 'deleteConcept', id: 'SupplierQualification', cascade: true }], model);
  assert.deepEqual(by(deleted.metrics, 'lowestQuotePrice').dimensions, ['plant_id', 'component_id', 'supplier_id']);
  assert.ok(warnings.some(text => /SupplierQualification\.supplier_name/.test(text)));
});
