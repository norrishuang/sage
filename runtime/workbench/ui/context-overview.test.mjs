import assert from 'node:assert/strict';
import { test } from 'node:test';
import { action, click, Element, installDocument } from '../test-support/fake-dom.mjs';
import { mcpExamples, overviewTab } from './context-overview.mjs';
import { problem } from './views.mjs';

installDocument();

const attack = '<img src=x onerror=alert(1)>';
const [draft, review, approved] = ['a', 'b', 'c'].map(letter => letter.repeat(64));
const at = day => '2026-12-' + day + 'T01:00:00.000Z';
const person = subject => ({ subject });
const endpoint = 'https://context.sage.test/mcp';
const state = (overrides = {}) => ({ version: 2, draft: null, review: null, approved: null, scans: [], history: [],
  sources: [{ database: 'sales_mart', access: 'needs_grant' }], ...overrides });
const effective = { revision: approved, approvedBy: person('rita'), approvedAt: at(20), verification: { status: 'passed', queries: 3 },
  access: { created: 0, updated: 0, deleted: 0, granted: 0, revoked: 0 } };

async function open({ semantic, documents = [], record, member = { id: 'ecommerce', description: '线上订单', grants: [{ role: 'editor', plants: ['NORTH'] }] },
  readable = Boolean(member), catalog, capabilities = { mcpEndpoint: endpoint } } = {}) {
  const reads = [];
  const actions = { signal: new AbortController().signal, error: problem, refresh() {}, read: async path => {
    reads.push(path);
    if (documents instanceof Error) throw documents;
    return { documents };
  } };
  const page = new Element('main');
  page.append(...(await overviewTab({ id: 'ecommerce', name: '电商', member, record },
    { catalog, capabilities, readable, semantic: Promise.resolve(semantic), actions })).flat(Infinity).filter(Boolean));
  return { page, reads };
}
const activity = page => page.all(node => node.attributes['data-activity'] !== undefined)[0].all('li').map(node => node.textContent);

test('an editor sees revisions, sources, the last scan, documents and recent activity without the admin catalog', async () => {
  const { page, reads } = await open({ semantic: state({ approved: effective,
    draft: { revision: draft, updatedBy: person('carol'), updatedAt: at(22) },
    scans: [{ id: 's', status: 'failed', errorCode: 'CATALOG_TIMEOUT', startedBy: person('carol'), startedAt: at(24), finishedAt: at(24) }],
    history: [{ event: 'review.approve', revision: approved, actor: person('rita'), at: at(20) }] }),
  documents: [{ id: 'sop', title: attack, revision: 2, updatedBy: person('carol'), updatedAt: at(23) }] });
  const text = page.textContent;
  assert.match(text, /说明线上订单/);
  assert.match(text, /生效修订ccccccccccccrita · 2026年12月20日/);
  assert.match(text, /待审核无草稿aaaaaaaaaaaacarol/);
  assert.match(text, /EXPLAIN 校验通过 · 3 条查询Lake Formation 同步已同步 · 无变化/);
  assert.match(text, /草稿有未提交审核的内容/);
  assert.match(page.all(node => node.attributes['data-source'] === 'sales_mart')[0].textContent, /需要授权/);
  assert.match(text, /最近一次扫描失败 CATALOG_TIMEOUT/);
  assert.match(text, /文档数量1 份/);
  assert.deepEqual(activity(page).map(item => item.split(' · ')[0]), ['扫描失败', '更新文档', '批准']);
  assert.ok(activity(page)[1].includes(attack));
  assert.equal(page.all('img').length, 0);
  // The sheet reads the draft revision and its coverage report.
  assert.deepEqual(reads, ['documents', 'semantic/revisions/' + draft, 'semantic/revisions/' + draft + '/coverage']);
});

test('every combination of draft, pending and effective revision has a clear state and next step', async () => {
  const pending = { revision: review, submittedBy: person('carol'), submittedAt: at(22) };
  const cases = [
    [{}, /生效修订尚未发布待审核无草稿无/, /尚无语义模型/, '/contexts/ecommerce/model'],
    [{ draft: { revision: draft } }, /生效修订尚未发布待审核无草稿aaaaaaaaaaaa/, /未提交审核/, '/contexts/ecommerce/releases'],
    [{ draft: { revision: review }, review: pending, approved: effective }, /待审核bbbbbbbbbbbbcarol.*草稿与待审核修订一致/, /有修订等待审核/, '/contexts/ecommerce/releases'],
    [{ draft: { revision: approved }, approved: effective }, /草稿与生效修订一致/, null, null]
  ];
  for (const [overrides, expected, hint, href] of cases) {
    const { page } = await open({ semantic: state(overrides) });
    const panel = page.all('section').find(node => node.textContent.startsWith('修订状态'));
    assert.match(panel.textContent, expected);
    if (hint) assert.match(panel.textContent, hint);
    assert.deepEqual(panel.all('a').filter(node => node.attributes.class !== 'help-link').map(node => node.attributes.href), href ? [href] : []);
  }
  const failing = await open({ semantic: { error: { code: 'TOOL_UNAVAILABLE' } }, documents: Object.assign(new Error('x'), { code: 'NOT_IMPLEMENTED' }) });
  assert.match(failing.page.textContent, /暂时无法读取业务数据/);
  assert.doesNotMatch(failing.page.textContent, /修订状态|文档数量/);
  assert.ok(failing.page.all(node => node.attributes['data-example']).length);
});

test('an administrator sees the access state, grant changes and sync result of the catalog', async () => {
  const record = { id: 'ecommerce', description: '线上', aliases: ['GMV'], sources: [{ database: 'sales_mart', access: 'ready', checkedAt: at(21) }],
    accessSync: { syncedAt: at(25), created: 0, updated: 0, deleted: 0, granted: 0, revoked: 0, errors: [{ error: 'AccessDeniedException' }] } };
  const { page, reads } = await open({ member: null, record, catalog: { history: [
    { event: 'grants.updated', contextId: 'ecommerce', actor: person('admin'), at: at(25) },
    { event: 'source.attached', contextId: 'other', database: 'hidden', actor: person('admin'), at: at(26) }] } });
  assert.match(page.all(node => node.attributes['data-source'])[0].textContent, /可读取2026年12月21日/);
  assert.match(page.textContent, /授权同步未完成 · 1 项失败/);
  assert.deepEqual(activity(page).length, 1);
  assert.match(activity(page)[0], /更新授权 · admin/);
  assert.match(page.textContent, /当前身份在此 Context 中没有角色/);
  assert.deepEqual(reads, []);
});

test('MCP examples carry the contextId and the effective revision and can be copied', async () => {
  const examples = Object.fromEntries(mcpExamples('ecommerce', { question: '本月 GMV？', revision: approved, database: 'sales_mart' })
    .map(([name, , text]) => [name, JSON.parse(text).params]));
  assert.deepEqual(examples.list_contexts, { name: 'list_contexts', arguments: {} });
  assert.deepEqual(examples.search_context.arguments, { contextId: 'ecommerce', question: '本月 GMV？' });
  assert.deepEqual(examples.execute_sql.arguments, { contextId: 'ecommerce', sql: 'SELECT COUNT(*) AS row_count FROM "sales_mart"."<table>"', revision: approved });
  const { page } = await open({ readable: false, member: { id: 'ecommerce', grants: [{ role: 'planner', plants: ['NORTH'] }] } });
  assert.match(page.textContent, /MCP 端点https:\/\/context\.sage\.test\/mcp/);
  let copied;
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { clipboard: { writeText: async value => { copied = value; } } } });
  await click(action(page, 'copy-example')[1]);
  assert.equal(JSON.parse(copied).params.name, 'search_context');
  const disabled = await open({ readable: false, capabilities: { mcpEndpoint: null } });
  assert.match(disabled.page.textContent, /此部署尚未启用 MCP/);
});

test('the overview shows the gate of the effective revision and the latest scheduled check', async () => {
  const quality = { status: 'passed', blocking: [], warnings: [{ kind: 'rule', id: 'priceRange' }] };
  const scheduledCheck = { id: 'run', revision: approved, trigger: 'schedule', at: at(28),
    counts: { rules: 3, passed: 2, violated: 1, error: 0, blocking: 1 } };
  const { page } = await open({ semantic: state({ approved: { ...effective, quality }, scheduledCheck }) });
  assert.match(page.textContent, /生效修订的门禁门禁通过 · 警告 1 项/);
  assert.match(page.textContent, /定时检查阻断 1 条 · 违规 1，出错 0 · 2026年12月28日.*查看/);
  const older = await open({ semantic: state({ approved: effective, scheduledCheck: { ...scheduledCheck, revision: draft,
    counts: { ...scheduledCheck.counts, violated: 0, blocking: 0 } } }) });
  assert.match(older.page.textContent, /定时检查无阻断 · 违规 0，出错 0（检查的是之前的生效修订）/);
  assert.doesNotMatch(older.page.textContent, /门禁通过|门禁未通过/);
});
