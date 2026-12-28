import test from 'node:test';
import assert from 'node:assert/strict';
import { checkPlan, lexicalCheck, parseIoPlan } from './sql-guard.mjs';

const exactly = value => ({ low: { value, bound: 'EXACTLY' }, high: { value, bound: 'EXACTLY' } });
const plant = (ranges, nullsAllowed = false) => ({ columnName: 'plant_id', type: 'varchar', domain: { nullsAllowed, ranges } });
const input = (table, columnConstraints = [], { schema = 'sage_demo', catalog = 'awsdatacatalog', none = false } = {}) => ({
  table: { catalog, schemaTable: { schema, table } }, constraint: { none, columnConstraints }, estimate: {}
});
const planOf = (...inputs) => parseIoPlan(JSON.stringify({ inputTableColumnInfos: inputs, estimate: { outputRowCount: 'NaN' } }));

const allowedTables = new Map([
  ['sage_demo.bill_of_materials', { sourceId: 'bill-of-materials', rowScopes: { plant: 'plant_id' } }],
  ['sage_demo.supplier', { sourceId: 'supplier', rowScopes: {} }]
]);
const check = (plan, grant = ['EAST']) => checkPlan(plan, { allowedTables, grants: { plant: grant } });
const bom = (...rest) => input('bill_of_materials', ...rest);

const sample = JSON.stringify({ inputTableColumnInfos: [{
  table: { catalog: 'awsdatacatalog', schemaTable: { schema: 'sage_prodval_replenishment_poc', table: 'bill_of_materials' } },
  constraint: { none: false, columnConstraints: [plant([exactly('EAST')])] },
  estimate: { outputRowCount: 'NaN', outputSizeInBytes: 'NaN', cpuCost: 'NaN', maxMemory: 0.0, networkCost: 0.0 }
}, {
  table: { catalog: 'awsdatacatalog', schemaTable: { schema: 'information_schema', table: 'tables' } },
  constraint: { none: false, columnConstraints: [] }, estimate: {}
}], estimate: { outputRowCount: 1.0, outputSizeInBytes: 9.0, cpuCost: 9.0, maxMemory: 18.0, networkCost: 9.0 } });

test('lexical check accepts read-only queries and normalises them', () => {
  for (const [sql, expected = sql] of [
    ['SELECT 1'], ['  select 1 ;\n', 'select 1'], ['WITH a AS (SELECT 1 x) SELECT * FROM a'], ['( (SELECT 1)) UNION SELECT 2'],
    ["SELECT 'DROP TABLE x; -- /* no */', 'it''s; DELETE'"], ['SELECT "update", "a""; drop -- x" FROM t;', 'SELECT "update", "a""; drop -- x" FROM t'],
    ["SELECT ';'"], ['SELECT updated_at, set_id, offset_use FROM t GROUP BY GROUPING SETS ((a))'], ['SELECT a - -1 / 2 * 3 FROM t'],
    ['SELECT ' + ' '.repeat(19_992) + '1']
  ]) assert.equal(lexicalCheck(sql), expected);
});

test('lexical check rejects everything else with a reason', () => {
  for (const [sql, reason] of [
    [undefined, 'not_select'], ['', 'not_select'], [';', 'not_select'], ['DROP TABLE x', 'not_select'], ['EXPLAIN SELECT 1', 'not_select'],
    ['SELECTED', 'not_select'], ["USING EXTERNAL FUNCTION f(x int) RETURNS int LAMBDA 'l' SELECT f(1)", 'not_select'],
    ['SELECT 1; SELECT 2', 'multiple_statements'], ['SELECT 1;;', 'multiple_statements'], ["SELECT ''';' ; DROP TABLE x", 'multiple_statements'],
    ['SELECT 1 -- x', 'comment'], ['SELECT /* x */ 1', 'comment'], ["-- '\nSELECT 1", 'comment'],
    ["SELECT 'open", 'unterminated_quote'], ['SELECT "open', 'unterminated_quote'], ["SELECT 'a\\' ; DROP TABLE x --'", 'comment'],
    ["SELECT `'` FROM t", 'backquoted_identifier'], ['WITH a AS (SELECT 1) INSERT INTO t SELECT * FROM a', 'forbidden_keyword'],
    ["SELECT * FROM TABLE (c.system.query(query => 'x'))", 'table_function'], ['SELECT ' + ' '.repeat(20_000) + '1', 'too_long']
  ]) {
    assert.throws(() => lexicalCheck(sql), { code: 'SQL_REJECTED', reason });
  }
  for (const keyword of ['INSERT', 'UPDATE', 'DELETE', 'MERGE', 'CREATE', 'DROP', 'ALTER', 'UNLOAD', 'CALL', 'GRANT', 'REVOKE', 'MSCK',
    'VACUUM', 'OPTIMIZE', 'PREPARE', 'EXECUTE', 'DEALLOCATE', 'SET', 'RESET', 'USE', 'SHOW', 'DESCRIBE', 'EXPLAIN']) {
    assert.throws(() => lexicalCheck('SELECT 1 ' + keyword.toLowerCase() + ' x'), { code: 'SQL_REJECTED', reason: 'forbidden_keyword', keyword });
    assert.ok(lexicalCheck(`SELECT '${keyword}' AS "${keyword}"`));
  }
});

test('plan parsing reads the engine output', () => {
  assert.deepEqual(parseIoPlan(sample), {
    tables: [{ catalog: 'awsdatacatalog', schema: 'sage_prodval_replenishment_poc', table: 'bill_of_materials', none: false,
      constraints: { plant_id: { values: ['EAST'], nullsAllowed: false, none: false } } },
    { catalog: 'awsdatacatalog', schema: 'information_schema', table: 'tables', none: false, constraints: {} }],
    estimate: { outputRowCount: 1, outputSizeInBytes: 9 }
  });
  assert.deepEqual(planOf().estimate, { outputRowCount: null, outputSizeInBytes: null });
  for (const range of [{}, { low: { value: 'A', bound: 'ABOVE' } }, { low: { value: 'A', bound: 'EXACTLY' }, high: { bound: 'BELOW' } },
    { low: { value: 'A', bound: 'EXACTLY' }, high: { value: 'B', bound: 'EXACTLY' } }]) {
    assert.equal(planOf(bom([plant([exactly('EAST'), range])])).tables[0].constraints.plant_id.values, null);
  }
});

test('plan parsing fails on unexpected shapes', () => {
  const good = () => JSON.parse(sample);
  const broken = [plan => { delete plan.inputTableColumnInfos; }, plan => { delete plan.inputTableColumnInfos[0].constraint; },
    plan => { delete plan.inputTableColumnInfos[0].constraint.columnConstraints; }, plan => { plan.inputTableColumnInfos[0].table.catalog = 1; },
    plan => { delete plan.inputTableColumnInfos[0].constraint.columnConstraints[0].domain.nullsAllowed; },
    plan => { plan.inputTableColumnInfos[0].constraint.columnConstraints.push(plant([])); },
    plan => { plan.estimate.outputRowCount = 'many'; }, plan => { plan.outputTable = {}; }]
    .map(change => { const plan = good(); change(plan); return JSON.stringify(plan); });
  for (const text of ['', 'null', '[]', '{}', undefined, ...broken]) assert.throws(() => parseIoPlan(text), { code: 'SQL_PLAN_INVALID' });
});

test('every input table must be approved', () => {
  assert.throws(() => check(parseIoPlan(sample)), { code: 'SQL_TABLE_FORBIDDEN',
    tables: ['sage_prodval_replenishment_poc.bill_of_materials', 'information_schema.tables'] });
  assert.throws(() => check(planOf(input('supplier'), input('payroll'), input('payroll'))), { code: 'SQL_TABLE_FORBIDDEN', tables: ['sage_demo.payroll'] });
  assert.throws(() => check(planOf(input('supplier', [], { catalog: 'other' }))), { code: 'SQL_TABLE_FORBIDDEN', tables: ['other.sage_demo.supplier'] });
  assert.throws(() => check(planOf(input('supplier$partitions'))), { code: 'SQL_TABLE_FORBIDDEN' });
  assert.deepEqual(check(planOf(input('supplier'))), { tables: ['sage_demo.supplier'], scopes: {} });
  assert.deepEqual(check(planOf()), { tables: [], scopes: {} });
});

test('scoped tables must be restricted to granted values on every scan', () => {
  const table = 'sage_demo.bill_of_materials';
  const evidence = plant => ({ tables: [table], scopes: { [table]: { plant } } });
  const east = bom([plant([exactly('EAST')])]);
  const both = bom([plant([exactly('EAST'), exactly('SOUTH')])]);
  assert.deepEqual(check(planOf(east)), evidence(['EAST']));
  assert.deepEqual(check(planOf(east, both), ['SOUTH', 'EAST']), evidence(['EAST', 'SOUTH']));
  assert.deepEqual(check(planOf(bom([], { none: true }))), evidence([]));
  assert.deepEqual(check(planOf(bom()), '*'), evidence('*'));
  assert.deepEqual(check(planOf(east), '*'), evidence(['EAST']));
  assert.deepEqual(check(planOf(east, bom()), '*'), evidence('*'));
  for (const plan of [planOf(bom()), planOf(both), planOf(east, bom()), planOf(bom([plant([exactly('east')])])),
    planOf(bom([plant([{ low: { value: 'EAST', bound: 'EXACTLY' } }])])), planOf(bom([plant([exactly('EAST')], true)])), planOf(bom([plant([], true)]))]) {
    assert.throws(() => check(plan), { code: 'SQL_SCOPE_REQUIRED', table, column: 'plant_id', allowed: ['EAST'] });
  }
  for (const grants of [{}, { plant: [] }, { plant: 'EAST' }, undefined]) {
    assert.throws(() => checkPlan(planOf(east), { allowedTables, grants }), { code: 'SQL_SCOPE_REQUIRED', allowed: [] });
  }
});
