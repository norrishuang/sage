import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { action, click, Element, installDocument, named, until } from '../test-support/fake-dom.mjs';
import { launch, listen, rawWrite } from '../test-support/ui-harness.mjs';
import { proxy } from '../test-support/workbench-proxy.mjs';
import { contextListPage, contextPage } from './contexts.mjs';
import { globMatch } from './context-sources.mjs';
import { contextPath, homeModule, navigation, pagePath, parseRoute, tabAllowed } from './routes.mjs';
import { settingsPage } from './settings.mjs';
import { serveUi } from './static.mjs';

installDocument();

const attack = '<img src=x onerror=alert(1)><script>alert(2)</script>';
const at = '2026-12-28T01:00:00.000Z';

function catalog(overrides = {}) {
  return {
    version: 3,
    plants: [{ id: 'EAST', name: '华东工厂', aliases: [] }, { id: 'NORTH', name: '华北区', aliases: ['华北'] },
      { id: 'WEST', name: '华西区', aliases: [] }],
    accessGroups: [{ id: 'north-sales', idpGroups: ['sales-north'] }, { id: 'analysts', idpGroups: [] }],
    contexts: [
      { id: 'replenishment', name: '补货', aliases: ['补货'], plants: ['EAST'], managed: false },
      { id: 'ecommerce', name: '电商', aliases: ['订单', 'GMV'], description: '线上订单与 GMV', scope: { id: 'region', label: '区域' },
        plants: ['NORTH', 'WEST'], managed: true, createdBy: { subject: 'admin' }, createdAt: at,
        sources: [{ database: 'sales_mart', include: ['orders*'], exclude: [], scopeColumn: 'region_code', access: 'ready',
          addedBy: { subject: 'admin' }, addedAt: at }],
        grants: [{ principal: { type: 'group', id: 'north-sales' }, role: 'planner', plants: ['NORTH'] }] },
      { id: 'legacy-shop', name: '旧门店', managed: true, archived: true, plants: ['WEST'], sources: [], grants: [] }
    ],
    history: [{ event: 'domain.created', contextId: 'ecommerce', actor: { subject: 'admin' }, at },
      { event: 'source.attached', contextId: 'ecommerce', database: 'sales_mart', actor: { subject: 'admin' }, at: '2026-12-28T02:00:00.000Z' }],
    ...overrides
  };
}

const capabilities = { catalogAdmin: true, platformAdmin: true };
const member = (role = 'admin', id = 'ecommerce', name = '电商') => ({ id, name, modules: ['playground', 'semantic'],
  grants: [{ role, plants: ['NORTH'] }], exampleQuestions: [] });

// The admin and Context actions share one session here, so call.path is relative to /v1/.
async function open(t, { route = { module: 'contexts' }, subject = 'admin', contexts = [], admin = true, data = catalog(), respond = () => null,
  revision = null, settings = false, capabilities: extra = {} } = {}) {
  const session = await launch(t, { subject, base: '/v1/', respond: (call, calls) => {
    if (call.path.startsWith('admin/')) call.path = call.path.slice('admin/'.length);
    return respond(call, calls) ?? (call.path === 'catalog' && call.method === 'GET' ? [200, data] : null);
  } });
  const scoped = prefix => ({ ...session.actions, read: path => session.actions.read(prefix + path),
    write: (path, body, method) => session.actions.write(prefix + path, body, method) });
  const identity = { issuer: 'idp', subject, roles: ['admin'], accessGroups: ['north-sales'], contexts,
    capabilities: { ...capabilities, catalogAdmin: admin, platformAdmin: admin, ...extra } };
  const actionsFor = context => scoped('contexts/' + context.id + '/');
  const page = new Element('main');
  const content = settings ? settingsPage(identity, scoped('admin/'))
    : route.id ? contextPage(route, identity, scoped('admin/'), actionsFor, { revision, pollMs: 20 })
      : contextListPage(identity, scoped('admin/'), actionsFor);
  page.append(...[await content].flat(Infinity).filter(Boolean));
  return { ...session, page };
}
const openTab = (t, tab, options = {}) => open(t, { route: { module: 'contexts', id: options.id ?? 'ecommerce', tab }, ...options });

test('Context routes and tabs are served, and the old browser routes are not found', () => {
  assert.deepEqual(parseRoute('/contexts'), { module: 'contexts' });
  assert.deepEqual(parseRoute('/contexts/ecommerce'), { module: 'contexts', id: 'ecommerce', tab: 'overview' });
  assert.equal(contextPath('ecommerce'), '/contexts/ecommerce');
  for (const tab of ['sources', 'documents', 'model', 'ontology', 'releases', 'access', 'ask', 'settings']) {
    assert.deepEqual(parseRoute(contextPath('ecommerce', tab)), { module: 'contexts', id: 'ecommerce', tab });
  }
  assert.deepEqual(parseRoute('/settings'), { module: 'settings' });
  assert.equal(pagePath('playground', 'ecommerce'), '/playground?context=ecommerce');
  const serve = path => {
    let status;
    const handled = serveUi({ method: 'GET' }, { writeHead: value => { status = value; }, end() {} }, path);
    return handled && status;
  };
  for (const path of ['/contexts', '/contexts/ecommerce/access', '/settings', '/playground',
    ...['contexts', 'context-overview', 'context-releases', 'context-sources', 'context-access', 'settings', 'parts', 'documents', 'writer'].map(name => '/sage-ui/' + name + '.mjs')]) {
    assert.equal(serve(path), 200, path);
  }
  // Retired routes, including the removed /advanced pipeline pages, get the shell with 404.
  for (const path of ['/semantic', '/admin', '/admin/grants', '/sources', '/sources/stock', '/ontologies', '/metrics', '/validation', '/releases',
    '/advanced', '/advanced/sources', '/advanced/metrics/m', '/advanced/releases/r-1/preview', '/advanced/contexts']) {
    assert.equal(parseRoute(path), null, path);
    assert.equal(serve(path), 404, path);
  }
  for (const path of ['/contexts/ecommerce/other', '/contexts/Bad', '/contexts/a/b/c', '/v1/contexts', '/health']) {
    assert.equal(parseRoute(path), null, path);
    assert.equal(serve(path), false, path);
  }
});

test('navigation and tabs follow the role', () => {
  const reader = { catalogAdmin: false };
  const contexts = role => [{ id: 'ecommerce', grants: [{ role, plants: ['NORTH'] }] }];
  assert.deepEqual(navigation(contexts('planner'), reader), ['contexts', 'playground', 'settings']);
  assert.deepEqual(navigation(contexts('reviewer'), reader), ['contexts', 'settings']);
  assert.deepEqual(navigation(contexts('admin'), reader), ['contexts', 'playground', 'settings']);
  assert.deepEqual(navigation([], reader), ['settings']);
  assert.equal(homeModule([], reader), undefined);
  assert.equal(homeModule([], { catalogAdmin: true }), 'contexts');

  const visible = (role, caps) => ['overview', 'sources', 'documents', 'model', 'ontology', 'releases', 'access', 'ask', 'settings']
    .filter(tab => tabAllowed(tab, role && contexts(role)[0], caps));
  const model = ['documents', 'model', 'ontology', 'releases'];
  assert.deepEqual(visible('planner', reader), ['overview', 'ask']);
  assert.deepEqual(visible('editor', reader), ['overview', ...model, 'ask']);
  assert.deepEqual(visible('reviewer', reader), ['overview', ...model]);
  assert.deepEqual(visible('publisher', reader), ['overview']);
  assert.deepEqual(visible('admin', { catalogAdmin: true }), ['overview', 'sources', ...model, 'access', 'ask', 'settings']);
  // A catalog administrator without a role in this Context manages it but does not read its model.
  assert.deepEqual(visible(null, { catalogAdmin: true }), ['overview', 'sources', 'access', 'settings']);
  assert.ok(globMatch('orders*', 'orders_2026'));
  assert.ok(!globMatch('orders*', 'xorders'));
  assert.ok(globMatch('*_tmp', 'a_tmp'));
  assert.ok(!globMatch('a.b', 'axb'));
});

const semantic = (overrides = {}) => ({ configured: true, databases: ['sales_mart'], version: 3, draft: null, review: null, approved: null,
  scans: [], history: [], ...overrides });
const revisions = { approved: 'c'.repeat(64), review: 'b'.repeat(64), draft: 'a'.repeat(64) };

test('the list shows state, revision and sources, folds archived Contexts and keeps catalog text inert', async t => {
  const data = catalog();
  Object.assign(data.contexts[1], { description: attack, name: attack, updatedAt: '2026-12-29T01:00:00.000Z' });
  const { page } = await open(t, { data, contexts: [member(), member('admin', 'replenishment', '补货')], respond: call =>
    call.path === 'contexts/ecommerce/semantic' ? [200, semantic({ approved: { revision: revisions.approved, approvedAt: at },
      review: { revision: revisions.review, submittedAt: at }, draft: { revision: revisions.draft, updatedAt: at } })]
      : call.path === 'contexts/replenishment/semantic' ? [503, { error: { code: 'TOOL_UNAVAILABLE' } }] : null });
  const rows = Object.fromEntries(page.all(node => node.attributes['data-context']).map(row => [row.attributes['data-context'], row]));
  assert.ok(rows.ecommerce.textContent.split(attack).length === 3);
  assert.match(rows.ecommerce.textContent, /已生效待审核草稿cccccccccccc1/);
  assert.match(rows.ecommerce.textContent, /2026年12月29日/);
  assert.equal(rows.ecommerce.all('a')[0].attributes.href, '/contexts/ecommerce');
  // One failing Context does not hide the others.
  assert.match(rows.replenishment.textContent, /静态 · 只读.*暂时无法读取/);
  const folded = page.all('details').at(-1);
  assert.match(folded.textContent, /已归档的 Context（1）/);
  assert.equal(folded.all(node => node.attributes['data-context'])[0].attributes['data-context'], 'legacy-shop');
  assert.equal(page.all(node => ['img', 'script'].includes(node.tag)).length, 0);
  assert.equal(action(page, 'new-context').length, 1);
});

test('without catalog.admin the list has only granted Contexts, and a planner reads no model state', async t => {
  const { page, calls } = await open(t, { subject: 'planner-east', admin: false, contexts: [member('planner')] });
  assert.deepEqual(page.all(node => node.attributes['data-context']).map(row => row.attributes['data-context']), ['ecommerce']);
  assert.equal(action(page, 'new-context').length, 0);
  assert.equal(calls.length, 0);
  const editor = await open(t, { subject: 'editor-east', admin: false, contexts: [member('editor')], respond: call =>
    call.path === 'contexts/ecommerce/semantic' ? [200, semantic({ draft: { revision: revisions.draft, updatedAt: at } })] : null });
  assert.match(editor.page.textContent, /草稿/);
  assert.deepEqual(editor.calls.map(call => call.url), ['/v1/contexts/ecommerce/semantic']);
});

test('a Context is created with new scope values, a retry reuses the operation, and its page opens', async t => {
  let attempts = 0;
  const { page, events, writes } = await open(t, { respond: call => call.path === 'contexts' && call.method === 'POST'
    ? (++attempts === 1 ? [503, { error: { code: 'TOOL_UNAVAILABLE' } }] : [200, { version: 4 }]) : null });
  click(action(page, 'new-context')[0]);
  const form = page.all(node => node.attributes['data-form'] === 'create-context')[0];
  const set = (name, value) => { named(form, name)[0].value = value; };
  const create = () => click(action(form, 'create-context')[0]);
  set('id', 'Finance');
  set('name', '财务');
  await create();
  assert.match(form.textContent, /Context 标识须以小写字母开头/);
  set('id', 'ecommerce');
  await create();
  assert.match(form.textContent, /Context 标识 ecommerce 已存在/);
  set('id', 'finance');
  set('aliases', '账务，总账\n账务');
  set('description', '总账与预算');
  assert.equal(form.all(node => node.attributes['data-scope-details'] !== undefined)[0].hidden, true);
  const dimension = named(form, 'scopeEnabled')[0];
  dimension.checked = true;
  dimension.fire('change');
  assert.equal(form.all(node => node.attributes['data-scope-details'] !== undefined)[0].hidden, false);
  set('scopeLabel', '店铺');
  set('scopeId', 'store-id');
  await create();
  assert.match(form.textContent, /行级权限维度标识须以小写字母开头/);
  set('scopeId', 'storeId');
  await create();
  assert.match(form.textContent, /请至少选择或新增一个维度取值/);
  named(form, 'plant')[1].checked = true;
  click(action(form, 'add-plant')[0]);
  set('newPlantId', 'NORTH');
  set('newPlantName', '北店');
  await create();
  assert.match(form.textContent, /维度取值 NORTH 已存在/);
  set('newPlantId', 'SH-01');
  set('newPlantAliases', '上海一店, 一店');
  assert.equal(writes().length, 0);
  await create();
  assert.match(form.textContent, /暂时无法读取业务数据/);
  await click(form.all(node => node.tag === 'button' && node.textContent === '重试')[0]);
  const [first, second] = writes();
  assert.equal(first.url, '/v1/admin/contexts');
  assert.deepEqual(second.body, first.body);
  const { operationId, ...body } = first.body;
  assert.match(operationId, /^[a-f0-9-]{36}$/);
  assert.deepEqual(body, { expectedVersion: 3,
    context: { id: 'finance', name: '财务', aliases: ['账务', '总账'], description: '总账与预算', scope: { id: 'storeId', label: '店铺' },
      plants: ['NORTH', 'SH-01'] },
    plants: [{ id: 'SH-01', name: '北店', aliases: ['上海一店', '一店'] }] });
  assert.deepEqual(events, [['open', '/contexts/finance', '已创建 Context「财务」。']]);
});

test('the detail page shows permitted tabs only and refuses the others', async t => {
  const tabs = page => page.all(node => node.attributes['aria-label'] === 'Context 内容')[0].all('a').map(node => node.textContent);
  const admin = await openTab(t, 'overview', { contexts: [member()], respond: call => call.path === 'contexts/ecommerce/semantic'
    ? [200, semantic({ approved: { revision: revisions.approved, approvedAt: at } })] : null });
  assert.deepEqual(tabs(admin.page), ['概览', '数据源', '文档', '语义模型', '本体', '发布', '质量', '访问控制', '试问', '设置']);
  assert.match(admin.page.textContent, /线上订单与 GMV/);
  assert.match(admin.page.textContent, /cccccccccccc/);
  assert.equal(admin.page.all('h1')[0].textContent, '电商');
  const cells = Object.fromEntries(admin.page.all(node => node.attributes['data-cell']).map(node => [node.attributes['data-cell'], node.textContent]));
  assert.equal(cells.live, '生效cccccccc');
  assert.match(cells.scope, /^行级权限维度/);

  const planner = await openTab(t, 'overview', { subject: 'planner-east', admin: false, contexts: [member('planner')] });
  assert.deepEqual(tabs(planner.page), ['概览', '试问']);
  assert.equal(planner.calls.length, 0);
  assert.doesNotMatch(planner.page.textContent, /修订状态|最近活动/);
  for (const tab of ['sources', 'model', 'quality', 'access', 'settings']) {
    await assert.rejects(openTab(t, tab, { subject: 'planner-east', admin: false, contexts: [member('planner')] }), { code: 'FORBIDDEN' });
  }
  await assert.rejects(openTab(t, 'overview', { id: 'other', admin: false, contexts: [member('planner')] }), { code: 'FORBIDDEN' });
  await assert.rejects(openTab(t, 'overview', { id: 'other' }), { code: 'NOT_FOUND' });

  const outsider = await openTab(t, 'overview');
  assert.deepEqual(tabs(outsider.page), ['概览', '数据源', '访问控制', '设置']);
  assert.match(outsider.page.textContent, /当前身份在此 Context 中没有角色/);
  const failing = await openTab(t, 'ontology', { contexts: [member()], respond: call =>
    call.path.endsWith('/semantic') ? [503, { error: { code: 'TOOL_UNAVAILABLE' } }] : null });
  assert.equal(tabs(failing.page).length, 10);
  assert.match(failing.page.textContent, /暂时无法读取业务数据/);
});

test('a rule edited in place moves the draft version in the title block', async t => {
  const model = { sources: [], rules: [{ id: 'amountSet', label: '金额非空', kind: 'not_null', source: 'orders', columns: ['amount'],
    severity: 'error', status: 'pending', origin: 'llm' }] };
  const data = semantic({ version: 3, draft: { revision: 'a'.repeat(64), version: 3 } });
  const { page, events } = await openTab(t, 'quality', { id: 'replenishment', subject: 'editor-east', admin: false,
    contexts: [member('editor', 'replenishment', '补货')], respond: call =>
    ({ 'contexts/replenishment/semantic': [200, data], ['contexts/replenishment/semantic/revisions/' + 'a'.repeat(64)]: [200, { model }],
      'contexts/replenishment/semantic/rules/runs': [200, { runs: [] }],
      'contexts/replenishment/semantic/ontology/ops': [200, { version: 4, draft: { revision: 'b'.repeat(64), version: 4 } }] })[call.path] });
  const version = () => page.all(node => node.attributes['data-cell'] === 'version').map(node => node.textContent);
  assert.deepEqual(version(), ['版次第 3 版']);
  click(action(page, 'enable-rule')[0]);
  await until(() => version()[0] === '版次第 4 版');
  assert.equal(version().length, 1);
  assert.deepEqual(events, []);
});

test('ontology and releases tabs read the current model and link onwards with inert text', async t => {
  const model = { sources: [{ id: 'orders', database: 'sales_mart', table: 'orders', columns: [] }],
    concepts: [{ id: 'Order', label: attack, source: 'orders', key: ['order_id'], origin: 'human' },
      { id: 'Store', label: '店铺', source: 'orders', key: ['store_id'], origin: 'llm' }],
    relationships: [{ id: 'r', from: 'Order', to: 'Store', label: '来自', cardinality: 'many-to-one', join: [{ from: 'store_id', to: 'store_id' }], origin: 'human' }] };
  const data = semantic({ approved: { revision: revisions.approved, approvedBy: { subject: 'reviewer-east' }, approvedAt: at },
    review: { revision: revisions.review, submittedBy: { subject: 'editor-east' }, submittedAt: at },
    history: [{ event: 'review.approve', revision: revisions.approved, actor: { subject: 'reviewer-east' }, at, reason: attack }] });
  const respond = call => call.path === 'contexts/ecommerce/semantic' ? [200, data]
    : call.path === 'contexts/ecommerce/semantic/revisions/' + revisions.approved ? [200, { model }]
      : call.path === 'contexts/ecommerce/semantic/revisions' ? [200, { revisions: [] }] : null;
  const options = { subject: 'reviewer-east', admin: false, contexts: [member('reviewer')], respond };
  const ontology = await openTab(t, 'ontology', options);
  assert.match(ontology.page.textContent, /已生效修订 cccccccccccc/);
  assert.ok(ontology.page.textContent.includes(attack + ' —来自→ 店铺 （多对一，store_id = store_id）'));
  assert.equal(ontology.page.all(node => node.attributes['data-action']).length, 0);
  const releases = await openTab(t, 'releases', options);
  assert.match(releases.page.textContent, /待审核bbbbbbbbbbbbeditor-east/);
  for (const { page } of [ontology, releases]) assert.equal(page.all(node => ['img', 'script'].includes(node.tag)).length, 0);
  const none = await openTab(t, 'ontology', { ...options, respond: () => [200, semantic()] });
  assert.match(none.page.textContent, /尚无本体内容/);
  const missing = await openTab(t, 'releases', { ...options, respond: () => [501, { error: { code: 'NOT_IMPLEMENTED' } }] });
  assert.match(missing.page.textContent, /语义模型尚未接入/);
});

test('settings keep the scope, show validation details and offer a reload on a version conflict', async t => {
  const replies = [[422, { error: { code: 'INVALID_INPUT', details: [{ path: 'context.name', message: attack }, '名称过长'] } }],
    [409, { error: { code: 'VERSION_CONFLICT' } }]];
  const { page, events, writes } = await openTab(t, 'settings', { respond: call => call.path === 'contexts/ecommerce' ? replies.shift() : null });
  const form = page.all(node => node.attributes['data-form'] === 'edit-context')[0];
  assert.equal(named(form, 'aliases')[0].value, '订单\nGMV');
  assert.equal(named(form, 'plant').length, 0);
  named(form, 'name')[0].value = '电商零售';
  await click(action(form, 'save-context')[0]);
  assert.match(form.textContent, /提交的内容未通过校验/);
  assert.ok(form.all(node => node.attributes['data-details'] !== undefined)[0].textContent.includes('context.name：' + attack));
  assert.equal(form.all(node => ['img', 'script'].includes(node.tag)).length, 0);
  await click(action(form, 'save-context')[0]);
  assert.match(form.textContent, /重新加载会放弃此表单中未保存的修改/);
  assert.deepEqual(events, []);
  click(action(form, 'reload')[0]);
  assert.deepEqual(events, [['refresh', undefined]]);
  const [first, second] = writes();
  assert.equal(first.method, 'PUT');
  assert.equal(first.body.operationId, second.body.operationId);
  assert.deepEqual(first.body.context, { name: '电商零售', aliases: ['订单', 'GMV'], description: '线上订单与 GMV',
    scope: { id: 'region', label: '区域' }, plants: ['NORTH', 'WEST'] });
  assert.equal(first.body.expectedVersion, 3);
});

test('archiving asks for confirmation first and returns to the list', async t => {
  const { page, events, writes } = await openTab(t, 'settings', { respond: call =>
    call.path === 'contexts/ecommerce/archive' ? [200, { version: 4 }] : null });
  assert.equal(action(page, 'confirm-archive').length, 0);
  click(action(page, 'archive-context')[0]);
  assert.equal(writes().length, 0);
  assert.match(page.textContent, /确认归档？/);
  click(action(page, 'cancel-confirm')[0]);
  assert.equal(action(page, 'confirm-archive').length, 0);
  click(action(page, 'archive-context')[0]);
  await click(action(page, 'confirm-archive')[0]);
  const [archive] = writes();
  assert.equal(archive.method, 'POST');
  assert.deepEqual(Object.keys(archive.body).sort(), ['expectedVersion', 'operationId']);
  assert.deepEqual(events, [['open', '/contexts', '已归档 Context「电商」。']]);
});

test('the scope is edited under access control without touching the settings or silently dropping grant edits', async t => {
  const { page, events, writes } = await openTab(t, 'access', { respond: call => call.path === 'contexts/ecommerce' ? [200, { version: 4 }] : null });
  const form = page.all(node => node.attributes['data-form'] === 'scope')[0];
  assert.deepEqual(named(form, 'plant').map(box => box.checked), [false, true, true]);
  named(form, 'plant')[2].checked = false;
  click(action(page, 'add-grant')[0]);
  await click(action(form, 'save-scope')[0]);
  assert.equal(writes().length, 0);
  assert.match(form.textContent, /「授权」中有未保存的修改，继续保存会放弃这些修改/);
  await click(action(form, 'save-anyway')[0]);
  await until(() => events.length);
  assert.deepEqual(writes()[0].body.context, { name: '电商', aliases: ['订单', 'GMV'], description: '线上订单与 GMV',
    scope: { id: 'region', label: '区域' }, plants: ['NORTH'] });
  assert.equal(writes()[0].method, 'PUT');
  assert.deepEqual(events, [['refresh', '已保存「电商」的行级权限维度。']]);
});

test('static and archived Contexts are read-only in every administration tab', async t => {
  const data = catalog();
  Object.assign(data.contexts[0], { scope: null, sources: [{ database: 'replenishment_db', include: [attack] }],
    grants: [{ principal: { type: 'group', id: 'analysts' }, role: 'planner', plants: ['EAST'] }] });
  for (const [id, note] of [['replenishment', /此 Context 来自部署配置，此处只读/], ['legacy-shop', /此 Context 已归档，只能查看/]]) {
    for (const tab of ['sources', 'access', 'settings']) {
      const { page, calls } = await openTab(t, tab, { id, data });
      assert.match(page.textContent, note, id + tab);
      assert.equal(page.all(node => node.attributes['data-action']).length, 0, id + tab);
      assert.deepEqual(calls.map(call => call.path), ['catalog']);
      assert.equal(page.all(node => ['img', 'script'].includes(node.tag)).length, 0);
    }
  }
  const sources = await openTab(t, 'sources', { id: 'replenishment', data });
  assert.ok(sources.page.textContent.includes('replenishment_db') && sources.page.textContent.includes(attack));
  const access = await openTab(t, 'access', { id: 'replenishment', data });
  assert.match(access.page.textContent, /访问组 analysts计划员华东工厂（EAST）/);
});

test('system settings show identity and deployment to everyone, and groups and history to catalog administrators', async t => {
  const data = catalog();
  data.history.push({ event: attack, contextId: 'ecommerce', database: attack, actor: { subject: attack }, at });
  const { page } = await open(t, { settings: true, data, contexts: [member()],
    capabilities: { modelConfigured: true, mcpEndpoint: 'https://sage.test/mcp' } });
  assert.doesNotMatch(page.textContent, /部署模式/);
  assert.match(page.textContent, /模型已配置.*MCP 端点https:\/\/sage\.test\/mcp/);
  assert.match(page.all(node => node.attributes['data-group'] === 'north-sales')[0].textContent, /sales-north/);
  const items = page.all(node => node.attributes['data-history'] !== undefined)[0].all('li').map(node => node.textContent);
  assert.equal(items.length, 3);
  assert.match(items[0], /挂载数据库 · 电商 · sales_mart · admin/);
  assert.ok(items.some(item => item.split(attack).length === 4));
  assert.equal(page.all(node => ['img', 'script'].includes(node.tag)).length, 0);
  const planner = await open(t, { settings: true, subject: 'planner-east', admin: false, contexts: [member('planner')] });
  assert.match(planner.page.textContent, /planner-east/);
  const bare = await open(t, { settings: true, admin: false, contexts: [], capabilities: { modelConfigured: false, mcpEndpoint: null } });
  assert.match(bare.page.textContent, /模型未配置MCP 端点未启用/);
  assert.doesNotMatch(planner.page.textContent, /变更记录\S*挂载|sales-north/);
  assert.equal(planner.calls.length, 0);
});

const grantCommand = 'aws lakeformation grant-permissions --principal DataLakePrincipalIdentifier=arn:aws:iam::123456789012:role/wb ' +
  '--resource \'{"Table":{"DatabaseName":"finance_db","TableWildcard":{}}}\' --permissions DESCRIBE SELECT';
const registerCommand = 'aws lakeformation register-resource --resource-arn arn:aws:s3:::raw-bucket --use-service-linked-role';
const glue = {
  databases: [{ name: 'sales_mart', description: '销售集市', locationUri: 's3://mart/', access: 'ready' },
    { name: 'finance_db', description: attack, locationUri: 's3://finance/', access: 'describe_only' },
    { name: 'raw', access: 'none' }],
  lakeFormation: { workbenchIsAdmin: false }
};
const tables = {
  database: 'finance_db',
  tables: [
    { name: 'ledger', type: 'EXTERNAL_TABLE', format: 'parquet', location: 's3://finance/ledger/', locationRegistered: false,
      columns: [{ name: 'region_code', type: 'string' }, { name: 'amount', type: 'decimal(18,2)' }] },
    { name: 'ledger_tmp', type: 'EXTERNAL_TABLE', location: 's3://finance/tmp/', locationRegistered: true,
      columns: [{ name: 'region_code', type: 'string' }] },
    { name: 'budget', location: 's3://finance/budget/', locationRegistered: null, columns: [{ name: 'amount', type: 'decimal(18,2)' }] }
  ]
};

test('the Glue browser shows access, tables and scope columns, and attach reports what an administrator must run', async t => {
  const attachReplies = [
    [200, { version: 4, source: { database: 'finance_db', access: 'needs_grant' }, instructions: [grantCommand, attack] }]];
  const { page, events, writes, calls } = await openTab(t, 'sources', { respond: call =>
    call.path === 'glue/databases' ? [200, glue]
      : call.path === 'glue/databases/finance_db/tables' ? [200, tables]
        : call.path === 'contexts/ecommerce/sources' ? attachReplies.shift() : null });
  await until(() => page.textContent.includes('finance_db'));
  assert.match(page.textContent, /工作台角色不是 Lake Formation 管理员/);
  const rows = Object.fromEntries(page.all(node => node.attributes['data-database']).map(row => [row.attributes['data-database'], row]));
  assert.match(rows.sales_mart.textContent, /可读取已挂载/);
  assert.match(rows.finance_db.textContent, /仅可描述/);
  assert.match(rows.raw.textContent, /无权限/);
  assert.ok(rows.finance_db.textContent.includes(attack));
  assert.equal(action(rows.sales_mart, 'open-database').length, 0);
  await click(action(rows.finance_db, 'open-database')[0]);
  await until(() => page.all(node => node.attributes['data-form'] === 'attach').length);
  const form = page.all(node => node.attributes['data-form'] === 'attach')[0];
  const options = () => named(form, 'scopeColumn')[0].all('option').map(option => option.attributes.value);
  const tableRow = name => form.all(node => node.attributes['data-table'] === name)[0].textContent;
  assert.match(tableRow('ledger'), /2 列.*s3:\/\/finance\/ledger\/ 未注册纳入/);
  assert.match(tableRow('ledger_tmp'), /已注册纳入/);
  assert.match(tableRow('budget'), /未知纳入/);
  assert.match(form.textContent, /纳入 3 \/ 3 张表/);
  // Every column is offered. The tables without the chosen one are named, because grants do not limit their rows.
  const unscoped = () => form.all(node => node.attributes['data-notice'] === 'unscoped-tables')[0]?.textContent ?? '';
  assert.deepEqual(options(), ['', 'region_code', 'amount']);
  assert.match(unscoped(), /尚未指定权限列.*ledger、ledger_tmp、budget/);
  named(form, 'scopeColumn')[0].value = 'region_code';
  named(form, 'scopeColumn')[0].fire('change');
  assert.match(unscoped(), /以下表没有权限列 region_code，获得授权的人可以读取它们的全部行：budget。/);
  named(form, 'include')[0].value = 'ledger*';
  named(form, 'include')[0].fire('input');
  assert.equal(unscoped(), '');
  assert.deepEqual(options(), ['', 'region_code', 'amount']);
  named(form, 'exclude')[0].value = '*_tmp';
  named(form, 'exclude')[0].fire('input');
  assert.deepEqual(options(), ['', 'region_code', 'amount']);
  assert.match(tableRow('ledger_tmp'), /不纳入/);
  named(form, 'scopeColumn')[0].value = 'region_code';
  named(form, 'exclude')[0].value = 'Bad-Name';
  named(form, 'exclude')[0].fire('input');
  await click(action(form, 'attach-source')[0]);
  assert.equal(writes().length, 0);
  named(form, 'exclude')[0].value = '*_tmp';
  named(form, 'exclude')[0].fire('input');
  assert.equal(named(form, 'scopeColumn')[0].value, '');
  named(form, 'scopeColumn')[0].value = 'region_code';
  await click(action(form, 'attach-source')[0]);
  const [attach] = writes();
  assert.equal(attach.path, 'contexts/ecommerce/sources');
  assert.deepEqual(attach.body.source, { database: 'finance_db', include: ['ledger*'], exclude: ['*_tmp'], scopeColumn: 'region_code' });
  assert.equal(attach.body.expectedVersion, 3);
  assert.deepEqual(events, [['refresh', '已把 finance_db 挂载到「电商」。需要 Lake Formation 管理员授权，命令见下方。']]);
  assert.ok(calls.every(call => call.method === 'GET' || call.url.startsWith('/v1/admin/contexts/ecommerce/')));

  // After the reload the catalog has the source without the commands; the page still shows them until access is ready.
  const reloaded = catalog();
  reloaded.version = 4;
  reloaded.contexts[1].sources.push({ database: 'finance_db', include: ['ledger*'], exclude: ['*_tmp'], scopeColumn: 'region_code',
    access: 'needs_grant', addedBy: { subject: 'admin' }, addedAt: at });
  const checks = [[200, { version: 5, source: { database: 'finance_db', access: 'ready' } }]];
  const second = await openTab(t, 'sources', { data: reloaded, respond: call =>
    call.path === 'glue/databases' ? [200, glue] : call.path === 'contexts/ecommerce/sources/finance_db/check' ? checks.shift()
      : call.path === 'contexts/ecommerce/sources/sales_mart' ? [200, { version: 5 }] : null });
  const source = second.page.all(node => node.attributes['data-source'] === 'finance_db')[0];
  assert.match(source.textContent, /需要授权/);
  assert.match(source.textContent, /请 Lake Formation 管理员执行下列命令/);
  const block = source.all(node => node.attributes['data-instructions'] !== undefined)[0];
  assert.equal(block.textContent, grantCommand + '\n' + attack);
  assert.equal(source.all(node => ['img', 'script'].includes(node.tag)).length, 0);
  let copied;
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { clipboard: { writeText: async value => { copied = value; } } } });
  await click(action(source, 'copy-instructions')[0]);
  assert.equal(copied, block.textContent);
  assert.match(source.textContent, /已复制。/);
  const ready = second.page.all(node => node.attributes['data-source'] === 'sales_mart')[0];
  assert.match(ready.textContent, /可读取/);
  assert.equal(ready.all(node => node.attributes['data-instructions'] !== undefined).length, 0);
  assert.match(ready.textContent, /orders\*.*region_code/);

  await click(action(source, 'check-source')[0]);
  const [check] = second.writes();
  assert.equal(check.method, 'POST');
  assert.deepEqual(Object.keys(check.body), ['operationId']);
  assert.deepEqual(second.events, [['refresh', 'finance_db 检查完成：可读取。']]);

  click(action(ready, 'detach-source')[0]);
  assert.match(ready.textContent, /确认移除？/);
  await click(action(ready, 'confirm-detach')[0]);
  const detach = second.writes()[1];
  assert.equal(detach.method, 'DELETE');
  assert.equal(detach.path, 'contexts/ecommerce/sources/sales_mart');
  assert.deepEqual(Object.keys(detach.body).sort(), ['expectedVersion', 'operationId']);
  assert.equal(second.events[1][1], '已从「电商」移除 sales_mart。');

  // Once ready, the commands are gone even if the catalog still reported the old state.
  const third = await openTab(t, 'sources', { data: reloaded, respond: call =>
    call.path === 'glue/databases' ? [200, { ...glue, lakeFormation: { workbenchIsAdmin: true } }] : null });
  await until(() => third.page.textContent.includes('raw'));
  assert.equal(third.page.all(node => node.attributes['data-instructions'] !== undefined).length, 0);
  assert.equal(third.page.all(node => node.attributes['data-notice'] === 'lake-formation').length, 0);
});

test('attach reports ready and unregistered locations with their instructions', async t => {
  const replies = { raw: [200, { source: { database: 'raw', access: 'location_unregistered', instructions: [registerCommand] } }],
    finance_db: [200, { source: { database: 'finance_db', access: 'ready' } }] };
  const { page, events } = await openTab(t, 'sources', { respond: call =>
    call.path === 'glue/databases' ? [200, glue]
      : call.path.startsWith('glue/databases/') ? [200, { ...tables, database: call.path.split('/')[2] }]
        : call.path === 'contexts/ecommerce/sources' ? replies[call.body.source.database] : null });
  await until(() => page.textContent.includes('raw'));
  for (const name of ['raw', 'finance_db']) {
    const row = page.all(node => node.attributes['data-database'] === name)[0];
    await click(action(row, 'open-database')[0]);
    await until(() => page.all(node => node.attributes['data-form'] === 'attach')[0]?.textContent.startsWith(name));
    await click(action(page, 'attach-source')[0]);
  }
  assert.deepEqual(events.map(([, notice]) => notice), [
    '已把 raw 挂载到「电商」。部分存储位置尚未注册，命令见下方。', '已把 finance_db 挂载到「电商」。工作台可以读取。']);
  const reloaded = catalog();
  reloaded.contexts[1].sources.push({ database: 'raw', access: 'location_unregistered' });
  const next = await openTab(t, 'sources', { data: reloaded, respond: call =>
    call.path === 'glue/databases' ? [200, glue] : null });
  const raw = next.page.all(node => node.attributes['data-source'] === 'raw')[0];
  assert.match(raw.textContent, /存储位置未注册/);
  assert.match(raw.textContent, /尚未在 Lake Formation 注册/);
  assert.equal(raw.all(node => node.attributes['data-instructions'] !== undefined)[0].textContent, registerCommand);
});

test('a database the Workbench cannot describe shows the grant commands, and a non-conflict 409 offers no reload', async t => {
  const { page } = await openTab(t, 'sources', { respond: call =>
    call.path === 'glue/databases' ? [200, glue]
      : call.path === 'glue/databases/raw/tables' ? [409, { error: { code: 'SOURCE_ACCESS_REQUIRED', details: [grantCommand, attack] } }]
        : call.path === 'glue/databases/finance_db/tables' ? [200, tables]
          : call.path === 'contexts/ecommerce/sources' ? [409, { error: { code: 'SOURCE_EXISTS' } }] : null });
  await until(() => page.textContent.includes('raw'));
  await click(action(page.all(node => node.attributes['data-database'] === 'raw')[0], 'open-database')[0]);
  await until(() => page.textContent.includes('工作台尚无 Lake Formation 权限'));
  const block = page.all(node => node.attributes['data-instructions'] !== undefined)[0];
  assert.equal(block.textContent, grantCommand + '\n' + attack);
  assert.equal(page.all(node => ['img', 'script'].includes(node.tag)).length, 0);
  await click(action(page.all(node => node.attributes['data-database'] === 'finance_db')[0], 'open-database')[0]);
  await until(() => action(page, 'attach-source').length);
  await click(action(page, 'attach-source')[0]);
  assert.match(page.textContent, /数据库已挂载/);
  assert.equal(action(page, 'reload').length, 0);
});

test('grants are edited per Context and saved with the expected version', async t => {
  const replies = [[409, { error: { code: 'CATALOG_CONFLICT' } }], [200, { version: 4 }]];
  const { page, events, writes } = await openTab(t, 'access', { respond: call =>
    call.path === 'contexts/ecommerce/grants' ? replies.shift() : null });
  const rows = () => page.all(node => node.attributes['data-grant'] !== undefined);
  assert.equal(rows().length, 1);
  assert.equal(named(rows()[0], 'principalId')[0].value, 'north-sales');
  assert.match(rows()[0].textContent, /north-sales（sales-north）/);
  assert.deepEqual(named(rows()[0], 'role')[0].all('option').map(option => option.attributes.value),
    ['planner', 'bi_reader', 'metric_owner', 'data_owner', 'editor', 'reviewer', 'quality_owner', 'publisher', 'admin']);
  assert.deepEqual(named(rows()[0], 'grantPlant').map(box => [box.attributes.value, box.checked]), [['NORTH', true], ['WEST', false]]);

  click(action(page, 'add-grant')[0]);
  const added = rows()[1];
  assert.equal(named(added, 'principalType')[0].value, 'group');
  assert.deepEqual(named(added, 'grantPlant').map(box => box.checked), [true, true]);
  await click(action(page, 'save-grants')[0]);
  assert.match(page.textContent, /请为每条授权选择访问组或填写 OIDC 主体/);
  named(added, 'principalType')[0].value = 'subject';
  named(added, 'principalType')[0].fire('change');
  const subject = named(rows()[1], 'principalId')[0];
  assert.equal(subject.tag, 'input');
  subject.value = ' 7d1f-sub ';
  subject.fire('input');
  named(rows()[1], 'role')[0].value = 'editor';
  named(rows()[1], 'role')[0].fire('change');
  const west = named(rows()[1], 'grantPlant')[0];
  west.checked = false;
  west.fire('change');
  click(action(page, 'add-grant')[0]);
  named(rows()[2], 'principalId')[0].value = 'north-sales';
  named(rows()[2], 'principalId')[0].fire('change');
  await click(action(page, 'save-grants')[0]);
  assert.match(page.textContent, /访问组 north-sales 的角色 计划员 重复/);
  click(action(rows()[2], 'remove-grant')[0]);
  assert.match(page.textContent, /有未保存的修改/);
  assert.equal(writes().length, 0);
  await click(action(page, 'save-grants')[0]);
  assert.match(page.textContent, /业务目录已被其他人更新/);
  assert.equal(action(page, 'reload').length, 1);
  await click(action(page, 'save-grants')[0]);
  const [first, second] = writes();
  assert.equal(first.method, 'PUT');
  assert.equal(first.body.operationId, second.body.operationId);
  assert.equal(first.body.expectedVersion, 3);
  assert.deepEqual(first.body.grants, [
    { principal: { type: 'group', id: 'north-sales' }, role: 'planner', plants: ['NORTH'] },
    { principal: { type: 'subject', id: '7d1f-sub' }, role: 'editor', plants: ['WEST'] }]);
  assert.deepEqual(events, [['refresh', '已保存「电商」的授权。']]);
});

test('launcher forwards admin and document writes only for the scoped identity, method, origin and size', async t => {
  const forwarded = [];
  const upstream = await listen(t, createServer(async (req, res) => {
    for await (const _ of req) { /* Drain the JSON body. */ }
    forwarded.push(req.method + ' ' + req.url);
    res.writeHead(204).end();
  }));
  const [admin, editor, planner] = await Promise.all(['admin', 'editor-east', 'planner-east']
    .map(subject => listen(t, proxy(upstream, undefined, subject))));
  const routes = [['POST', '/v1/admin/contexts'], ['PUT', '/v1/admin/contexts/ecommerce'], ['POST', '/v1/admin/contexts/ecommerce/archive'],
    ['PUT', '/v1/admin/contexts/ecommerce/grants'], ['POST', '/v1/admin/contexts/ecommerce/sources'],
    ['POST', '/v1/admin/contexts/ecommerce/sources/sales_mart/check'], ['DELETE', '/v1/admin/contexts/ecommerce/sources/sales_mart']];
  for (const [method, path] of routes) {
    assert.equal(await rawWrite(admin, method, path), 204, method + ' ' + path);
    for (const port of [editor, planner]) assert.equal(await rawWrite(port, method, path), 405, path);
    assert.equal(await rawWrite(admin, method === 'POST' ? 'PUT' : 'POST', path), 405, path);
    assert.equal(await rawWrite(admin, method, path + '?as=admin'), 405, path);
  }
  for (const path of ['/v1/admin/contexts/Bad', '/v1/admin/contexts/ecommerce/sources/sales_mart/drop', '/v1/admin/catalog']) {
    assert.equal(await rawWrite(admin, 'POST', path), 405, path);
  }
  const documents = '/v1/contexts/replenishment/documents';
  assert.equal(await rawWrite(editor, 'POST', documents), 204);
  assert.equal(await rawWrite(admin, 'POST', '/v1/contexts/ecommerce/documents'), 204);
  assert.equal(await rawWrite(editor, 'POST', '/v1/contexts/ecommerce/documents'), 405);
  assert.equal(await rawWrite(planner, 'POST', documents), 405);
  assert.equal(await rawWrite(editor, 'PUT', documents), 405);
  const count = forwarded.length;
  const context = '/v1/admin/contexts/ecommerce';
  assert.equal(await rawWrite(admin, 'PUT', context, { headers: { origin: 'http://localhost:5000' } }), 403);
  assert.equal(await rawWrite(admin, 'PUT', context, { headers: { 'sec-fetch-site': 'cross-site' } }), 403);
  assert.equal(await rawWrite(admin, 'PUT', context, { headers: { 'content-type': 'text/plain' } }), 415);
  assert.equal(await rawWrite(admin, 'DELETE', context + '/sources/sales_mart', { body: '' }), 400);
  assert.equal(await rawWrite(admin, 'PUT', context, { body: 'x'.repeat(64 * 1024 + 1) }), 413);
  assert.equal(await rawWrite(editor, 'POST', documents, { body: 'x'.repeat(300 * 1024 + 1) }), 413);
  assert.equal(forwarded.length, count);
  assert.equal(await rawWrite(admin, 'PUT', context, { body: 'x'.repeat(64 * 1024) }), 204);
  assert.equal(await rawWrite(editor, 'POST', documents, { body: 'x'.repeat(300 * 1024) }), 204);
});

test('a database the Workbench cannot list yet is attached by name and returns the grant commands', async t => {
  const bodies = [];
  const { page, events } = await openTab(t, 'sources', { respond: call => {
    if (call.path === 'glue/databases') return [200, glue];
    if (call.path === 'contexts/ecommerce/sources') {
      bodies.push(call.body);
      return [200, { source: { database: call.body.source.database, access: 'needs_grant', instructions: [grantCommand] } }];
    }
    return null;
  } });
  await until(() => action(page, 'attach-by-name').length);
  const input = name => page.all(node => node.attributes.name === name)[0];
  input('databaseName').value = 'Bad-Name';
  await click(action(page, 'attach-by-name')[0]);
  assert.equal(bodies.length, 0);
  input('databaseName').value = 'hidden_db';
  input('scopeColumn').value = 'region_code';
  await click(action(page, 'attach-by-name')[0]);
  await until(() => bodies.length === 1);
  assert.deepEqual(bodies[0].source, { database: 'hidden_db', scopeColumn: 'region_code' });
  await until(() => events.length);
  assert.match(events.at(-1)[1], /已把 hidden_db 挂载到「电商」。需要 Lake Formation 管理员授权/);
});

const openContext = () => {
  const data = catalog();
  Object.assign(data.contexts[1], { scope: null, plants: [], sources: [{ database: 'sales_mart', access: 'ready' }],
    grants: [{ principal: { type: 'group', id: 'north-sales' }, role: 'planner', plants: [] }] });
  return data;
};

test('a Context without a row-level dimension is created, granted and attached without values or a permission column', async t => {
  const created = await open(t, { respond: call => call.path === 'contexts' && call.method === 'POST' ? [200, { version: 4 }] : null });
  click(action(created.page, 'new-context')[0]);
  const form = created.page.all(node => node.attributes['data-form'] === 'create-context')[0];
  assert.match(form.textContent, /行级权限维度决定同一 Context 中谁能看到哪些数据行/);
  named(form, 'id')[0].value = 'finance';
  named(form, 'name')[0].value = '财务';
  await click(action(form, 'create-context')[0]);
  const { context, plants } = created.writes()[0].body;
  assert.deepEqual([context.scope, context.plants, plants], [null, [], undefined]);

  const access = await openTab(t, 'access', { data: openContext(), respond: call =>
    call.path === 'contexts/ecommerce/grants' ? [200, { version: 4, access: null }] : null });
  assert.match(access.page.textContent, /每条授权都覆盖整个 Context/);
  assert.equal(named(access.page, 'grantPlant').length, 0);
  await click(action(access.page, 'save-grants')[0]);
  assert.deepEqual(access.writes()[0].body.grants, [{ principal: { type: 'group', id: 'north-sales' }, role: 'planner', plants: [] }]);

  const sources = await openTab(t, 'sources', { data: openContext(), respond: call =>
    call.path === 'glue/databases' ? [200, glue] : call.path === 'glue/databases/finance_db/tables' ? [200, tables]
      : call.path === 'contexts/ecommerce/sources' ? [200, { source: { database: 'finance_db', access: 'ready' } }] : null });
  await until(() => sources.page.textContent.includes('finance_db'));
  await click(action(sources.page.all(node => node.attributes['data-database'] === 'finance_db')[0], 'open-database')[0]);
  await until(() => action(sources.page, 'attach-source').length);
  assert.equal(named(sources.page, 'scopeColumn').length, 0);
  assert.equal(sources.page.all(node => node.attributes['data-notice'] === 'unscoped-tables').length, 0);
  await click(action(sources.page, 'attach-source')[0]);
  assert.deepEqual(sources.writes()[0].body.source, { database: 'finance_db' });
});

test('turning the dimension on or off explains the effect before it is saved', async t => {
  const respond = call => call.path === 'contexts/ecommerce' ? [200, { version: 4, access: null }] : null;
  const scoped = await openTab(t, 'access', { respond });
  named(scoped.page, 'scopeEnabled')[0].checked = false;
  await click(action(scoped.page, 'save-scope')[0]);
  assert.equal(scoped.writes().length, 0);
  assert.match(scoped.page.textContent, /只覆盖部分取值的授权会被删除/);
  await click(action(scoped.page, 'save-anyway')[0]);
  assert.deepEqual([scoped.writes()[0].body.context.scope, scoped.writes()[0].body.context.plants], [null, []]);

  const whole = await openTab(t, 'access', { data: openContext(), respond });
  named(whole.page, 'scopeEnabled')[0].checked = true;
  named(whole.page, 'scopeLabel')[0].value = '区域';
  named(whole.page, 'scopeId')[0].value = 'region';
  named(whole.page, 'plant')[1].checked = true;
  await click(action(whole.page, 'save-scope')[0]);
  assert.match(whole.page.textContent, /授权中的维度取值不会限定数据行/);
  await click(action(whole.page, 'save-anyway')[0]);
  assert.deepEqual(whole.writes()[0].body.context.plants, ['NORTH']);
});

const failedSync = { syncedAt: at, created: 1, updated: 0, deleted: 0, granted: 2, revoked: 0,
  errors: [{ operation: 'revoke', entry: 'north-sales SELECT ' + attack, error: 'AccessDeniedException' }] };

test('access control shows the Lake Formation sync, marks failures as not effective and retries them', async t => {
  const data = catalog();
  data.contexts[1].accessSync = failedSync;
  const { page, events, writes } = await openTab(t, 'access', { data, respond: call =>
    call.path === 'contexts/ecommerce/access/sync' ? [200, { version: 3, access: { ...failedSync, errors: [] } }]
      : call.path === 'contexts/ecommerce/grants' ? [200, { version: 4, access: failedSync }] : null });
  const failures = page.all(node => node.attributes['data-sync-errors'] !== undefined)[0];
  assert.equal(failures.textContent, '未生效 撤销权限 north-sales SELECT ' + attack + ' AccessDeniedException');
  assert.equal(page.all(node => ['img', 'script'].includes(node.tag)).length, 0);
  assert.equal(action(page, 'sync-access')[0].textContent, '重试');
  await click(action(page, 'save-grants')[0]);
  await click(action(page, 'sync-access')[0]);
  assert.deepEqual(events, [['refresh', '已保存「电商」的授权。Lake Formation 同步有 1 项未生效，请查看并重试。'],
    ['refresh', 'Lake Formation 权限已同步。']]);
  assert.deepEqual([writes()[1].method, Object.keys(writes()[1].body)], ['POST', ['operationId']]);

  // An archive whose revocation failed leads to the retry, which stays available on the archived Context.
  data.contexts[2].accessSync = failedSync;
  const archived = await openTab(t, 'access', { id: 'legacy-shop', data });
  assert.deepEqual(archived.page.all(node => node.attributes['data-action']).map(node => node.textContent), ['重试']);
  const settings = await openTab(t, 'settings', { data, respond: call =>
    call.path === 'contexts/ecommerce/archive' ? [200, { version: 4, access: failedSync }] : null });
  click(action(settings.page, 'archive-context')[0]);
  await click(action(settings.page, 'confirm-archive')[0]);
  assert.deepEqual(settings.events[0].slice(0, 2), ['open', '/contexts/ecommerce/access']);
  assert.match(settings.events[0][2], /1 项未生效/);
});
