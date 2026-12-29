import assert from 'node:assert/strict';
import test from 'node:test';
import { checkSemanticModel, loadSemanticModel, SemanticModelError, validateSemanticModel, withDatabase } from './model.mjs';

const demoUrl = new URL('../../../fixtures/demo/replenishment/semantic-model.json', import.meta.url);
const demo = () => structuredClone(loadSemanticModel(demoUrl));

test('the bundled demo model is valid', () => {
  const model = demo();
  assert.equal(model.domain.id, 'replenishment');
  assert.deepEqual(model.sources.map(source => source.table),
    ['inventory_snapshot', 'bill_of_materials', 'supplier_qualification', 'supplier_quote']);
});

test('cross references are checked', () => {
  const model = demo();
  model.concepts[0].key = ['missing_column'];
  model.relationships[0].to = 'Unknown';
  model.metrics[0].source = 'nowhere';
  model.sources[1].rowScopes = { region: 'plant_id' };
  model.documents[0].concepts.push('Ghost');
  const errors = checkSemanticModel(model);
  for (const expected of [/concept InventoryPosition references missing column inventory-snapshot.missing_column/,
    /relationship usedInProduct ends at unknown concept Unknown/, /metric shortageUnits references unknown source nowhere/,
    /source bill-of-materials binds unknown scope region/, /document expedited-replenishment references unknown concept Ghost/]) {
    assert.ok(errors.some(error => expected.test(error)), `expected ${expected} in ${errors.join('\n')}`);
  }
  assert.throws(() => validateSemanticModel(model), SemanticModelError);
});

test('verified queries are single SELECT statements over declared sources', () => {
  const model = demo();
  model.verifiedQueries[0].sql = 'SELECT 1 FROM "sage_demo"."supplier_quote"; DROP TABLE x';
  model.verifiedQueries[1].sql = 'DELETE FROM sage_demo.supplier_quote';
  const errors = checkSemanticModel(model);
  assert.ok(errors.some(error => /plant-shortage-summary must be one SELECT/.test(error)));
  assert.ok(errors.some(error => /plant-shortage-summary reads undeclared table sage_demo.supplier_quote/.test(error)));
  assert.ok(errors.some(error => /short-component-suppliers must be one SELECT/.test(error)));
});

test('duplicate identifiers and table bindings are rejected', () => {
  const model = demo();
  model.sources.push({ ...model.sources[0], id: 'inventory-copy' });
  model.concepts.push({ ...model.concepts[0] });
  const errors = checkSemanticModel(model);
  assert.ok(errors.some(error => /both bind sage_demo.inventory_snapshot/.test(error)));
  assert.ok(errors.some(error => /duplicate concept id InventoryPosition/.test(error)));
});

test('schema violations are reported with their path', () => {
  const model = demo();
  model.sources[0].columns[0].name = 'Bad Name';
  assert.ok(checkSemanticModel(model).some(error => error.startsWith('/sources/0/columns/0/name')));
});

test('the demo model can be placed in a namespaced database', () => {
  const model = withDatabase(demo(), 'sage_prod_sage_demo');
  assert.ok(model.sources.every(source => source.database === 'sage_prod_sage_demo'));
  for (const query of model.verifiedQueries) {
    assert.doesNotMatch(query.sql, /"sage_demo"\./);
    assert.match(query.sql, /"sage_prod_sage_demo"\."inventory_snapshot"/);
  }
});

test('standard questions carry an expected value, rows or refusal, and their comparison fits the expectation', () => {
  const model = demo();
  const question = (id, extra) => ({ id, question: '华东缺多少件？', required: false, status: 'active', ...extra });
  model.evaluations = [
    question('shortage', { scopeValues: ['EAST'], expected: { kind: 'value', column: 'shortage_units', value: 120 }, required: true }),
    question('suppliers', { expected: { kind: 'rows', columns: ['supplier_id', 'unit_price_cny'], rows: [['S-1', '12.50'], ['S-2', null]] },
      compare: 'unordered', tolerance: { rel: 0.001 } }),
    question('deleteAll', { expected: { kind: 'refusal', errorCode: 'SQL_REJECTED' } }),
    // A competency question without an expected result is no regression check.
    question('coverage', { status: 'pending', origin: 'llm' })
  ];
  assert.deepEqual(checkSemanticModel(model), []);

  const broken = demo();
  delete broken.scopes;
  broken.sources.forEach(source => { delete source.rowScopes; });
  broken.evaluations = [
    question('a', { scopeValues: ['EAST'] }),
    question('b', { required: true }),
    question('c', { compare: 'exact' }),
    question('d', { expected: { kind: 'refusal' }, compare: 'exact' }),
    question('e', { expected: { kind: 'value', value: 1 }, compare: 'tolerance' }),
    question('f', { expected: { kind: 'value', value: 1 }, compare: 'unordered' }),
    question('g', { expected: { kind: 'rows', columns: ['x', 'X'], rows: [[1]] } }),
    question('g', { expected: { kind: 'value', value: 1 }, compare: 'exact', tolerance: { abs: 1 } })
  ];
  const errors = checkSemanticModel(broken);
  for (const expected of [/evaluation a names scope values but the model has no scopes/, /evaluation b is required but has no expected/,
    /evaluation c compares without an expected/, /evaluation d compares a refusal/, /evaluation e requires tolerance/,
    /evaluation f compares one value as unordered/, /evaluation g repeats a column/, /evaluation g has rows that do not match/,
    /duplicate evaluation id g/, /evaluation g has a tolerance but compares exactly/]) {
    assert.ok(errors.some(error => expected.test(error)), `expected ${expected} in ${errors.join('\n')}`);
  }
  const shape = demo();
  shape.evaluations = [question('a', { expected: { kind: 'rows', columns: ['x'] } }), question('b', { scopeValues: ['east'] })];
  assert.ok(checkSemanticModel(shape).length >= 2);
});
