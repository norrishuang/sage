import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { action, click, Element, installDocument, named, until } from '../test-support/fake-dom.mjs';
import { launch } from '../test-support/ui-harness.mjs';
import { ontologyTab } from './context-ontology.mjs';
import { serveUi } from './static.mjs';

installDocument();

const demo = () => JSON.parse(readFileSync(new URL('../../../fixtures/demo/replenishment/semantic-model.json', import.meta.url)));
const revision = 'a'.repeat(64);
const id = '6f1c2d3e-4b5a-4c6d-8e7f-0123456789ab';
const attack = '<img src=x onerror=alert(1)>';
const at = (page, name, value) => page.all(node => node.attributes[name] === value)[0];
const panelOf = page => page.all(node => node.tag === 'section' && node.textContent.startsWith('AI 建议'))[0];

const suggestion = (fields = {}) => ({ id, status: 'pending', stale: false, intent: '补充同义词', rationale: '常用叫法' + attack, revision,
  version: 3, createdBy: { issuer: 'idp', subject: 'editor-east' }, createdAt: '2026-12-29T08:00:00.000Z', model: 'deepseek-chat',
  counts: { items: 3, valid: 2 }, warnings: [],
  items: [
    { index: 0, op: { op: 'addSynonym', target: { concept: 'BomEntry' }, synonym: '用料' }, reason: attack, valid: true, summary: '为 BomEntry 添加同义词「用料」' },
    { index: 1, op: { op: 'deleteConcept', id: 'Nobody' }, valid: false, errors: ['deleteConcept: concept Nobody does not exist'] },
    { index: 2, op: { op: 'addSynonym', target: { concept: 'SupplierQuote' }, synonym: '报价单' }, valid: true, summary: '为 SupplierQuote 添加同义词「报价单」' }
  ], ...fields });

async function open(t, { role = 'editor', list = [], detail = suggestion(), respond = () => null } = {}) {
  const data = { configured: true, databases: ['sage_demo'], version: 3, draft: { revision, version: 3 }, review: null, approved: null,
    scans: [], history: [] };
  const session = await launch(t, { subject: role === 'editor' ? 'editor-east' : 'reviewer-east', base: '/v1/contexts/replenishment/',
    respond: call => respond(call) ?? (call.path === 'semantic' ? [200, data]
      : call.path.endsWith('/coverage') ? [200, { counts: { questions: 0, covered: 0, partial: 0, uncovered: 0 }, rate: null, questions: [] }]
      : call.path.startsWith('semantic/revisions/') ? [200, { model: demo() }]
        : call.path === 'semantic/ontology/suggestions' && call.method === 'GET' ? [200, { revision, version: 3, suggestions: list }]
          : call.path === 'semantic/ontology/suggestions/' + id ? [200, { suggestion: detail }] : null) });
  const page = new Element('main');
  page.append(...await ontologyTab({ id: 'replenishment', name: '补货', grants: [{ role, plants: ['EAST'] }] }, session.actions));
  return { ...session, page };
}

test('a pending suggestion shows its items, and the picked valid ones are applied', async t => {
  const { page, writes, events } = await open(t, { list: [{ ...suggestion(), items: undefined }],
    respond: call => call.path.endsWith('/apply') ? [200, { version: 4, suggestion: { ...suggestion(), status: 'applied' } }] : null });
  const area = at(page, 'data-suggestion', id);
  assert.ok(area);
  assert.match(area.textContent, /待确认.*补充同义词/);
  assert.ok(area.textContent.includes(attack));
  assert.equal(page.all('img').length, 0);
  assert.match(area.textContent, /共 3 项，2 项通过校验/);
  const boxes = named(area, 'suggestion-item');
  assert.deepEqual(boxes.map(box => [box.checked, box.disabled]), [[true, false], [false, true], [true, false]]);
  assert.match(at(area, 'data-item', '1').textContent, /未通过校验.*concept Nobody does not exist/);
  boxes[2].checked = false;
  await click(action(area, 'apply-suggestion')[0]);
  const [call] = writes();
  assert.deepEqual([call.path, call.body.expectedVersion, call.body.items], ['semantic/ontology/suggestions/' + id + '/apply', 3, [0]]);
  assert.match(call.body.operationId, /^[a-f0-9-]{36}$/);
  assert.deepEqual(events, [['refresh', '已将 1 项 AI 修改应用到草稿，可在编辑历史中撤销。']]);
  boxes[0].checked = false;
  await click(action(area, 'apply-suggestion')[0]);
  assert.match(area.textContent, /请至少勾选一项/);
  assert.equal(writes().length, 1);
  let status;
  assert.equal(serveUi({ method: 'GET' }, { writeHead: value => { status = value; }, end() {} }, '/sage-ui/context-ontology-suggest.mjs'), true);
  assert.equal(status, 200);
});

test('an editor asks for a suggestion and can discard it; readers see no panel', async t => {
  const replies = [[504, { error: { code: 'MODEL_TIMEOUT', message: 'x' } }], [200, { suggestion: suggestion() }]];
  const { page, writes } = await open(t, { respond: call => call.method !== 'POST' ? null
    : call.path === 'semantic/ontology/suggestions' ? replies.shift()
      : call.path.endsWith('/discard') ? [200, { suggestion: { ...suggestion(), items: undefined, status: 'discarded' } }] : null });
  const panel = panelOf(page);
  assert.match(panel.textContent, /不会读取样例值或数据行/);
  assert.equal(at(page, 'data-suggestion', id), undefined);
  await click(action(panel, 'suggest-ontology')[0]);
  assert.match(panel.textContent, /请描述想要的修改/);
  named(panel, 'intent')[0].value = '  补充同义词 ';
  await click(action(panel, 'suggest-ontology')[0]);
  assert.match(panel.textContent, /模型响应超时/);
  await click(action(panel, 'suggest-ontology')[0]);
  const [first, second] = writes();
  assert.deepEqual([first.body.intent, first.body.expectedVersion], ['补充同义词', 3]);
  // A retry of the same input keeps its operation ID, so the server can replay it.
  assert.equal(second.body.operationId, first.body.operationId);
  await until(() => at(page, 'data-suggestion', id));
  assert.equal(named(panel, 'intent')[0].value, '');

  await click(action(panel, 'discard-suggestion')[0]);
  assert.equal(writes()[2].path, 'semantic/ontology/suggestions/' + id + '/discard');
  const area = at(page, 'data-suggestion', id);
  assert.equal(area.attributes['data-status'], 'discarded');
  assert.match(area.textContent, /已丢弃/);
  assert.equal(action(area, 'apply-suggestion').length, 0);
  assert.ok(named(area, 'suggestion-item').every(box => box.disabled));

  const reader = await open(t, { role: 'reviewer', list: [suggestion()] });
  assert.equal(panelOf(reader.page), undefined);
  assert.equal(reader.calls.filter(call => call.path.startsWith('semantic/ontology/suggestions')).length, 0);
});

test('a stale suggestion must be checked again before it applies, and unsaved edits block it', async t => {
  const { page, writes } = await open(t, { list: [suggestion({ stale: true })], detail: suggestion({ stale: true }),
    respond: call => call.path.endsWith('/check') ? [200, { suggestion: suggestion({ revision: 'b'.repeat(64) }) }] : null });
  let area = at(page, 'data-suggestion', id);
  assert.ok(at(area, 'data-stale', ''));
  assert.equal(action(area, 'apply-suggestion').length, 0);
  assert.ok(named(area, 'suggestion-item').every(box => box.disabled && !box.checked));
  await click(action(area, 'check-suggestion')[0]);
  assert.deepEqual([writes()[0].path, writes()[0].body.expectedVersion], ['semantic/ontology/suggestions/' + id + '/check', 3]);
  area = at(page, 'data-suggestion', id);
  assert.equal(action(area, 'check-suggestion').length, 0);
  // An unsaved edit in the editor would be lost on reload, so applying waits for it.
  await click(at(page, 'data-node', 'BomEntry'));
  named(at(page, 'data-form', 'edit-concept'), 'label')[0].value = '物料清单（改）';
  await click(action(area, 'apply-suggestion')[0]);
  assert.match(area.textContent, /未应用的修改/);
  assert.equal(writes().length, 1);
});
