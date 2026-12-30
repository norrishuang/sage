import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { action, click, Element, installDocument, named, until } from '../test-support/fake-dom.mjs';
import { launch } from '../test-support/ui-harness.mjs';
import { applyOperations } from '../semantic/ontology-ops.mjs';
import { qualityTab } from './context-quality.mjs';
import { contextTabs, parseRoute } from './routes.mjs';
import { serveUi } from './static.mjs';

installDocument();

const revisions = { draft: 'a'.repeat(64), approved: 'c'.repeat(64) };
const attack = '<img src=x onerror=alert(1)>';
const runId = '10000000-0000-4000-8000-000000000001';
const olderRun = '10000000-0000-4000-8000-000000000002';
const newRun = '10000000-0000-4000-8000-000000000003';
const have = (page, name) => page.all(node => node.attributes[name] !== undefined);
const at = (page, name, value) => have(page, name).find(node => node.attributes[name] === value);
const pick = (node, value) => { node.value = value; return node.fire('change'); };

function model() {
  const demo = JSON.parse(readFileSync(new URL('../../../fixtures/demo/replenishment/semantic-model.json', import.meta.url)));
  demo.rules = [
    { id: 'quoteKeyUnique', label: '报价编号唯一', kind: 'unique', source: 'supplier-quote', columns: ['supplier_quote_id'],
      severity: 'error', status: 'active', origin: 'human' },
    { id: 'qualificationDates', label: attack, kind: 'not_null', source: 'supplier-qualification', columns: ['valid_from', 'valid_to'],
      severity: 'warning', status: 'pending', documents: [{ document: 'expedited-replenishment', section: '4.2' }], origin: 'llm' },
    { id: 'priceRange', label: '单价非负', kind: 'range', source: 'supplier-quote', columns: ['unit_price_cny'], params: { min: 0 },
      severity: 'error', status: 'disabled', origin: 'human' }
  ];
  return demo;
}

const result = (ruleId, fields) => ({ ruleId, kind: 'unique', severity: 'error', status: 'active', definition: 'd'.repeat(64),
  keyColumns: ['supplier_quote_id'], bytesScanned: 2048, queryExecutionId: 'q-1', ...fields });
const runSummary = (id, revision, counts) => ({ id, revision, trigger: 'manual', at: '2026-12-29T08:00:00Z', by: { subject: 'editor-east' },
  values: ['EAST'], counts, bytesScanned: 2048, results: 'e'.repeat(64) });

// The draft behind the routes that write it: the real rule operations on the version the page names, else a conflict.
// gate(call) may refuse a write first. The state of the tab stays readable, with the changes the server made itself.
function draftServer(shown = model(), gate = () => null, { state = {} } = {}) {
  const server = { version: 3, model: shown, draft: { revision: revisions.draft, version: 3 }, inferences: null };
  const save = (next, revision, via = 'ops') => {
    server.version += 1;
    server.model = next;
    server.draft = { revision: revision ?? String(server.version).repeat(64), version: server.version, via };
    return { version: server.version, draft: server.draft };
  };
  const writes = {
    'semantic/ontology/ops': body => ({ ...save(applyOperations(server.model, body.ops).model), change: {} }),
    'semantic/draft': body => save(body.model),
    'semantic/draft/adopt': body => {
      const job = { ...state.ruleInferences.find(item => item.id === body.inference), adopted: true, merged: 1, skipped: [{ id: 'priceRange', reason: 'deleted' }] };
      server.inferences = [job];
      return { ...save({ ...server.model, rules: [...server.model.rules, inferred] }, undefined, 'rules'), inference: job };
    },
    'semantic/evaluations/generate': ({ verifiedQuery }) => {
      const evaluation = { id: 'generated' + server.version, question: '生成的问题', expected: { kind: 'value', value: 7 }, required: false,
        status: 'pending', verifiedQuery, origin: 'human' };
      return { ...save({ ...server.model, evaluations: [...server.model.evaluations ?? [], evaluation] }), evaluation };
    }
  };
  const respond = (call, data) => {
    if (call.path === 'semantic') {
      return [200, { ...data, ...state, version: server.version, draft: server.draft, ...(server.inferences ? { ruleInferences: server.inferences } : {}) }];
    }
    if (call.path === 'semantic/revisions/' + server.draft.revision) return [200, { model: server.model }];
    const refused = call.method !== 'GET' && gate(call);
    if (refused) return refused;
    const write = writes[call.path];
    if (!write) return null;
    return call.body.expectedVersion === server.version ? [200, write(call.body)] : [409, { error: { code: 'REVISION_CONFLICT' } }];
  };
  return Object.assign(respond, { server, save });
}

async function open(t, { role = 'editor', subject = 'editor-east', state = {}, respond = () => null, rules, evaluations, tab = {} } = {}) {
  const data = { configured: true, databases: ['sage_demo'], version: 3, draft: { revision: revisions.draft, version: 3 }, review: null,
    approved: { revision: revisions.approved }, scans: [], history: [], ruleInferences: [], ...state };
  const shown = model();
  if (rules) shown.rules = rules;
  if (evaluations) shown.evaluations = evaluations;
  const runs = [runSummary(runId, revisions.draft, { rules: 1, passed: 0, violated: 1, error: 0, blocking: 1 }),
    runSummary(olderRun, revisions.approved, { rules: 1, passed: 1, violated: 0, error: 0, blocking: 0 })];
  const details = {
    [runId]: { ...runs[0], finishedAt: '2026-12-29T08:00:05Z', results: [result('quoteKeyUnique', { outcome: 'violated', violations: 3,
      ...(role === 'editor' ? { samples: [{ supplier_quote_id: attack }] } : { samplesHidden: true }) })] },
    [olderRun]: { ...runs[1], finishedAt: '2026-12-29T07:00:05Z', results: [result('priceRange', { outcome: 'passed', violations: 0, samples: [] })] }
  };
  const session = await launch(t, { subject, base: '/v1/contexts/replenishment/', respond: call => respond(call, data) ?? (
    call.path === 'semantic' ? [200, data]
      : call.path.startsWith('semantic/revisions/') ? [200, { model: shown }]
        : call.path === 'semantic/rules/runs' ? [200, { runs }]
          : call.path.startsWith('semantic/rules/runs/') ? [200, { run: details[call.path.split('/').at(-1)] }] : null) });
  const page = new Element('main');
  page.append(...await qualityTab({ id: 'replenishment', name: '补货', grants: [{ role, plants: ['EAST'] }] }, session.actions, { pollMs: 5, ...tab }));
  return { ...session, page, shown };
}

test('the 质量 tab is a Context tab for model readers, and its modules are served', () => {
  assert.deepEqual(contextTabs.quality, { label: '质量', module: 'semantic' });
  assert.deepEqual(parseRoute('/contexts/replenishment/quality'), { module: 'contexts', id: 'replenishment', tab: 'quality' });
  // Every module the page imports, directly or not: one that is not served leaves the whole Workbench blank.
  const seen = new Set();
  const visit = path => {
    if (seen.has(path)) return;
    seen.add(path);
    let status;
    let source;
    assert.equal(serveUi({ method: 'GET' }, { writeHead: value => { status = value; }, end: body => { source = String(body); } }, path), true, path);
    assert.equal(status, 200, path);
    for (const [, target] of source.matchAll(/^(?:import|export)?[^'\n]*\bfrom '(\.[^']+)'/gm)) visit(new URL(target, 'http://sage' + path).pathname);
  };
  visit('/sage-ui/app.mjs');
  assert.ok(['context-quality', 'context-rules', 'context-draft'].every(name => seen.has('/sage-ui/' + name + '.mjs')));
});

test('editors see every rule with status, severity, source and latest result on the draft', async t => {
  const { page, calls } = await open(t);
  assert.match(page.textContent, /草稿 aaaaaaaaaaaa。共 3 条规则，启用 1 条，待定 1 条/);
  // Standard questions are the second section of the tab.
  assert.ok(page.all(node => node.tag === 'section' && node.textContent.startsWith('标准问题')).length);
  assert.equal(have(page, 'data-rule').length, 3);
  const unique = at(page, 'data-rule', 'quoteKeyUnique');
  assert.match(unique.textContent, /报价编号唯一.*唯一.*错误.*启用.*人工确认/);
  assert.match(unique.textContent, /sage_demo\.supplier_quote · 列 supplier_quote_id/);
  assert.match(unique.textContent, /最近结果违规 违规 3 行/);
  const pending = at(page, 'data-rule', 'qualificationDates');
  assert.match(pending.textContent, /待定.*LLM · 待人工确认/);
  assert.match(pending.textContent, /加急补货 SOP §4\.2 资质有效性/);
  assert.match(pending.textContent, /尚未运行/);
  // The older run fills in the rule the newest one did not check, with the revision it ran on.
  assert.match(at(page, 'data-rule', 'priceRange').textContent, /通过.*修订 cccccccccccc/);
  assert.ok(page.textContent.includes(attack));
  assert.equal(page.all('img').length, 0);
  assert.equal(page.all('td').some(node => node.textContent === attack), true);
  assert.deepEqual(calls.filter(call => call.path.startsWith('semantic/rules/runs/')).map(call => call.path.split('/').at(-1)), [runId, olderRun]);
});

test('readers only view: no controls, and samples the server withheld stay hidden', async t => {
  const { page, calls } = await open(t, { role: 'reviewer', subject: 'reviewer-east' });
  assert.match(page.textContent, /已生效修订 cccccccccccc.*当前身份只能查看/);
  assert.ok(calls.some(call => call.path === 'semantic/revisions/' + revisions.approved));
  for (const hook of ['new-rule', 'run-rules', 'edit-rule', 'enable-rule', 'disable-rule', 'dry-run-rule', 'delete-rule', 'infer-rules']) {
    assert.equal(action(page, hook).length, 0, hook);
  }
  assert.equal(page.textContent.includes('规则推断'), false);
  assert.match(page.textContent, /违规样例只对维度取值覆盖全部取值的编辑者、审核者和管理员显示/);
  assert.equal(page.all('td').some(node => node.textContent === attack), false);
});

test('a new rule is written as an addRule operation on the draft', async t => {
  const { page, writes, events } = await open(t, { respond: draftServer() });
  click(action(page, 'new-rule')[0]);
  const form = at(page, 'data-form', 'create-rule');
  const submit = () => form.fire('submit');
  submit();
  assert.match(form.textContent, /规则标识须以小写字母开头/);
  named(form, 'id')[0].value = 'quoteVersionKnown';
  named(form, 'label')[0].value = '报价版本取值';
  await pick(named(form, 'kind')[0], 'accepted_values');
  await pick(named(form, 'source')[0], 'supplier-quote');
  named(form, 'column')[0].value = 'quote_version';
  submit();
  assert.match(form.textContent, /请填写允许的取值/);
  named(form, 'values')[0].value = 'v1\nv2\nv1';
  named(form, 'severity')[0].value = 'warning';
  named(form, 'documents').find(node => node.attributes.value.includes('"4.1"')).checked = true;
  submit();
  await until(() => at(page, 'data-rule', 'quoteVersionKnown'));
  assert.deepEqual(writes()[0].body.ops, [{ op: 'addRule', rule: { id: 'quoteVersionKnown', label: '报价版本取值', kind: 'accepted_values',
    source: 'supplier-quote', columns: ['quote_version'], params: { values: ['v1', 'v2'] }, severity: 'warning', status: 'active',
    documents: [{ document: 'expedited-replenishment', section: '4.1' }] } }]);
  assert.equal(writes()[0].body.expectedVersion, 3);
  assert.ok(writes()[0].body.operationId);
  // The form gives way to the new rule at the end of the list, and the counts follow.
  assert.equal(at(page, 'data-form', 'create-rule'), undefined);
  assert.match(have(page, 'data-rule').at(-1).textContent, /报价版本取值.*允许取值.*警告.*启用.*人工确认.*已新建，保存在草稿中/);
  assert.match(page.textContent, /已新建规则「报价版本取值」并保存到草稿/);
  assert.match(page.textContent, /共 4 条规则，启用 2 条，待定 1 条/);
  assert.deepEqual(events, []);
});

test('editing sends only the changed fields, and range, reference and custom SQL forms read their parameters', async t => {
  const { page, writes, events } = await open(t, { respond: draftServer() });
  const saved = count => until(() => writes().length === count && !at(page, 'data-form', 'edit-rule'));
  click(action(at(page, 'data-rule', 'priceRange'), 'edit-rule')[0]);
  let form = at(page, 'data-form', 'edit-rule');
  form.fire('submit');
  assert.match(form.textContent, /没有需要保存的修改/);
  named(form, 'max')[0].value = 'abc';
  form.fire('submit');
  assert.match(form.textContent, /须为数字/);
  named(form, 'max')[0].value = '5000';
  named(form, 'description')[0].value = '单价合理';
  form.fire('submit');
  await saved(1);
  assert.deepEqual(writes()[0].body.ops, [{ op: 'updateRule', id: 'priceRange', description: '单价合理', params: { min: 0, max: 5000 } }]);
  assert.match(at(page, 'data-rule', 'priceRange').textContent, /单价合理.*区间 0 至 5000.*修改已保存到草稿/);

  click(action(at(page, 'data-rule', 'quoteKeyUnique'), 'edit-rule')[0]);
  form = at(page, 'data-form', 'edit-rule');
  await pick(named(form, 'kind')[0], 'reference');
  form.fire('submit');
  assert.match(form.textContent, /请选择被引用的表/);
  await pick(named(form, 'referenceSource')[0], 'supplier-qualification');
  named(form, 'referenceFrom')[0].value = 'supplier_id';
  named(form, 'referenceTo')[0].value = 'supplier_id';
  form.fire('submit');
  await saved(2);
  assert.deepEqual(writes()[1].body.ops, [{ op: 'updateRule', id: 'quoteKeyUnique', kind: 'reference', columns: ['supplier_id'],
    params: { reference: { source: 'supplier-qualification', columns: ['supplier_id'] } } }]);

  click(action(at(page, 'data-rule', 'quoteKeyUnique'), 'edit-rule')[0]);
  form = at(page, 'data-form', 'edit-rule');
  await pick(named(form, 'kind')[0], 'custom_sql');
  await pick(named(form, 'source')[0], '');
  named(form, 'sql')[0].value = ' SELECT supplier_quote_id FROM "sage_demo"."supplier_quote" WHERE unit_price_cny < 0 ';
  named(form, 'resultColumns')[0].value = 'supplier_quote_id';
  form.fire('submit');
  await saved(3);
  assert.deepEqual(writes()[2].body.ops, [{ op: 'updateRule', id: 'quoteKeyUnique', kind: 'custom_sql', source: null, columns: ['supplier_quote_id'],
    params: { sql: 'SELECT supplier_quote_id FROM "sage_demo"."supplier_quote" WHERE unit_price_cny < 0' } }]);
  assert.deepEqual(writes().map(call => call.body.expectedVersion), [3, 4, 5]);
  assert.deepEqual(events, []);
});

test('a status change updates only its rule, the counts and the version, and leaves the rest of the tab as it was', async t => {
  const seen = [];
  const { page, calls, writes, events } = await open(t, { respond: draftServer(), state: { review: { revision: revisions.draft } },
    tab: { onDraft: data => seen.push([data.version, data.review]) } });
  const others = ['quoteKeyUnique', 'priceRange'].map(id => at(page, 'data-rule', id));
  const opened = others[0].all('details')[0];
  opened.open = true;
  const history = at(page, 'data-run', runId);
  history.open = true;
  const kept = others.map(node => node.childNodes[0].childNodes[0]);
  const reads = calls.length;

  const row = at(page, 'data-rule', 'qualificationDates');
  const enable = action(row, 'enable-rule')[0];
  click(enable);
  assert.deepEqual([enable.disabled, enable.attributes['aria-busy'], enable.textContent], [true, 'true', '处理中…']);
  assert.ok(['edit-rule', 'confirm-rule-disabled', 'delete-rule'].every(name => action(row, name)[0].disabled));
  assert.equal(action(others[0], 'disable-rule')[0].disabled, false);
  await until(() => /已启用，保存在草稿中。/.test(row.textContent));
  assert.equal(at(page, 'data-rule', 'qualificationDates'), row);
  assert.match(row.textContent, /警告 启用 人工确认/);
  assert.deepEqual([action(row, 'disable-rule').length, action(row, 'enable-rule').length, action(row, 'confirm-rule-disabled').length], [1, 0, 0]);
  assert.match(page.textContent, /草稿 444444444444。共 3 条规则，启用 2 条。/);
  assert.match(page.textContent, /已撤回待审核的提交/);

  // The other rules and sections are the same nodes, still open, and nothing was read again.
  assert.deepEqual(others.map(node => node.childNodes[0].childNodes[0] === kept[others.indexOf(node)]), [true, true]);
  assert.equal(others[0].all('details')[0], opened);
  assert.deepEqual([opened.open, history.open, at(page, 'data-run', runId) === history], [true, true, true]);
  assert.match(others[0].textContent, /修订 aaaaaaaaaaaa/);
  assert.equal(calls.length, reads + 1);
  assert.deepEqual(seen, [[4, null]]);

  // The rule keeps its own expanded parts through a change of its status.
  click(action(others[0], 'disable-rule')[0]);
  await until(() => /已停用，保存在草稿中。/.test(others[0].textContent));
  assert.notEqual(others[0].all('details')[0], opened);
  assert.equal(others[0].all('details')[0].open, true);

  click(action(others[1], 'delete-rule')[0]);
  click(action(others[1], 'confirm-delete-rule')[0]);
  await until(() => /已删除规则「单价非负」，保存在草稿中。/.test(page.textContent));
  assert.equal(have(page, 'data-rule').length, 2);
  assert.match(page.textContent, /共 2 条规则，启用 1 条。/);
  assert.deepEqual(writes().map(call => call.body.ops[0]), [{ op: 'setRuleStatus', id: 'qualificationDates', status: 'active' },
    { op: 'setRuleStatus', id: 'quoteKeyUnique', status: 'disabled' }, { op: 'deleteRule', id: 'priceRange' }]);
  assert.deepEqual(events, []);
});

test('three rules enabled in quick succession each use the version of the one before', async t => {
  const rules = model().rules.map(rule => ({ ...rule, status: 'pending', origin: 'llm' }));
  const shown = { ...model(), rules };
  const { page, writes, events } = await open(t, { rules, respond: draftServer(shown) });
  assert.equal(action(page, 'run-rules')[0].disabled, true);
  for (const { id } of rules) click(action(at(page, 'data-rule', id), 'enable-rule')[0]);
  assert.equal(page.all(node => node.attributes['aria-busy'] === 'true').length, 3);
  await until(() => action(page, 'disable-rule').length === 3);
  assert.deepEqual(writes().map(call => call.body.expectedVersion), [3, 4, 5]);
  assert.equal(new Set(writes().map(call => call.body.operationId)).size, 3);
  assert.match(page.textContent, /启用 3 条。/);
  assert.equal(page.all(node => node.attributes.role === 'alert' && node.textContent).length, 0);
  assert.equal(action(page, 'run-rules')[0].disabled, false);

  // Checks and standard questions follow the new draft too.
  click(action(page, 'run-rules')[0]);
  await until(() => writes().length === 4);
  assert.deepEqual(writes()[3].body, { revision: '6'.repeat(64) });
  assert.match(page.all(node => node.tag === 'section' && node.textContent.startsWith('标准问题'))[0].textContent, /修订草稿 666666666666/);
  assert.deepEqual(events, []);
});

test('confirming a standard question after a rule edit saves the edited rules, on the new version', async t => {
  const evaluations = [{ id: 'generated', question: '华东短缺明细', expected: { kind: 'value', value: 1 }, required: false,
    status: 'pending', origin: 'llm' }];
  const { page, writes } = await open(t, { evaluations, respond: draftServer({ ...model(), evaluations }) });
  click(action(at(page, 'data-rule', 'qualificationDates'), 'enable-rule')[0]);
  await until(() => /已启用/.test(page.textContent));
  click(action(page, 'confirm-evaluation')[0]);
  await until(() => writes().length === 2);
  const { body } = writes()[1];
  assert.equal(body.expectedVersion, 4);
  assert.deepEqual(body.model.rules.map(rule => rule.status), ['active', 'active', 'disabled']);
});

test('a failed edit shows its message and code at the rule, and a retry keeps the operation', async t => {
  let reply = [422, { error: { code: 'ONTOLOGY_OPS_INVALID', details: ['/ops/0 setRuleStatus: rule priceRange does not exist'] } }];
  const { page, writes, events } = await open(t, { respond: draftServer(undefined, () => reply) });
  const row = at(page, 'data-rule', 'priceRange');
  const enable = action(row, 'enable-rule')[0];
  click(enable);
  await until(() => /rule priceRange does not exist/.test(row.textContent));
  assert.match(row.textContent, /本体编辑未通过校验.*错误码 ONTOLOGY_OPS_INVALID/);
  assert.deepEqual([enable.disabled, enable.attributes['aria-busy'], enable.textContent], [false, undefined, '启用']);
  assert.match(row.textContent, /错误 停用/);
  assert.match(page.textContent, /启用 1 条，待定 1 条/);
  assert.equal(action(page, 'reload').length, 0);

  reply = [503, { error: { code: 'TOOL_UNAVAILABLE' } }];
  click(enable);
  await until(() => /错误码 TOOL_UNAVAILABLE/.test(row.textContent));
  reply = null;
  click(row.all('button').find(node => node.textContent === '重试'));
  assert.equal(enable.attributes['aria-busy'], 'true');
  await until(() => /已启用，保存在草稿中。/.test(row.textContent));
  assert.doesNotMatch(row.textContent, /错误码/);
  assert.equal(writes()[2].body.operationId, writes()[1].body.operationId);
  assert.deepEqual(events, []);

  // A form that failed to save keeps its input.
  reply = [422, { error: { code: 'ONTOLOGY_OPS_INVALID', details: ['/rules/1 label'] } }];
  click(action(row, 'edit-rule')[0]);
  const form = at(row, 'data-form', 'edit-rule');
  named(form, 'label')[0].value = '单价不为负';
  form.fire('submit');
  assert.deepEqual(['save-rule', 'cancel-rule'].map(name => action(form, name)[0].disabled), [true, true]);
  await until(() => /错误码 ONTOLOGY_OPS_INVALID/.test(form.textContent));
  assert.equal(at(row, 'data-form', 'edit-rule'), form);
  assert.equal(named(form, 'label')[0].value, '单价不为负');
  assert.equal(action(form, 'save-rule')[0].disabled, false);
});

test('a version conflict is shown at the rule and offers to reload, without reloading by itself', async t => {
  const { page, events } = await open(t, { respond: draftServer(undefined, () => [409, { error: { code: 'REVISION_CONFLICT' } }]) });
  const row = at(page, 'data-rule', 'qualificationDates');
  click(action(row, 'enable-rule')[0]);
  await until(() => action(row, 'reload').length);
  assert.match(row.textContent, /错误码 REVISION_CONFLICT.*草稿已被其他人修改。重新加载后再试/);
  assert.match(row.textContent, /待定/);
  assert.deepEqual(events, []);
  click(action(row, 'reload')[0]);
  assert.deepEqual(events, [['refresh', undefined]]);
});

test('a dry run shows its subset and samples, and run all adds its results to the rules and the history', async t => {
  const { page, writes, events } = await open(t, { respond: call => call.path === 'semantic/rules/quoteKeyUnique/dry-run'
    ? [200, { ...result('quoteKeyUnique', { outcome: 'violated', violations: 2, samples: [{ supplier_quote_id: 'Q-1' }] }),
      revision: revisions.draft, subset: { rows: 1000, of: 'table' } }]
    : call.path === 'semantic/rules/qualificationDates/dry-run' ? [200, { ...result('qualificationDates', { outcome: 'error', errorCode: 'SQL_SCAN_LIMIT',
      details: [{ field: 'detail', message: '扫描超限' }] }), samples: undefined }]
      : call.path === 'semantic/rules/run' ? [200, { ...runSummary(newRun, revisions.draft,
        { rules: 1, passed: 1, violated: 0, error: 0, blocking: 0 }), results: [result('quoteKeyUnique', { outcome: 'passed', violations: 0 })] }] : null });
  const item = at(page, 'data-rule', 'quoteKeyUnique');
  click(action(item, 'dry-run-rule')[0]);
  await until(() => /试运行只检查前 1000 行数据/.test(item.textContent));
  assert.match(item.textContent, /违规 2 行/);
  assert.ok(item.all('td').some(node => node.textContent === 'Q-1'));
  const failing = at(page, 'data-rule', 'qualificationDates');
  click(action(failing, 'dry-run-rule')[0]);
  await until(() => /SQL_SCAN_LIMIT/.test(failing.textContent));
  assert.match(failing.textContent, /detail：扫描超限/);
  const earlier = at(page, 'data-run', runId);
  earlier.open = true;
  const run = action(page, 'run-rules')[0];
  click(run);
  assert.deepEqual([run.disabled, run.attributes['aria-busy'], run.textContent], [true, 'true', '运行中…']);
  await until(() => /已运行 1 条规则：通过 1，违规 0，出错 0。/.test(page.textContent));
  assert.match(item.textContent, /最近结果通过/);
  // The dry run of the rule stays where it was.
  assert.match(item.textContent, /试运行只检查前 1000 行数据/);
  assert.deepEqual(have(page, 'data-run').slice(0, 3).map(node => node.attributes['data-run']), [newRun, runId, olderRun]);
  assert.equal(at(page, 'data-run', runId), earlier);
  assert.equal(earlier.open, true);
  await until(() => !run.disabled);
  assert.equal(run.textContent, '运行全部启用规则');
  assert.deepEqual(events, []);
  // Checks carry the revision only, as their routes accept.
  assert.deepEqual(writes().map(call => [call.path, call.body]), [['semantic/rules/quoteKeyUnique/dry-run', { revision: revisions.draft }],
    ['semantic/rules/qualificationDates/dry-run', { revision: revisions.draft }], ['semantic/rules/run', { revision: revisions.draft }]]);
});

test('run all needs an active rule, and an empty model points at the scan', async t => {
  const { page } = await open(t, { rules: [] });
  assert.equal(action(page, 'run-rules')[0].disabled, true);
  assert.match(page.textContent, /暂无业务规则/);
  const empty = await open(t, { state: { draft: null, approved: null } });
  assert.match(empty.page.textContent, /尚无语义模型/);
});

test('the run history loads per-rule results when opened, as the server trimmed them', async t => {
  for (const [role, subject, sampled] of [['editor', 'editor-east', true], ['quality_owner', 'quality-owner-east', false]]) {
    const { page } = await open(t, { role, subject });
    const run = at(page, 'data-run', runId);
    assert.match(run.textContent, /手动运行 · editor-east · 修订 aaaaaaaaaaaa · 通过 0 \/ 违规 1 \/ 出错 0 阻断 1/);
    await run.fire('toggle');
    await until(() => /报价编号唯一/.test(run.textContent));
    assert.equal(run.all('td').some(node => node.textContent === attack), sampled);
    assert.equal(/违规样例只对/.test(run.textContent), !sampled);
    assert.match(at(page, 'data-run', olderRun).textContent, /无阻断/);
  }
});

const pendingQuestion = id => ({ id, question: '问题 ' + id, expected: { kind: 'value', value: 1 }, required: false, status: 'pending', origin: 'human' });
const inferred = { id: 'quoteVersionKnown', label: '报价版本非空', kind: 'not_null', source: 'supplier-quote', columns: ['quote_version'],
  severity: 'warning', status: 'pending', origin: 'llm' };
const running = { id: 'job-1', status: 'running', startedAt: '2026-12-29T08:00:00Z', startedBy: { subject: 'editor-east' }, baseRevision: revisions.draft };
const finished = { ...running, status: 'succeeded', finishedAt: '2026-12-29T08:01:00Z', revision: 'b'.repeat(64), accepted: 1, dropped: 1,
  droppedRules: [{ id: 'ghost', reason: attack }] };
const alerts = page => page.all(node => node.attributes.role === 'alert' && node.textContent);
// Expands a rule and a run, and checks later that both are the same nodes and still open.
function expand(page) {
  const nodes = [at(page, 'data-rule', 'quoteKeyUnique').all('details')[0], at(page, 'data-run', runId)];
  nodes.forEach(node => { node.open = true; });
  return () => assert.deepEqual([at(page, 'data-rule', 'quoteKeyUnique').all('details')[0], at(page, 'data-run', runId)]
    .map((node, index) => node === nodes[index] && node.open), [true, true]);
}

test('confirming questions and enabling a rule in a row update each in place, on the version before', async t => {
  const evaluations = [pendingQuestion('first'), pendingQuestion('second')];
  const versions = [];
  const { page, writes, events } = await open(t, { evaluations, respond: draftServer({ ...model(), evaluations }),
    tab: { onDraft: data => versions.push(data.version) } });
  const unchanged = expand(page);
  const [first, second] = ['first', 'second'].map(id => at(page, 'data-evaluation', id));
  assert.match(page.textContent, /问题数2（启用 0，待确认 2）/);
  const confirm = action(first, 'confirm-evaluation')[0];
  click(confirm);
  assert.deepEqual([confirm.disabled, confirm.attributes['aria-busy'], confirm.textContent], [true, 'true', '处理中…']);
  click(action(at(page, 'data-rule', 'qualificationDates'), 'enable-rule')[0]);
  click(action(second, 'confirm-evaluation')[0]);
  await until(() => /已确认，将在后续运行中检查。/.test(second.textContent));
  assert.match(first.textContent, /问题 first 启用.*已确认，将在后续运行中检查。/);
  assert.equal(at(page, 'data-evaluation', 'first'), first);
  assert.equal(action(page, 'confirm-evaluation').length, 0);
  assert.match(page.textContent, /问题数2（启用 2，待确认 0）/);
  assert.deepEqual(writes().map(call => [call.path, call.body.expectedVersion]),
    [['semantic/draft', 3], ['semantic/ontology/ops', 4], ['semantic/draft', 5]]);
  // The second confirmation carries the rule and the question changed before it.
  assert.equal(writes()[2].body.model.rules[1].status, 'active');
  assert.deepEqual(writes()[2].body.model.evaluations.map(item => item.status), ['active', 'active']);
  assert.deepEqual(versions, [4, 5, 6]);
  assert.equal(alerts(page).length, 0);
  unchanged();
  assert.deepEqual(events, []);
});

test('a generated question joins the list, marked for a check, and can be confirmed at once', async t => {
  const { page, writes, events } = await open(t, { evaluations: [], respond: draftServer({ ...model(), evaluations: [] }) });
  const unchanged = expand(page);
  assert.match(page.textContent, /暂无标准问题/);
  assert.equal(action(page, 'run-evaluations').length, 0);
  const generate = action(page, 'generate-evaluation')[0];
  click(generate);
  assert.deepEqual([generate.disabled, generate.attributes['aria-busy'], generate.textContent], [true, 'true', '生成中…']);
  await until(() => at(page, 'data-evaluation', 'generated3'));
  const row = at(page, 'data-evaluation', 'generated3');
  await until(() => /已生成，保存在草稿中。请核对预期结果后确认。/.test(row.textContent));
  assert.equal(row.attributes['data-new'], '');
  assert.equal(row.scrolled, true);
  assert.match(row.textContent, /待确认/);
  assert.equal(generate.disabled, false);
  assert.equal(action(page, 'run-evaluations').length, 1);
  assert.match(page.textContent, /问题数1（启用 0，待确认 1）/);
  click(action(row, 'confirm-evaluation')[0]);
  await until(() => /已确认/.test(row.textContent));
  assert.equal(row.attributes['data-new'], undefined);
  assert.deepEqual(writes().map(call => call.body.expectedVersion), [3, 4]);
  unchanged();
  assert.deepEqual(events, []);
});

test('an inference that ends in the background adds its rules and leaves the page as it is', async t => {
  const respond = draftServer();
  let polls = 0;
  const { page, writes, events } = await open(t, { respond: (call, data) => {
    if (call.path === 'semantic/rules/infer') {
      respond.server.inferences = [running];
      return [200, { inference: running }];
    }
    if (call.path === 'semantic' && respond.server.inferences && ++polls === 2) {
      respond.save({ ...model(), rules: [...model().rules, inferred] }, finished.revision, 'rules');
      respond.server.inferences = [{ ...finished, adopted: true }];
    }
    return respond(call, data);
  } });
  const unchanged = expand(page);
  named(page, 'shareSampleValues')[0].checked = false;
  const start = action(page, 'infer-rules')[0];
  click(start);
  assert.deepEqual([start.disabled, start.attributes['aria-busy']], [true, 'true']);
  await until(() => /正在推断/.test(page.textContent));
  assert.equal(action(page, 'infer-rules').length, 0);
  await until(() => /规则推断完成，结果已写入草稿，规则列表已更新。/.test(page.textContent));
  const { operationId, ...body } = writes()[0].body;
  assert.ok(operationId);
  assert.deepEqual(body, { expectedVersion: 3, shareSampleValues: false });
  const added = at(page, 'data-rule', 'quoteVersionKnown');
  assert.match(added.textContent, /待定.*LLM · 待人工确认.*由规则推断新增/);
  assert.match(page.textContent, /共 4 条规则，启用 1 条，待定 2 条/);
  assert.match(page.textContent, /已完成 · 已采用.*新增或更新待定规则 1 条，丢弃 1 条/);
  assert.ok(page.textContent.includes(attack));
  assert.equal(action(page, 'infer-rules').length, 1);
  unchanged();
  click(action(added, 'enable-rule')[0]);
  await until(() => /已启用/.test(added.textContent));
  assert.equal(writes()[1].body.expectedVersion, 4);
  assert.deepEqual(events, []);
});

test('an edit made just as an inference wrote its rules follows the new draft instead of a conflict', async t => {
  const respond = draftServer();
  const { page, writes } = await open(t, { respond });
  respond.save({ ...model(), rules: [...model().rules, inferred] }, finished.revision, 'rules');
  const row = at(page, 'data-rule', 'qualificationDates');
  click(action(row, 'enable-rule')[0]);
  await until(() => /已启用，保存在草稿中。/.test(row.textContent));
  assert.deepEqual(writes().map(call => call.body.expectedVersion), [3, 4]);
  assert.ok(at(page, 'data-rule', 'quoteVersionKnown'));
  assert.equal(alerts(page).length, 0);
});

test('adopting an inference merges its rules into the edited draft, and failed inferences show their code', async t => {
  const evaluations = [pendingQuestion('first')];
  const versions = [];
  const state = { ruleInferences: [finished] };
  const respond = draftServer({ ...model(), evaluations }, undefined, { state });
  const { page, writes, events } = await open(t, { evaluations, state,
    tab: { onDraft: data => versions.push(data.version) }, respond });
  const unchanged = expand(page);
  assert.match(page.textContent, /合入当前草稿，已有修改都会保留/);
  click(action(at(page, 'data-rule', 'qualificationDates'), 'enable-rule')[0]);
  const adopt = action(page, 'adopt-inference')[0];
  click(adopt);
  assert.deepEqual([adopt.disabled, adopt.attributes['aria-busy']], [true, 'true']);
  await until(() => /已采用，1 条待定规则已合入规则列表，保存在草稿中。/.test(page.textContent));
  const { operationId, ...body } = writes()[1].body;
  assert.ok(operationId);
  assert.deepEqual(body, { inference: 'job-1', expectedVersion: 4 });
  assert.match(page.textContent, /已完成 · 已采用.*采用时未合入的规则（1）priceRange 已被删除，不再加入/);
  assert.equal(action(page, 'adopt-inference').length, 0);
  // The rule enabled before keeps its status.
  assert.match(at(page, 'data-rule', 'qualificationDates').textContent, /警告 启用 人工确认/);
  assert.ok(at(page, 'data-rule', 'quoteVersionKnown'));
  assert.match(page.textContent, /共 4 条规则，启用 2 条，待定 1 条/);
  unchanged();
  click(action(at(page, 'data-evaluation', 'first'), 'confirm-evaluation')[0]);
  await until(() => writes().length === 3 && /已确认/.test(page.textContent));
  assert.equal(writes()[2].body.expectedVersion, 5);
  assert.deepEqual(versions, [4, 5, 6]);
  assert.deepEqual(events, []);

  const failed = await open(t, { state: { ruleInferences: [{ ...running, status: 'failed', errorCode: 'MODEL_TIMEOUT' }] } });
  assert.match(failed.page.textContent, /模型响应超时 MODEL_TIMEOUT/);
  assert.doesNotMatch(page.textContent + failed.page.textContent, /false/);
});

test('when the merged draft cannot be read, a retry replays the adoption', async t => {
  const state = { ruleInferences: [finished] };
  const respond = draftServer(undefined, undefined, { state });
  let replies = 0;
  let reply;
  const { page, writes, events } = await open(t, { state, respond: (call, data) => {
    if (call.path === 'semantic/draft/adopt') return reply ??= respond(call, data);
    if (reply && call.path === 'semantic' && ++replies === 1) return [503, { error: { code: 'TOOL_UNAVAILABLE' } }];
    return respond(call, data);
  } });
  click(action(page, 'adopt-inference')[0]);
  await until(() => /错误码 TOOL_UNAVAILABLE/.test(page.textContent));
  click(page.all('button').find(node => node.textContent === '重试'));
  await until(() => at(page, 'data-rule', 'quoteVersionKnown') && /已采用，1 条/.test(page.textContent));
  assert.deepEqual(writes()[0].body, writes()[1].body);
  assert.deepEqual(events, []);
});

test('questions and inference show a failure with its code and a conflict with a reload, each where it happened', async t => {
  const evaluations = [pendingQuestion('first')];
  let reply;
  const { page, events } = await open(t, { evaluations, state: { ruleInferences: [finished] },
    respond: draftServer({ ...model(), evaluations }, () => reply) });
  const section = title => page.all(node => node.tag === 'section' && node.textContent.startsWith(title))[0];
  const unchanged = expand(page);
  const places = [['confirm-evaluation', () => at(page, 'data-evaluation', 'first')], ['generate-evaluation', () => section('标准问题')],
    ['adopt-inference', () => section('规则推断')], ['infer-rules', () => section('规则推断')]];
  for (const [name, place] of places) {
    const control = action(page, name)[0];
    const label = control.textContent;
    reply = [422, { error: { code: 'SEMANTIC_MODEL_INVALID', details: ['/evaluations/0'] } }];
    click(control);
    await until(() => !control.disabled && /错误码 SEMANTIC_MODEL_INVALID/.test(place().textContent));
    assert.deepEqual([control.disabled, control.textContent, action(page, 'reload').length], [false, label, 0], name);
    reply = [409, { error: { code: 'REVISION_CONFLICT' } }];
    click(control);
    await until(() => action(place(), 'reload').length);
    assert.match(place().textContent, /错误码 REVISION_CONFLICT.*草稿已被其他人修改/);
    assert.equal(events.length, 0);
    click(action(place(), 'reload')[0]);
    assert.deepEqual(events.splice(0), [['refresh', undefined]]);
    // Clears the prompt for the next one.
    reply = [422, { error: { code: 'SEMANTIC_MODEL_INVALID' } }];
    click(control);
    await until(() => !action(page, 'reload').length && !control.disabled);
  }
  assert.match(page.textContent, /问题数1（启用 0，待确认 1）/);
  unchanged();
});

test('a failing section leaves the others on the tab', async t => {
  const session = await launch(t, { subject: 'editor-east', base: '/v1/contexts/replenishment/', respond: call => call.path === 'semantic'
    ? [200, { version: 0, draft: null, review: null, approved: null }] : null });
  const nodes = await qualityTab({ id: 'replenishment', grants: [{ role: 'editor' }] }, session.actions, { sections: [
    async () => { throw Object.assign(new Error('TOOL_UNAVAILABLE'), { code: 'TOOL_UNAVAILABLE' }); },
    async ({ data }) => ['版本 ' + data.version]] });
  assert.equal(nodes.length, 2);
  assert.equal(nodes[1], '版本 0');
});

test('the latest scheduled check heads the tab, and scheduled and gate runs are named in the history', async t => {
  const scheduled = { ...runSummary('70000000-0000-4000-8000-000000000007', revisions.approved,
    { rules: 2, passed: 1, violated: 1, error: 0, blocking: 1 }), trigger: 'schedule', by: null };
  const { page } = await open(t, { role: 'reviewer', subject: 'reviewer-east', state: { scheduledCheck: scheduled },
    respond: call => call.path === 'semantic/rules/runs' ? [200, { runs: [scheduled, { ...scheduled, id: runId, trigger: 'submit' }] }]
      : call.path === 'semantic/rules/runs/' + scheduled.id ? [200, { run: { ...scheduled, results: [] } }] : null });
  const [first] = page.all(node => node.tag === 'section');
  assert.match(first.textContent, /^定时检查.*最近一次有阻断.*结果阻断 1 条 · 违规 1，出错 0修订cccccccccccc请编辑者/);
  assert.doesNotMatch(page.textContent, /服务暂时不可用/);
  assert.match(page.textContent, /定时检查 · 系统 · 修订/);
  assert.match(page.textContent, /提交审核时 · 系统/);
  // Without a scheduled run the section is left out.
  const plain = await open(t);
  assert.doesNotMatch(plain.page.all(node => node.tag === 'section')[0].textContent, /^定时检查/);
});
