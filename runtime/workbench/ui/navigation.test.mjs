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
  location: { pathname: '/', search: '', hash: '', href: 'http://localhost/' },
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
const me = capabilities => ({ issuer: 'idp', subject: 'admin', roles: ['admin'], domains, modules: allModules, capabilities });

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

test('lightweight deployments hide the replenishment pipeline and its pages', async () => {
  const capabilities = { mode: 'lightweight', legacyModules: false, catalogAdmin: true };
  const { main, nav } = await start('lightweight', '/sources', path => path === '/v1/me' ? [200, me(capabilities)] : null);
  assert.deepEqual(links(nav), ['Playground', '语义模型', '管理']);
  assert.doesNotMatch(nav.textContent, /高级治理/);
  assert.match(main.textContent, /找不到请求的内容/);
  assert.ok(requests.every(([, path]) => path === '/v1/me'));

  const home = await start('lightweight-home', '/', path => path === '/v1/me' ? [200, me(capabilities)] : null);
  assert.equal(location.pathname, '/playground');
  assert.match(home.main.textContent, /你想了解什么/);
});

test('advanced deployments group the replenishment pipeline, and the admin page needs catalog.admin', async () => {
  const capabilities = { mode: 'advanced', legacyModules: true, catalogAdmin: false };
  const { main, nav } = await start('advanced', '/admin', path => path === '/v1/me' ? [200, me(capabilities)] : null);
  assert.deepEqual(links(nav), ['Playground', '语义模型', '数据源', '本体', '指标', '校验', '发布']);
  const group = nav.all(node => node.attributes.class === 'nav-group')[0];
  assert.match(group.textContent, /^高级治理（补货示例）以下模块属于补货示例的发布流水线。数据源本体指标校验发布$/);
  assert.match(main.textContent, /当前身份无权访问/);
  assert.ok(!requests.some(([, path]) => path.startsWith('/v1/admin/')));
});

test('the admin page loads the catalog through the app and reloads the session after a write', async () => {
  const capabilities = { mode: 'lightweight', legacyModules: false, catalogAdmin: true };
  const catalog = { version: 7, plants: [{ id: 'NORTH', name: '华北区', aliases: [] }], accessGroups: [], history: [],
    domains: [{ id: 'ecommerce', name: '电商', managed: true, plants: ['NORTH'], scope: { id: 'region', label: '区域' }, sources: [], grants: [] }] };
  const { main, nav } = await start('admin', '/admin', (path, options) => path === '/v1/me' ? [200, me(capabilities)]
    : path === '/v1/admin/catalog' ? [200, catalog]
      : path === '/v1/admin/domains/ecommerce/archive' && options.method === 'POST' ? [200, { version: 8 }] : null);
  assert.equal(nav.all('a').find(anchor => anchor.textContent === '管理').attributes['aria-current'], 'page');
  assert.equal(roots['#location'].textContent, '管理');
  assert.match(main.textContent, /电商ecommerce自管理/);
  assert.match(main.textContent, /华北区（NORTH）/);
  click(action(main, 'archive-domain')[0]);
  await click(action(main, 'confirm-archive')[0]);
  await until(() => main.textContent.includes('已归档业务域「电商」。'));
  const archive = requests.find(([method]) => method === 'POST');
  assert.equal(archive[1], '/v1/admin/domains/ecommerce/archive');
  assert.equal(archive[2].expectedVersion, 7);
  assert.equal(requests.filter(([, path]) => path === '/v1/me').length, 2);
});
