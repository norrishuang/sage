import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { action, click, Element, installDocument, named, until } from '../test-support/fake-dom.mjs';
import { launch, listen, rawWrite } from '../test-support/ui-harness.mjs';
import { proxy } from '../test-support/workbench-proxy.mjs';
import { adminPage, globMatch } from './admin.mjs';
import { adminPath, homeModule, moduleEnabled, navigation, parseRoute } from './routes.mjs';
import { serveUi } from './static.mjs';

installDocument();

const attack = '<img src=x onerror=alert(1)><script>alert(2)</script>';
const at = '2026-12-28T01:00:00.000Z';
const base = '/v1/admin/';

function catalog(overrides = {}) {
  return {
    version: 3,
    plants: [{ id: 'EAST', name: '华东工厂', aliases: [] }, { id: 'NORTH', name: '华北区', aliases: ['华北'] },
      { id: 'WEST', name: '华西区', aliases: [] }],
    accessGroups: [{ id: 'north-sales', idpGroups: ['sales-north'] }, { id: 'analysts', idpGroups: [] }],
    domains: [
      { id: 'replenishment', name: '补货', aliases: ['补货'], plants: ['EAST'], managed: false },
      { id: 'ecommerce', name: '电商', aliases: ['订单', 'GMV'], description: '线上订单与 GMV', scope: { id: 'region', label: '区域' },
        plants: ['NORTH', 'WEST'], managed: true, createdBy: { subject: 'admin' }, createdAt: at,
        sources: [{ database: 'sales_mart', include: ['orders*'], exclude: [], scopeColumn: 'region_code', access: 'ready',
          addedBy: { subject: 'admin' }, addedAt: at }],
        grants: [{ principal: { type: 'group', id: 'north-sales' }, role: 'planner', plants: ['NORTH'] }] },
      { id: 'legacy-shop', name: '旧门店', managed: true, archived: true, plants: ['WEST'], sources: [], grants: [] }
    ],
    history: [{ event: 'domain.created', domainId: 'ecommerce', actor: { subject: 'admin' }, at },
      { event: 'source.attached', domainId: 'ecommerce', database: 'sales_mart', actor: { subject: 'admin' }, at: '2026-12-28T02:00:00.000Z' }],
    ...overrides
  };
}

async function openAdmin(t, { tab = 'domains', selected = null, data = catalog(), respond = () => null } = {}) {
  const session = await launch(t, { base, respond: (call, calls) => respond(call, calls) ??
    (call.path === 'catalog' && call.method === 'GET' ? [200, data] : null) });
  const page = new Element('main');
  page.append(...[await adminPage({ module: 'admin', tab }, session.actions, selected)].flat(Infinity).filter(Boolean));
  return { ...session, page };
}

const text = (page, selector) => page.all(selector).map(node => node.textContent);

test('the admin module has its own routes and is shown only with catalog.admin', () => {
  assert.deepEqual(parseRoute('/admin'), { module: 'admin', tab: 'domains' });
  for (const tab of ['domains', 'sources', 'grants', 'history']) assert.deepEqual(parseRoute('/admin/' + tab), { module: 'admin', tab });
  assert.equal(parseRoute('/admin/other'), null);
  assert.equal(parseRoute('/admin/sources/x'), null);
  assert.equal(adminPath('domains'), '/admin');
  assert.equal(adminPath('sources', 'ecommerce'), '/admin/sources?domain=ecommerce');
  for (const path of ['/admin', '/admin/grants', '/sage-ui/admin.mjs', '/sage-ui/documents.mjs', '/sage-ui/writer.mjs']) {
    let status;
    assert.equal(serveUi({ method: 'GET' }, { writeHead: value => { status = value; }, end() {} }, path), true, path);
    assert.equal(status, 200);
  }

  const planner = [{ id: 'ecommerce', grants: [{ role: 'planner', plants: ['NORTH'] }] }];
  const admin = [{ id: 'ecommerce', grants: [{ role: 'admin', plants: ['NORTH'] }] }];
  assert.deepEqual(navigation(planner, { mode: 'lightweight', legacyModules: false, catalogAdmin: false }).core, ['playground']);
  assert.deepEqual(navigation(admin, { mode: 'lightweight', legacyModules: false, catalogAdmin: true }),
    { core: ['playground', 'semantic', 'admin'], legacy: [], grouped: false });
  assert.deepEqual(navigation(admin, { mode: 'advanced', legacyModules: true, catalogAdmin: true }),
    { core: ['playground', 'semantic', 'admin'], legacy: ['sources', 'ontologies', 'metrics', 'validation', 'releases'], grouped: true });
  // Older servers send no capabilities: no admin entry, legacy modules ungrouped.
  assert.deepEqual(navigation(admin, undefined), { core: ['playground', 'semantic'],
    legacy: ['sources', 'ontologies', 'metrics', 'validation', 'releases'], grouped: false });
  assert.equal(moduleEnabled({ legacyModules: false }, 'preview'), false);
  assert.equal(moduleEnabled({ legacyModules: false }, 'semantic'), true);
  assert.equal(homeModule([{ id: 'x', grants: [{ role: 'data_owner', plants: ['EAST'] }] }], { legacyModules: false, catalogAdmin: true }), 'admin');
  assert.equal(homeModule([{ id: 'x', grants: [{ role: 'data_owner', plants: ['EAST'] }] }], { legacyModules: false }), undefined);
  assert.equal(homeModule([{ id: 'x', grants: [{ role: 'data_owner', plants: ['EAST'] }] }]), 'sources');
  assert.ok(globMatch('orders*', 'orders_2026'));
  assert.ok(!globMatch('orders*', 'xorders'));
  assert.ok(globMatch('*_tmp', 'a_tmp'));
  assert.ok(!globMatch('a.b', 'axb'));
});

test('domains list static ones read-only and keep catalog text inert', async t => {
  const data = catalog();
  Object.assign(data.domains[1], { description: attack, aliases: [attack] });
  data.plants[1].name = attack;
  data.history.push({ event: attack, domainId: 'ecommerce', database: attack, actor: { subject: attack }, at });
  const { page } = await openAdmin(t, { data });
  const [replenishment, ecommerce] = page.all(node => node.attributes['data-domain']);
  assert.match(replenishment.textContent, /静态 · 只读/);
  assert.match(replenishment.textContent, /只能通过部署配置修改/);
  assert.equal(action(replenishment, 'edit-domain').length + action(replenishment, 'archive-domain').length, 0);
  assert.match(ecommerce.textContent, /自管理/);
  assert.ok(ecommerce.textContent.includes(attack));
  assert.match(ecommerce.textContent, /区域region/);
  assert.equal(action(ecommerce, 'edit-domain').length, 1);
  assert.match(page.all('details').at(-1).textContent, /已归档的业务域（1）旧门店/);
  assert.equal(page.all(node => ['img', 'script'].includes(node.tag)).length, 0);

  const history = await openAdmin(t, { tab: 'history', data });
  const items = text(history.page, 'li');
  assert.equal(items.length, 3);
  assert.match(items[0], /挂载数据库 · 电商 · sales_mart · admin/);
  assert.ok(items.some(item => item.split(attack).length === 4));
  assert.equal(history.page.all(node => ['img', 'script'].includes(node.tag)).length, 0);
});

test('a domain is created with new scope values, and a retry reuses the operation', async t => {
  let attempts = 0;
  const { page, events, writes } = await openAdmin(t, { respond: call => call.path === 'domains' && call.method === 'POST'
    ? (++attempts === 1 ? [503, { error: { code: 'TOOL_UNAVAILABLE' } }] : [200, { version: 4 }]) : null });
  click(action(page, 'new-domain')[0]);
  const form = page.all(node => node.attributes['data-form'] === 'create-domain')[0];
  const set = (name, value, index = 0) => { named(form, name)[index].value = value; };
  set('id', 'Finance');
  set('name', '财务');
  await click(action(form, 'create-domain')[0]);
  assert.match(form.textContent, /业务域标识须以小写字母开头/);
  set('id', 'ecommerce');
  await click(action(form, 'create-domain')[0]);
  assert.match(form.textContent, /业务域标识 ecommerce 已存在/);
  set('id', 'finance');
  set('aliases', '账务，总账\n账务');
  set('description', '总账与预算');
  set('scopeLabel', '店铺');
  set('scopeId', 'store-id');
  await click(action(form, 'create-domain')[0]);
  assert.match(form.textContent, /授权维度标识须以小写字母开头/);
  set('scopeId', 'storeId');
  await click(action(form, 'create-domain')[0]);
  assert.match(form.textContent, /请至少选择或新增一个范围值/);
  named(form, 'plant')[1].checked = true;
  click(action(form, 'add-plant')[0]);
  set('newPlantId', 'NORTH');
  set('newPlantName', '北店');
  await click(action(form, 'create-domain')[0]);
  assert.match(form.textContent, /范围值 NORTH 已存在/);
  set('newPlantId', 'SH-01');
  set('newPlantAliases', '上海一店, 一店');
  assert.equal(writes().length, 0);
  await click(action(form, 'create-domain')[0]);
  assert.match(form.textContent, /暂时无法读取业务数据/);
  await click(form.all(node => node.tag === 'button' && node.textContent === '重试')[0]);
  const [first, second] = writes();
  assert.equal(first.path, 'domains');
  assert.deepEqual(second.body, first.body);
  const { operationId, ...body } = first.body;
  assert.match(operationId, /^[a-f0-9-]{36}$/);
  assert.deepEqual(body, { expectedVersion: 3,
    domain: { id: 'finance', name: '财务', aliases: ['账务', '总账'], description: '总账与预算', scope: { id: 'storeId', label: '店铺' },
      plants: ['NORTH', 'SH-01'] },
    plants: [{ id: 'SH-01', name: '北店', aliases: ['上海一店', '一店'] }] });
  assert.deepEqual(events, [['refresh', '已创建业务域「财务」。']]);
});

test('editing a domain shows validation details and offers a reload on a version conflict', async t => {
  const replies = [[422, { error: { code: 'INVALID_INPUT', details: [{ path: 'domain.plants', message: attack }, '范围值被授权使用'] } }],
    [409, { error: { code: 'VERSION_CONFLICT' } }], [200, { version: 4 }]];
  const { page, events, writes } = await openAdmin(t, { respond: call => call.path === 'domains/ecommerce' ? replies.shift() : null });
  click(action(page, 'edit-domain')[0]);
  const form = page.all(node => node.attributes['data-form'] === 'edit-domain')[0];
  assert.equal(named(form, 'id')[0].attributes.readonly, '');
  assert.equal(named(form, 'id')[0].value, 'ecommerce');
  assert.equal(named(form, 'aliases')[0].value, '订单\nGMV');
  assert.deepEqual(named(form, 'plant').map(box => box.checked), [false, true, true]);
  named(form, 'plant')[2].checked = false;
  named(form, 'name')[0].value = '电商零售';
  await click(action(form, 'save-domain')[0]);
  assert.match(form.textContent, /提交的内容未通过校验/);
  assert.ok(form.all(node => node.attributes['data-details'] !== undefined)[0].textContent.includes('domain.plants：' + attack));
  assert.match(form.textContent, /范围值被授权使用/);
  assert.equal(form.all(node => ['img', 'script'].includes(node.tag)).length, 0);
  await click(action(form, 'save-domain')[0]);
  assert.match(form.textContent, /内容已被其他人更新/);
  assert.match(form.textContent, /重新加载会放弃此表单中未保存的修改/);
  assert.deepEqual(events, []);
  click(action(form, 'reload')[0]);
  assert.deepEqual(events, [['refresh', undefined]]);
  const [first, second] = writes();
  assert.equal(first.method, 'PUT');
  assert.equal(first.body.operationId, second.body.operationId);
  assert.deepEqual(first.body.domain, { name: '电商零售', aliases: ['订单', 'GMV'], description: '线上订单与 GMV',
    scope: { id: 'region', label: '区域' }, plants: ['NORTH'] });
  assert.equal(first.body.expectedVersion, 3);
  assert.equal(first.body.plants, undefined);
});

test('archiving asks for confirmation first', async t => {
  const { page, events, writes } = await openAdmin(t, { respond: call =>
    call.path === 'domains/ecommerce/archive' ? [200, { version: 4 }] : null });
  assert.equal(action(page, 'confirm-archive').length, 0);
  click(action(page, 'archive-domain')[0]);
  assert.equal(writes().length, 0);
  assert.match(page.textContent, /确认归档？/);
  click(action(page, 'cancel-confirm')[0]);
  assert.equal(action(page, 'confirm-archive').length, 0);
  click(action(page, 'archive-domain')[0]);
  await click(action(page, 'confirm-archive')[0]);
  const [archive] = writes();
  assert.equal(archive.method, 'POST');
  assert.deepEqual(Object.keys(archive.body).sort(), ['expectedVersion', 'operationId']);
  assert.deepEqual(events, [['refresh', '已归档业务域「电商」。']]);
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
  const { page, events, writes, calls } = await openAdmin(t, { tab: 'sources', selected: 'ecommerce', respond: call =>
    call.path === 'glue/databases' ? [200, glue]
      : call.path === 'glue/databases/finance_db/tables' ? [200, tables]
        : call.path === 'domains/ecommerce/sources' ? attachReplies.shift() : null });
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
  // budget has no region_code and ledger_tmp has no amount, so no column is common to all three.
  assert.deepEqual(options(), ['']);
  named(form, 'include')[0].value = 'ledger*';
  named(form, 'include')[0].fire('input');
  assert.deepEqual(options(), ['', 'region_code']);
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
  assert.equal(attach.path, 'domains/ecommerce/sources');
  assert.deepEqual(attach.body.source, { database: 'finance_db', include: ['ledger*'], exclude: ['*_tmp'], scopeColumn: 'region_code' });
  assert.equal(attach.body.expectedVersion, 3);
  assert.deepEqual(events, [['refresh', '已把 finance_db 挂载到「电商」。需要 Lake Formation 管理员授权，命令见下方。']]);
  assert.ok(calls.every(call => call.method === 'GET' || call.url.startsWith(base + 'domains/ecommerce/')));

  // After the reload the catalog has the source without the commands; the page still shows them until access is ready.
  const reloaded = catalog();
  reloaded.version = 4;
  reloaded.domains[1].sources.push({ database: 'finance_db', include: ['ledger*'], exclude: ['*_tmp'], scopeColumn: 'region_code',
    access: 'needs_grant', addedBy: { subject: 'admin' }, addedAt: at });
  const checks = [[200, { version: 5, source: { database: 'finance_db', access: 'ready' } }]];
  const second = await openAdmin(t, { tab: 'sources', selected: 'ecommerce', data: reloaded, respond: call =>
    call.path === 'glue/databases' ? [200, glue] : call.path === 'domains/ecommerce/sources/finance_db/check' ? checks.shift()
      : call.path === 'domains/ecommerce/sources/sales_mart' ? [200, { version: 5 }] : null });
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
  assert.equal(detach.path, 'domains/ecommerce/sources/sales_mart');
  assert.deepEqual(Object.keys(detach.body).sort(), ['expectedVersion', 'operationId']);
  assert.equal(second.events[1][1], '已从「电商」移除 sales_mart。');

  // Once ready, the commands are gone even if the catalog still reported the old state.
  const third = await openAdmin(t, { tab: 'sources', selected: 'ecommerce', data: reloaded, respond: call =>
    call.path === 'glue/databases' ? [200, { ...glue, lakeFormation: { workbenchIsAdmin: true } }] : null });
  await until(() => third.page.textContent.includes('raw'));
  assert.equal(third.page.all(node => node.attributes['data-instructions'] !== undefined).length, 0);
  assert.equal(third.page.all(node => node.attributes['data-notice'] === 'lake-formation').length, 0);
});

test('attach reports ready and unregistered locations with their instructions', async t => {
  const replies = { raw: [200, { source: { database: 'raw', access: 'location_unregistered', instructions: [registerCommand] } }],
    finance_db: [200, { source: { database: 'finance_db', access: 'ready' } }] };
  const { page, events } = await openAdmin(t, { tab: 'sources', selected: 'ecommerce', respond: call =>
    call.path === 'glue/databases' ? [200, glue]
      : call.path.startsWith('glue/databases/') ? [200, { ...tables, database: call.path.split('/')[2] }]
        : call.path === 'domains/ecommerce/sources' ? replies[call.body.source.database] : null });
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
  reloaded.domains[1].sources.push({ database: 'raw', access: 'location_unregistered' });
  const next = await openAdmin(t, { tab: 'sources', selected: 'ecommerce', data: reloaded, respond: call =>
    call.path === 'glue/databases' ? [200, glue] : null });
  const raw = next.page.all(node => node.attributes['data-source'] === 'raw')[0];
  assert.match(raw.textContent, /存储位置未注册/);
  assert.match(raw.textContent, /尚未在 Lake Formation 注册/);
  assert.equal(raw.all(node => node.attributes['data-instructions'] !== undefined)[0].textContent, registerCommand);
});

test('a database the Workbench cannot describe shows the grant commands, and a non-conflict 409 offers no reload', async t => {
  const { page } = await openAdmin(t, { tab: 'sources', selected: 'ecommerce', respond: call =>
    call.path === 'glue/databases' ? [200, glue]
      : call.path === 'glue/databases/raw/tables' ? [409, { error: { code: 'SOURCE_ACCESS_REQUIRED', details: [grantCommand, attack] } }]
        : call.path === 'glue/databases/finance_db/tables' ? [200, tables]
          : call.path === 'domains/ecommerce/sources' ? [409, { error: { code: 'SOURCE_EXISTS' } }] : null });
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

test('static, archived and missing domains have no source or grant editing', async t => {
  const fixed = await openAdmin(t, { tab: 'grants', selected: 'replenishment' });
  assert.match(fixed.page.textContent, /此业务域由部署配置管理/);
  assert.equal(action(fixed.page, 'save-grants').length, 0);
  const archived = await openAdmin(t, { tab: 'sources', selected: 'legacy-shop' });
  assert.match(archived.page.textContent, /此业务域已归档/);
  const empty = await openAdmin(t, { tab: 'sources', data: catalog({ domains: [catalog().domains[0]] }) });
  assert.match(empty.page.textContent, /尚无自管理的业务域/);
  const first = await openAdmin(t, { tab: 'grants' });
  assert.match(first.page.textContent, /电商 · 授权/);
});

test('grants are edited per domain and saved with the expected version', async t => {
  const replies = [[409, { error: { code: 'CATALOG_CONFLICT' } }], [200, { version: 4 }]];
  const { page, events, writes } = await openAdmin(t, { tab: 'grants', selected: 'ecommerce', respond: call =>
    call.path === 'domains/ecommerce/grants' ? replies.shift() : null });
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
  const routes = [['POST', '/v1/admin/domains'], ['PUT', '/v1/admin/domains/ecommerce'], ['POST', '/v1/admin/domains/ecommerce/archive'],
    ['PUT', '/v1/admin/domains/ecommerce/grants'], ['POST', '/v1/admin/domains/ecommerce/sources'],
    ['POST', '/v1/admin/domains/ecommerce/sources/sales_mart/check'], ['DELETE', '/v1/admin/domains/ecommerce/sources/sales_mart']];
  for (const [method, path] of routes) {
    assert.equal(await rawWrite(admin, method, path), 204, method + ' ' + path);
    for (const port of [editor, planner]) assert.equal(await rawWrite(port, method, path), 405, path);
    assert.equal(await rawWrite(admin, method === 'POST' ? 'PUT' : 'POST', path), 405, path);
    assert.equal(await rawWrite(admin, method, path + '?as=admin'), 405, path);
  }
  for (const path of ['/v1/admin/domains/Bad', '/v1/admin/domains/ecommerce/sources/sales_mart/drop', '/v1/admin/catalog']) {
    assert.equal(await rawWrite(admin, 'POST', path), 405, path);
  }
  const documents = '/v1/domains/replenishment/documents';
  assert.equal(await rawWrite(editor, 'POST', documents), 204);
  assert.equal(await rawWrite(admin, 'POST', '/v1/domains/ecommerce/documents'), 204);
  assert.equal(await rawWrite(editor, 'POST', '/v1/domains/ecommerce/documents'), 405);
  assert.equal(await rawWrite(planner, 'POST', documents), 405);
  assert.equal(await rawWrite(editor, 'PUT', documents), 405);
  const count = forwarded.length;
  const domain = '/v1/admin/domains/ecommerce';
  assert.equal(await rawWrite(admin, 'PUT', domain, { headers: { origin: 'http://localhost:5000' } }), 403);
  assert.equal(await rawWrite(admin, 'PUT', domain, { headers: { 'sec-fetch-site': 'cross-site' } }), 403);
  assert.equal(await rawWrite(admin, 'PUT', domain, { headers: { 'content-type': 'text/plain' } }), 415);
  assert.equal(await rawWrite(admin, 'DELETE', domain + '/sources/sales_mart', { body: '' }), 400);
  assert.equal(await rawWrite(admin, 'PUT', domain, { body: 'x'.repeat(64 * 1024 + 1) }), 413);
  assert.equal(await rawWrite(editor, 'POST', documents, { body: 'x'.repeat(300 * 1024 + 1) }), 413);
  assert.equal(forwarded.length, count);
  assert.equal(await rawWrite(admin, 'PUT', domain, { body: 'x'.repeat(64 * 1024) }), 204);
  assert.equal(await rawWrite(editor, 'POST', documents, { body: 'x'.repeat(300 * 1024) }), 204);
});

test('a database the Workbench cannot list yet is attached by name and returns the grant commands', async t => {
  const bodies = [];
  const { page, events } = await openAdmin(t, { tab: 'sources', selected: 'ecommerce', respond: call => {
    if (call.path === 'glue/databases') return [200, glue];
    if (call.path === 'domains/ecommerce/sources') {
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
