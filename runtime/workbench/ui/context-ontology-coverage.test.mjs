import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { coverageReport } from '../semantic/coverage.mjs';
import { action, click, Element, installDocument, named, until } from '../test-support/fake-dom.mjs';
import { launch } from '../test-support/ui-harness.mjs';
import { gapIntent } from './context-ontology-coverage.mjs';
import { ontologyTab } from './context-ontology.mjs';
import { serveUi } from './static.mjs';

installDocument();

const demo = () => JSON.parse(readFileSync(new URL('../../../fixtures/demo/replenishment/semantic-model.json', import.meta.url)));
const revisions = { draft: 'a'.repeat(64), approved: 'c'.repeat(64) };
const suggestionId = '6f1c2d3e-4b5a-4c6d-8e7f-0123456789ab';
const attack = '<img src=x onerror=alert(1)>';
const at = (page, name, value) => page.all(node => node.attributes[name] === value)[0];
const panelOf = page => page.all(node => node.tag === 'section' && node.textContent.startsWith('能力问题覆盖'))[0];
const ask = (id, question) => ({ id, question, required: false, status: 'active' });

function report() {
  const model = demo();
  model.evaluations = [ask('shortage', '华东工厂下周缺多少件？'), ask('satisfaction', '各供应商的客户满意度' + attack + '是多少？'),
    ask('byProduct', '各成品的缺口件数是多少？'), ask('weather', '今天天气怎么样？')];
  return coverageReport(model);
}

async function open(t, { role = 'editor', coverage = report(), respond = () => null } = {}) {
  const data = { configured: true, databases: ['sage_demo'], version: 3, draft: { revision: revisions.draft, version: 3 }, review: null,
    approved: { revision: revisions.approved }, scans: [], history: [] };
  const session = await launch(t, { subject: role === 'editor' ? 'editor-east' : 'reviewer-east', base: '/v1/contexts/replenishment/',
    respond: call => respond(call) ?? (call.path === 'semantic' ? [200, data]
      : call.path.endsWith('/coverage') ? [200, { revision: call.path.split('/')[2], ...coverage }]
        : call.path.startsWith('semantic/revisions/') ? [200, { model: demo() }]
          : call.path === 'semantic/ontology/suggestions' && call.method === 'GET' ? [200, { revision: revisions.draft, version: 3, suggestions: [] }]
            : null) });
  const page = new Element('main');
  page.append(...await ontologyTab({ id: 'replenishment', name: '补货', grants: [{ role, plants: ['EAST'] }] }, session.actions));
  return { ...session, page };
}

test('the 本体 tab shows the coverage rate, bindings and gaps of the shown revision, with links to the 质量 tab', async t => {
  const { page, calls } = await open(t);
  const panel = panelOf(page);
  assert.ok(panel);
  assert.ok(calls.some(call => call.path === 'semantic/revisions/' + revisions.draft + '/coverage'));
  assert.match(at(panel, 'data-rate', '').textContent, /^25%（1 \/ 4 题完全覆盖）$/);
  assert.match(panel.textContent, /部分覆盖2未覆盖1/);
  const covered = at(panel, 'data-coverage', 'shortage');
  assert.equal(covered.attributes['data-status'], 'covered');
  assert.match(covered.textContent, /已覆盖/);
  assert.match(covered.textContent, /指标缺口件数/);
  assert.match(covered.textContent, /文档章节3\.1 判定短缺/);
  assert.equal(covered.all(node => node.attributes['data-gap']).length, 0);
  const [quality] = covered.all('a');
  assert.equal(quality.attributes.href, '/contexts/replenishment/quality#evaluation-shortage');
  assert.equal(quality.attributes['data-route'], '');

  const satisfaction = at(panel, 'data-coverage', 'satisfaction');
  assert.ok(satisfaction.textContent.includes(attack));
  assert.equal(page.all('img').length, 0);
  assert.match(at(satisfaction, 'data-gap', 'concept').textContent, /^缺概念 问题中的 “客户满意度”、“img”.* 没有对应的概念、属性或同义词。 交给 AI 建议$/);
  assert.match(at(at(panel, 'data-coverage', 'byProduct'), 'data-gap', 'dimension').textContent, /缺维度 指标 “缺口件数” 不能按 “成品” 分组或筛选。/);
  const weather = at(panel, 'data-coverage', 'weather');
  assert.equal(weather.attributes['data-status'], 'uncovered');
  assert.match(weather.textContent, /未覆盖/);
  assert.equal(action(panel, 'suggest-gap').length, 3);
  let status;
  assert.equal(serveUi({ method: 'GET' }, { writeHead: value => { status = value; }, end() {} }, '/sage-ui/context-ontology-coverage.mjs'), true);
  assert.equal(status, 200);
});

test('a gap goes to AI 建议 as an intent that describes it', async t => {
  const suggestion = { id: suggestionId, status: 'pending', stale: false, intent: 'x', revision: revisions.draft, version: 3, items: [],
    createdBy: { issuer: 'idp', subject: 'editor-east' }, createdAt: '2026-12-29T08:00:00.000Z', warnings: [] };
  const { page, writes } = await open(t, { respond: call => call.method === 'POST' && call.path === 'semantic/ontology/suggestions'
    ? [200, { suggestion: { ...suggestion, intent: call.body.intent } }] : null });
  const gap = at(at(panelOf(page), 'data-coverage', 'byProduct'), 'data-gap', 'dimension');
  await click(action(gap, 'suggest-gap')[0]);
  const [call] = writes();
  assert.equal(call.path, 'semantic/ontology/suggestions');
  assert.equal(call.body.expectedVersion, 3);
  assert.equal(call.body.intent, '能力问题“各成品的缺口件数是多少？”：需要按 “成品” 查看指标 “缺口件数”，但该指标不允许这个维度。'
    + '请补充让这个维度能关联到指标来源表的关系或属性映射。');
  await until(() => at(page, 'data-suggestion', suggestionId));
  assert.equal(named(page, 'intent')[0].value, '');

  const long = gapIntent('问'.repeat(2000), { kind: 'concept', terms: ['客户满意度'] });
  assert.ok(long.length <= 1000);
  assert.match(gapIntent('q', { kind: 'relationship', concepts: [{ id: 'BomEntry', label: '物料清单条目' }, { id: 'InventoryPosition', label: '组件库存头寸' }] }),
    /需要关联 “物料清单条目”、“组件库存头寸”，但它们之间没有关系/);
  assert.match(gapIntent('q', { kind: 'metric', signal: '数量' }), /需要汇总结果（“数量”）/);
  assert.match(gapIntent('q', { kind: 'concept', terms: [] }), /本体中没有任何元素与它相关/);
});

test('readers see the coverage of the effective revision without the suggestion action', async t => {
  const { page, calls } = await open(t, { role: 'reviewer' });
  const panel = panelOf(page);
  assert.ok(calls.some(call => call.path === 'semantic/revisions/' + revisions.approved + '/coverage'));
  assert.match(panel.textContent, /已生效修订/);
  assert.equal(action(page, 'suggest-gap').length, 0);
  assert.match(panel.textContent, /编辑者可以把缺口交给 AI 建议/);
  assert.equal(calls.filter(call => call.path.startsWith('semantic/ontology/suggestions')).length, 0);
});

test('no competency questions point to the 质量 tab, and a failed read leaves the tab in place', async t => {
  const empty = await open(t, { coverage: { counts: { questions: 0, covered: 0, partial: 0, uncovered: 0 }, rate: null, questions: [] } });
  const panel = panelOf(empty.page);
  assert.match(panel.textContent, /暂无能力问题/);
  assert.equal(panel.all('a').filter(node => node.attributes.class !== 'help-link')[0].attributes.href, '/contexts/replenishment/quality');

  const failed = await open(t, { role: 'reviewer', respond: call => call.path.endsWith('/coverage') ? [500, { error: { code: 'INTERNAL' } }] : null });
  assert.ok(panelOf(failed.page));
  assert.ok(failed.page.textContent.includes('概念与关系'));
  assert.ok(failed.page.textContent.includes('导出'));
});
