import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { proxy } from '../test-support/workbench-proxy.mjs';
import { allowedDomains, parseRoute, semanticPath } from './routes.mjs';
import { modelTab, semanticAccess } from './semantic.mjs';
import { serveUi } from './static.mjs';
import { problem } from './views.mjs';

const base = '/v1/contexts/replenishment/semantic';
const hashes = { draft: 'a'.repeat(64), review: 'b'.repeat(64), approved: 'c'.repeat(64), scan: 'd'.repeat(64) };
const demo = () => JSON.parse(readFileSync(new URL('../../../fixtures/demo/replenishment/semantic-model.json', import.meta.url)));

// The page only needs this small part of the DOM. Text stays in text nodes, as in a browser.
class Text {
  constructor(value) { this.value = String(value); }
  get textContent() { return this.value; }
}
class Element {
  constructor(tag) {
    Object.assign(this, { tag, attributes: {}, childNodes: [], listeners: {}, hidden: false, disabled: false, value: '' });
  }
  setAttribute(name, value) {
    this.attributes[name] = String(value);
    if (['hidden', 'checked', 'open'].includes(name)) this[name] = true;
    if (name === 'value') this.value = String(value);
  }
  getAttribute(name) { return this.attributes[name] ?? null; }
  addEventListener(name, listener) { this.listeners[name] = listener; }
  append(...nodes) {
    for (const node of nodes) {
      const child = node instanceof Element || node instanceof Text ? node : new Text(node);
      child.parent = this;
      this.childNodes.push(child);
    }
  }
  replaceChildren(...nodes) { this.childNodes = []; this.append(...nodes); }
  replaceWith(node) {
    node.parent = this.parent;
    this.parent.childNodes[this.parent.childNodes.indexOf(this)] = node;
  }
  get textContent() { return this.childNodes.map(node => node.textContent).join(''); }
  set textContent(value) { this.replaceChildren(...(value === '' ? [] : [value])); }
  all(match) {
    return this.childNodes.filter(node => node instanceof Element).flatMap(node => [...(match(node) ? [node] : []), ...node.all(match)]);
  }
  querySelector(selector) { return this.all(node => selector.split(', ').includes(node.tag))[0] ?? null; }
  focus() {}
  fire(name, event = {}) { return this.listeners[name]({ preventDefault() {}, ...event }); }
}
globalThis.document = { createElement: tag => new Element(tag) };

const action = (page, name) => page.all(node => node.attributes['data-action'] === name && !node.hidden);
const click = node => node.fire('click');
const named = (page, name) => page.all(node => node.attributes.name === name)[0];

async function until(check) {
  for (let attempt = 0; attempt < 300; attempt++) {
    if (check()) return;
    await delay(10);
  }
  assert.fail('The page did not reach the expected state');
}

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return server.address().port;
}

function state(overrides = {}) {
  const at = '2026-12-28T01:00:00.000Z';
  return { configured: true, databases: ['sage_demo', 'sage_ops'], version: 3,
    draft: { revision: hashes.draft, version: 3, updatedBy: { issuer: 'idp', subject: 'editor-east' }, updatedAt: at, via: 'edit' },
    review: null, approved: null, scans: [], history: [], ...overrides };
}

const review = { revision: hashes.review, submittedBy: { issuer: 'idp', subject: 'editor-east' }, submittedAt: '2026-12-28T02:00:00.000Z' };
const approved = { revision: hashes.approved, approvedBy: { issuer: 'idp', subject: 'reviewer-east' }, approvedAt: '2026-12-27T02:00:00.000Z',
  graphIri: 'https://data.example.com/g' };

// Opens the page as one launcher identity. Every request crosses the real login proxy.
async function openPage(t, { subject = 'editor-east', role = 'editor', data = state(), models = {}, respond = () => null, revision = null } = {}) {
  const calls = [];
  const upstream = await listen(t, createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const call = { method: req.method, path: req.url.slice(base.length + 1), body: body ? JSON.parse(body) : undefined };
    calls.push(call);
    const id = call.path.split('/')[1];
    const [status, reply] = respond(call, calls) ?? (call.path === '' ? [200, data]
      : call.path.startsWith('revisions/') && models[id] ? [200, { revision: id, model: models[id] }]
        : [404, { error: { code: 'NOT_FOUND' } }]);
    res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(reply));
  }));
  const origin = 'http://127.0.0.1:' + await listen(t, proxy(upstream, undefined, subject));
  const controller = new AbortController();
  t.after(() => controller.abort());
  const events = [];
  async function api(path, body, method = 'POST') {
    const response = await fetch(origin + '/v1/contexts/replenishment/' + path, { signal: controller.signal,
      headers: { 'sec-fetch-site': 'same-origin', ...(body ? { origin, 'content-type': 'application/json' } : {}) },
      ...(body ? { method, body: JSON.stringify(body) } : {}) });
    const reply = await response.json();
    if (response.ok) return reply;
    throw Object.assign(new Error(reply.error.code), { ...reply.error, status: response.status });
  }
  const actions = { signal: controller.signal, read: path => api(path), write: api, error: problem,
    refresh: notice => events.push(['refresh', notice]), open: href => events.push(['open', href]) };
  const domain = { id: 'replenishment', name: '补货', grants: [{ role, plants: ['EAST'] }] };
  const page = new Element('main');
  page.append(...(await modelTab(domain, actions, revision, { pollMs: 20 })).flat(Infinity));
  return { page, calls, events, controller, writes: () => calls.filter(call => call.method !== 'GET') };
}

test('semantic model route is served and limited to the roles that read ontologies', () => {
  assert.deepEqual(parseRoute('/contexts/replenishment/model'), { module: 'contexts', id: 'replenishment', tab: 'model' });
  const url = new URL(semanticPath('replenishment', hashes.scan), 'http://localhost');
  assert.equal(url.pathname, '/contexts/replenishment/model');
  assert.deepEqual(Object.fromEntries(url.searchParams), { revision: hashes.scan });
  for (const [role, visible, access] of [
    ['editor', 1, { edit: true, review: false }], ['reviewer', 1, { edit: false, review: true }],
    ['quality_owner', 1, { edit: false, review: false }], ['admin', 1, { edit: true, review: true }],
    ['planner', 0, { edit: false, review: false }], ['publisher', 0, { edit: false, review: false }]
  ]) {
    const domain = { id: 'replenishment', grants: [{ role, plants: ['EAST'] }] };
    assert.equal(allowedDomains([domain], 'semantic').length, visible);
    assert.deepEqual(semanticAccess(domain), access);
  }
  // The browser requests every module the page imports, so each one must be served.
  const modules = ['semantic.mjs', 'context-model.mjs', 'context-trial.mjs', 'context-metric-form.mjs'].flatMap(name => ['./' + name,
    ...[...readFileSync(new URL(name, import.meta.url), 'utf8').matchAll(/from '(\.\.?\/[^']+)'/g)].map(match => match[1])]);
  for (const path of ['/contexts/replenishment/model', ...new Set(modules.map(name => new URL(name, 'http://x/sage-ui/').pathname))]) {
    let status;
    assert.equal(serveUi({ method: 'GET' }, { writeHead: value => { status = value; }, end() {} }, path), true);
    assert.equal(status, 200);
  }
});

test('the page shows state and the model with catalog text kept inert', async t => {
  const attack = '<img src=x onerror=alert(1)><script>alert(2)</script>';
  const model = demo();
  Object.assign(model.sources[0].columns[0], { description: attack, origin: 'llm' });
  model.sources[0].columns[1].sampleValues = [attack, 7];
  const { page } = await openPage(t, { models: { [hashes.draft]: model }, data: state({ approved }) });
  assert.match(page.textContent, /sage_demo、sage_ops/);
  assert.ok(page.textContent.includes(hashes.approved.slice(0, 12)));
  // Concepts and relationships belong to the ontology page.
  assert.doesNotMatch(page.textContent, /用于成品→/);
  assert.deepEqual(page.all(node => node.attributes.role === 'tab').map(node => node.attributes['data-tab']), ['sources', 'metrics', 'verifiedQueries']);
  assert.match(page.textContent, /LLM 生成的 1 项内容待人工确认/);
  assert.equal(page.all(node => node.attributes.class === 'badge origin-llm').length, 1);
  for (const key of ['metrics', 'verifiedQueries', 'sources']) {
    click(page.all(node => node.attributes['data-tab'] === key)[0]);
  }
  for (const expected of ['SUM(GREATEST(', '合格供应商及报价']) {
    assert.ok(page.textContent.includes(expected), expected);
  }
  // Only the first table is built until another one is opened.
  assert.ok(page.textContent.includes('available_units'));
  assert.ok(!page.textContent.includes('unit_price_cnydecimal'));
  assert.ok(page.textContent.split(attack).length - 1 >= 2);
  assert.equal(page.all(node => ['img', 'script'].includes(node.tag)).length, 0);
  assert.ok(!readFileSync(new URL('semantic.mjs', import.meta.url), 'utf8').includes('innerHTML'));
});

test('a scan sends the chosen options, polls to completion and can be adopted', async t => {
  const scan = { id: '0b8e7b1c-6c0f-4b52-9d0e-0a4f2f6f0001', status: 'running', startedAt: new Date().toISOString(),
    startedBy: { subject: 'editor-east' }, databases: ['sage_demo'] };
  const complete = { ...scan, status: 'succeeded', revision: hashes.scan, finishedAt: new Date().toISOString(), truncated: true,
    skipped: [{ database: 'sage_demo', table: 'old_view', reason: 'view' }], profiled: [{ sourceId: 'stock', errorCode: 'PROFILE_FAILED' }],
    induction: { model: 'fake', accepted: { concepts: 4 }, dropped: 2 }, counts: { sources: 5, concepts: 4, relationships: 3, metrics: 2 } };
  let failed = false;
  const { page, calls, events, writes } = await openPage(t, { models: { [hashes.draft]: demo() }, respond: (call, all) => {
    if (call.path === 'scans') {
      if (failed) return [200, { scan }];
      failed = true;
      return [503, { error: { code: 'TOOL_UNAVAILABLE' } }];
    }
    if (call.path === 'scans/' + scan.id) {
      return [200, { scan: all.filter(item => item.path === call.path).length < 3 ? scan : complete }];
    }
    if (call.path === 'draft/adopt') return [200, { version: 4 }];
  } });
  page.all(node => node.attributes.type === 'checkbox')[1].checked = false;
  named(page, 'include').value = 'fact_*, dim_*';
  named(page, 'exclude').value = 'bad-name';
  await click(action(page, 'start-scan')[0]);
  assert.equal(writes().length, 0);
  named(page, 'exclude').value = '';
  await click(action(page, 'start-scan')[0]);
  await click(page.all(node => node.tag === 'button' && node.textContent === '重试')[0]);
  const [first, second] = writes();
  assert.deepEqual(second.body, first.body);
  const { operationId, ...options } = first.body;
  assert.match(operationId, /^[a-f0-9-]{36}$/);
  assert.deepEqual(options, { databases: ['sage_demo'], include: ['fact_*', 'dim_*'], profile: true, induce: true, shareSampleValues: true });
  assert.match(page.textContent, /已用时 0 分 \d+ 秒/);
  assert.equal(action(page, 'start-scan').length, 0);
  await until(() => action(page, 'adopt-scan').length);
  assert.match(page.textContent, /数据表 5，概念 4，关系 3，指标 2/);
  assert.match(page.textContent, /sage_demo\.old_view · 视图/);
  assert.match(page.textContent, /表数量超过单次扫描上限/);
  assert.match(page.textContent, /采纳 概念 4；丢弃 2/);
  const polls = calls.filter(call => call.path === 'scans/' + scan.id).length;
  assert.equal(polls, 3);
  await delay(60);
  assert.equal(calls.filter(call => call.path === 'scans/' + scan.id).length, polls);
  await click(action(page, 'adopt-scan')[0]);
  const adopted = writes().at(-1);
  assert.equal(adopted.path, 'draft/adopt');
  assert.equal(adopted.body.revision, hashes.scan);
  assert.equal(adopted.body.expectedVersion, 3);
  assert.notEqual(adopted.body.operationId, operationId);
  assert.deepEqual(events, [['refresh', '已采用扫描结果。']]);
});

test('polling stops when the page is left, and an adopted scan does not discard unsaved edits', async t => {
  const scan = { id: 'running', status: 'running', startedAt: new Date().toISOString(), databases: ['sage_demo'] };
  const running = await openPage(t, { data: state({ draft: null, scans: [scan] }), respond: call =>
    call.path === 'scans/running' ? [200, { scan }] : null });
  await until(() => running.calls.length > 2);
  running.controller.abort();
  await delay(50);
  const count = running.calls.length;
  await delay(80);
  assert.equal(running.calls.length, count);

  let finished = false;
  const editing = await openPage(t, { data: state({ scans: [scan] }), models: { [hashes.draft]: demo() }, respond: call =>
    call.path === 'scans/running' ? [200, { scan: finished ? { ...scan, status: 'succeeded', adopted: true, revision: hashes.scan } : scan }] : null });
  const json = named(editing.page, 'model');
  json.value += ' ';
  json.fire('input');
  finished = true;
  await until(() => editing.page.textContent.includes('结果已成为新草稿'));
  assert.deepEqual(editing.events, []);
});

test('draft edits are confirmed by a person, and validation details and conflicts keep the edit', async t => {
  const model = demo();
  Object.assign(model.metrics[1], { origin: 'llm' });
  const replies = [[422, { error: { code: 'SEMANTIC_MODEL_INVALID', details: ['concept X <b>', 'metric Y'] } }],
    [409, { error: { code: 'REVISION_CONFLICT' } }], [200, { version: 4, draft: {} }]];
  const { page, events, writes } = await openPage(t, { models: { [hashes.draft]: model },
    respond: call => call.path === 'draft' ? replies.shift() : null });
  click(page.all(node => node.attributes['data-tab'] === 'metrics')[0]);
  const card = id => page.all(node => node.attributes['data-element'] === id)[0];
  click(action(card('shortageUnits'), 'edit-item')[0]);
  await click(action(page, 'save-draft')[0]);
  assert.equal(writes().length, 0);
  assert.match(page.textContent, /请先应用或取消正在编辑的内容/);
  const form = page.all(node => node.attributes.class === 'semantic-form')[0];
  named(form, 'label').value = '库存头寸';
  named(form, 'synonyms').value = '库存, 现货\n缺料\n库存, 现货';
  form.fire('submit');
  assert.match(card('shortageUnits').textContent, /库存头寸/);
  const confirm = action(card('shortComponentCount'), 'confirm-item');
  assert.equal(confirm.length, 1);
  click(confirm[0]);
  assert.equal(page.all(node => node.attributes.class === 'badge origin-llm').length, 0);

  await click(action(page, 'submit-draft')[0]);
  assert.equal(writes().length, 0);
  await click(action(page, 'save-draft')[0]);
  assert.match(page.textContent, /语义模型未通过校验/);
  assert.match(page.textContent, /concept X <b>/);
  await click(action(page, 'save-draft')[0]);
  assert.match(page.textContent, /加载最新状态会放弃未保存的修改/);
  assert.equal(action(page, 'reload-semantic').length, 1);
  assert.deepEqual(events, []);

  const json = named(page, 'model');
  json.value = '{';
  json.fire('input');
  click(action(card('shortageUnits'), 'edit-item')[0]);
  page.all(node => node.attributes.class === 'semantic-form')[0].fire('submit');
  assert.match(page.textContent, /JSON 中有尚未预览的修改/);
  click(action(page, 'cancel-edit')[0]);
  await click(action(page, 'save-draft')[0]);
  assert.match(page.textContent, /JSON 格式有误/);
  assert.equal(writes().length, 2);
  json.value = JSON.stringify({ ...writes()[1].body.model, documents: [] });
  json.fire('input');
  await click(action(page, 'save-draft')[0]);
  const [first, second, third] = writes().map(call => ({ ...call }));
  assert.equal(first.method, 'PUT');
  assert.equal(first.body.expectedVersion, 3);
  assert.equal(first.body.operationId, second.body.operationId);
  assert.notEqual(third.body.operationId, first.body.operationId);
  assert.equal(first.body.model.metrics[0].label, '库存头寸');
  assert.deepEqual(first.body.model.metrics[0].synonyms, ['库存, 现货', '缺料']);
  assert.equal(first.body.model.metrics[1].origin, 'human');
  assert.deepEqual(third.body.model.documents, []);
  assert.deepEqual(events, [['refresh', '草稿已保存。']]);
});

test('submission follows the role, and the review happens on the release page', async t => {
  const models = { [hashes.draft]: demo(), [hashes.approved]: demo() };
  const respond = call => call.path === 'draft/submit' ? [200, { version: 3 }] : null;
  const editor = await openPage(t, { data: state({ approved }), models, respond });
  await click(action(editor.page, 'submit-draft')[0]);
  assert.equal(editor.writes()[0].path, 'draft/submit');
  assert.deepEqual(editor.events, [['refresh', '草稿已提交审核。']]);

  const reviewer = await openPage(t, { subject: 'reviewer-east', role: 'reviewer', data: state({ review, approved }), models });
  assert.equal(reviewer.page.all(node => node.attributes['data-action']).length, 0);
  assert.ok(reviewer.page.all(node => node.tag === 'a').some(node => node.attributes.href === '/contexts/replenishment/releases'));
  assert.deepEqual(reviewer.calls.map(call => call.path), ['', 'revisions/' + hashes.draft, 'trials']);
  const readonly = await openPage(t, { data: state({ approved }), models, revision: hashes.approved });
  assert.equal(action(readonly.page, 'save-draft').length, 0);
  assert.equal(action(readonly.page, 'edit-item').length, 0);
});

test('launcher forwards semantic writes only for the scoped identity, method, origin and size', async t => {
  const forwarded = [];
  const upstream = await listen(t, createServer(async (req, res) => {
    for await (const _ of req) { /* Drain the JSON body. */ }
    forwarded.push(req.method + ' ' + req.url);
    res.writeHead(204).end();
  }));
  const [editor, reviewer, planner, admin] = await Promise.all(['editor-east', 'reviewer-east', 'planner-east', 'admin']
    .map(subject => listen(t, proxy(upstream, undefined, subject))));
  async function write(port, method, path, { body = '{}', headers } = {}) {
    const origin = 'http://127.0.0.1:' + port;
    const response = await fetch(origin + path, { method, body,
      headers: { origin, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', ...headers } });
    await response.arrayBuffer();
    return response.status;
  }
  const routes = [['POST', '/scans', editor], ['PUT', '/draft', editor], ['POST', '/draft/adopt', editor],
    ['POST', '/draft/submit', editor], ['POST', '/trial', editor], ['POST', '/reviews', reviewer]];
  for (const [method, suffix, owner] of routes) {
    for (const port of [editor, reviewer, planner, admin]) {
      assert.equal(await write(port, method, base + suffix), port === owner || port === admin ? 204 : 405, suffix);
    }
    assert.equal(await write(owner, method === 'PUT' ? 'POST' : 'PUT', base + suffix), 405);
    assert.equal(await write(owner, method, base.replace('replenishment', 'quality') + suffix), 405);
    assert.equal(await write(owner, method, base + suffix + '?role=admin'), 405);
  }
  assert.equal(await write(admin, 'POST', base.replace('replenishment', 'other') + '/scans'), 405);
  const count = forwarded.length;
  assert.equal(await write(editor, 'PUT', base + '/draft', { headers: { origin: 'http://localhost:5000' } }), 403);
  assert.equal(await write(editor, 'PUT', base + '/draft', { headers: { 'sec-fetch-site': 'cross-site' } }), 403);
  assert.equal(await write(editor, 'PUT', base + '/draft', { headers: { 'content-type': 'text/plain' } }), 415);
  assert.equal(await write(editor, 'POST', base + '/scans', { body: 'x'.repeat(8193) }), 413);
  assert.equal(await write(editor, 'PUT', base + '/draft', { body: 'x'.repeat(1024 * 1024 + 1) }), 413);
  assert.equal(forwarded.length, count);
  assert.equal(await write(editor, 'PUT', base + '/draft', { body: 'x'.repeat(1024 * 1024) }), 204);
});

const trialled = { kind: 'metric', id: 'shortageUnits', revision: hashes.draft, at: '2026-12-28T03:00:00.000Z', by: { issuer: 'idp', subject: 'editor-east' },
  status: 'succeeded', dimensions: ['plant_id'], sql: 'SELECT "plant_id"', columns: [{ name: 'plant_id', type: 'varchar' }, { name: 'value', type: 'bigint' }],
  rows: [{ plant_id: '<img src=x>', value: 40 }], truncated: false, bytesScanned: 2048, executionMs: 5,
  queryExecutionId: '30000000-0000-4000-8000-000000000001' };

test('metrics and verified queries are edited in structured forms and marked as confirmed', async t => {
  const model = demo();
  model.metrics[0].filters = ['available_units >= 0'];
  model.verifiedQueries[0].origin = 'llm';
  const { page, writes } = await openPage(t, { models: { [hashes.draft]: model }, respond: call => call.path === 'draft' ? [200, {}] : null });
  const card = id => page.all(node => node.attributes['data-element'] === id)[0];
  const open = (tab, id) => {
    click(page.all(node => node.attributes['data-tab'] === tab)[0]);
    click(action(card(id), 'edit-item')[0]);
    return card(id).all(node => node.tag === 'form')[0];
  };
  const metric = open('metrics', 'shortageUnits');
  assert.equal(named(metric, 'filters').value, 'available_units >= 0');
  assert.deepEqual(metric.all(node => node.attributes.name === 'dimensions' && node.checked).map(node => node.attributes.value),
    ['plant_id', 'component_id', 'snapshot_at_utc'].sort((a, b) => model.sources[0].columns.findIndex(({ name }) => name === a)
      - model.sources[0].columns.findIndex(({ name }) => name === b)));
  named(metric, 'expression').value = ' ';
  metric.fire('submit');
  assert.match(card('shortageUnits').textContent, /请填写聚合表达式/);
  named(metric, 'expression').value = 'SUM(available_units)';
  named(metric, 'filters').value = 'available_units > 0\nplant_id IS NOT NULL';
  named(metric, 'unit').value = '';
  metric.all(node => node.attributes.name === 'dimensions' && node.attributes.value === 'component_id')[0].checked = false;
  metric.fire('submit');
  const query = open('verifiedQueries', 'plant-shortage-summary');
  named(query, 'question').value = '缺口是多少？';
  query.all(node => node.attributes.value === 'shortComponentCount')[0].checked = false;
  query.fire('submit');
  await click(action(page, 'save-draft')[0]);
  const { metrics, verifiedQueries } = writes()[0].body.model;
  assert.deepEqual([metrics[0].expression, metrics[0].filters, metrics[0].dimensions, 'unit' in metrics[0], metrics[0].origin],
    ['SUM(available_units)', ['available_units > 0', 'plant_id IS NOT NULL'], ['plant_id', 'snapshot_at_utc'], false, 'human']);
  assert.deepEqual([verifiedQueries[0].question, verifiedQueries[0].metrics, verifiedQueries[0].origin, verifiedQueries[0].sql],
    ['缺口是多少？', ['shortageUnits'], 'human', model.verifiedQueries[0].sql]);
});

test('trials run on the saved revision, show the evidence and explain failures', async t => {
  const replies = [[200, trialled], [422, { error: { code: 'SQL_INVALID', details: [{ field: 'detail', message: 'line 1:8 <b>' }] } }]];
  const { page, writes } = await openPage(t, { models: { [hashes.draft]: demo() }, respond: call => call.path === 'trial' ? replies.shift()
    : call.path === 'trials' ? [200, { trials: [{ ...trialled, revision: hashes.scan, current: [] }] }] : null });
  click(page.all(node => node.attributes['data-tab'] === 'metrics')[0]);
  const card = () => page.all(node => node.attributes['data-element'] === 'shortageUnits')[0];
  assert.match(card().textContent, /此项在最近一次试算后已修改/);
  card().all(node => node.attributes.name === 'trial-dimension').forEach(input => { input.checked = input.attributes.value === 'plant_id'; });
  await click(action(card(), 'run-trial')[0]);
  assert.deepEqual(writes()[0].body, { revision: hashes.draft, kind: 'metric', id: 'shortageUnits', dimensions: ['plant_id'] });
  for (const text of ['<img src=x>', '2.0 KB', trialled.queryExecutionId]) assert.ok(card().textContent.includes(text), text);
  assert.doesNotMatch(card().textContent, /此项在最近一次试算后已修改/);
  assert.equal(page.all(node => node.tag === 'img').length, 0);

  await click(action(page, 'run-sql-trial')[0]);
  assert.equal(writes().length, 1);
  named(page, 'trial-sql').value = ' SELECT nope ';
  await click(action(page, 'run-sql-trial')[0]);
  assert.deepEqual(writes()[1].body, { revision: hashes.draft, kind: 'sql', sql: 'SELECT nope' });
  assert.match(page.textContent, /Athena 无法编译此语句.*说明：line 1:8 <b>/);

  // An unsaved edit is not what the server would run.
  click(action(card(), 'edit-item')[0]);
  card().all(node => node.tag === 'form')[0].fire('submit');
  await click(action(card(), 'run-trial')[0]);
  assert.equal(writes().length, 2);
  assert.match(card().textContent, /请先保存草稿/);
});

const metricCard = (page, id) => page.all(node => node.attributes['data-element'] === id)[0];
function openMetric(page, id) {
  click(page.all(node => node.attributes['data-tab'] === 'metrics')[0]);
  click(action(metricCard(page, id), 'edit-item')[0]);
  return metricCard(page, id).all(node => node.tag === 'form')[0];
}
const byName = (node, name) => node.all(item => item.attributes.name === name);
const dimensionBox = (form, value) => byName(form, 'dimensions').find(node => node.attributes.value === value);
const saveReply = call => call.path === 'draft' ? [200, {}] : null;

test('the measure, allowed dimensions and mandatory filters of a metric are edited in structured controls', async t => {
  const model = demo();
  const original = model.metrics.find(item => item.id === 'lowestQuotePrice');
  original.filters = [{ column: 'supplier_id', op: 'in', values: ['S1'] }];
  original.origin = 'llm';
  const { page, writes } = await openPage(t, { models: { [hashes.draft]: model }, respond: saveReply });
  click(page.all(node => node.attributes['data-tab'] === 'metrics')[0]);
  const card = () => metricCard(page, 'lowestQuotePrice');
  assert.ok(card().textContent.includes('MIN("unit_price_cny")'));
  assert.ok(card().textContent.includes('supplier_id IN ("S1")'));
  // A joined dimension names the relationship and the direction it is reached by.
  assert.match(card().textContent, /SupplierQualification\.supplier_name 经关系到达 经「报价」供应商报价 → 供应商资质（多对一，沿关系反向）/);
  // Relationships are shown with cardinality and direction, and edited on the ontology tab.
  assert.match(page.textContent, /报价 quotedBy供应商资质 → 供应商报价一对多/);
  assert.ok(page.all(node => node.tag === 'a' && node.attributes.href === '/contexts/replenishment/ontology').length);

  const form = openMetric(page, 'lowestQuotePrice');
  assert.deepEqual([named(form, 'measure-agg').value, named(form, 'measure-column').value], ['MIN', 'unit_price_cny']);
  assert.equal(byName(form, 'expression')[0].parent.parent.hidden, true);
  // A structured metric takes structured filters only.
  assert.equal(byName(form, 'filters').length, 0);
  assert.deepEqual([named(form, 'filter-column').value, named(form, 'filter-op').value, named(form, 'filter-value').value], ['supplier_id', 'in', 'S1']);
  assert.match(form.textContent, /经多对一关系到达的列.*SupplierQualification\.valid_to/);
  assert.equal(dimensionBox(form, 'SupplierQualification.supplier_name').checked, true);

  named(form, 'measure-agg').value = 'COUNT_DISTINCT';
  named(form, 'measure-column').value = 'supplier_id';
  dimensionBox(form, 'component_id').checked = false;
  dimensionBox(form, 'SupplierQualification.valid_to').checked = true;
  named(form, 'filter-op').value = 'not_in';
  named(form, 'filter-value').value = 'S1, S2';
  click(action(form, 'add-filter')[0]);
  const [, column] = byName(form, 'filter-column');
  const [, op] = byName(form, 'filter-op');
  const [, value] = byName(form, 'filter-value');
  column.value = 'SupplierQualification.valid_to';
  op.value = 'between';
  value.value = '2026-01-01, 2026-12-31';
  click(action(form, 'add-filter')[0]);
  byName(form, 'filter-column')[2].value = 'supplier_id';
  click(action(form, 'remove-filter').at(-1));
  form.fire('submit');
  assert.equal(card().all(node => node.tag === 'form').length, 0);
  await click(action(page, 'save-draft')[0]);
  const { expectedVersion, model: saved } = writes()[0].body;
  assert.equal(expectedVersion, 3);
  assert.deepEqual(saved.metrics.find(item => item.id === 'lowestQuotePrice'), { ...original, origin: 'human',
    measure: { agg: 'COUNT_DISTINCT', column: 'supplier_id' },
    dimensions: ['plant_id', 'supplier_id', 'SupplierQualification.supplier_name', 'SupplierQualification.valid_to'],
    filters: [{ column: 'supplier_id', op: 'not_in', values: ['S1', 'S2'] },
      { column: 'SupplierQualification.valid_to', op: 'between', values: ['2026-01-01', '2026-12-31'] }] });
  // Other metrics are untouched.
  assert.deepEqual(saved.metrics.filter(item => item.id !== 'lowestQuotePrice'), model.metrics.filter(item => item.id !== 'lowestQuotePrice'));
});

test('time column and grains are edited, and the metric rules are checked in place before the edit applies', async t => {
  const model = demo();
  const { page, writes } = await openPage(t, { models: { [hashes.draft]: model }, respond: saveReply });
  const form = openMetric(page, 'shortageUnits');
  assert.deepEqual([named(form, 'measure-agg').value, named(form, 'timeDimension').value, named(form, 'defaultTimeGrain').value],
    ['', 'snapshot_at_utc', 'day']);
  // Only date and timestamp columns are offered as the time column.
  assert.deepEqual(named(form, 'timeDimension').all(node => node.tag === 'option').map(node => node.attributes.value), ['', 'snapshot_at_utc']);
  const problems = () => form.all(node => node.attributes.class === 'field-problems').map(node => node.textContent).filter(Boolean);

  // From the legacy expression to a structured measure, with mistakes of each kind.
  named(form, 'measure-agg').value = 'SUM';
  named(form, 'measure-column').value = 'plant_id';
  byName(form, 'timeGrains').forEach(node => { node.checked = node.attributes.value === 'week'; });
  form.fire('submit');
  assert.deepEqual(problems(), ['度量：SUM needs a numeric column, plant_id is string', '默认粒度：day is not one of the time grains']);
  assert.match(form.textContent, /指标定义有 2 处问题/);

  named(form, 'measure-agg').value = 'MAX';
  named(form, 'measure-column').value = '';
  form.fire('submit');
  assert.match(form.textContent, /请填写度量列/);

  named(form, 'measure-agg').value = 'SUM';
  named(form, 'measure-column').value = 'available_units';
  named(form, 'filters').value = 'available_units > 0';
  named(form, 'timeDimension').value = '';
  form.fire('submit');
  assert.deepEqual(problems(), ['必带过滤第 1 项：a metric with a measure takes structured filters only',
    '时间粒度：time grains need a timeDimension默认粒度：a default time grain needs a timeDimension']);

  named(form, 'filters').value = '';
  named(form, 'timeDimension').value = 'snapshot_at_utc';
  byName(form, 'timeGrains').forEach(node => { node.checked = ['day', 'week'].includes(node.attributes.value); });
  click(action(form, 'add-filter')[0]);
  named(form, 'filter-column').value = 'available_units';
  named(form, 'filter-op').value = '>=';
  named(form, 'filter-value').value = 'ten';
  form.fire('submit');
  assert.deepEqual(problems(), ['必带过滤第 1 项：value "ten" does not fit available_units (int)']);
  named(form, 'filter-value').value = '10';
  form.fire('submit');
  await click(action(page, 'save-draft')[0]);
  const saved = writes()[0].body.model.metrics.find(item => item.id === 'shortageUnits');
  const { expression, ...rest } = model.metrics[0];
  assert.deepEqual(saved, { ...rest, measure: { agg: 'SUM', column: 'available_units' }, timeGrains: ['day', 'week'],
    filters: [{ column: 'available_units', op: '>=', value: 10 }], origin: 'human' });
});

test('metric text from the model stays inert in the display, the form and the trial controls', async t => {
  const attack = '<img src=x onerror=alert(1)>';
  const model = demo();
  model.relationships[2].label = attack;
  model.concepts[2].label = attack;
  Object.assign(model.metrics[2], { label: attack, description: attack, filters: [{ column: 'supplier_id', op: '=', value: attack }] });
  const { page } = await openPage(t, { models: { [hashes.draft]: model }, respond: saveReply });
  const form = openMetric(page, 'lowestQuotePrice');
  assert.equal(named(form, 'filter-value').value, attack);
  form.fire('submit');
  assert.ok(page.textContent.split(attack).length - 1 >= 5);
  assert.equal(page.all(node => ['img', 'script'].includes(node.tag)).length, 0);
  for (const name of ['context-metric-form.mjs', 'context-model.mjs', 'context-trial.mjs']) {
    assert.ok(!readFileSync(new URL(name, import.meta.url), 'utf8').includes('innerHTML'), name);
  }
});

test('metric trials choose dimensions, grain and time range, and explain each refusal with its code', async t => {
  const refusals = ['METRIC_NOT_FOUND', 'METRIC_DEFINITION_INVALID', 'METRIC_MIXED_BASE', 'METRIC_DIMENSION_NOT_ALLOWED',
    'METRIC_DIMENSION_UNREACHABLE', 'METRIC_AMBIGUOUS_JOIN', 'METRIC_FAN_OUT', 'METRIC_FAN_OUT_DETECTED',
    'METRIC_GRAIN_NOT_ALLOWED', 'METRIC_FILTER_INVALID'];
  const success = { ...trialled, grain: 'day', timeRange: { from: '2026-12-01', to: '2026-12-29' },
    sql: 'SELECT date_trunc(\'day\', "snapshot_at_utc") AS "snapshot_at_utc_day"' };
  const replies = [[200, success], ...refusals.map(code => [422, { error: { code,
    details: [{ field: 'detail', message: 'SupplierQualification.<b>x</b>' }, { field: 'reason', message: 'filters' }] } }])];
  const { page, writes } = await openPage(t, { models: { [hashes.draft]: demo() }, respond: call => call.path === 'trial' ? replies.shift() : null });
  click(page.all(node => node.attributes['data-tab'] === 'metrics')[0]);
  const card = () => metricCard(page, 'shortageUnits');
  assert.match(card().textContent, /指标试算由编译器生成 SQL/);
  assert.deepEqual(named(card(), 'trial-grain').all(node => node.tag === 'option').map(node => node.textContent), ['默认（日）', '日']);
  named(card(), 'trial-from').value = '2026-12-29';
  named(card(), 'trial-to').value = '2026-12-01';
  await click(action(card(), 'run-trial')[0]);
  assert.match(card().textContent, /结束日期须晚于开始日期/);
  named(card(), 'trial-from').value = '2026-12-01';
  named(card(), 'trial-to').value = '2026-12-29';
  named(card(), 'trial-grain').value = 'day';
  byName(card(), 'trial-dimension').forEach(input => { input.checked = input.attributes.value === 'plant_id'; });
  await click(action(card(), 'run-trial')[0]);
  assert.deepEqual(writes()[0].body, { revision: hashes.draft, kind: 'metric', id: 'shortageUnits', dimensions: ['plant_id'],
    grain: 'day', timeRange: { from: '2026-12-01', to: '2026-12-29' } });
  for (const text of ['查看编译 SQL', 'date_trunc(\'day\', "snapshot_at_utc")', '时间粒度日', '2026-12-01 至 2026-12-29（不含结束日期）', '<img src=x>']) {
    assert.ok(card().textContent.includes(text), text);
  }
  const titles = { METRIC_FAN_OUT: '关联会重复计数', METRIC_AMBIGUOUS_JOIN: '关联路径不唯一', METRIC_DIMENSION_NOT_ALLOWED: '维度不在允许范围内' };
  for (const code of refusals) {
    await click(action(card(), 'run-trial')[0]);
    const text = card().textContent;
    assert.ok(text.includes('错误码 ' + code), code);
    assert.ok(text.includes('说明：SupplierQualification.<b>x</b>') && text.includes('原因：filters'), code);
    assert.doesNotMatch(text, /服务暂时不可用/, code);
    if (titles[code]) assert.ok(text.includes(titles[code]), code);
  }
  assert.equal(writes().length, 1 + refusals.length);
  assert.equal(page.all(node => node.tag === 'b').length, 0);

  // A metric without a time column offers no grain or range.
  assert.equal(byName(metricCard(page, 'lowestQuotePrice'), 'trial-grain').length, 0);
  assert.match(metricCard(page, 'lowestQuotePrice').textContent, /SupplierQualification\.supplier_name 经关系/);
});

test('reviewers and quality owners read metrics, relationships and trials without edit or trial controls', async t => {
  for (const role of ['reviewer', 'quality_owner']) {
    const { page } = await openPage(t, { role, subject: 'reviewer-east', models: { [hashes.draft]: demo() },
      respond: call => call.path === 'trials' ? [200, { trials: [{ ...trialled, revision: hashes.draft, current: ['draft'] }] }] : null });
    click(page.all(node => node.attributes['data-tab'] === 'metrics')[0]);
    for (const hook of ['edit-item', 'confirm-item', 'run-trial', 'run-sql-trial', 'save-draft', 'add-filter']) {
      assert.equal(action(page, hook).length, 0, role + ' ' + hook);
    }
    assert.equal(page.all(node => node.tag === 'form' || ['measure-agg', 'trial-grain'].includes(node.attributes.name)).length, 0, role);
    assert.match(page.textContent, /最近一次试算/);
    assert.match(page.textContent, /报价 quotedBy供应商资质 → 供应商报价一对多/);
    assert.ok(page.textContent.includes('MIN("unit_price_cny")'));
  }
});
