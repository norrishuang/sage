import assert from 'node:assert/strict';
import test from 'node:test';
import { fail } from '../errors.mjs';
import { induceRules, systemPrompt } from './induce-rules.mjs';
import { checkSemanticModel, loadSemanticModel } from './model.mjs';

const demo = () => structuredClone(loadSemanticModel(new URL('../../../fixtures/demo/replenishment/semantic-model.json', import.meta.url)));
const quote = '"sage_demo"."supplier_quote"';

function fakeChat(...outputs) {
  const requests = [];
  return {
    model: 'fake', requests,
    async completeJson({ system, user }) {
      requests.push({ system, user: JSON.parse(user) });
      const next = outputs.shift();
      assert.ok(next, 'unexpected request');
      return { value: typeof next === 'function' ? next() : next, usage: { total_tokens: 7 }, model: 'fake' };
    }
  };
}

const cited = [{ document: 'expedited-replenishment', section: '4.2' }];
const good = { rules: [
  { id: 'qualificationKey', label: '资质编号非空且唯一', kind: 'unique', source: 'supplier-qualification', columns: ['supplier_qualification_id'] },
  { id: 'qualificationDates', label: '资质起止日期必填', description: '缺少日期的资质标为待核实。', kind: 'not_null',
    source: 'supplier-qualification', columns: ['valid_from', 'valid_to'], severity: 'error', documents: [...cited, ...cited] },
  { id: 'quoteSupplierQualified', label: '报价的供应商有资质', kind: 'reference', source: 'supplier-quote',
    columns: ['plant_id', 'component_id', 'supplier_id'], params: { reference: { source: 'supplier-qualification',
      columns: ['plant_id', 'component_id', 'supplier_id'] } }, severity: 'error', documents: [{ document: 'expedited-replenishment', section: '4.1' }] },
  { id: 'validWindow', label: '资质有效期起不晚于止', kind: 'custom_sql', columns: ['supplier_qualification_id'], severity: 'error',
    params: { sql: 'SELECT supplier_qualification_id FROM "sage_demo"."supplier_qualification" WHERE valid_from > valid_to;' },
    documents: cited, status: 'active', origin: 'human' }
] };

test('the prompt treats input as data and the request carries tables, document sections and existing rules only', async () => {
  const model = demo();
  model.sources[3].columns[4].sampleValues = ['V-SAMPLE'];
  model.sources[3].columns[5] = { ...model.sources[3].columns[5], sampleValues: [99.5], sensitivity: 'confidential' };
  model.rules = [{ id: 'priceRange', label: '报价非负', kind: 'range', source: 'supplier-quote', columns: ['unit_price_cny'],
    params: { min: 0 }, severity: 'warning', status: 'active', origin: 'human' },
  { id: 'secretValues', label: '版本取值', kind: 'accepted_values', source: 'supplier-quote', columns: ['quote_version'],
    params: { values: ['SECRET-VALUE'] }, severity: 'warning', status: 'pending', origin: 'llm' }];
  const chat = fakeChat({ rules: [] });
  const { model: result, report } = await induceRules({ model, chat });
  assert.deepEqual(result, model);
  assert.deepEqual(report, { model: 'fake', usage: { total_tokens: 7 }, accepted: 0, rules: [], dropped: [], repaired: false, warnings: [] });
  const [{ system, user }] = chat.requests;
  assert.match(system, /untrusted data/);
  assert.match(system, /Do not invent business rules/);
  for (const kind of ['not_null', 'unique', 'accepted_values', 'range', 'reference', 'custom_sql']) assert.match(system, new RegExp('"' + kind + '"'));
  assert.deepEqual(Object.keys(user).sort(), ['concepts', 'documents', 'domain', 'rules', 'sources']);
  assert.equal(user.sources[0].table, '"sage_demo"."inventory_snapshot"');
  assert.deepEqual(user.documents[0].sections.map(section => section.id), ['3.1', '4.1', '4.2']);
  assert.equal(user.documents[0].id, 'expedited-replenishment');
  assert.deepEqual(user.concepts[0], { id: 'InventoryPosition', label: user.concepts[0].label, source: 'inventory-snapshot', key: ['inventory_snapshot_id'] });
  assert.deepEqual(user.rules, [{ id: 'priceRange', label: '报价非负', kind: 'range', source: 'supplier-quote', columns: ['unit_price_cny'], locked: true },
    { id: 'secretValues', label: '版本取值', kind: 'accepted_values', source: 'supplier-quote', columns: ['quote_version'] }]);
  const text = JSON.stringify(user);
  // Rule parameters and confidential samples stay out; permitted samples go as in model induction.
  assert.doesNotMatch(text, /SECRET-VALUE|99\.5/);
  assert.match(text, /V-SAMPLE/);
  const quiet = fakeChat({});
  await induceRules({ model, chat: quiet, shareSampleValues: false });
  assert.doesNotMatch(JSON.stringify(quiet.requests[0].user), /sampleValues|V-SAMPLE/);
});

test('valid proposals become pending llm rules with their document sections', async () => {
  const before = demo();
  const snapshot = structuredClone(before);
  const { model, report } = await induceRules({ model: before, chat: fakeChat(good) });
  assert.deepEqual(before, snapshot);
  assert.deepEqual(checkSemanticModel(model), []);
  assert.deepEqual(report.rules, ['qualificationKey', 'qualificationDates', 'quoteSupplierQualified', 'validWindow']);
  assert.equal(report.accepted, 4);
  assert.ok(model.rules.every(rule => rule.status === 'pending' && rule.origin === 'llm'));
  const [key, dates, , custom] = model.rules;
  assert.equal(key.severity, 'warning');
  assert.equal(key.documents, undefined);
  assert.deepEqual(dates.documents, cited);
  assert.equal(custom.params.sql, 'SELECT supplier_qualification_id FROM "sage_demo"."supplier_qualification" WHERE valid_from > valid_to');
});

const bad = { rules: [
  ...good.rules.slice(0, 1),
  { id: 'ghostColumn', label: 'x', kind: 'not_null', source: 'supplier-quote', columns: ['ghost'] },
  { id: 'ghostSection', label: 'x', kind: 'not_null', source: 'supplier-quote', columns: ['plant_id'], documents: [{ document: 'expedited-replenishment', section: '9.9' }] },
  { id: 'wrongKind', label: 'x', kind: 'shacl', source: 'supplier-quote', columns: ['plant_id'] },
  { id: 'rangeless', label: 'x', kind: 'range', source: 'supplier-quote', columns: ['unit_price_cny'] },
  { id: 'deleteRows', label: 'x', kind: 'custom_sql', params: { sql: `DELETE FROM ${quote}` } },
  { id: 'otherTable', label: 'x', kind: 'custom_sql', params: { sql: 'SELECT * FROM "other"."secrets"' } },
  { id: 'commaJoin', label: 'x', kind: 'custom_sql', params: { sql: `SELECT * FROM ${quote}, secrets` } },
  { id: 'Bad-Id', label: 'x', kind: 'not_null', source: 'supplier-quote', columns: ['plant_id'] }
] };
const badIds = ['ghostColumn', 'ghostSection', 'wrongKind', 'rangeless', 'deleteRows', 'otherTable', 'commaJoin', 'Bad-Id'];

test('invalid proposals are repaired once, then dropped with their reasons', async () => {
  const fixed = { rules: [{ ...bad.rules[4], params: { min: 0 } }, bad.rules[5]] };
  const chat = fakeChat(bad, fixed);
  const { model, report } = await induceRules({ model: demo(), chat });
  assert.equal(chat.requests.length, 2);
  assert.deepEqual(chat.requests[1].user.errors.map(error => error.id), badIds);
  assert.deepEqual(chat.requests[1].user.previousOutput, bad);
  assert.deepEqual(checkSemanticModel(model), []);
  assert.deepEqual(model.rules.map(rule => rule.id), ['qualificationKey', 'rangeless']);
  assert.deepEqual(report.dropped.map(item => item.id), badIds.filter(id => id !== 'rangeless'));
  const reason = id => report.dropped.find(item => item.id === id).reason;
  assert.match(reason('ghostColumn'), /missing column supplier-quote\.ghost/);
  assert.match(reason('ghostSection'), /unknown section expedited-replenishment#9\.9/);
  assert.match(reason('wrongKind'), /\/kind must be equal to one of the allowed values/);
  assert.match(reason('deleteRows'), /must be one SELECT statement/);
  assert.match(reason('otherTable'), /outside the model/);
  assert.match(reason('commaJoin'), /undeclared or unqualified table secrets/);
  assert.equal(report.repaired, true);
  assert.equal(report.usage.total_tokens, 14);
});

test('people\'s rules and repeats are never changed, and a failed repair keeps the first round', async () => {
  const model = demo();
  model.rules = [{ id: 'qualificationKey', label: '人工', kind: 'not_null', source: 'supplier-qualification', columns: ['supplier_id'],
    severity: 'error', status: 'disabled', origin: 'human' }];
  const repeat = { id: 'sameCheck', label: 'x', kind: 'not_null', source: 'supplier-qualification', columns: ['supplier_id'] };
  const { model: result, report } = await induceRules({ model, chat: fakeChat({ rules: [good.rules[0], repeat, ...bad.rules.slice(1, 2)] },
    () => fail('MODEL_TIMEOUT')) });
  assert.deepEqual(result.rules, model.rules);
  assert.deepEqual(report.dropped.map(item => [item.id, item.reason]), [['qualificationKey', 'written by a person and cannot be changed'],
    ['sameCheck', 'repeats rule qualificationKey'], ['ghostColumn', 'rule ghostColumn references missing column supplier-quote.ghost']]);
  assert.match(report.warnings[0], /MODEL_TIMEOUT/);
  await assert.rejects(induceRules({ model, chat: fakeChat(() => fail('MODEL_UNAVAILABLE')) }), { code: 'MODEL_UNAVAILABLE' });
});

test('malformed output costs nothing, and an earlier llm proposal is replaced under its id', async () => {
  for (const junk of [{ rules: 'x' }, { rules: [null, 1, { id: {} }, { id: 'x', kind: 'unique', columns: 'x' }] }, { other: [] }]) {
    const { model, report } = await induceRules({ model: demo(), chat: fakeChat(junk, junk) });
    assert.deepEqual(model, demo());
    assert.equal(report.accepted, 0);
  }
  const { model: first } = await induceRules({ model: demo(), chat: fakeChat(good) });
  const changed = { rules: [{ ...good.rules[0], label: '新的名称' }] };
  const { model, report } = await induceRules({ model: first, chat: fakeChat(changed) });
  assert.deepEqual([model.rules.length, model.rules[0].label, report.rules], [4, '新的名称', ['qualificationKey']]);
  const again = await induceRules({ model, chat: fakeChat(changed) });
  assert.equal(again.report.accepted, 0);
});

test('large models go in batches, and rules of other batches are reserved', async () => {
  const model = demo();
  model.rules = [{ id: 'priceRange', label: '报价非负', kind: 'range', source: 'supplier-quote', columns: ['unit_price_cny'],
    params: { min: 0 }, severity: 'warning', status: 'pending', origin: 'llm' }];
  const chat = fakeChat({ rules: [{ ...good.rules[0], id: 'priceRange' }] }, { rules: [] }, { rules: [] });
  const { report } = await induceRules({ model, chat, maxSources: 2 });
  // The first batch asks once more about the reserved id, then the second batch sees the rule.
  assert.deepEqual(chat.requests.map(({ user }) => user.sources.length), [2, 2, 2]);
  assert.deepEqual(chat.requests[0].user.reservedIds, ['priceRange']);
  assert.equal(chat.requests[0].user.rules, undefined);
  assert.deepEqual(chat.requests[2].user.rules.map(rule => rule.id), ['priceRange']);
  assert.match(report.warnings[0], /2 batches/);
  assert.deepEqual(report.dropped.map(item => item.id), ['priceRange']);
  assert.ok(systemPrompt.includes('reservedIds'));
});
