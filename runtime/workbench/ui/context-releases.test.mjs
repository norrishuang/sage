import assert from 'node:assert/strict';
import { test } from 'node:test';
import { action, click, Element, installDocument, named, until } from '../test-support/fake-dom.mjs';
import { launch } from '../test-support/ui-harness.mjs';
import { releasesTab } from './context-releases.mjs';

installDocument();

const attack = '<img src=x onerror=alert(1)>';
const [draft, effective, old] = ['a', 'c', 'e'].map(letter => letter.repeat(64));
const day = number => '2026-12-' + number + 'T01:00:00.000Z';
const person = subject => ({ issuer: 'idp', subject });
const passed = { status: 'passed', queries: 2, checkedAt: day(20) };
const synced = { syncedAt: day(20), created: 1, updated: 0, deleted: 0, granted: 3, revoked: 0, unchanged: 0 };

const revisions = [
  { revision: draft, source: 'edit', author: person('editor-east'), createdAt: day(22), current: ['draft', 'review'], updatedAt: day(23),
    submittedBy: person('editor-east'), submittedAt: day(23), decision: null,
    verification: { status: 'failed', queries: 2, errors: ['verified query gmv: ' + attack] } },
  { revision: effective, source: 'scan', author: person('editor-east'), createdAt: day(20), current: ['approved'], updatedAt: day(20),
    submittedBy: person('editor-east'), submittedAt: day(20), reviewedBy: person('reviewer-east'), reviewedAt: day(20), decision: 'approve',
    reason: '口径一致', verification: passed, access: synced, quality: { status: 'passed', blocking: [], warnings: [] } },
  { revision: old, source: 'import', author: person('editor-east'), createdAt: day(10), current: [], updatedAt: day(11), decision: 'reject',
    reviewedBy: person('reviewer-east'), reviewedAt: day(11), reason: attack }
];
const changes = [
  { kind: 'metrics', added: [], removed: [{ id: 'orders', label: '订单数' }],
    changed: [{ id: 'gmv', label: 'GMV', fields: [{ field: 'expression', before: 'SUM(a)', after: attack }] }] },
  { kind: 'sources', added: [], removed: [], changed: [{ id: 'orders', label: 'mart.orders', fields: [],
    columns: { added: [{ id: 'channel' }], removed: [], changed: [{ id: 'amount', fields: [{ field: 'unit', before: null, after: '元' }] }] } }] }
];

function semantic(overrides = {}) {
  return { configured: true, databases: ['mart'], version: 5, scans: [],
    draft: { revision: draft, version: 5, updatedBy: person('editor-east'), updatedAt: day(22) },
    review: { revision: draft, submittedBy: person('editor-east'), submittedAt: day(23) },
    approved: { revision: effective, approvedBy: person('reviewer-east'), approvedAt: day(20) },
    history: [{ event: 'review.approve', revision: effective, actor: person('reviewer-east'), at: day(20), reason: '口径一致' }], ...overrides };
}

const failedGate = { revision: draft, status: 'failed', checkedAt: day(23), startedAt: day(23), startedBy: person('editor-east'),
  rules: { status: 'failed', blocks: true, checks: 2, required: 1, runId: 'r', trigger: 'submit', at: day(23),
    counts: { rules: 2, passed: 0, violated: 2, error: 0, blocking: 1 } },
  evaluations: { status: 'passed', blocks: true, checks: 1, required: 1, runId: 'e', trigger: 'submit', at: day(23),
    counts: { evaluations: 1, passed: 1, failed: 0, error: 0, unchecked: 0, blocking: 0 } },
  blocking: [{ kind: 'rule', id: 'quoteKeyUnique', label: attack, severity: 'error', outcome: 'violated', violations: 2 }],
  warnings: [{ kind: 'rule', id: 'priceRange', label: '价格非负', severity: 'warning', outcome: 'violated', violations: 1 }] };
const gatePath = 'semantic/revisions/' + draft + '/quality-gate';

async function open(t, { subject = 'reviewer-east', role = 'reviewer', data = semantic(), list = revisions, respond = () => null,
  gate = failedGate } = {}) {
  const session = await launch(t, { subject, base: '/v1/contexts/replenishment/', respond: (call, calls) => respond(call, calls)
    ?? (call.path === 'semantic' ? [200, data] : call.path === 'semantic/revisions' ? [200, { revisions: list }]
      : call.path === gatePath ? [200, { gate }]
      : call.path.startsWith('semantic/diff?') ? [200, { changes }] : null) });
  const page = new Element('main');
  const domain = { id: 'replenishment', name: '补货', grants: [{ role, plants: ['EAST'] }] };
  page.append(...(await releasesTab(domain, { issuer: 'idp', subject }, session.actions, { pollMs: 5 })).flat(Infinity).filter(Boolean));
  return { ...session, page, row: revision => page.all(node => node.attributes['data-revision'] === revision)[0],
    diffs: () => session.calls.filter(call => call.path.startsWith('semantic/diff')).map(call => Object.fromEntries(new URLSearchParams(call.path.split('?')[1]))) };
}

test('the revision list shows origin, people, reason and check results, and the draft is compared with the effective revision', async t => {
  const { page, row, diffs } = await open(t);
  assert.match(row(effective).textContent, /已生效扫描editor-east.*已批准reviewer-east.*意见：口径一致门禁通过通过 · 2 条查询已同步 · 新建 1，授予 3/);
  assert.match(row(draft).textContent, /草稿待审核编辑editor-east.*等待审核—未通过 · 2 条中 1 条有误/);
  assert.match(row(old).textContent, /导入.*已退回/);
  assert.deepEqual(diffs(), [{ from: effective, to: draft }]);
  const section = kind => page.all(node => node.attributes['data-diff'] === kind)[0];
  assert.match(section('metrics').textContent, /移除（1）订单数 orders/);
  const field = section('metrics').all(node => node.attributes['data-field'] === 'expression')[0];
  assert.deepEqual(field.all('td').map(node => node.textContent), ['SUM(a)', attack]);
  assert.match(section('sources').textContent, /列新增（1）channel列变更（1）amount.*unit（无）元/);
  assert.equal(page.all(node => ['img', 'script'].includes(node.tag)).length, 0);
  // A reviewer cannot change the draft.
  assert.equal(action(page, 'rollback-revision').length, 0);
});

test('any two revisions can be compared, also against nothing, and a failed comparison can be retried', async t => {
  let failures = 1;
  const { page, row, diffs } = await open(t, { respond: call => call.path.endsWith('to=' + old) && failures-- > 0
    ? [503, { error: { code: 'TOOL_UNAVAILABLE' } }] : null });
  await click(action(row(old), 'compare-revision')[0]);
  assert.match(page.textContent, /暂时无法读取业务数据/);
  await click(page.all(node => node.tag === 'button' && node.textContent === '重试')[0]);
  assert.ok(page.all(node => node.attributes['data-diff'] === 'metrics').length);
  const from = named(page, 'from')[0];
  assert.equal(from.value, effective);
  from.value = '';
  await from.fire('change');
  assert.deepEqual(diffs().slice(1), [{ from: effective, to: old }, { from: effective, to: old }, { to: old }]);
});

test('a reviewer approves or rejects with a reason, and the submitter cannot', async t => {
  const replies = [[422, { error: { code: 'SEMANTIC_MODEL_INVALID', details: ['verified query gmv: SQL_INVALID'] } }], [200, {}], [200, {}]];
  const { page, events, writes } = await open(t, { respond: call => call.path === 'semantic/reviews' ? replies.shift() : null });
  await click(action(page, 'reject-model')[0]);
  assert.equal(writes().length, 0);
  assert.match(page.textContent, /请填写退回理由/);
  await click(action(page, 'approve-model')[0]);
  assert.match(page.textContent, /verified query gmv: SQL_INVALID/);
  await click(action(page, 'approve-model')[0]);
  named(page, 'reason')[0].value = ' 请核对名称 ';
  await click(action(page, 'reject-model')[0]);
  const bodies = writes().map(({ body: { operationId, ...body } }) => body);
  assert.deepEqual(bodies, [{ revision: draft, decision: 'approve' }, { revision: draft, decision: 'approve' },
    { revision: draft, decision: 'reject', reason: '请核对名称' }]);
  assert.deepEqual(events, [['refresh', '修订已批准并生效。'], ['refresh', '已退回修改。']]);

  const own = await open(t, { subject: 'admin', role: 'admin', data: semantic({ review: { revision: draft, submittedBy: person('admin'), submittedAt: day(23) } }) });
  assert.equal(action(own.page, 'approve-model').length, 0);
  assert.match(own.page.textContent, /提交人不能审核自己的提交/);
});

test('rollback adopts the chosen revision as the draft after a confirmation, and the draft is submitted here', async t => {
  const { page, row, events, writes } = await open(t, { subject: 'editor-east', role: 'editor', respond: call =>
    call.path === 'semantic/draft/adopt' ? [200, { version: 6 }] : null });
  assert.equal(action(row(draft), 'rollback-revision').length, 0);
  assert.equal(action(page, 'approve-model').length, 0);
  click(action(row(old), 'rollback-revision')[0]);
  assert.equal(writes().length, 0);
  assert.match(row(old).textContent, /将替换当前草稿，并撤回待审核的提交。生效修订保持不变，直到此修订再次通过审核/);
  await click(action(row(old), 'confirm-rollback')[0]);
  const [{ path, body: { operationId, ...body } }] = writes();
  assert.equal(path, 'semantic/draft/adopt');
  assert.deepEqual(body, { expectedVersion: 5, revision: old });
  assert.deepEqual(events, [['refresh', '已把修订 eeeeeeeeeeee 采用为草稿。请提交审核，批准后生效。']]);

  const adopted = await open(t, { subject: 'editor-east', role: 'editor', data: semantic({ review: null }), respond: call =>
    call.path === 'semantic/draft/submit' ? [200, { version: 5 }] : null });
  await click(action(adopted.page, 'submit-draft')[0]);
  await until(() => adopted.events.length);
  assert.equal(adopted.writes()[0].path, 'semantic/draft/submit');
  const empty = await open(t, { data: semantic({ draft: null, review: null, approved: null, history: [] }), list: [] });
  assert.match(empty.page.textContent, /尚无修订/);
  assert.deepEqual(empty.diffs(), []);
});

test('reviewers see the latest trials, and whether they still match the pending revision', async t => {
  const trial = { kind: 'metric', id: 'gmv', revision: old, at: day(22), by: person('editor-east'), status: 'succeeded', columns: [{ name: 'value' }],
    rows: [{ value: attack }], rowCount: 12, truncated: false, bytesScanned: 10, queryExecutionId: 'q-1', current: ['draft', 'review'] };
  const trials = [{ kind: 'verifiedQuery', id: 'top', revision: old, at: day(23), by: person('editor-east'), status: 'failed', errorCode: 'SQL_INVALID',
    details: [{ field: 'detail', message: 'COLUMN_NOT_FOUND' }], current: [] }, trial, { ...trial, id: 'hidden', rows: undefined, rowsHidden: true }];
  const { page } = await open(t, { respond: call => call.path === 'semantic/trials' ? [200, { trials }] : null });
  const text = page.textContent;
  assert.match(text, /指标 gmv 成功 与待审修订一致.*仅保留前 1 行.*已验证查询 top 失败 待审修订中已修改或删除.*COLUMN_NOT_FOUND/);
  assert.match(text, /指标 hidden.*不显示数据行/);
  assert.ok(text.includes(attack));
  assert.equal(page.all('img').length, 0);
});

test('the review shows the release gate with each blocking item; editors rerun it and reviewers cannot', async t => {
  const reviewer = await open(t);
  const blocking = reviewer.page.all(node => 'data-gate-blocking' in node.attributes)[0];
  assert.match(reviewer.page.all(node => node.attributes['data-gate'] === 'failed')[0].textContent,
    /门禁未通过.*业务规则有阻断 阻断项 1 \/ 共 2 · 通过 0，违规 2，出错 0 · 提交时.*标准问题通过 阻断项 1 \/ 共 1/);
  assert.match(blocking.textContent, /规则 <img src=x onerror=alert\(1\)> quoteKeyUnique · 违规 · 2 行 在质量页查看/);
  assert.equal(blocking.all('a')[0].attributes.href, '/contexts/replenishment/quality');
  assert.match(reviewer.page.all(node => 'data-gate-warnings' in node.attributes)[0].textContent, /priceRange · 违规 · 1 行/);
  assert.equal(reviewer.page.all(node => ['img', 'script'].includes(node.tag)).length, 0);
  assert.equal(action(reviewer.page, 'rerun-gate').length, 0);
  assert.match(reviewer.page.textContent, /审核者不能跳过门禁/);

  // An editor reruns it; the pending gate is read again until it settles.
  const passedGate = { ...failedGate, status: 'passed', rules: { ...failedGate.rules, status: 'passed' }, blocking: [], warnings: [] };
  const pendingGate = { ...failedGate, status: 'pending', rules: { ...failedGate.rules, status: 'running', counts: undefined, at: undefined },
    blocking: [] };
  let reads = 0;
  const editor = await open(t, { subject: 'editor-east', role: 'editor', respond: call => call.path === 'semantic/quality-gate/run'
    ? [200, { gate: pendingGate }] : call.path === gatePath && reads++ > 0 ? [200, { gate: passedGate }] : null });
  await click(action(editor.page, 'rerun-gate')[0]);
  await until(() => editor.page.all(node => node.attributes['data-gate'] === 'passed').length);
  assert.deepEqual(editor.writes().map(({ path, body }) => [path, body]), [['semantic/quality-gate/run', { revision: draft }]]);
});
