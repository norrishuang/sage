import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

// app.mjs starts itself, so the test supplies the parts of the browser it uses. Markup is only ever text here.
class Text {
  constructor(value) { this.textContent = String(value); }
}
class Element {
  constructor(tag) {
    Object.assign(this, { tag, attributes: {}, childNodes: [], listeners: {}, hidden: false, disabled: false, value: '' });
  }
  get childElementCount() { return this.childNodes.filter(node => node instanceof Element).length; }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  removeAttribute(name) { delete this.attributes[name]; }
  addEventListener(name, listener) { this.listeners[name] = listener; }
  append(...nodes) {
    for (const node of nodes) {
      node.parent?.childNodes.splice(node.parent.childNodes.indexOf(node), 1);
      const child = node instanceof Element || node instanceof Text ? node : new Text(node);
      child.parent = this;
      this.childNodes.push(child);
    }
  }
  replaceChildren(...nodes) {
    for (const node of this.childNodes) node.parent = undefined;
    this.childNodes = [];
    this.append(...nodes);
  }
  remove() { this.parent?.childNodes.splice(this.parent.childNodes.indexOf(this), 1); }
  get textContent() { return this.childNodes.map(node => node.textContent).join(''); }
  set textContent(value) { this.replaceChildren(value); }
  all(tag) { return this.childNodes.filter(node => node instanceof Element).flatMap(node => [...(node.tag === tag ? [node] : []), ...node.all(tag)]); }
  querySelector() { return null; }
  focus() {}
}

const roots = Object.fromEntries(['main', '#navigation', '#account', '#session', '#location', '.brand'].map(key => [key, new Element(key)]));
const replies = [];
const requests = [];
const domains = [{ id: 'replenishment', name: '补货', plants: ['EAST'], roles: ['planner'], grants: [{ role: 'planner', plants: ['EAST'] }], exampleQuestions: [] }];
const browser = {
  document: { createElement: tag => new Element(tag), createElementNS: (namespaceURI, tag) => Object.assign(new Element(tag), { namespaceURI }),
    createTextNode: value => new Text(value), querySelector: selector => roots[selector], addEventListener() {} },
  window: { addEventListener() {}, scrollTo() {} },
  location: { pathname: '/playground', search: '', hash: '', href: 'http://localhost/playground' },
  history: { replaceState() {}, pushState() {} },
  fetch: async (path, options) => {
    requests.push([path, options.body && JSON.parse(options.body)]);
    return Response.json(path === '/v1/me' ? { subject: 'planner-east', roles: ['planner'], contexts: domains, modules: ['playground', 'semantic'] } : replies.shift());
  }
};
for (const [name, value] of Object.entries(browser)) Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });

const main = roots.main;
async function until(check) {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (check()) return;
    await delay(5);
  }
  assert.fail('The page did not reach the expected state');
}
async function ask(question, reply) {
  await until(() => main.all('form').length);
  replies.push({ conversationId: 'c', requestId: 'r-' + question, contextId: 'replenishment', plant: 'EAST', view: 'published', ...reply });
  main.all('textarea')[0].value = question;
  main.all('form')[0].listeners.submit({ preventDefault() {} });
  await until(() => main.textContent.includes('请求 ID r-' + question));
  return main.all('article')[0];
}

const revision = 'abcdef012345' + '6'.repeat(52);
const semantic = {
  mode: 'semantic', status: 'answered', answer: '第一行\n第二行', revision, approvedAt: '2026-12-28T01:00:00.000Z', model: 'deepseek-test',
  sql: 'SELECT "<b>" FROM t', queryExecutionId: '30000000-0000-4000-8000-000000000001', truncated: true,
  columns: [{ name: '<i>name</i>', type: 'varchar' }, { name: 'units', type: 'bigint' }],
  rows: [{ '<i>name</i>': '<img src=x onerror=alert(1)>', units: 0 }, { '<i>name</i>': null, units: 3 }],
  evidence: { tables: ['demo.stock'], metrics: [{ id: 'units', label: '库存', unit: '件' }],
    sections: [{ documentId: 'sop', title: '加急补货 SOP', sectionId: '3.1', sectionTitle: '判定短缺', summary: '条款说明' }] },
  context: { protocol: 'mcp', revision, sqlProvider: 'deepseek', attempts: 2 }
};

test('the Playground renders semantic results as text and keeps the legacy answer for releases', async () => {
  await import('./app.mjs');
  const article = await ask('one', semantic);
  const text = article.textContent;
  for (const expected of ['第一行\n第二行', 'DeepSeek · deepseek-test', '仅显示前 2 行', semantic.sql, semantic.queryExecutionId,
    'abcdef012345', '加急补货 SOP · 3.1 · 判定短缺', '条款说明', 'demo.stock', '库存（件）']) assert.ok(text.includes(expected), expected);
  assert.doesNotMatch(text, new RegExp(revision));
  assert.deepEqual(article.all('td').map(cell => cell.textContent), ['<img src=x onerror=alert(1)>', '0', '—', '3']);
  assert.deepEqual([article.all('img'), article.all('i'), article.all('b')], [[], [], []]);
  assert.equal(article.all('details')[0].all('pre')[0].textContent, semantic.sql);

  const failed = await ask('two', { ...semantic, status: 'failed', answer: '未能生成查询', sql: null, queryExecutionId: null, columns: [], rows: [],
    truncated: false, model: null, evidence: { tables: [], sections: [], metrics: [], verifiedQuery: { id: 'v', question: '示例' } },
    context: { ...semantic.context, sqlProvider: 'verified-query' } });
  assert.match(failed.textContent, /未能完成查询/);
  assert.match(failed.textContent, /已审核查询 · Athena/);
  assert.equal(failed.all('table').length + failed.all('pre').length, 0);

  const metric = await ask('metric', { ...semantic, sql: 'SELECT compiled', evidence: { ...semantic.evidence,
    metricQuery: { metrics: ['shortageUnits', 'shortComponentCount'], groupBy: [{ dimension: 'plant_id' }] } },
    context: { ...semantic.context, sqlProvider: 'metric', attempts: 1 } });
  for (const expected of ['确定性指标 · Athena', '查看编译 SQL', 'SELECT compiled', 'shortageUnits、shortComponentCount']) {
    assert.ok(metric.textContent.includes(expected), expected);
  }
  assert.doesNotMatch(metric.textContent, /模型生成 SQL/);
  assert.match(article.textContent, /模型生成 SQL · DeepSeek/);

  const legacy = await ask('three', { status: 'answered', answer: '缺口 40 件', releaseId: 'release-1', numbers: { shortage: 40 }, evidence: [] });
  assert.match(legacy.textContent, /已生效口径/);
  assert.match(legacy.textContent, /release-1/);
  assert.equal(requests.filter(([path]) => path === '/v1/ask').length, 4);
  // A planner may read metrics, but this deployment has no metrics backend.
  assert.equal(roots['#navigation'].textContent, 'ContextPlayground系统设置');
});
