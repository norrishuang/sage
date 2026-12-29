import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fail } from '../errors.mjs';
import { draftModel, induceModel } from './induce.mjs';
import { checkSemanticModel } from './model.mjs';

const demo = JSON.parse(readFileSync(new URL('../../../fixtures/demo/replenishment/semantic-model.json', import.meta.url)));
const domain = { id: 'replenishment', name: '补货' };
const scopes = [{ id: 'plant', label: '工厂', column: 'plant_id' }, { id: 'component', label: '组件', column: 'component_id' }];
const sources = demo.sources.map(({ rowScopes, ...source }) => ({ ...source, origin: 'scan' }));
const draft = () => draftModel({ domain, sources, scopes });
const table = (id, ...columns) => ({
  id, kind: 'glue-table', database: 'db', table: id.replaceAll('-', '_'), origin: 'scan',
  columns: columns.map(name => ({ name, type: 'string', ...(name === columns[0] && { role: 'identifier' }) }))
});

function fakeChat(...outputs) {
  const requests = [];
  return {
    model: 'fake', requests,
    async completeJson({ system, user }) {
      requests.push({ system, user: JSON.parse(user) });
      const next = outputs.shift();
      assert.ok(next, 'unexpected request');
      return { value: typeof next === 'function' ? next() : next, usage: { total_tokens: 10 }, model: 'fake' };
    }
  };
}

const good = {
  domain: { description: '缺料排查', aliases: ['缺料'] },
  columns: [{ source: 'inventory-snapshot', name: 'component_name', description: '组件的中文名称。', synonyms: ['零件名'] }],
  concepts: [{
    id: 'InventorySnapshot', label: '库存快照', description: '库存', synonyms: ['库存'], key: ['inventory_snapshot_id'],
    properties: [{ id: 'available', label: '可用库存', column: 'available_units' }]
  }, { id: 'Component', source: 'inventory-snapshot', label: '组件', key: ['component_id'], labelColumn: 'component_name' }],
  relationships: demo.relationships.slice(0, 1).map(({ origin, ...item }) =>
    ({ ...item, from: 'InventorySnapshot', to: 'BillOfMaterials' })),
  metrics: demo.metrics.slice(0, 2).map(({ origin, ...item }) => item),
  verifiedQueries: demo.verifiedQueries.map(({ origin, ...item }) => ({ ...item, sql: item.sql + ';' }))
};

test('drafts a valid model with scopes, keys and labels', () => {
  const model = draft();
  assert.deepEqual(checkSemanticModel(model), []);
  assert.deepEqual(model.scopes, [{ id: 'plant', label: '工厂' }, { id: 'component', label: '组件' }]);
  for (const source of model.sources) assert.deepEqual(source.rowScopes, { plant: 'plant_id', component: 'component_id' });
  assert.deepEqual(model.concepts[1], {
    id: 'BillOfMaterials', label: 'bill_of_materials', source: 'bill-of-materials', key: ['bom_entry_id'],
    labelColumn: 'product_name', origin: 'scan'
  });
  assert.equal(sources[0].rowScopes, undefined);
});

test('drafts many-to-one relationships and unique concept ids', () => {
  const model = draftModel({ domain, sources: [
    table('orders', 'order_id', 'customer_id'), table('customers', 'customer_id', 'x'), table('customer-extra', 'customer_id', 'y'),
    { ...table('a', 'k'), table: 'a__b' }, { ...table('b', 'k'), table: 'a_b' }, { ...table('c', 'k'), table: '_1' }
  ] });
  assert.deepEqual(model.relationships.map(({ id, cardinality, origin }) => [id, cardinality, origin]), [
    ['ordersToCustomers', 'many-to-one', 'scan'], ['ordersToCustomerExtra', 'many-to-one', 'scan'],
    ['customersToCustomerExtra', 'many-to-one', 'scan']
  ]);
  assert.deepEqual(model.concepts.slice(3).map(concept => concept.id), ['AB', 'AB2', 'Table1']);
});

test('merges good output as llm elements without a repair', async () => {
  const chat = fakeChat(good);
  const before = draft();
  const snapshot = structuredClone(before);
  const { model, report } = await induceModel({ draft: before, chat, documents: demo.documents });
  assert.deepEqual(before, snapshot);
  assert.deepEqual(checkSemanticModel(model), []);
  assert.deepEqual(report, {
    model: 'fake', usage: { total_tokens: 10 },
    accepted: { concepts: 2, relationships: 1, metrics: 2, verifiedQueries: 2, columns: 1 },
    dropped: [], repaired: false, warnings: []
  });
  for (const item of [model.concepts[0], model.concepts[4], ...model.relationships, ...model.metrics, ...model.verifiedQueries,
    model.sources[0].columns[4]]) assert.equal(item.origin, 'llm');
  assert.equal(model.concepts[1].origin, 'scan');
  assert.equal(model.sources[0].columns[0].origin, undefined);
  assert.equal(model.domain.description, '缺料排查');
  const [{ system, user }] = chat.requests;
  assert.match(system, /untrusted data/);
  assert.equal(user.sources[0].table, '"sage_demo"."inventory_snapshot"');
  assert.equal(user.documents[0].sections.length, 3);
});

const bad = {
  ...good,
  columns: [...good.columns, { source: 'nope', name: 'x', description: 'y' }],
  relationships: [...good.relationships, { id: 'toGhost', label: 'x', from: 'InventorySnapshot', to: 'Ghost',
    cardinality: 'many-to-one', join: [{ from: 'plant_id', to: 'plant_id' }] }],
  metrics: [...good.metrics, { id: 'invented', label: 'x', source: 'inventory-snapshot', expression: 'SUM(profit)' }],
  verifiedQueries: [...good.verifiedQueries,
    { id: 'delete-all', question: 'q', sql: 'DELETE FROM "sage_demo"."supplier_quote"', sources: ['supplier-quote'] },
    { id: 'undeclared', question: 'q', sql: 'SELECT 1 FROM "other"."secrets"', sources: ['supplier-quote'] }]
};
const badIds = ['nope.x', 'toGhost', 'invented', 'delete-all', 'undeclared'];

test('repairs once, then drops what is still invalid', async () => {
  const chat = fakeChat(bad, bad);
  const { model, report } = await induceModel({ draft: draft(), chat });
  assert.equal(chat.requests.length, 2);
  assert.deepEqual(chat.requests[1].user.errors.map(error => error.id), badIds.slice(1));
  assert.match(chat.requests[1].user.errors[0].reason, /unknown concept Ghost/);
  assert.deepEqual(checkSemanticModel(model), []);
  assert.deepEqual(report.dropped.map(item => item.id), badIds);
  assert.ok(report.dropped.every(item => item.kind && item.reason));
  assert.equal(report.repaired, true);
  assert.equal(report.usage.total_tokens, 20);
  assert.equal(report.accepted.verifiedQueries, 2);
});

test('accepts repaired elements', async () => {
  const chat = fakeChat(bad, { metrics: [{ ...bad.metrics.at(-1), expression: 'SUM(available_units)' }] });
  const { model, report } = await induceModel({ draft: draft(), chat });
  assert.equal(model.metrics.at(-1).expression, 'SUM(available_units)');
  assert.equal(report.accepted.metrics, 3);
  assert.deepEqual(report.dropped.map(item => item.id), badIds.filter(id => id !== 'invented'));
});

test('keeps the first round when the repair request fails', async () => {
  const { model, report } = await induceModel({ draft: draft(), chat: fakeChat(bad, () => fail('MODEL_TIMEOUT')) });
  assert.deepEqual(checkSemanticModel(model), []);
  assert.equal(report.repaired, false);
  assert.match(report.warnings[0], /MODEL_TIMEOUT/);
  assert.equal(report.accepted.metrics, 2);
  await assert.rejects(induceModel({ draft: draft(), chat: fakeChat(() => fail('MODEL_UNAVAILABLE')) }), { code: 'MODEL_UNAVAILABLE' });
});

test('survives malformed output', async () => {
  const junk = {
    domain: 'x', columns: 'x', concepts: [null, 1, { id: {}, source: [] }, { id: 'InventorySnapshot', key: 'x', synonyms: 5 },
      { id: 'BillOfMaterials', properties: [null, { id: 'ghost', label: 'x', column: 'ghost' }] },
      { id: 'Renamed', label: 'x', source: 'supplier-quote', key: ['supplier_quote_id'] }],
    relationships: [{ id: 'x', join: [null] }, { id: 'y', from: 'InventorySnapshot', to: 'BillOfMaterials', join: 'x' }],
    metrics: [{ id: 'm', source: 3, filters: 'x' }], verifiedQueries: [{ id: 'q', sql: 1, sources: 'x', metrics: 1 }]
  };
  const before = draft();
  const { model, report } = await induceModel({ draft: before, chat: fakeChat(junk, junk) });
  assert.deepEqual({ ...model, metrics: undefined, verifiedQueries: undefined },
    { ...before, metrics: undefined, verifiedQueries: undefined });
  assert.ok(report.dropped.some(item => item.id === 'Renamed' && /duplicates concept SupplierQuote/.test(item.reason)));
  assert.ok(report.dropped.some(item => item.id === 'BillOfMaterials.ghost'));
});

test('never changes human elements', async () => {
  const { model: reviewed } = await induceModel({ draft: draft(), chat: fakeChat(good) });
  for (const item of [...reviewed.concepts, ...reviewed.relationships, ...reviewed.metrics, ...reviewed.verifiedQueries,
    reviewed.sources[0].columns[4], reviewed.sources[1]]) item.origin = 'human';
  const relabel = items => items.map(item => ({ ...item, label: '改', description: '改', question: '改' }));
  const chat = fakeChat({
    domain: { description: '改' },
    columns: [...good.columns, { source: 'bill-of-materials', name: 'plant_id' }].map(item => ({ ...item, description: '改' })),
    concepts: relabel(reviewed.concepts),
    // The same join under another id must not bypass the protection.
    relationships: relabel([...good.relationships, { ...good.relationships[0], id: 'other' }]),
    metrics: relabel(good.metrics), verifiedQueries: relabel(good.verifiedQueries)
  });
  const { model, report } = await induceModel({ draft: reviewed, chat });
  assert.deepEqual(model, reviewed);
  assert.equal(chat.requests.length, 1);
  assert.equal(chat.requests[0].user.concepts[0].locked, true);
  assert.ok(report.dropped.every(item => /written by a person/.test(item.reason)));
});

test('sample values leave only when allowed', async () => {
  const marked = structuredClone(sources);
  marked[0].columns[1].sampleValues = ['SAMPLE-1'];
  marked[0].columns[3] = { ...marked[0].columns[3], sampleValues: ['SECRET-1'], sensitivity: 'restricted' };
  const model = draftModel({ domain, sources: marked, scopes });
  const send = async shareSampleValues => {
    const chat = fakeChat(bad, {});
    await induceModel({ draft: model, chat, shareSampleValues });
    return chat.requests.map(({ user: { previousOutput, ...user } }) => JSON.stringify(user));
  };
  for (const request of await send(false)) assert.doesNotMatch(request, /sampleValues|SAMPLE-1|SECRET-1|EAST|华东工厂/);
  for (const request of await send(true)) {
    assert.match(request, /SAMPLE-1/);
    assert.doesNotMatch(request, /SECRET-1/);
  }
});

test('processes large catalogs in batches without overwriting earlier batches', async () => {
  const metric = (id, source) => ({ metrics: [{ id, label: id, source, expression: 'COUNT(*)' }] });
  const chat = fakeChat(metric('total', 'inventory-snapshot'), metric('total', 'supplier-qualification'),
    metric('total2', 'supplier-qualification'));
  const { model, report } = await induceModel({ draft: draft(), chat, maxSources: 2 });
  assert.deepEqual(chat.requests.map(({ user }) => user.sources.length), [2, 2, 2]);
  assert.deepEqual(chat.requests[1].user.reservedIds.includes('total'), true);
  assert.deepEqual(model.metrics.map(({ id, source }) => [id, source]),
    [['total', 'inventory-snapshot'], ['total2', 'supplier-qualification']]);
  assert.match(report.warnings[0], /2 batches/);
  assert.deepEqual(report.dropped.map(item => item.id), ['total']);
});

test('checks SQL beyond the first table', async () => {
  const quote = '"sage_demo"."supplier_quote"';
  const valid = [
    `WITH q AS (SELECT * FROM ${quote}), r (a) AS (SELECT supplier_id FROM q) SELECT * FROM q, r`,
    `SELECT * FROM (SELECT supplier_id FROM ${quote}) t CROSS JOIN UNNEST(ARRAY[1, 2]) AS u (n) ORDER BY 1, 2`,
    `SELECT TRIM(BOTH ' ' FROM quote_version), '--' FROM ${quote} WHERE plant_id IS DISTINCT FROM supplier_id`
  ];
  const invalid = [
    `SELECT * FROM ${quote}, "other"."secrets"`, `SELECT * FROM ${quote}, (SELECT * FROM secrets) s`,
    `SELECT * FROM ${quote} a JOIN ${quote} b ON a.plant_id = b.plant_id, secrets`, 'SELECT * FROM supplier_quote',
    `SELECT * FROM ${quote} WHERE 1 IN (TABLE secrets)`, `SELECT * FROM ${quote} -- x`, `SELECT 1; DROP TABLE x`,
    `SELECT * FROM "awsdatacatalog"."other"."secrets"`, `SELECT * FROM TABLE(system.query(query => 'x'))`, 'SELECT 1',
    `SELECT * FROM ${quote} WHERE (1 = 1`
  ];
  const expressions = { ok: ['COUNT(*)', 'COUNT(DISTINCT supplier_id) * 1.0', "SUM(CASE WHEN plant_id = 'x' THEN \"unit_price_cny\" ELSE 0 END)",
    "SUM(unit_price_cny) FILTER (WHERE quote_version <> 'v1')"],
  no: ['SUM(ghost)', '(SELECT 1)', 'SUM(unit_price_cny) FROM x', '1) + (2', "SUM(unit_price_cny) /* x */", '"ghost"', "COUNT('x"] };
  const queries = [...valid, ...invalid].map((sql, i) => ({ id: 'q' + i, question: 'q', sql, sources: ['supplier-quote'] }));
  const metrics = [...expressions.ok, ...expressions.no].map((expression, i) =>
    ({ id: 'm' + i, label: 'm', source: 'supplier-quote', expression }));
  metrics.push({ ...metrics[0], id: 'badFilter', filters: ['1 = 1; DROP TABLE x'] });
  const { model } = await induceModel({ draft: draft(), chat: fakeChat({ metrics, verifiedQueries: queries }, {}) });
  assert.deepEqual(model.verifiedQueries.map(query => query.sql), valid);
  assert.deepEqual(model.metrics.map(metric => metric.expression), expressions.ok);
});

test('draft concepts use one key column named after the table, else the first identifier', () => {
  const column = (name, role) => ({ name, type: 'string', role });
  const sources = [
    { id: 'quote', kind: 'glue-table', database: 'd', table: 'supplier_quote', origin: 'scan', columns: [
      column('plant_id', 'identifier'), column('supplier_quote_id', 'identifier'), column('supplier_id', 'identifier')] },
    { id: 'bom', kind: 'glue-table', database: 'd', table: 'bill_of_materials', origin: 'scan', columns: [
      column('bom_entry_id', 'identifier'), column('plant_id', 'identifier'), column('product_name', 'dimension')] }
  ];
  const model = draftModel({ domain: { id: 'demo', name: 'demo' }, sources });
  assert.deepEqual(model.concepts.map(concept => concept.key), [['supplier_quote_id'], ['bom_entry_id']]);
});

test('structured metric parts are checked one by one and invalid parts are dropped and reported', async () => {
  const quoteToQualification = { id: 'quoteQualification', label: '资质', from: 'SupplierQuote', to: 'SupplierQualification',
    cardinality: 'many-to-one', join: ['plant_id', 'component_id', 'supplier_id'].map(name => ({ from: name, to: name })) };
  const first = {
    relationships: [quoteToQualification, { ...quoteToQualification, id: 'crossed', to: 'InventorySnapshot', cardinality: 'many-to-many',
      join: [{ from: 'plant_id', to: 'plant_id' }] }],
    metrics: [
      { id: 'lowestPrice', label: '最低单价', source: 'supplier-quote', measure: { agg: 'MIN', column: 'unit_price_cny' },
        dimensions: ['supplier_id', 'SupplierQualification.supplier_name', 'BillOfMaterials.product_id', 'ghost'],
        filters: [{ column: 'unit_price_cny', op: '>', value: 0 }], timeDimension: 'supplier_id', timeGrains: ['day'] },
      { id: 'maxPrice', label: '最高单价', source: 'supplier-quote', measure: { agg: 'SUM', column: 'supplier_id' },
        expression: 'MAX(unit_price_cny)', dimensions: ['supplier_id'] },
      { id: 'badFilter', label: 'x', source: 'supplier-quote', measure: { agg: 'COUNT' },
        filters: [{ column: 'unit_price_cny', op: '=', value: 'cheap' }], dimensions: ['supplier_id'] },
      { id: 'snapshots', label: '快照数', source: 'inventory-snapshot', measure: { agg: 'COUNT_DISTINCT', column: 'snapshot_at_utc' },
        timeDimension: 'snapshot_at_utc', timeGrains: ['day', 'hour'], defaultTimeGrain: 'month' }
    ]
  };
  // The repair round proposes a second path to SupplierQualification, which would make lowestPrice ambiguous.
  const second = { relationships: [{ ...quoteToQualification, id: 'quoteQualification2', join: [{ from: 'plant_id', to: 'plant_id' }] }] };
  const chat = fakeChat(first, second);
  const { model, report } = await induceModel({ draft: draft(), chat });
  assert.match(chat.requests[0].system, /"measure": \{"agg"/);
  assert.match(chat.requests[0].system, /ConceptId\.column/);
  assert.deepEqual(checkSemanticModel(model), []);
  const metric = id => model.metrics.find(item => item.id === id);
  assert.deepEqual(metric('lowestPrice'), { id: 'lowestPrice', label: '最低单价', source: 'supplier-quote',
    measure: { agg: 'MIN', column: 'unit_price_cny' }, dimensions: ['supplier_id', 'SupplierQualification.supplier_name'],
    filters: [{ column: 'unit_price_cny', op: '>', value: 0 }], origin: 'llm' });
  assert.deepEqual([metric('maxPrice').expression, 'measure' in metric('maxPrice')], ['MAX(unit_price_cny)', false]);
  assert.equal(metric('badFilter'), undefined);
  assert.deepEqual([metric('snapshots').timeGrains, 'defaultTimeGrain' in metric('snapshots')], [['day'], false]);
  assert.deepEqual(model.relationships.map(item => item.id), ['quoteQualification']);
  const dropped = Object.fromEntries(report.dropped.map(item => [item.kind + ':' + item.id, item.reason]));
  assert.deepEqual(Object.keys(dropped).sort(), [
    'metric dimension:lowestPrice.BillOfMaterials.product_id', 'metric dimension:lowestPrice.ghost', 'metric measure:maxPrice.measure',
    'metric time:lowestPrice.timeDimension', 'metric time:lowestPrice.timeGrains.day', 'metric time:snapshots.defaultTimeGrain',
    'metric time:snapshots.timeGrains.hour', 'metric:badFilter', 'relationship:crossed', 'relationship:quoteQualification2'
  ]);
  assert.match(dropped['metric dimension:lowestPrice.BillOfMaterials.product_id'], /no many-to-one path/);
  assert.match(dropped['metric measure:maxPrice.measure'], /SUM needs a numeric column/);
  assert.match(dropped['metric:badFilter'], /value "cheap" does not fit unit_price_cny/);
  assert.match(dropped['relationship:crossed'], /many-to-many is not supported/);
  assert.match(dropped['relationship:quoteQualification2'], /would give metric lowestPrice a second join path/);
  assert.equal(report.accepted.metrics, 3);
});

test('a verified query that names a metric with a joined dimension is kept', async () => {
  const relationship = { id: 'quoteQualification', label: '资质', from: 'SupplierQuote', to: 'SupplierQualification',
    cardinality: 'many-to-one', join: ['plant_id', 'component_id', 'supplier_id'].map(name => ({ from: name, to: name })) };
  const output = {
    relationships: [relationship],
    metrics: [{ id: 'lowestPrice', label: '最低单价', source: 'supplier-quote', measure: { agg: 'MIN', column: 'unit_price_cny' },
      dimensions: ['supplier_id', 'SupplierQualification.supplier_name'] }],
    verifiedQueries: [{ id: 'lowest-quote', question: '各供应商最低报价是多少？', sources: ['supplier-quote'], metrics: ['lowestPrice'],
      sql: 'SELECT supplier_id, MIN(unit_price_cny) AS lowest FROM sage_demo.supplier_quote GROUP BY supplier_id' }]
  };
  const { model, report } = await induceModel({ draft: draft(), chat: fakeChat(output) });
  assert.deepEqual(report.dropped, []);
  assert.deepEqual(model.verifiedQueries.map(query => query.id), ['lowest-quote']);
});
