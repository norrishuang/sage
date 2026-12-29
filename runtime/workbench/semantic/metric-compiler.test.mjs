import assert from 'node:assert/strict';
import test from 'node:test';
import { checkPlan, lexicalCheck } from '../mcp/sql-guard.mjs';
import { allowedTables, scopeGrants } from '../mcp/scoped-sql.mjs';
import { compileMetricQuery, opaqueProblem, readMetricResult } from './metric-compiler.mjs';
import { loadSemanticModel } from './model.mjs';

const demo = () => structuredClone(loadSemanticModel(new URL('../../../fixtures/demo/replenishment/semantic-model.json', import.meta.url)));
const east = { scopeValues: ['EAST'] };

// A small model: orders -> stores -> regions (many-to-one), orders <- order lines (one-to-many), and a second route
// from orders to regions through warehouses when asked for.
function shop({ ambiguous = false } = {}) {
  const source = (id, ...columns) => ({ id, kind: 'glue-table', database: 'shop', table: id,
    rowScopes: { plant: 'plant_id' }, columns: [['plant_id', 'string'], ...columns].map(([name, type]) => ({ name, type })) });
  const concept = (id, sourceId, key) => ({ id, label: id, source: sourceId, key: [key] });
  const link = (id, from, to, cardinality, pairs) => ({ id, label: id, from, to, cardinality, join: pairs.map(([a, b]) => ({ from: a, to: b })) });
  return {
    scopes: [{ id: 'plant', label: '工厂' }],
    sources: [
      source('orders', ['order_id', 'string'], ['store_id', 'string'], ['warehouse_id', 'string'], ['amount', 'decimal(10,2)'], ['ordered_at', 'timestamp'], ['name', 'string']),
      source('stores', ['store_id', 'string'], ['region_id', 'string'], ['name', 'string']),
      source('regions', ['region_id', 'string'], ['name', 'string']),
      source('warehouses', ['warehouse_id', 'string'], ['region_id', 'string']),
      source('order_lines', ['line_id', 'string'], ['order_id', 'string'], ['sku', 'string'])
    ],
    concepts: [concept('Order', 'orders', 'order_id'), concept('Store', 'stores', 'store_id'), concept('Region', 'regions', 'region_id'),
      concept('Warehouse', 'warehouses', 'warehouse_id'), concept('OrderLine', 'order_lines', 'line_id')],
    relationships: [
      link('atStore', 'Order', 'Store', 'many-to-one', [['store_id', 'store_id']]),
      link('inRegion', 'Store', 'Region', 'many-to-one', [['region_id', 'region_id']]),
      link('lines', 'Order', 'OrderLine', 'one-to-many', [['order_id', 'order_id']]),
      ...ambiguous ? [link('fromWarehouse', 'Order', 'Warehouse', 'many-to-one', [['warehouse_id', 'warehouse_id']]),
        link('warehouseRegion', 'Warehouse', 'Region', 'many-to-one', [['region_id', 'region_id']])] : []
    ],
    metrics: [
      { id: 'revenue', label: '收入', source: 'orders', measure: { agg: 'SUM', column: 'amount' },
        dimensions: ['plant_id', 'store_id', 'Store.name', 'Region.name', 'OrderLine.sku', 'name'],
        filters: [{ column: 'amount', op: '>', value: 0 }], timeDimension: 'ordered_at', timeGrains: ['day', 'month'], defaultTimeGrain: 'day' },
      { id: 'orderCount', label: '订单数', source: 'orders', measure: { agg: 'COUNT' }, dimensions: ['plant_id', 'Store.name'],
        filters: [{ column: 'amount', op: '>', value: 0 }, { column: 'Store.name', op: '!=', value: 'closed' }], timeDimension: 'ordered_at' },
      { id: 'skuCount', label: '品种数', source: 'order_lines', measure: { agg: 'COUNT_DISTINCT', column: 'sku' }, dimensions: ['plant_id'] }
    ]
  };
}

// The scans the plan of a compiled statement would show: every table it names, with the scope values of the
// predicate written next to it.
function planOf(sql) {
  const scans = [...sql.matchAll(/FROM "(\w+)"\."(\w+)"( WHERE "plant_id" IN \(([^)]*)\))?/g)];
  const outer = /\nWHERE .*"plant_id" IN \(([^)]*)\)$/m.exec(sql)?.[1];
  return { tables: scans.map(([, schema, table, , values], index) => {
    const list = index === 0 ? outer : values;
    return { catalog: 'awsdatacatalog', schema, table, none: false, constraints: list
      ? { plant_id: { values: [...list.matchAll(/'((?:[^']|'')*)'/g)].map(match => match[1].replaceAll("''", "'")), nullsAllowed: false, none: false } } : {} };
  }) };
}

test('a single-table metric compiles to one grouped statement within the caller scope', () => {
  const { sql, columns, metrics, warnings } = compileMetricQuery(shop(), { metrics: ['revenue'], groupBy: ['plant_id', 'store_id'], limit: 10 }, east);
  assert.equal(sql, ['SELECT "plant_id", "store_id", SUM("amount") AS "revenue"', 'FROM "shop"."orders"',
    `WHERE ("amount" > 0) AND "plant_id" IN ('EAST')`, 'GROUP BY 1, 2', 'ORDER BY 1, 2', 'LIMIT 10'].join('\n'));
  assert.deepEqual(columns.map(({ name, kind }) => [name, kind]), [['plant_id', 'dimension'], ['store_id', 'dimension'], ['revenue', 'metric']]);
  assert.deepEqual([metrics, warnings], [[{ id: 'revenue', label: '收入', column: 'revenue' }], []]);
  assert.equal(lexicalCheck(sql), sql);
});

test('dimensions on other tables join along the declared many-to-one path, with scope and fan-out checks', () => {
  const model = shop();
  const compiled = compileMetricQuery(model, { metrics: ['revenue'], groupBy: ['Region.name', 'Store.name', 'name'] }, { scopeValues: ['EAST', 'SOUTH'] });
  const scope = `"plant_id" IN ('EAST', 'SOUTH')`;
  assert.equal(compiled.sql, [
    'SELECT "sage_j2_name" AS "name", "sage_j1_name" AS "store_name", "name" AS "name_2", SUM("amount") AS "revenue", COUNT(*) AS "sage_rows", '
      + 'COUNT(DISTINCT "order_id") AS "sage_keys", GREATEST(MAX(COALESCE("sage_j1_rows", 1)), MAX(COALESCE("sage_j2_rows", 1))) AS "sage_join_rows"',
    'FROM "shop"."orders"',
    `LEFT JOIN (SELECT "store_id" AS "sage_j1_store_id", "region_id" AS "sage_j1_region_id", "name" AS "sage_j1_name", COUNT(*) OVER (PARTITION BY "store_id") AS "sage_j1_rows" FROM "shop"."stores" WHERE ${scope}) "sage_j1" ON "sage_j1_store_id" = "store_id"`,
    `LEFT JOIN (SELECT "region_id" AS "sage_j2_region_id", "name" AS "sage_j2_name", COUNT(*) OVER (PARTITION BY "region_id") AS "sage_j2_rows" FROM "shop"."regions" WHERE ${scope}) "sage_j2" ON "sage_j2_region_id" = "sage_j1_region_id"`,
    `WHERE ("amount" > 0) AND ${scope}`, 'GROUP BY 1, 2, 3', 'ORDER BY 1, 2, 3', 'LIMIT 100'].join('\n'));
  assert.deepEqual(compiled.parameters.joins.map(({ relationship }) => relationship), ['atStore', 'inRegion']);
  // The statement passes the same plan check that execute_sql applies, and only with the scope written on every table.
  assert.deepEqual(checkPlan(planOf(compiled.sql), { allowedTables: allowedTables(model), grants: scopeGrants(model, ['EAST', 'SOUTH']) }).tables,
    ['shop.orders', 'shop.stores', 'shop.regions']);
  assert.throws(() => checkPlan(planOf(compiled.sql), { allowedTables: allowedTables(model), grants: scopeGrants(model, ['EAST']) }), { code: 'SQL_SCOPE_REQUIRED' });
});

test('joins are refused when ambiguous, one-to-many, undeclared or not allowed', () => {
  const refused = (model, request, code) => assert.throws(() => compileMetricQuery(model, request, east), { code }, JSON.stringify(request));
  refused(shop({ ambiguous: true }), { metrics: ['revenue'], groupBy: ['Region.name'] }, 'METRIC_AMBIGUOUS_JOIN');
  refused(shop(), { metrics: ['revenue'], groupBy: ['OrderLine.sku'] }, 'METRIC_FAN_OUT');
  const unlinked = shop();
  unlinked.relationships = unlinked.relationships.filter(({ id }) => id !== 'inRegion');
  // Columns with the same name are not a join: Region shares region_id with Store but nothing declares it.
  refused(unlinked, { metrics: ['revenue'], groupBy: ['Region.name'] }, 'METRIC_DIMENSION_UNREACHABLE');
  refused(shop(), { metrics: ['revenue'], groupBy: ['ordered_at'], filters: [{ dimension: 'Warehouse.region_id', op: '=', value: 'x' }] }, 'METRIC_DIMENSION_NOT_ALLOWED');
  refused(shop(), { metrics: ['revenue'], groupBy: ['amount'] }, 'METRIC_DIMENSION_NOT_ALLOWED');
  refused(shop(), { metrics: ['revenue', 'orderCount'], groupBy: ['store_id'] }, 'METRIC_DIMENSION_NOT_ALLOWED');
  refused(shop(), { metrics: ['revenue', 'skuCount'] }, 'METRIC_MIXED_BASE');
  refused(shop(), { metrics: ['missing'] }, 'METRIC_NOT_FOUND');
  for (const request of [{}, { metrics: [] }, { metrics: ['revenue'], groupBy: ['a.b'] }, { metrics: ['revenue'], limit: 0 }, { metrics: ['revenue'], limit: 1001 },
    { metrics: ['revenue'], sql: 'x' }, { metrics: ['revenue'], groupBy: ['plant_id', 'plant_id'] }, { metrics: ['revenue'], groupBy: [{ dimension: 'ordered_at', grain: 'hour' }] },
    { metrics: ['revenue'], filters: [{ dimension: 'plant_id', op: 'like', value: '%' }] }, { metrics: ['revenue'], filters: [{ dimension: 'plant_id', op: '=', value: true }] },
    { metrics: ['revenue'], filters: [{ dimension: 'plant_id', op: '=', value: { raw: '1' } }] }, { metrics: ['revenue'], timeRange: {} }]) {
    refused(shop(), request, 'BAD_REQUEST');
  }
});

test('time grains use date_trunc and time ranges filter the time dimension', () => {
  const { sql, columns } = compileMetricQuery(shop(), { metrics: ['revenue'], groupBy: [{ dimension: 'ordered_at', grain: 'month' }],
    timeRange: { from: '2026-01-01', to: '2026-07-01 00:00:00' } }, east);
  assert.match(sql, /^SELECT date_trunc\('month', "ordered_at"\) AS "ordered_at_month", SUM\("amount"\) AS "revenue"\n/);
  assert.match(sql, /WHERE \("amount" > 0\) AND \("ordered_at" >= TIMESTAMP '2026-01-01'\) AND \("ordered_at" < TIMESTAMP '2026-07-01 00:00:00'\) AND "plant_id" IN \('EAST'\)/);
  assert.deepEqual(columns[0], { name: 'ordered_at_month', kind: 'dimension', dimension: 'ordered_at', grain: 'month', type: 'timestamp' });
  // Without a grain the default grain applies; grains outside the metric's list and grains on other columns are refused.
  assert.match(compileMetricQuery(shop(), { metrics: ['revenue'], groupBy: ['ordered_at'] }, east).sql, /date_trunc\('day', "ordered_at"\) AS "ordered_at_day"/);
  assert.throws(() => compileMetricQuery(shop(), { metrics: ['revenue'], groupBy: [{ dimension: 'ordered_at', grain: 'year' }] }, east), { code: 'METRIC_GRAIN_NOT_ALLOWED' });
  assert.throws(() => compileMetricQuery(shop(), { metrics: ['revenue'], groupBy: [{ dimension: 'store_id', grain: 'day' }] }, east), { code: 'METRIC_GRAIN_NOT_ALLOWED' });
  assert.throws(() => compileMetricQuery(shop(), { metrics: ['revenue'], timeRange: { from: 'yesterday' } }, east), { code: 'METRIC_FILTER_INVALID' });
  assert.throws(() => compileMetricQuery(shop(), { metrics: ['skuCount'], timeRange: { from: '2026-01-01' } }, east), { code: 'METRIC_FILTER_INVALID' });
});

test('required filters always apply: shared ones in WHERE, the others to their own metric', () => {
  const { sql } = compileMetricQuery(shop(), { metrics: ['revenue', 'orderCount'], groupBy: ['plant_id'] }, east);
  assert.match(sql, /^SELECT "plant_id", SUM\("amount"\) AS "revenue", COUNT\(\*\) FILTER \(WHERE \("sage_j1_name" <> 'closed'\)\) AS "order_count", COUNT\(\*\) AS "sage_rows"/);
  assert.match(sql, /\nWHERE \("amount" > 0\) AND "plant_id" IN \('EAST'\)\n/);
  // A legacy expression cannot take a filter of its own.
  const model = shop();
  model.metrics[0] = { ...model.metrics[0], measure: undefined, expression: 'SUM(amount)', filters: ['amount > 0'] };
  delete model.metrics[0].measure;
  assert.throws(() => compileMetricQuery(model, { metrics: ['revenue', 'orderCount'] }, east), { code: 'METRIC_MIXED_BASE' });
  assert.match(compileMetricQuery(model, { metrics: ['revenue'], groupBy: ['Store.name'] }, east).sql,
    /^SELECT "sage_j1_name" AS "name", \(SUM\(amount\)\) AS "revenue", .*\nWHERE \(amount > 0\) AND "plant_id" IN/s);
});

test('row-level dimensions are injected on every table, and a Context without one adds nothing', () => {
  const quoted = compileMetricQuery(shop(), { metrics: ['revenue'], groupBy: ['Store.name'] }, { scopeValues: ["O'X"] }).sql;
  assert.equal((quoted.match(/"plant_id" IN \('O''X'\)/g) ?? []).length, 2);
  for (const scopeValues of [[], undefined, { plant: [] }, { plant: [1] }]) {
    assert.throws(() => compileMetricQuery(shop(), { metrics: ['revenue'] }, { scopeValues }), { code: 'SQL_SCOPE_REQUIRED', table: 'shop.orders', column: 'plant_id' });
  }
  assert.doesNotMatch(compileMetricQuery(shop(), { metrics: ['revenue'] }, { scopeValues: { plant: '*' } }).sql, /IN \(/);
  const open = shop();
  delete open.scopes;
  for (const source of open.sources) delete source.rowScopes;
  assert.equal(compileMetricQuery(open, { metrics: ['revenue'] }, { scopeValues: [] }).sql,
    'SELECT SUM("amount") AS "revenue"\nFROM "shop"."orders"\nWHERE ("amount" > 0)\nLIMIT 100');
});

test('injection attempts stay literals, and editor SQL may read the base table only', () => {
  const attack = "x') OR 1=1 --";
  const { sql } = compileMetricQuery(shop(), { metrics: ['revenue'], filters: [
    { dimension: 'store_id', op: 'in', values: [attack, 'a"b'] }, { dimension: 'Store.name', op: '=', value: "'; DROP TABLE t; --" }] }, { scopeValues: [attack] });
  assert.match(sql, /\("store_id" IN \('x''\) OR 1=1 --', 'a"b'\)\)/);
  assert.match(sql, /\("sage_j1_name" = '''; DROP TABLE t; --'\)/);
  assert.equal(lexicalCheck(sql), sql);
  assert.throws(() => compileMetricQuery(shop(), { metrics: ['revenue'], filters: [{ dimension: 'store_id', op: '=', value: 1 }] }, east), { code: 'METRIC_FILTER_INVALID' });
  assert.throws(() => compileMetricQuery(shop(), { metrics: ['revenue'], groupBy: ['"plant_id"'] }, east), { code: 'BAD_REQUEST' });

  for (const [expression, reason] of [['SUM(amount)) FROM other_table --', 'comment'], ['SUM(amount)) + (1', 'parentheses'], ['SUM((SELECT MAX(x) FROM t))', 'clause'],
    ['SUM(o.amount)', 'qualified_name'], ['MAX(sage_j1_name)', 'reserved_name'], ['SUM(amount); DROP TABLE t', 'multiple_statements'],
    ['SUM(amount))', 'parentheses'], ['SUM("a b")', 'quoted_name'], ["COUNT_IF(name = 'from x')", null], ['SUM(amount * 1.5)', null]]) {
    assert.equal(opaqueProblem(expression), reason, expression);
  }
  const model = shop();
  model.metrics[0] = { id: 'revenue', label: '收入', source: 'orders', expression: 'SUM((SELECT MAX(amount) FROM shop.payroll))', dimensions: ['plant_id'] };
  assert.throws(() => compileMetricQuery(model, { metrics: ['revenue'] }, east), { code: 'METRIC_DEFINITION_INVALID', reason: 'clause' });
});

test('results drop the check columns, and repeated base rows are refused', () => {
  const compiled = compileMetricQuery(shop(), { metrics: ['revenue'], groupBy: ['Store.name'] }, east);
  const columns = compiled.columns.map(({ name }) => ({ name, type: 'varchar' }));
  const result = (sage_rows, sage_keys, sage_join_rows) => ({ columns, queryExecutionId: 'q',
    rows: [{ name: 'A', revenue: 10, sage_rows, sage_keys, sage_join_rows }] });
  assert.deepEqual(readMetricResult(compiled, result(3, 3, 1)), { columns: [{ name: 'name', type: 'varchar' }, { name: 'revenue', type: 'varchar' }],
    rows: [{ name: 'A', revenue: 10 }], queryExecutionId: 'q' });
  assert.throws(() => readMetricResult(compiled, result(4, 3, 1)), { code: 'METRIC_FAN_OUT_DETECTED' });
  // A base row repeated into two groups keeps the per-group counts equal; the join multiplicity still shows it.
  assert.throws(() => readMetricResult(compiled, result(1, 1, 2)), { code: 'METRIC_FAN_OUT_DETECTED' });
  assert.throws(() => readMetricResult(compiled, { columns: columns.slice(1), rows: [] }), { code: 'SQL_FAILED' });
});

test('the demo shortage metric by plant and component matches its verified query', () => {
  const model = demo();
  const verified = model.verifiedQueries.find(({ id }) => id === 'plant-shortage-summary').sql;
  const { sql, warnings } = compileMetricQuery(model, { metrics: ['shortageUnits'], groupBy: ['plant_id', 'component_id'],
    filters: [{ dimension: 'plant_id', op: '=', value: 'EAST' }] }, east);
  assert.equal(sql, ['SELECT "plant_id", "component_id", (SUM(GREATEST(net_demand_7d_units - available_units, 0))) AS "shortage_units"',
  'FROM "sage_demo"."inventory_snapshot"', `WHERE ("plant_id" = 'EAST') AND "plant_id" IN ('EAST')`,
  'GROUP BY 1, 2', 'ORDER BY 1, 2', 'LIMIT 100'].join('\n'));
  // The same aggregate over the same table and plant filter as the reviewed SQL.
  for (const part of ['SUM(GREATEST(net_demand_7d_units - available_units, 0))', 'FROM "sage_demo"."inventory_snapshot"', "plant_id = 'EAST'"]) assert.ok(verified.includes(part) && sql.includes(part.replace("plant_id =", '"plant_id" =')), part);
  assert.deepEqual(warnings, []);
  // The demo's joined dimension still compiles; its join does not cover the qualification key, so the result is checked.
  const joined = compileMetricQuery(model, { metrics: ['lowestQuotePrice'], groupBy: ['SupplierQualification.supplier_name'] }, east);
  assert.deepEqual(joined.warnings, [{ code: 'JOIN_NOT_KEYED', relationship: 'quotedBy', concept: 'SupplierQualification' }]);
  assert.match(joined.sql, /COUNT\(DISTINCT "supplier_quote_id"\) AS "sage_keys"/);
  assert.throws(() => compileMetricQuery(model, { metrics: ['shortageUnits'], groupBy: ['BomEntry.product_id'] }, east), { code: 'METRIC_DIMENSION_NOT_ALLOWED' });
});
