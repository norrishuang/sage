import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { loadSemanticModel, validateSemanticModel } from '../semantic/model.mjs';
import { buildIndex, describeTable, getMetric, listMetrics, searchContext } from './retrieval.mjs';

const demo = loadSemanticModel(new URL('../../../fixtures/demo/replenishment/semantic-model.json', import.meta.url));

// The same tables as an LLM would describe them: BOM is the hub, so inventory reaches suppliers through it.
function llmVariant() {
  const model = structuredClone(demo);
  const pairs = columns => columns.map(column => ({ from: column, to: column }));
  const llm = items => items.map(item => ({ ...item, origin: 'llm' }));
  model.concepts = llm([
    { id: 'BillOfMaterials', label: '物料清单', description: '成品由哪些组件构成。', synonyms: ['BOM', '用料'], source: 'bill-of-materials', key: ['bom_entry_id'] },
    { id: 'InventorySnapshot', label: '库存快照', description: '组件的可用库存和未来需求，用于判断缺料。', synonyms: ['库存', '缺料'], source: 'inventory-snapshot', key: ['inventory_snapshot_id'] },
    { id: 'SupplierQualification', label: '供应商资质', description: '供应商供货资质的有效期。', synonyms: ['合格供应商'], source: 'supplier-qualification', key: ['supplier_qualification_id'] },
    { id: 'SupplierQuote', label: '供应商报价', description: '供应商报价版本和单价。', synonyms: ['报价'], source: 'supplier-quote', key: ['supplier_quote_id'] }
  ]);
  model.relationships = llm([
    { id: 'bomToInventory', label: '组件库存', from: 'BillOfMaterials', to: 'InventorySnapshot', cardinality: 'many-to-one', join: pairs(['plant_id', 'component_id']) },
    { id: 'bomToQualification', label: '组件供应商', from: 'BillOfMaterials', to: 'SupplierQualification', cardinality: 'many-to-many', join: pairs(['plant_id', 'component_id']) },
    { id: 'qualificationToQuote', label: '资质对应报价', from: 'SupplierQualification', to: 'SupplierQuote', cardinality: 'one-to-many', join: pairs(['plant_id', 'component_id', 'supplier_id']) }
  ]);
  model.metrics = llm([{
    id: 'shortage', label: '缺料数量', description: '净需求超出可用库存的件数。', synonyms: ['缺口', '缺多少'], source: 'inventory-snapshot',
    expression: 'sum(greatest(net_demand_7d_units - available_units, 0))', unit: '件'
  }]);
  model.verifiedQueries = llm(model.verifiedQueries.map(({ metrics, ...query }) => ({ ...query, ...(metrics && { metrics: ['shortage'] }) })));
  model.documents[0].concepts = model.concepts.map(concept => concept.id);
  return validateSemanticModel(model);
}

const variants = [['demo', demo, 'shortageUnits'], ['llm', llmVariant(), 'shortage']];
const ids = items => items.map(item => item.id);
const sourceIds = result => result.tables.map(table => table.sourceId);
const size = value => JSON.stringify(value).length;
const joined = (result, a, b) => result.joins.some(({ from, to }) => [from, to].sort().join() === ['sage_demo.' + a, 'sage_demo.' + b].sort().join());
const columnNames = table => table.columns.map(column => column.name);

// Every element must be usable with the tables that came back.
function assertConsistent(result) {
  const names = new Set(result.tables.map(table => table.database + '.' + table.table));
  for (const { from, to, on } of result.joins) {
    for (const [side, i] of [[from, 0], [to, 1]]) {
      const table = result.tables.find(item => item.database + '.' + item.table === side);
      assert.ok(table, `join table ${side} is missing`);
      for (const pair of on) assert.ok(columnNames(table).includes(pair[i]), `${side}.${pair[i]} is missing`);
    }
  }
  for (const metric of result.metrics) assert.ok(names.has(metric.source));
  for (const query of result.verifiedQueries) for (const source of query.sources) assert.ok(sourceIds(result).includes(source));
  for (const table of result.tables) {
    for (const [scope, column] of Object.entries(table.rowScopes)) {
      assert.ok(columnNames(table).includes(column));
      assert.equal(result.scopes.find(item => item.id === scope).columns[table.database + '.' + table.table], column);
    }
  }
}

for (const [name, model, metricId] of variants) {
  const index = buildIndex(model);

  test(`${name}: a shortage question finds inventory, the metric, the plant scope and the verified query`, () => {
    const result = searchContext(index, '华东工厂下周缺多少件？');
    assert.equal(result.tables[0].sourceId, 'inventory-snapshot');
    assert.equal(result.metrics[0].id, metricId);
    assert.equal(result.metrics[0].source, 'sage_demo.inventory_snapshot');
    assert.equal(result.metrics[0].origin, name === 'llm' ? 'llm' : 'human');
    assert.equal(result.scopes[0].id, 'plant');
    assert.equal(result.scopes[0].columns['sage_demo.inventory_snapshot'], 'plant_id');
    assert.equal(result.verifiedQueries[0].id, 'plant-shortage-summary');
    assert.ok(result.guidance.some(rule => /row scope column/.test(rule)));
    assert.ok(size(result) <= 12000);
    assertConsistent(result);
  });

  test(`${name}: a supplier question joins inventory, qualification and quotes and cites SOP 4.2`, () => {
    const result = searchContext(index, '缺料组件有哪些合格供应商和报价？');
    for (const id of ['inventory-snapshot', 'supplier-qualification', 'supplier-quote']) assert.ok(sourceIds(result).includes(id), id);
    assert.ok(joined(result, 'supplier_qualification', 'supplier_quote'));
    if (name === 'demo') assert.ok(joined(result, 'inventory_snapshot', 'supplier_qualification'));
    else assert.ok(joined(result, 'bill_of_materials', 'inventory_snapshot') && joined(result, 'bill_of_materials', 'supplier_qualification'));
    assert.deepEqual(result.joins.find(join => join.to === 'sage_demo.supplier_quote').on,
      [['plant_id', 'plant_id'], ['component_id', 'component_id'], ['supplier_id', 'supplier_id']]);
    assert.ok(result.sections.some(section => section.documentId === 'expedited-replenishment' && section.sectionId === '4.2'));
    assert.equal(result.verifiedQueries[0].id, 'short-component-suppliers');
    assertConsistent(result);
  });

  test(`${name}: an English question finds BOM and inventory with their join`, () => {
    const result = searchContext(index, 'which products are affected by component shortages');
    assert.ok(sourceIds(result).includes('bill-of-materials') && sourceIds(result).includes('inventory-snapshot'));
    assert.ok(joined(result, 'bill_of_materials', 'inventory_snapshot'));
    assertConsistent(result);
  });

  test(`${name}: an unrelated question returns the overview within budget`, () => {
    for (const question of ['今天天气怎么样？', 'tell me a joke', '', undefined, '？！']) {
      const result = searchContext(index, question, { budgetChars: 6000 });
      assert.deepEqual(result.matched, []);
      assert.ok(result.tables.length > 0);
      assert.deepEqual(ids(result.metrics), ids(model.metrics));
      assert.match(result.guidance[0], /overview/);
      assert.ok(size(result) <= 6000, `${size(result)}`);
    }
    assert.equal(searchContext(index, '今天天气怎么样？').tables.length, 4);
  });

  test(`${name}: trimming keeps scope columns and joins`, () => {
    const question = '缺料组件有哪些合格供应商和报价？';
    const full = searchContext(index, question, { budgetChars: 100000 });
    let previous = Infinity;
    for (const budgetChars of [9000, 7000, 6000, 5000, 4000, 3000]) {
      const result = searchContext(index, question, { budgetChars });
      assert.ok(size(result) <= budgetChars, `${size(result)} > ${budgetChars}`);
      assert.ok(result.tables.length <= previous);
      previous = result.tables.length;
      if (result.tables.length === full.tables.length) assert.deepEqual(result.joins, full.joins);
      assert.ok(result.joins.length >= result.tables.length - 1, 'remaining tables stay connected');
      assertConsistent(result);
    }
    const trimmed = searchContext(index, question, { budgetChars: size(full) - 10 });
    assert.deepEqual(trimmed.tables.map(columnNames), full.tables.map(columnNames), 'sample values go first');
    assert.deepEqual(ids(trimmed.verifiedQueries), ids(full.verifiedQueries));
  });
}

// A model that DeepSeek induced from scanned tables. Its labels rarely contain the words people use in questions.
function inducedModel() {
  const model = JSON.parse(readFileSync(new URL('../../../fixtures/demo/replenishment/llm-induced-model.json', import.meta.url), 'utf8'));
  model.scopes = [{ id: 'plant', label: '工厂' }];
  for (const source of model.sources) source.rowScopes = { plant: 'plant_id' };
  return validateSemanticModel(model);
}
const inducedTables = result => result.tables.map(table => table.table);
const inducedJoin = (result, id) => result.joins.some(join => join.relationship === id);

test('induced: a colloquial shortage question finds inventory and the metric', () => {
  const result = searchContext(buildIndex(inducedModel()), '华东工厂下周缺多少件？');
  assert.deepEqual(inducedTables(result), ['inventory_snapshot']);
  assert.equal(result.metrics[0].id, 'shortageUnits');
  assert.equal(result.verifiedQueries[0].id, 'shortage-components');
  assert.ok(result.sections.some(section => section.sectionId === '3.1'));
  assertConsistent(result);
});

test('induced: a supplier question for short components includes inventory', () => {
  const result = searchContext(buildIndex(inducedModel()), '缺料组件有哪些合格供应商和报价？');
  assert.deepEqual(inducedTables(result).sort(), ['inventory_snapshot', 'supplier_qualification', 'supplier_quote']);
  assert.ok(inducedJoin(result, 'inventoryToQualification') && inducedJoin(result, 'qualificationToQuote'));
  assert.equal(result.metrics[0].id, 'shortageUnits');
  assert.equal(result.verifiedQueries[0].id, 'shortage-supplier-quotes');
  assert.ok(result.sections.some(section => section.sectionId === '4.2'));
  assertConsistent(result);
});

test('induced: a shortage amount question ranks the metric first', () => {
  const result = searchContext(buildIndex(inducedModel()), '华东短缺缺口是多少');
  assert.deepEqual(inducedTables(result), ['inventory_snapshot']);
  assert.deepEqual([result.matched[0].kind, result.matched[0].id], ['metric', 'shortageUnits']);
  assert.equal(result.metrics[0].id, 'shortageUnits');
  assertConsistent(result);
});

test('induced: an affected product question joins BOM to inventory', () => {
  const result = searchContext(buildIndex(inducedModel()), '哪些成品会受影响');
  assert.deepEqual(inducedTables(result), ['bill_of_materials', 'inventory_snapshot']);
  assert.ok(inducedJoin(result, 'bomToInventory'));
  assert.equal(result.verifiedQueries[0].id, 'shortage-affected-products');
  assert.equal(result.metrics[0].id, 'shortageUnits');
  assertConsistent(result);
});

test('single characters alone never make a question relevant', () => {
  for (const model of [demo, inducedModel()]) {
    const index = buildIndex(model);
    for (const question of ['今天天气怎么样？', '明天上海到北京的机票多少钱', '公司年会什么时候开', '帮我写一首关于春天的诗', '最新的新闻', '补货']) {
      const result = searchContext(index, question);
      assert.deepEqual(result.matched, [], question);
      assert.match(result.guidance[0], /overview/);
    }
  }
});

test('metrics and verified queries on returned tables are offered without a match, within a share of the budget', () => {
  const model = inducedModel();
  const metric = model.metrics[1];
  const index = buildIndex(model);
  assert.deepEqual(ids(searchContext(index, '华东短缺缺口是多少').metrics).sort(), ['availableUnits', 'netDemand7dUnits', 'shortageUnits']);
  for (let i = 0; i < 300; i++) model.metrics.push({ ...metric, id: 'zeta' + i, label: 'Zeta ' + i, synonyms: [], description: '', origin: i === 299 ? 'human' : 'llm' });
  const result = searchContext(buildIndex(validateSemanticModel(model)), '华东短缺缺口是多少');
  assert.equal(result.metrics[0].id, 'shortageUnits');
  const unmatched = ids(result.metrics).filter(id => id.startsWith('zeta'));
  assert.equal(unmatched[0], 'zeta299', 'human origin first');
  assert.ok(size(result.metrics) <= 3100 && size(result) <= 12000);
  assert.equal(result.tables[0].columns.length, 8);
});

test('output is deterministic and never exposes index state', () => {
  const question = '缺料组件有哪些合格供应商和报价？';
  const index = buildIndex(demo);
  const first = searchContext(index, question);
  const copy = structuredClone(first);
  first.tables[0].columns[0].name = 'changed';
  first.tables[0].rowScopes.plant = 'changed';
  assert.deepEqual(searchContext(index, question), copy);
  assert.equal(JSON.stringify(searchContext(buildIndex(structuredClone(demo)), question)), JSON.stringify(copy));
});

test('confirmed elements win ties', () => {
  const model = structuredClone(demo);
  const metric = { label: '周转天数', source: 'inventory-snapshot', expression: 'AVG(available_units)' };
  model.metrics = [{ ...metric, id: 'xTurnover', origin: 'llm' }, { ...metric, id: 'yTurnover', origin: 'human' }];
  delete model.verifiedQueries[0].metrics;
  const result = searchContext(buildIndex(validateSemanticModel(model)), '周转天数');
  assert.deepEqual(result.metrics.map(({ id, origin }) => [id, origin]), [['yTurnover', 'human'], ['xTurnover', 'llm']]);
});

test('join paths stop at three hops and respect maxTables', () => {
  const table = id => ({
    id, kind: 'glue-table', database: 'db', table: id, columns: [{ name: id + '_id', type: 'string' }, { name: 'next_id', type: 'string' }]
  });
  const chain = ['alpha', 'bravo', 'charlie', 'delta', 'echo'];
  const upper = id => id[0].toUpperCase() + id.slice(1);
  const index = buildIndex(validateSemanticModel({
    schemaVersion: 'sage.semantic/v1', domain: { id: 'chain', name: 'Chain' }, sources: chain.map(table),
    concepts: chain.map(id => ({ id: upper(id), label: id, source: id, key: [id + '_id'] })),
    relationships: chain.slice(1).map((id, i) => ({
      id: chain[i] + 'Next', label: 'next', from: upper(chain[i]), to: upper(id), cardinality: 'many-to-one', join: [{ from: 'next_id', to: id + '_id' }]
    }))
  }));
  const near = searchContext(index, 'alpha delta');
  assert.deepEqual(sourceIds(near).sort(), chain.slice(0, 4));
  assert.equal(near.joins.length, 3);
  const far = searchContext(index, 'alpha echo');
  assert.deepEqual(sourceIds(far).sort(), ['alpha', 'echo']);
  assert.deepEqual(far.joins, []);
  assert.equal(searchContext(index, 'alpha delta', { maxTables: 3 }).tables.length, 1);
});

test('wide tables fit the budget without losing scope, key or requested columns', () => {
  const model = structuredClone(demo);
  for (const source of model.sources) {
    for (let i = source.columns.length; i < 256; i++) {
      source.columns.push({ name: 'extra_' + i, type: 'double', role: i % 2 ? 'measure' : 'attribute', description: '扩展字段'.repeat(20), sampleValues: [1, 2, 3] });
    }
  }
  const result = searchContext(buildIndex(validateSemanticModel(model)), '缺料组件有哪些合格供应商和报价？');
  assert.ok(size(result) <= 12000);
  assert.ok(['inventory-snapshot', 'supplier-qualification', 'supplier-quote'].every(id => sourceIds(result).includes(id)));
  assertConsistent(result);
});

test('sample values of sensitive columns are neither returned nor searchable', () => {
  const model = structuredClone(demo);
  Object.assign(model.sources[0].columns[4], { sensitivity: 'restricted', sampleValues: ['Zeppelin'] });
  const index = buildIndex(validateSemanticModel(model));
  assert.deepEqual(searchContext(index, 'Zeppelin').matched, []);
  assert.ok(!JSON.stringify(describeTable(index, 'inventory-snapshot')).includes('Zeppelin'));
});

test('section numbers match', () => {
  const result = searchContext(buildIndex(demo), 'SOP 4.2 怎么规定？');
  assert.equal(result.sections[0].sectionId, '4.2');
});

test('describeTable returns all columns and relationships', () => {
  const index = buildIndex(demo);
  const table = describeTable(index, 'supplier-qualification');
  assert.equal(table.columns.length, 7);
  assert.deepEqual(table.rowScopes, { plant: 'plant_id' });
  assert.deepEqual(table.relationships.map(join => join.relationship), ['qualifiedSupplier', 'quotedBy']);
  for (const name of ['sage_demo.supplier_qualification', '"sage_demo"."supplier_qualification"', 'supplier_qualification']) {
    assert.deepEqual(describeTable(index, name), table);
  }
  for (const name of ['nowhere', '', undefined, '__proto__']) assert.equal(describeTable(index, name), null);
});

test('metric lookups', () => {
  const index = buildIndex(demo);
  assert.deepEqual(ids(listMetrics(index)), ['shortageUnits', 'shortComponentCount', 'lowestQuotePrice']);
  const metric = getMetric(index, 'shortageUnits');
  assert.equal(metric.expression, 'SUM(GREATEST(net_demand_7d_units - available_units, 0))');
  assert.equal(metric.source, 'sage_demo.inventory_snapshot');
  assert.equal(metric.origin, 'human');
  assert.equal(getMetric(index, 'missing'), null);
  const structured = getMetric(index, 'lowestQuotePrice');
  assert.deepEqual([structured.expression, structured.measure, structured.dimensions.at(-1)],
    ['MIN("unit_price_cny")', { agg: 'MIN', column: 'unit_price_cny' }, 'SupplierQualification.supplier_name']);
  assert.deepEqual([getMetric(index, 'shortageUnits').timeDimension, getMetric(index, 'shortageUnits').timeGrains], ['snapshot_at_utc', ['day']]);
});
