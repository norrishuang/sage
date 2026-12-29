import assert from 'node:assert/strict';
import test from 'node:test';
import {
  comparableTypes, filterSql, filterText, joinPaths, literalFits, measureSql, metricContext, metricExpression, parseReference,
  resolveReference, typeFamily
} from './metric-definition.mjs';

const source = (id, ...columns) => ({ id, columns: columns.map(([name, type]) => ({ name, type })) });
const concept = (id, sourceId) => ({ id, source: sourceId });
const link = (id, from, to, cardinality) => ({ id, from, to, cardinality, join: [{ from: 'k', to: 'k' }] });

test('references are a bare column or ConceptId.column', () => {
  assert.deepEqual(parseReference('plant_id'), { concept: undefined, column: 'plant_id' });
  assert.deepEqual(parseReference('Plant.name'), { concept: 'Plant', column: 'name' });
  for (const bad of ['plant.name', 'Plant.Name', 'a.b.c', '"x"', '', 1, null]) assert.equal(parseReference(bad), null, String(bad));
});

test('types fall into families that decide joins and literals', () => {
  assert.deepEqual(['bigint', 'decimal(10,2)', 'VARCHAR(8)', 'string', 'boolean', 'date', 'timestamp(3)', 'array<int>']
    .map(typeFamily), ['numeric', 'numeric', 'string', 'string', 'boolean', 'date', 'timestamp', 'other']);
  assert.ok(comparableTypes('int', 'bigint'));
  assert.ok(comparableTypes('date', 'timestamp'));
  assert.ok(comparableTypes('map<string,int>', 'MAP<string, int>'));
  assert.ok(!comparableTypes('bigint', 'string'));
  assert.ok(!comparableTypes('array<int>', 'array<string>'));
});

test('literals must fit the column type', () => {
  assert.ok(literalFits(1.5, 'numeric') && !literalFits('1', 'numeric') && !literalFits(Infinity, 'numeric'));
  assert.ok(literalFits('x', 'string') && !literalFits(1, 'string'));
  assert.ok(literalFits(false, 'boolean') && !literalFits('false', 'boolean'));
  assert.ok(literalFits('2024-02-29', 'date') && !literalFits('2023-02-29', 'date') && !literalFits('2024-1-1', 'date'));
  assert.ok(literalFits('2024-02-29 23:59:59.123', 'timestamp') && literalFits('2024-02-29T08:00', 'timestamp'));
  assert.ok(!literalFits('2024-02-29 25', 'timestamp') && !literalFits('x', 'other'));
});

test('dimensions on other tables need exactly one many-to-one path', () => {
  const model = {
    sources: [source('orders', ['k', 'int']), source('stores', ['k', 'int'], ['name', 'string']), source('regions', ['k', 'int'], ['name', 'string'])],
    concepts: [concept('Order', 'orders'), concept('Store', 'stores'), concept('Region', 'regions')],
    relationships: [link('orderStore', 'Order', 'Store', 'many-to-one'), link('regionStores', 'Region', 'Store', 'one-to-many')]
  };
  const context = metricContext(model);
  const store = resolveReference(context, 'orders', 'Store.name');
  assert.deepEqual([store.source, store.column.name, store.path.map(hop => [hop.relationship, hop.reversed])],
    ['stores', 'name', [['orderStore', false]]]);
  // Store to Region follows a one-to-many relationship from its many side.
  assert.deepEqual(resolveReference(context, 'orders', 'Region.name').path.map(hop => hop.relationship), ['orderStore', 'regionStores']);
  // From a store, orders are on the many side.
  assert.match(resolveReference(context, 'stores', 'Order.k').error, /no many-to-one path/);
  assert.match(resolveReference(context, 'orders', 'Order.k').error, /own source; write k/);
  assert.match(resolveReference(context, 'orders', 'Store.ghost').error, /missing column stores.ghost/);
  assert.match(resolveReference(context, 'orders', 'Ghost.k').error, /unknown concept Ghost/);

  const twice = metricContext({ ...model, relationships: [...model.relationships, link('orderRegion', 'Order', 'Region', 'many-to-one')] });
  assert.match(resolveReference(twice, 'orders', 'Region.name').error, /more than one many-to-one path/);
  const crossed = metricContext({ ...model, relationships: [link('orderStore', 'Order', 'Store', 'many-to-many')] });
  assert.match(resolveReference(crossed, 'orders', 'Store.name').error, /no many-to-one path/);
});

test('path search is bounded', () => {
  const ids = Array.from({ length: 40 }, (_, i) => 'C' + i);
  const model = {
    sources: ids.map(id => source(id.toLowerCase(), ['k', 'int'])), concepts: ids.map(id => concept(id, id.toLowerCase())),
    relationships: ids.slice(0, 39).flatMap((from, i) => ids.filter((_, j) => j !== i && j !== 39).map(to => link(from + to, from, to, 'one-to-one')))
  };
  const context = metricContext(model);
  assert.deepEqual(joinPaths(context, 'c0', 'C39', { budget: 1000 }), { paths: [], exhausted: true });
  assert.match(resolveReference(context, 'c0', 'C39.k').error, /too many join paths/);
});

test('SQL text quotes names and escapes typed literals', () => {
  assert.equal(measureSql({ agg: 'COUNT' }), 'COUNT(*)');
  assert.equal(measureSql({ agg: 'COUNT_DISTINCT', column: 'a' }), 'COUNT(DISTINCT "a")');
  assert.equal(metricExpression({ measure: { agg: 'SUM', column: 'a' } }), 'SUM("a")');
  assert.equal(metricExpression({ expression: 'SUM(a - b)' }), 'SUM(a - b)');
  assert.equal(filterSql({ column: 'a', op: '=', value: "x' OR '1'='1" }, 'string', '"a"'), `"a" = 'x'' OR ''1''=''1'`);
  assert.equal(filterSql({ column: 'a', op: 'not_in', values: [1, 2.5] }, 'int', '"a"'), '"a" NOT IN (1, 2.5)');
  assert.equal(filterSql({ column: 'd', op: 'between', values: ['2024-01-01', '2024-01-31'] }, 'date', '"d"'),
    `"d" BETWEEN DATE '2024-01-01' AND DATE '2024-01-31'`);
  assert.equal(filterSql({ column: 't', op: '>=', value: '2024-01-01T08:00:00' }, 'timestamp', '"t"'), `"t" >= TIMESTAMP '2024-01-01 08:00:00'`);
  assert.equal(filterSql({ column: 'b', op: '!=', value: true }, 'boolean', '"b"'), '"b" <> TRUE');
  assert.equal(filterSql({ column: 'b', op: 'is_null' }, 'boolean', '"b"'), '"b" IS NULL');
  assert.throws(() => filterSql({ column: 'a', op: '=', value: '1; DROP' }, 'int', '"a"'), TypeError);
  assert.equal(filterText({ column: 'Store.name', op: 'in', values: ['a', 'b'] }), 'Store.name IN ("a", "b")');
  assert.equal(filterText('a > 0'), 'a > 0');
});
