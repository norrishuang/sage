import assert from 'node:assert/strict';
import test from 'node:test';
import { checkSemanticModel, dropDangling, loadSemanticModel, SemanticModelError, validateSemanticModel, withDatabase } from './model.mjs';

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

test('older models stay valid: expression metrics, SQL filters, bare dimensions and many-to-many', () => {
  const model = demo();
  Object.assign(model.metrics[0], { filters: ['available_units >= 0'] });
  for (const metric of model.metrics.slice(0, 2)) for (const key of ['timeDimension', 'timeGrains', 'defaultTimeGrain']) delete metric[key];
  model.metrics.pop();
  model.relationships[0].cardinality = 'many-to-many';
  assert.deepEqual(checkSemanticModel(model), []);
});

const quoteMetric = demo => demo.metrics.find(metric => metric.id === 'lowestQuotePrice');
const structured = (change = metric => metric) => {
  const model = demo();
  change(quoteMetric(model), model);
  return checkSemanticModel(model);
};
const rejects = (pattern, change) => {
  const errors = structured(change);
  assert.ok(errors.some(error => pattern.test(error)), `expected ${pattern} in ${errors.join('\n')}`);
};

test('structured metrics: measure, joined dimensions, typed filters and time grains', () => {
  assert.deepEqual(structured(metric => Object.assign(metric, {
    filters: [{ column: 'unit_price_cny', op: '>', value: 0 }, { column: 'SupplierQualification.valid_to', op: '>=', value: '2026-01-01' },
      { column: 'supplier_id', op: 'in', values: ['S1', 'S2'] }, { column: 'SupplierQualification.valid_from', op: 'is_not_null' },
      { column: 'quote_version', op: 'between', values: ['a', 'b'] }]
  })), []);
  assert.deepEqual(structured(metric => Object.assign(metric, { measure: { agg: 'COUNT' } })), []);
  assert.deepEqual(structured((metric, model) => model.metrics[0].timeGrains.push('week')), []);
});

test('structured metrics reject what the compiler could not run as declared', () => {
  rejects(/metric lowestQuotePrice \/|must match exactly one schema/, metric => { metric.expression = 'MIN(unit_price_cny)'; });
  rejects(/measure SUM needs a numeric column, supplier_id is string/, metric => { metric.measure = { agg: 'SUM', column: 'supplier_id' }; });
  rejects(/measure references missing column supplier-quote.price/, metric => { metric.measure.column = 'price'; });
  rejects(/must have required property 'column'/, metric => { metric.measure = { agg: 'MAX' }; });
  rejects(/dimensions\[0\] references missing column supplier-quote.plant/, metric => { metric.dimensions[0] = 'plant'; });
  rejects(/dimensions\[4\] SupplierQuote.plant_id is a column of the metric's own source/, metric => metric.dimensions.push('SupplierQuote.plant_id'));
  rejects(/dimensions\[4\] BomEntry.product_id: no many-to-one path from supplier-quote to BomEntry/, metric => metric.dimensions.push('BomEntry.product_id'));
  // InventoryPosition is reached through SupplierQualification: quotes -> qualifications -> inventory, both many-to-one.
  assert.deepEqual(structured(metric => metric.dimensions.push('InventoryPosition.component_name')), []);
  rejects(/more than one many-to-one path from supplier-quote to InventoryPosition/, (metric, model) => {
    metric.dimensions.push('InventoryPosition.component_name');
    model.relationships.push({ id: 'quoteInventory', label: 'x', from: 'SupplierQuote', to: 'InventoryPosition', cardinality: 'many-to-one',
      join: [{ from: 'plant_id', to: 'plant_id' }, { from: 'component_id', to: 'component_id' }] });
  });
  rejects(/no many-to-one path/, (metric, model) => { model.relationships.find(item => item.id === 'quotedBy').cardinality = 'many-to-many'; });
  rejects(/a metric with a measure takes structured filters only/, metric => { metric.filters = ['unit_price_cny > 0']; });
  rejects(/filters\[0\] value "0" does not fit unit_price_cny/, metric => { metric.filters = [{ column: 'unit_price_cny', op: '>', value: '0' }]; });
  rejects(/value "2026-02-30" does not fit/, metric => { metric.filters = [{ column: 'SupplierQualification.valid_to', op: '=', value: '2026-02-30' }]; });
  rejects(/must match exactly one schema/, metric => { metric.filters = [{ column: 'supplier_id', op: 'in', values: [] }]; });
  rejects(/must match exactly one schema/, metric => { metric.filters = [{ column: 'supplier_id', op: 'like', value: 'S%' }]; });
  rejects(/must match exactly one schema/, metric => { metric.filters = [{ column: 'supplier_id', op: 'is_null', value: 'x' }]; });
  rejects(/filters\[0\] references unknown concept Ghost/, metric => { metric.filters = [{ column: 'Ghost.x', op: 'is_null' }]; });
  rejects(/timeDimension supplier_id is string, not a date or timestamp/, metric => { metric.timeDimension = 'supplier_id'; });
  rejects(/timeGrains time grains need a timeDimension/, metric => { metric.timeGrains = ['day']; });
  rejects(/defaultTimeGrain month is not one of the time grains/, (metric, model) => { model.metrics[0].defaultTimeGrain = 'month'; });
  rejects(/must be equal to one of the allowed values/, (metric, model) => { model.metrics[0].timeGrains = ['hour']; });
});

test('relationship joins compare columns of compatible types', () => {
  const model = demo();
  model.sources[1].columns.find(column => column.name === 'component_id').type = 'bigint';
  assert.ok(checkSemanticModel(model).some(error =>
    /relationship usedInProduct joins component_id \(string\) with component_id \(bigint\) of incompatible types/.test(error)));
});

test('a scan relationship that makes a confirmed metric ambiguous is dropped, not the metric', () => {
  const model = demo();
  quoteMetric(model).dimensions.push('InventoryPosition.component_name');
  model.relationships.push({ id: 'quoteInventory', label: 'x', from: 'SupplierQuote', to: 'InventoryPosition', cardinality: 'many-to-one',
    join: [{ from: 'plant_id', to: 'plant_id' }, { from: 'component_id', to: 'component_id' }], origin: 'scan' });
  assert.ok(checkSemanticModel(model).length);
  const trimmed = dropDangling(model);
  assert.deepEqual(checkSemanticModel(trimmed), []);
  assert.deepEqual(trimmed.relationships.map(item => item.id), ['usedInProduct', 'qualifiedSupplier', 'quotedBy']);
  assert.equal(trimmed.metrics.length, 3);
  // A metric whose column the scan no longer finds is dropped.
  model.sources[3].columns = model.sources[3].columns.filter(column => column.name !== 'unit_price_cny');
  model.concepts[3].properties = model.concepts[3].properties.filter(property => property.column !== 'unit_price_cny');
  assert.deepEqual(dropDangling(model).metrics.map(metric => metric.id), ['shortageUnits', 'shortComponentCount']);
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
