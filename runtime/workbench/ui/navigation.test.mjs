import assert from 'node:assert/strict';
import { test } from 'node:test';
import { action, click, Element, installDocument, until } from '../test-support/fake-dom.mjs';

// app.mjs starts itself on import. Each scenario imports a fresh copy against its own page and server replies.
let roots;
let replies;
const requests = [];
installDocument({ querySelector: selector => roots[selector] });
const browser = {
  window: { addEventListener() {}, scrollTo() {} },
  location: { origin: 'http://localhost', pathname: '/', search: '', hash: '', href: 'http://localhost/' },
  history: { replaceState: (_, __, url) => go(url), pushState: (_, __, url) => go(url) },
  fetch: async (path, options) => {
    requests.push([options.method ?? 'GET', path, options.body && JSON.parse(options.body)]);
    const [status, body] = replies(path, options) ?? [404, { error: { code: 'NOT_FOUND' } }];
    return Response.json(body, { status, headers: { 'x-request-id': 'req-' + requests.length } });
  }
};
for (const [name, value] of Object.entries(browser)) Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });

function go(url) {
  const target = new URL(url, 'http://localhost');
  Object.assign(location, { pathname: target.pathname, search: target.search, href: target.href });
}

const domains = [{ id: 'ecommerce', name: '电商', plants: ['NORTH'], roles: ['admin'], grants: [{ role: 'admin', plants: ['NORTH'] }],
  exampleQuestions: [] }, { id: 'replenishment', name: '补货', plants: ['EAST'], roles: ['admin'],
  grants: [{ role: 'admin', plants: ['EAST'] }], exampleQuestions: [] }];
const allModules = ['playground', 'semantic', 'sources', 'ontologies', 'metrics', 'validation', 'releases', 'preview'];
const me = (capabilities, contexts = domains) => ({ issuer: 'idp', subject: 'admin', roles: ['admin'], contexts, modules: allModules, capabilities });

async function start(name, path, respond) {
  roots = Object.fromEntries(['main', '#navigation', '#account', '#session', '#location', '.brand'].map(key => [key, new Element(key)]));
  replies = respond;
  go(path);
  requests.length = 0;
  await import('./app.mjs?' + name);
  await until(() => roots.main.attributes['aria-busy'] === 'false');
  return { main: roots.main, nav: roots['#navigation'] };
}

const links = nav => nav.all('a').map(anchor => anchor.textContent);

const onlyMe = (capabilities, contexts) => path => path === '/v1/me' ? [200, me(capabilities, contexts)] : null;
const lightweight = { mode: 'lightweight', legacyModules: false, catalogAdmin: true };
const advanced = { mode: 'advanced', legacyModules: true, catalogAdmin: false };
const planner = [{ ...domains[0], roles: ['planner'], grants: [{ role: 'planner', plants: ['NORTH'] }], exampleQuestions: ['本月销售额是多少？'] }];
const current = nav => nav.all('a').find(anchor => anchor.attributes['aria-current'])?.textContent;

test('lightweight deployments show three entries and have no replenishment pipeline pages', async () => {
  const { main, nav } = await start('lightweight', '/advanced/sources', onlyMe(lightweight));
  assert.deepEqual(links(nav), ['Context', 'Playground', '系统设置']);
  assert.doesNotMatch(nav.textContent, /高级治理/);
  assert.match(main.textContent, /找不到请求的内容/);
  assert.ok(requests.every(([, path]) => path === '/v1/me'));
});

test('advanced deployments group the replenishment pipeline under /advanced', async () => {
  const { main, nav } = await start('advanced', '/advanced/metrics?context=ecommerce', path => path === '/v1/me' ? [200, me(advanced)]
    : path === '/v1/contexts/ecommerce/metrics' ? [200, { catalog: { metrics: [] } }] : null);
  assert.deepEqual(links(nav), ['Context', 'Playground', '系统设置', '数据源', '本体', '指标', '校验', '发布']);
  const group = nav.all(node => node.attributes.class === 'nav-group')[0];
  assert.match(group.textContent, /^高级治理（补货示例）以下模块属于补货示例的发布流水线。数据源本体指标校验发布$/);
  assert.deepEqual(group.all('a').map(node => node.attributes.href),
    ['sources', 'ontologies', 'metrics', 'validation', 'releases'].map(module => '/advanced/' + module));
  assert.equal(current(nav), '指标');
  assert.match(main.textContent, /该 Context 暂无可查询的指标/);
});

test('old browser routes are not found in any mode', async () => {
  for (const [index, path] of ['/semantic?domain=ecommerce', '/admin', '/admin/grants', '/sources', '/releases/r-1'].entries()) {
    const { main } = await start('retired-' + index, path, onlyMe(index % 2 ? advanced : lightweight));
    assert.match(main.textContent, /找不到请求的内容/, path);
    assert.ok(requests.every(([, called]) => called === '/v1/me'), path);
  }
});

test('the home page is the Context list, and a user without a Context can still open the settings', async () => {
  const home = await start('home', '/', onlyMe({ ...lightweight, catalogAdmin: false }, planner));
  assert.equal(location.pathname, '/contexts');
  assert.equal(current(home.nav), 'Context');
  assert.match(home.main.textContent, /电商/);
  const none = await start('none', '/', onlyMe({ ...lightweight, catalogAdmin: false }, []));
  assert.match(none.main.textContent, /暂无业务访问权限/);
  assert.deepEqual(links(none.nav), ['系统设置']);
  const settings = await start('settings', '/settings', onlyMe({ ...lightweight, catalogAdmin: false }, []));
  assert.match(settings.main.textContent, /系统设置.*当前身份主体admin/);
  const denied = await start('denied', '/contexts/ecommerce/access', onlyMe(advanced));
  assert.match(denied.main.textContent, /当前身份无权访问/);
  assert.ok(!requests.some(([, path]) => path.startsWith('/v1/admin/')));
});

test('a Context link preselects it in the Playground by filling in its name', async () => {
  const contexts = [planner[0], { ...domains[1], exampleQuestions: ['华东缺口是多少？'] }];
  const { main } = await start('ask', '/playground?context=ecommerce', path => path === '/v1/me' ? [200, me(advanced, contexts)]
    : path === '/v1/ask' ? [200, { status: 'clarification_required', conversationId: 'c', clarification: '请选择范围',
      options: [{ optionId: 'o', contextId: 'ecommerce', contextName: '电商', plant: 'NORTH', plantName: '华北区' }] }] : null);
  const input = main.all('textarea')[0];
  const submit = () => main.all('form')[0].fire('submit');
  assert.equal(input.value, '电商：');
  assert.equal(main.all('nav')[0].all('a').find(anchor => anchor.attributes['aria-current']).textContent, '电商');
  assert.doesNotMatch(main.textContent, /华东缺口是多少/);
  submit();
  assert.ok(!requests.some(([, path]) => path === '/v1/ask'));
  click(main.all('button').find(node => node.textContent === '本月销售额是多少？'));
  assert.equal(input.value, '电商：本月销售额是多少？');
  submit();
  await until(() => main.textContent.includes('请补充问题范围'));
  assert.deepEqual(requests.at(-1), ['POST', '/v1/ask', { question: '电商：本月销售额是多少？' }]);
  assert.ok(main.all('button').some(node => node.textContent === '电商 · 华北区'));
  const other = await start('ask-other', '/playground?context=other', onlyMe(advanced));
  assert.match(other.main.textContent, /当前身份无权访问/);
});

test('archiving goes through the app, reloads the session and returns to the list', async () => {
  const catalog = { version: 7, plants: [{ id: 'NORTH', name: '华北区', aliases: [] }], accessGroups: [], history: [],
    contexts: [{ id: 'ecommerce', name: '电商', managed: true, plants: ['NORTH'], scope: { id: 'region', label: '区域' }, sources: [], grants: [] }] };
  const { main, nav } = await start('archive', '/contexts/ecommerce/settings', (path, options) => path === '/v1/me' ? [200, me(lightweight)]
    : path === '/v1/admin/catalog' ? [200, catalog]
      : path === '/v1/admin/contexts/ecommerce/archive' && options.method === 'POST' ? [200, { version: 8 }] : null);
  assert.equal(current(nav), 'Context');
  assert.equal(roots['#location'].textContent, 'Context');
  click(action(main, 'archive-context')[0]);
  await click(action(main, 'confirm-archive')[0]);
  await until(() => main.textContent.includes('已归档 Context「电商」。'));
  assert.equal(location.pathname, '/contexts');
  const archive = requests.find(([method]) => method === 'POST');
  assert.equal(archive[1], '/v1/admin/contexts/ecommerce/archive');
  assert.equal(archive[2].expectedVersion, 7);
  assert.equal(requests.filter(([, path]) => path === '/v1/me').length, 2);
});
