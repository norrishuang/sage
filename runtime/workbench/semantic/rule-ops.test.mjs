import assert from 'node:assert/strict';
import test from 'node:test';
import Ajv2020 from 'ajv/dist/2020.js';
import { checkSemanticModel, loadSemanticModel } from './model.mjs';
import { applyInverse, applyOperations, inverseOf, operationListSchema } from './ontology-ops.mjs';

const demo = () => structuredClone(loadSemanticModel(new URL('../../../fixtures/demo/replenishment/semantic-model.json', import.meta.url)));
const by = (items, id) => items?.find(item => item.id === id);
const withRules = () => ({ ...demo(), rules: [
  { id: 'quoteKeyUnique', label: '报价编号唯一', kind: 'unique', source: 'supplier-quote', columns: ['supplier_quote_id'],
    severity: 'error', status: 'pending', documents: [{ document: 'expedited-replenishment', section: '4.1' }], origin: 'llm' },
  { id: 'priceRange', label: '报价非负', kind: 'range', source: 'supplier-quote', columns: ['unit_price_cny'], params: { min: 0 },
    severity: 'warning', status: 'active', origin: 'human' }] });
const rejects = (ops, pattern, model = withRules()) => {
  const before = structuredClone(model);
  assert.throws(() => applyOperations(model, ops), error => {
    assert.equal(error.code, 'ONTOLOGY_OPS_INVALID');
    assert.match(error.details.join('\n'), pattern);
    return true;
  });
  assert.deepEqual(model, before);
};

test('rule operations have strict shapes inside the operation list schema', () => {
  const validate = new Ajv2020({ strictTypes: false }).compile(operationListSchema);
  assert.equal(validate([{ op: 'setRuleStatus', id: 'priceRange', status: 'disabled' }]), true);
  assert.equal(validate([{ op: 'setRuleStatus', id: 'priceRange', status: 'gone' }]), false);
  assert.equal(validate([{ op: 'addRule', rule: { id: 'x', label: 'x', kind: 'not_null', source: 's', columns: ['a'], severity: 'error',
    status: 'active', origin: 'llm' } }]), false);
  rejects([{ op: 'updateRule', id: 'priceRange' }], /must NOT have fewer than 3 properties/);
  rejects([{ op: 'updateRule', id: 'priceRange', label: null }], /\/ops\/0\/label must be string/);
  rejects([{ op: 'deleteRule', id: 'priceRange', cascade: true }], /must NOT have additional properties: cascade/);
});

test('people add, change, confirm, disable and delete rules, and each change can be undone', () => {
  const model = withRules();
  const added = { id: 'quantityKnown', label: '可用库存必填', kind: 'not_null', source: 'inventory-snapshot', columns: ['available_units'],
    severity: 'error', status: 'active' };
  const { model: next, summary } = applyOperations(model, [
    { op: 'addRule', rule: added },
    { op: 'updateRule', id: 'priceRange', params: { min: 0, max: 100000 }, severity: 'error', description: '单价在合理区间内' },
    { op: 'setRuleStatus', id: 'quoteKeyUnique', status: 'active' },
    { op: 'updateRule', id: 'quoteKeyUnique', documents: null }
  ]);
  assert.deepEqual(checkSemanticModel(next), []);
  assert.deepEqual(by(next.rules, 'quantityKnown'), { ...added, origin: 'human' });
  assert.deepEqual(by(next.rules, 'priceRange').params, { min: 0, max: 100000 });
  // A confirmed proposal is the person's: a scan keeps it.
  assert.deepEqual([by(next.rules, 'quoteKeyUnique').status, by(next.rules, 'quoteKeyUnique').origin,
    by(next.rules, 'quoteKeyUnique').documents], ['active', 'human', undefined]);
  assert.deepEqual(summary, ['新增规则「可用库存必填」（quantityKnown）', '修改规则 priceRange 的参数、严重程度、说明',
    '启用规则 quoteKeyUnique', '修改规则 quoteKeyUnique 的来源章节']);
  assert.deepEqual(applyInverse(next, inverseOf(model, next)), model);

  const { model: fewer, summary: removed } = applyOperations(next, [{ op: 'setRuleStatus', id: 'priceRange', status: 'disabled' },
    { op: 'deleteRule', id: 'quoteKeyUnique' }, { op: 'deleteRule', id: 'quantityKnown' }]);
  assert.deepEqual(fewer.rules.map(rule => [rule.id, rule.status]), [['priceRange', 'disabled']]);
  assert.deepEqual(removed, ['停用规则 priceRange', '删除规则 quoteKeyUnique', '删除规则 quantityKnown']);
  const empty = applyOperations(fewer, [{ op: 'deleteRule', id: 'priceRange' }]).model;
  assert.equal(empty.rules, undefined);
  assert.deepEqual(applyInverse(empty, inverseOf(fewer, empty)), fewer);
});

test('a kind can change together with its parameters, and custom SQL is checked when it is written', () => {
  const { model } = applyOperations(withRules(), [{ op: 'updateRule', id: 'priceRange', kind: 'custom_sql', columns: ['supplier_quote_id'],
    params: { sql: 'SELECT supplier_quote_id FROM "sage_demo"."supplier_quote" WHERE unit_price_cny < 0' } }]);
  assert.equal(by(model.rules, 'priceRange').kind, 'custom_sql');
  const sql = text => [{ op: 'addRule', rule: { id: 'own', label: '自定义', kind: 'custom_sql', columns: ['supplier_quote_id'],
    params: { sql: text }, severity: 'error', status: 'pending' } }];
  rejects(sql('SELECT * FROM "sage_demo"."supplier_quote" -- x'), /rule own SQL is rejected: comment/);
  rejects(sql('DELETE FROM "sage_demo"."supplier_quote"'), /SQL is rejected: not_select/);
  rejects(sql('SELECT 1 FROM "sage_demo"."supplier_quote"; DROP TABLE x'), /SQL is rejected: multiple_statements/);
  rejects(sql('SELECT * FROM "sage_demo"."supplier_quote" WHERE EXISTS (SELECT 1 FROM TABLE(system.query(query => \'x\')))'),
    /SQL is rejected: table_function/);
  rejects(sql('SELECT * FROM "other"."secrets"'), /reads table other\.secrets outside the model/);
});

test('rule operations refuse what the model cannot hold', () => {
  rejects([{ op: 'addRule', rule: { id: 'priceRange', label: 'x', kind: 'not_null', source: 'supplier-quote', columns: ['plant_id'],
    severity: 'error', status: 'active' } }], /rule priceRange already exists/);
  rejects([{ op: 'addRule', rule: { id: 'ghost', label: 'x', kind: 'not_null', source: 'supplier-quote', columns: ['ghost'],
    severity: 'error', status: 'active' } }], /references missing column supplier-quote\.ghost/);
  rejects([{ op: 'addRule', rule: { id: 'blank', label: '  ', kind: 'not_null', source: 'supplier-quote', columns: ['plant_id'],
    severity: 'error', status: 'active' } }], /label must not be blank/);
  rejects([{ op: 'updateRule', id: 'priceRange', kind: 'accepted_values' }], /does not take min|requires values/);
  rejects([{ op: 'updateRule', id: 'priceRange', documents: [{ document: 'nope' }] }], /unknown document nope/);
  rejects([{ op: 'setRuleStatus', id: 'missing', status: 'active' }], /rule missing does not exist/);
  rejects([{ op: 'deleteRule', id: 'missing' }], /\/ops\/0 deleteRule: rule missing does not exist/);
});
