import assert from 'node:assert/strict';
import { test } from 'node:test';
import { action, click, Element, installDocument, until } from '../test-support/fake-dom.mjs';

// The conversation layout of the Playground and the 试问 tab. app.mjs starts itself on import, so importing a fresh copy
// against the same storage is a browser reload.
class Storage {
  constructor(limit = Infinity) { this.items = new Map(); this.limit = limit; }
  get length() { return this.items.size; }
  key(index) { return [...this.items.keys()][index] ?? null; }
  getItem(key) { return this.items.get(key) ?? null; }
  removeItem(key) { this.items.delete(key); }
  setItem(key, value) {
    if (value.length > this.limit) throw new Error('QuotaExceededError');
    this.items.set(key, value);
  }
}

let roots;
let replies = [];
let subject;
let contexts;
const asked = [];
installDocument({ querySelector: selector => roots[selector] });
const browser = {
  sessionStorage: null,
  window: { addEventListener() {}, scrollTo() {} },
  location: { origin: 'http://localhost' },
  history: { replaceState() {}, pushState() {} },
  fetch: async (path, options) => {
    if (path === '/v1/me') {
      return Response.json({ issuer: 'idp', subject, roles: ['planner'], contexts, modules: ['playground', 'semantic'], capabilities: {} });
    }
    if (path !== '/v1/ask') return Response.json({ error: { code: 'NOT_FOUND' } }, { status: 404 });
    asked.push(JSON.parse(options.body));
    const [status, body] = await replies.shift();
    return Response.json(body, { status, headers: { 'x-request-id': 'req-' + asked.length } });
  }
};
for (const [name, value] of Object.entries(browser)) Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });

const context = (id, name, role = 'planner') => ({ id, name, plants: ['NORTH'], roles: [role], grants: [{ role, plants: ['NORTH'] }],
  exampleQuestions: [name + '示例问题'] });
const revision = 'abcdef012345' + '6'.repeat(52);
const answer = (text, extra = {}) => [200, { mode: 'semantic', view: 'published', status: 'answered', answer: text, contextId: 'ecommerce', plant: 'NORTH',
  revision, approvedAt: '2026-12-28T01:00:00.000Z', sql: 'SELECT ' + text, queryExecutionId: 'exec-' + text, model: null, truncated: false,
  columns: [{ name: 'gmv', type: 'double' }], rows: [{ gmv: 'row-' + text }], conversationId: 'c-1', requestId: 'r-' + text,
  evidence: { tables: ['mart.orders'], metrics: [], sections: [{ title: '口径', sectionId: '2', sectionTitle: '范围', summary: '条款-' + text }] },
  context: { protocol: 'mcp', revision, sqlProvider: 'deepseek', attempts: 1 }, ...extra }];

let copies = 0;
async function open(path = '/playground?context=ecommerce') {
  roots = Object.fromEntries(['main', '#navigation', '#account', '#session', '#location', '.brand'].map(key => [key, new Element(key)]));
  const url = new URL(path, 'http://localhost');
  Object.assign(location, { pathname: url.pathname, search: url.search, href: url.href });
  await import('./app.mjs?playground-' + ++copies);
  await until(() => roots.main.attributes['aria-busy'] === 'false');
  return roots.main;
}
function fresh({ role, limit } = {}) {
  globalThis.sessionStorage = new Storage(limit);
  subject = 'planner';
  contexts = [context('ecommerce', '电商', role), context('replenishment', '补货')];
  replies = [];
  asked.length = 0;
}
async function ask(main, question, reply) {
  replies.push(reply);
  main.all('textarea')[0].value = question;
  main.all('form')[0].fire('submit');
  await until(() => !main.all('textarea')[0].readOnly);
}
const byClass = (page, name) => page.all(node => node.attributes.class?.split(' ').includes(name));
const cards = main => main.all('article');
const questions = main => byClass(main, 'asked').map(node => node.childNodes.at(-1).textContent);
const detail = main => main.all('aside')[0];
const selected = main => cards(main).findIndex(card => card.attributes['aria-current'] === 'true');

test('both pages put the conversation above the composer and the detail panel beside them', async () => {
  for (const path of ['/playground?context=ecommerce', '/contexts/ecommerce/ask']) {
    fresh({ role: 'editor' });
    const main = await open(path);
    const [log, panel, form] = byClass(main, 'chat')[0].childNodes;
    assert.deepEqual([log.attributes.role, panel.tag, form.tag], ['log', 'aside', 'form'], path);
    assert.ok(form.all('button').some(node => node.textContent === '发送问题'));
    assert.equal(form.all('select').length, path.startsWith('/contexts') ? 1 : 0);
    assert.equal(form.all('nav').length, path.startsWith('/contexts') ? 0 : 1);
    assert.match(panel.textContent, /选择一条回答/);
    assert.equal(action(main, 'new-conversation').length, 0);
    const example = log.all('button').find(node => node.textContent === '电商示例问题');
    click(example);
    assert.equal(form.all('textarea')[0].value, '电商示例问题');
    await ask(main, '一', answer('甲'));
    assert.equal(byClass(main, 'examples')[0].hidden, true);
    assert.deepEqual([form.all('textarea')[0].value, action(main, 'new-conversation').length], ['', 1]);
  }
});

test('turns stay in order, follow-ups keep the conversation, and the panel follows the selection', async () => {
  fresh();
  const main = await open();
  await ask(main, '华北区 GMV？', answer('甲'));
  await ask(main, '那华西区呢？', answer('乙'));
  await ask(main, '按会员等级拆开', answer('丙', { sql: 'SELECT compiled', truncated: true, context: { sqlProvider: 'metric', attempts: 1 },
    evidence: { tables: [], sections: [], metrics: [], metricQuery: { metrics: ['gmv'] } } }));
  assert.deepEqual(asked.map(body => body.conversationId), [undefined, 'c-1', 'c-1']);
  assert.deepEqual(questions(main), ['华北区 GMV？', '那华西区呢？', '按会员等级拆开']);
  assert.equal(selected(main), 2);
  for (const text of ['编译 SQL', '指标 ID gmv', 'SELECT compiled', 'row-丙', '仅显示前 1 行', '第 3 轮']) assert.ok(detail(main).textContent.includes(text), text);
  assert.match(cards(main)[2].textContent, /确定性指标/);
  assert.equal(action(detail(main), 'copy-sql').length, 1);
  assert.equal(detail(main).all('pre')[0].attributes.tabindex, '0');

  click(cards(main)[0]);
  assert.equal(selected(main), 0);
  for (const text of ['row-甲', 'SELECT 甲', 'exec-甲', '条款-甲', 'mart.orders', 'r-甲']) assert.ok(detail(main).textContent.includes(text), text);
  assert.doesNotMatch(detail(main).textContent, /row-丙/);
  await ask(main, '再问', answer('丁'));
  assert.equal(selected(main), 3);
  assert.match(detail(main).textContent, /row-丁/);
});

test('a new answer scrolls into view', async () => {
  fresh();
  const main = await open();
  const log = byClass(main, 'conversation')[0];
  const list = main.all('ol')[0];
  const append = list.append;
  list.append = node => { node.offsetTop = 500; append.call(list, node); };
  await ask(main, '一', answer('甲'));
  assert.equal(log.scrollTop, 492);
});

test('answers are reached with Tab and selected with Enter or Space, and the panel announces it', async () => {
  fresh();
  const main = await open();
  await ask(main, '一', answer('甲'));
  await ask(main, '二', answer('乙'));
  assert.ok(cards(main).every(card => card.attributes.tabindex === '0'));
  const status = detail(main).all(node => node.attributes.role === 'status').at(-1);
  let prevented = 0;
  const press = (card, key) => card.fire('keydown', { key, preventDefault() { prevented++; } });
  press(cards(main)[0], 'Tab');
  assert.deepEqual([selected(main), prevented], [1, 0]);
  press(cards(main)[0], 'Enter');
  assert.deepEqual([selected(main), prevented], [0, 1]);
  assert.equal(status.textContent, '回答详情已更新为第 1 轮。');
  press(cards(main)[1], ' ');
  assert.equal(selected(main), 1);
  // On narrow windows the panel opens with a selection and can be closed again.
  const toggle = byClass(main, 'detail-toggle')[0];
  assert.equal(toggle.attributes['aria-expanded'], 'true');
  click(toggle);
  assert.deepEqual([toggle.attributes['aria-expanded'], detail(main).attributes['data-open'], toggle.textContent], ['false', 'false', '展开详情']);
});

test('refusals, failures and empty results show the reason and the code', async () => {
  fresh();
  const main = await open();
  await ask(main, '华西区 GMV？', [403, { error: { code: 'FORBIDDEN' } }]);
  assert.match(cards(main)[0].textContent, /当前身份无权访问.*错误码 FORBIDDEN · 请求 ID req-1/);
  assert.match(detail(main).textContent, /没有得到回答.*FORBIDDEN.*req-1/);
  assert.equal(action(main, 'retry').length, 0);
  assert.equal(main.all('textarea')[0].value, '华西区 GMV？');

  await ask(main, '超时', answer('未能完成', { status: 'failed', sql: 'SELECT slow', queryExecutionId: null, columns: [], rows: [],
    context: { sqlProvider: 'deepseek', attempts: 3, errorCode: 'SQL_TIMEOUT' } }));
  assert.match(cards(main)[1].textContent, /未能完成查询.*错误码 SQL_TIMEOUT · 请求 ID r-未能完成/);
  assert.match(detail(main).textContent, /查询未完成，没有结果.*SELECT slow.*SQL_TIMEOUT/);
  assert.equal(detail(main).all('table').length, 0);

  await ask(main, '空', answer('查询没有返回记录', { status: 'no_records', rows: [] }));
  assert.match(cards(main)[2].textContent, /无记录/);
  assert.match(detail(main).textContent, /查询没有返回记录.*SELECT.*exec-/);

  // A retry replaces the failed turn.
  await ask(main, '再试', [503, { error: { code: 'TOOL_UNAVAILABLE' } }]);
  replies.push(answer('好了'));
  click(action(main, 'retry')[0]);
  await until(() => cards(main).at(-1)?.textContent.includes('好了'));
  assert.deepEqual(questions(main), ['华西区 GMV？', '超时', '空', '再试']);
  assert.equal(asked.at(-1).conversationId, 'c-1');
});

test('questions, answers and details are shown as text', async () => {
  fresh();
  const main = await open();
  const markup = '<img src=x onerror=alert(1)>';
  await ask(main, markup, answer(markup, { restrictedTables: [markup] }));
  await ask(main, markup, [500, { error: { code: markup } }]);
  assert.equal(main.all('img').length, 0);
  assert.deepEqual(questions(main), [markup, markup]);
  click(cards(main)[0]);
  assert.ok(detail(main).textContent.includes('SELECT ' + markup));
});

test('a reload restores the conversation, which can go on, and 新会话 clears it', async () => {
  fresh();
  let main = await open();
  await ask(main, '一', answer('甲'));
  await ask(main, '二', [403, { error: { code: 'FORBIDDEN' } }]);
  await ask(main, '三', answer('丙'));
  main = await open();
  assert.deepEqual(questions(main), ['一', '二', '三']);
  assert.equal(selected(main), 2);
  assert.match(cards(main)[1].textContent, /FORBIDDEN/);
  click(cards(main)[0]);
  assert.match(detail(main).textContent, /row-甲.*SELECT 甲/);
  await ask(main, '四', answer('丁'));
  assert.equal(asked.at(-1).conversationId, 'c-1');

  click(action(main, 'new-conversation')[0]);
  assert.equal(cards(main).length, 0);
  assert.match(detail(main).textContent, /选择一条回答/);
  assert.equal(byClass(main, 'examples')[0].hidden, false);
  main = await open();
  assert.equal(cards(main).length, 0);
  await ask(main, '五', answer('戊', { conversationId: 'c-2' }));
  assert.equal(asked.at(-1).conversationId, undefined);
});

test('every Context and the draft keep their own conversation', async () => {
  fresh({ role: 'editor' });
  let main = await open('/contexts/ecommerce/ask');
  await ask(main, '正式', answer('甲'));
  let target = main.all('select')[0];
  target.value = 'draft';
  target.fire('change');
  assert.equal(cards(main).length, 0);
  await ask(main, '草稿', answer('乙', { conversationId: 'c-draft', view: 'draft' }));
  assert.deepEqual(asked.at(-1), { question: '草稿', contextId: 'ecommerce', target: 'draft' });
  main = await open('/contexts/ecommerce/ask');
  target = main.all('select')[0];
  assert.deepEqual([target.value, questions(main)], ['draft', ['草稿']]);
  target.value = 'approved';
  target.fire('change');
  assert.deepEqual(questions(main), ['正式']);

  main = await open('/playground?context=replenishment');
  assert.deepEqual(questions(main), []);
  main = await open('/playground');
  assert.deepEqual(questions(main), []);
  main = await open('/playground?context=ecommerce');
  assert.deepEqual(questions(main), ['正式']);
});

test('another user, a lost session and a lost Context do not show the stored conversation', async () => {
  fresh();
  let main = await open('/playground');
  await ask(main, '一', answer('甲'));
  await ask(main, '二', answer('乙', { contextId: 'replenishment' }));
  contexts = [contexts[0]];
  main = await open('/playground');
  assert.deepEqual(questions(main), ['一']);
  subject = 'someone-else';
  main = await open('/playground');
  assert.deepEqual([questions(main), sessionStorage.length], [[], 0]);
  await ask(main, '三', answer('丙'));
  assert.equal(sessionStorage.length, 1);
  await ask(main, '四', [401, { error: { code: 'UNAUTHENTICATED' } }]);
  assert.deepEqual([questions(main), sessionStorage.length], [['四'], 0]);
});

test('an answer that did not arrive, an expired conversation and full storage are explained', async () => {
  fresh();
  let main = await open();
  let release;
  replies.push(new Promise(resolve => { release = resolve; }));
  main.all('textarea')[0].value = '一';
  main.all('form')[0].fire('submit');
  await until(() => asked.length === 1);
  assert.match(main.textContent, /正在读取业务数据/);
  main = await open();
  release(answer('迟到'));
  assert.match(cards(main)[0].textContent, /未收到回答/);
  assert.equal(action(main, 'retry').length, 1);

  await ask(main, '二', [409, { error: { code: 'CONVERSATION_EXPIRED' } }]);
  assert.match(cards(main)[1].textContent, /对话已过期/);
  click(action(main, 'ask-again')[0]);
  assert.deepEqual([cards(main).length, main.all('textarea')[0].value], [0, '二']);

  fresh({ limit: 2600 });
  main = await open();
  for (const name of ['甲', '乙', '丙', '丁']) await ask(main, name, answer(name));
  assert.equal(cards(main).length, 4);
  main = await open();
  assert.ok(cards(main).length > 0 && cards(main).length < 4);
  assert.equal(questions(main).at(-1), '丁');
  assert.match(main.textContent, new RegExp('较早的 ' + (4 - cards(main).length) + ' 轮问答未保留'));

  globalThis.sessionStorage = null;
  main = await open();
  await ask(main, '无存储', answer('甲'));
  assert.equal(cards(main).length, 1);
});
