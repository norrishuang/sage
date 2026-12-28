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
