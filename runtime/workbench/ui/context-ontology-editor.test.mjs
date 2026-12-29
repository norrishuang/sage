import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { applyInverse, applyOperations, inverseOf } from '../semantic/ontology-ops.mjs';
import { action, click, Element, installDocument, named, until } from '../test-support/fake-dom.mjs';
import { launch } from '../test-support/ui-harness.mjs';
import { ontologyTab } from './context-ontology.mjs';
import { describeDetail } from './context-ontology-editor.mjs';
import { conceptOps, relationshipOps } from './context-ontology-inspector.mjs';
import { serveUi } from './static.mjs';

installDocument();

const demo = () => JSON.parse(readFileSync(new URL('../../../fixtures/demo/replenishment/semantic-model.json', import.meta.url)));
const attack = '<img src=x onerror=alert(1)>';
const have = (page, name) => page.all(node => node.attributes[name] !== undefined);
const at = (page, name, value) => have(page, name).find(node => node.attributes[name] === value);
const form = (page, name) => at(page, 'data-form', name);
const pick = (node, value) => { node.value = value; return node.fire('change'); };
const revision = version => version.toString(16).padEnd(64, 'a');

// The ops API as the service runs it: the real operations, their inverses, and undo and redo stacks with the draft.
function backend(model, { version = 3, approved = false } = {}) {
  const state = { model, version, undo: [], redo: [], changes: new Map(), sequence: 0 };
  const conflict = [409, { error: { code: 'REVISION_CONFLICT' } }];
  const write = (next, via) => {
    state.model = next;
    state.version += 1;
    return { draft: { revision: revision(state.version), version: state.version, via }, version: state.version };
  };
  function change(via, { operationId, expectedVersion, ops }) {
    if (expectedVersion !== state.version) return conflict;
    try {
      if (via === 'ops') {
        const { model: next, summary, warnings } = applyOperations(state.model, ops);
        const id = (++state.sequence).toString(16).padStart(64, '0');
        state.changes.set(id, { ops, inverse: inverseOf(state.model, next), summary, warnings });
        state.undo.push({ change: id, actor: { issuer: 'local', subject: 'editor-east' }, at: '2026-12-29T04:00:00.000Z', count: ops.length,
          summary: summary.slice(0, 5) });
        state.redo.length = 0;
        return [200, { ...write(next, via), change: { id, summary, warnings } }];
      }
      const [from, to] = via === 'undo' ? [state.undo, state.redo] : [state.redo, state.undo];
      const entry = from.at(-1);
      if (!entry) return [409, { error: { code: 'ONTOLOGY_HISTORY_EMPTY' } }];
      const recorded = state.changes.get(entry.change);
      const next = via === 'undo' ? applyInverse(state.model, recorded.inverse) : applyOperations(state.model, recorded.ops).model;
      to.push(from.pop());
      return [200, { ...write(next, via), change: { id: entry.change, summary: recorded.summary, warnings: recorded.warnings } }];
    } catch (error) {
      assert.ok(operationId);
      return [error.code === 'REVISION_CONFLICT' ? 409 : 422, { error: { code: error.code, details: error.details } }];
    }
  }
  return {
    state,
    respond(call) {
      const { path } = call;
      if (path === 'semantic') {
        return [200, { configured: true, databases: ['sage_demo'], version: state.version, review: null, scans: [], history: [],
          draft: state.version > 3 || !approved ? { revision: revision(state.version), version: state.version } : null,
          approved: approved ? { revision: 'c'.repeat(64) } : null }];
      }
      if (path.endsWith('/coverage')) return [200, { counts: { questions: 0, covered: 0, partial: 0, uncovered: 0 }, rate: null, questions: [] }];
      if (path.startsWith('semantic/revisions/')) return [200, { model: state.model }];
      if (path === 'semantic/ontology/history') {
        return [200, { revision: revision(state.version), version: state.version, undo: state.undo.toReversed(), redo: state.redo.toReversed() }];
      }
      const detail = /^semantic\/ontology\/history\/([0-9a-f]{64})$/.exec(path);
      if (detail) return [200, { change: { id: detail[1], summary: state.changes.get(detail[1]).summary } }];
      const via = /^semantic\/ontology\/(ops|undo|redo)$/.exec(path)?.[1];
      return via && call.method === 'POST' ? change(via, call.body) : null;
    }
  };
}

async function open(t, { role = 'editor', model = demo(), respond, ...options } = {}) {
  const server = backend(model, options);
  const session = await launch(t, { subject: role === 'editor' ? 'editor-east' : 'reviewer-east', base: '/v1/contexts/replenishment/',
    respond: call => respond?.(call, server) ?? server.respond(call) });
  const page = new Element('main');
  page.append(...await ontologyTab({ id: 'replenishment', name: '补货', grants: [{ role, plants: ['EAST'] }] }, session.actions));
  const posts = () => session.writes().map(call => [call.path.replace('semantic/ontology/', ''), call.body]);
  // The writes are done and the page shows the draft they led to.
  const settled = count => until(() => session.writes().length === count && !page.textContent.includes('正在')
    && page.textContent.includes('草稿 ' + revision(server.state.version).slice(0, 12)));
  return { ...session, page, server, posts, settled };
}
const inspector = page => page.all(node => node.attributes.class === 'ontology-inspector')[0];
const choose = (page, kind, id) => click(at(page, kind === 'concept' ? 'data-node' : 'data-edge-choice', id));

test('operation lists contain only what the form changed, and server details read in Chinese', () => {
  const { concepts: [inventory], relationships: [used] } = demo();
  const properties = inventory.properties.map(item => ({ ...item }));
  assert.deepEqual(conceptOps(inventory, { label: inventory.label, description: inventory.description ?? '', synonyms: inventory.synonyms, key: inventory.key,
    labelColumn: inventory.labelColumn, properties }), []);
  properties[0] = { ...properties[0], column: 'plant_name', synonyms: ['厂'] };
  properties.splice(1, 1);
  properties.push({ id: 'snapshotKey', label: '快照编号', column: 'inventory_snapshot_id', description: '', synonyms: [] });
  assert.deepEqual(conceptOps(inventory, { label: '库存', description: '说明', synonyms: [], key: ['inventory_snapshot_id', 'plant_id'],
    labelColumn: '', properties }), [
    { op: 'updateConcept', id: 'InventoryPosition', label: '库存', description: '说明', synonyms: null, key: ['inventory_snapshot_id', 'plant_id'],
      labelColumn: null },
    { op: 'unmapProperty', concept: 'InventoryPosition', id: 'component' },
    { op: 'mapProperty', concept: 'InventoryPosition', id: 'plant', synonyms: ['厂'], column: 'plant_name' },
    { op: 'mapProperty', concept: 'InventoryPosition', id: 'snapshotKey', label: '快照编号', column: 'inventory_snapshot_id' }]);
  assert.deepEqual(relationshipOps(used, { label: used.label, description: '', synonyms: [], from: used.from, to: used.to,
    cardinality: 'many-to-many', join: used.join }), [{ op: 'updateRelationship', id: 'usedInProduct', cardinality: 'many-to-many' }]);
  assert.equal(describeDetail('/ops/1 mergeConcepts: concept Nobody does not exist'), '第 2 项（合并概念）：concept Nobody does not exist');
  assert.equal(describeDetail('/ops/0/concept/id must match pattern'), '第 1 项 /concept/id：must match pattern');
  assert.equal(describeDetail('plain'), 'plain');
  for (const name of ['context-ontology-editor', 'context-ontology-inspector']) {
    let status;
    assert.equal(serveUi({ method: 'GET' }, { writeHead: value => { status = value; }, end() {} }, '/sage-ui/' + name + '.mjs'), true);
    assert.equal(status, 200);
  }
});

test('readers see the read-only page; editors get the toolbar, the inspector and the history', async t => {
  const reader = await open(t, { role: 'reviewer', approved: true });
  assert.equal(have(reader.page, 'data-action').length, 0);
  assert.equal(at(reader.page, 'role', 'toolbar'), undefined);
  assert.equal(have(reader.page, 'data-edge-choice').length, 0);
  assert.ok(!reader.calls.some(call => call.path.startsWith('semantic/ontology/')));
  await choose(reader.page, 'concept', 'BomEntry');
  assert.equal(form(reader.page, 'edit-concept'), undefined);

  const { page, calls } = await open(t);
  assert.ok(calls.some(call => call.path === 'semantic/ontology/history'));
  assert.ok(at(page, 'role', 'toolbar'));
  assert.match(page.textContent, /每次修改立即写入草稿/);
  assert.match(page.textContent, /暂无可撤销的编辑/);
  for (const name of ['undo', 'redo', 'merge-concept', 'delete-item']) assert.equal(action(page, name)[0].disabled, true, name);
  assert.equal(action(page, 'add-concept')[0].disabled, false);
  assert.equal(have(page, 'data-edge-choice').length, demo().relationships.length);
  assert.match(inspector(page).textContent, /在关系图中选择概念或关系/);
});

test('the inspector edits a concept with one change, keeps it selected and blocks leaving with unapplied input', async t => {
  const { page, posts, settled, server } = await open(t);
  await choose(page, 'concept', 'InventoryPosition');
  assert.equal(at(page, 'data-node', 'InventoryPosition').attributes['aria-pressed'], 'true');
  let edit = form(page, 'edit-concept');
  await click(action(edit, 'apply-edit')[0]);
  assert.match(edit.textContent, /没有需要应用的修改/);
  named(edit, 'label')[0].value = ' ';
  await click(action(edit, 'apply-edit')[0]);
  assert.match(edit.textContent, /请输入名称/);
  named(edit, 'label')[0].value = '库存';
  // Unapplied input stays until it is applied or reverted.
  await choose(page, 'concept', 'BomEntry');
  assert.match(page.textContent, /请先应用或还原检查器中未应用的修改/);
  assert.equal(at(page, 'data-node', 'InventoryPosition').attributes['aria-pressed'], 'true');

  named(edit, 'synonyms')[0].value = '存货\n存货\n stock ';
  named(edit, 'labelColumn')[0].value = '';
  named(edit, 'propertyColumn')[0].value = 'plant_name';
  click(action(edit, 'add-property')[0]);
  named(edit, 'propertyId')[0].value = 'Bad';
  await click(action(edit, 'apply-edit')[0]);
  assert.match(edit.textContent, /属性标识须以小写字母开头/);
  named(edit, 'propertyId')[0].value = 'snapshotKey';
  named(edit, 'propertyLabel').at(-1).value = '快照编号';
  named(edit, 'propertyColumn').at(-1).value = 'plant_name';
  await click(action(edit, 'apply-edit')[0]);
  assert.match(edit.textContent, /列 plant_name 同时映射到属性 plant 和 snapshotKey/);
  named(edit, 'propertyColumn').at(-1).value = 'inventory_snapshot_id';
  click(action(at(edit, 'data-property', 'component'), 'remove-property')[0]);
  await click(action(edit, 'apply-edit')[0]);
  await settled(1);
  assert.deepEqual(posts(), [['ops', { operationId: posts()[0][1].operationId, expectedVersion: 3, ops: [
    { op: 'updateConcept', id: 'InventoryPosition', label: '库存', synonyms: ['存货', 'stock'], labelColumn: null },
    { op: 'unmapProperty', concept: 'InventoryPosition', id: 'component' },
    { op: 'mapProperty', concept: 'InventoryPosition', id: 'plant', column: 'plant_name' },
    { op: 'mapProperty', concept: 'InventoryPosition', id: 'snapshotKey', label: '快照编号', column: 'inventory_snapshot_id' }] }]]);
  assert.match(at(page, 'data-notice', '').textContent, /已应用：修改概念 InventoryPosition 的标签、同义词、标签列；取消 InventoryPosition.component/);
  // The page shows the new draft with the same concept selected, and the change in the history.
  assert.match(page.textContent, /草稿 4aaaaaaaaaaa/);
  assert.equal(at(page, 'data-node', 'InventoryPosition').attributes['aria-pressed'], 'true');
  edit = form(page, 'edit-concept');
  assert.equal(named(edit, 'label')[0].value, '库存');
  assert.equal(server.state.model.concepts[0].origin, 'human');
  assert.match(at(page, 'data-history', 'undo').textContent, /修改概念 InventoryPosition.*inventory_snapshot_id.*editor-east · 2026年12月29日/);
  assert.equal(action(page, 'undo')[0].disabled, false);
  assert.match(action(page, 'undo')[0].attributes.title, /^撤销：修改概念/);

  // Reverting brings the stored values back, and then another element can be chosen.
  named(edit, 'label')[0].value = '其他';
  click(action(edit, 'cancel-edit')[0]);
  assert.equal(named(form(page, 'edit-concept'), 'label')[0].value, '库存');
  await choose(page, 'concept', 'BomEntry');
  assert.ok(at(page, 'data-inspect', 'concept').attributes['data-concept'] === 'BomEntry');
});

test('a relationship is chosen on the graph or in the list, edited and confirmed', async t => {
  const model = demo();
  model.relationships[2].origin = 'llm';
  model.relationships[2].label = attack;
  const { page, posts, settled } = await open(t, { model });
  assert.ok(page.textContent.includes(attack));
  assert.equal(page.all('img').length, 0);
  await choose(page, 'relationship', 'usedInProduct');
  assert.equal(at(page, 'data-edge', 'usedInProduct').attributes['data-selected'], 'true');
  assert.equal(at(page, 'data-edge-choice', 'usedInProduct').attributes['aria-pressed'], 'true');
  const edit = form(page, 'edit-relationship');
  assert.equal(action(edit, 'confirm-item').length, 0);
  named(edit, 'cardinality')[0].value = 'many-to-many';
  named(edit, 'joinTo')[1].value = '';
  await click(action(edit, 'apply-edit')[0]);
  assert.match(edit.textContent, /请选择连接列/);
  named(edit, 'joinTo')[1].value = 'component_id';
  await click(action(edit, 'apply-edit')[0]);
  await settled(1);
  assert.deepEqual(posts()[0][1].ops, [{ op: 'updateRelationship', id: 'usedInProduct', cardinality: 'many-to-many' }]);
  click(at(page, 'data-view', 'list'));
  await click(at(page, 'data-choose', 'relationship:quotedBy'));
  assert.equal(at(page, 'data-choose', 'relationship:quotedBy').attributes['aria-pressed'], 'true');
  await click(action(form(page, 'edit-relationship'), 'confirm-item')[0]);
  await settled(2);
  assert.deepEqual(posts()[1][1].ops, [{ op: 'updateRelationship', id: 'quotedBy', label: attack }]);
  assert.match(at(page, 'data-notice', '').textContent, /已应用：修改关系 quotedBy 的标签/);
  assert.ok(at(page, 'data-choose', 'relationship:quotedBy').textContent.includes(attack));
  assert.equal(page.all('img').length, 0);
  // The list view and the selection survive the redraw.
  assert.equal(at(page, 'data-choose', 'relationship:quotedBy').attributes['aria-pressed'], 'true');
  assert.equal(action(form(page, 'edit-relationship'), 'confirm-item').length, 0);
});

test('the toolbar adds concepts and relationships, merges and deletes', async t => {
  const { page, posts, settled, server } = await open(t);
  await click(action(page, 'add-concept')[0]);
  let add = form(page, 'add-concept');
  named(add, 'conceptId')[0].value = 'stock';
  await click(action(add, 'apply-add-concept')[0]);
  assert.match(add.textContent, /概念标识须以大写字母开头/);
  named(add, 'conceptId')[0].value = 'BomEntry';
  await click(action(add, 'apply-add-concept')[0]);
  assert.match(add.textContent, /概念标识 BomEntry 已存在/);
  named(add, 'conceptId')[0].value = 'Product';
  named(add, 'label')[0].value = '成品';
  await click(action(add, 'apply-add-concept')[0]);
  assert.match(add.textContent, /请选择来源表/);
  await pick(named(add, 'source')[0], 'bill-of-materials');
  await click(action(add, 'apply-add-concept')[0]);
  assert.match(add.textContent, /请选择主键列/);
  named(add, 'key')[0].value = 'product_id';
  named(add, 'labelColumn')[0].value = 'product_name';
  // Choosing on the graph would lose the form.
  await choose(page, 'concept', 'BomEntry');
  assert.match(page.textContent, /请先应用或还原/);
  await click(action(add, 'apply-add-concept')[0]);
  await settled(1);
  assert.deepEqual(posts()[0][1].ops, [{ op: 'addConcept', concept: { id: 'Product', label: '成品', source: 'bill-of-materials', key: ['product_id'],
    labelColumn: 'product_name' } }]);
  await until(() => at(page, 'data-node', 'Product')?.attributes['aria-pressed'] === 'true');

  // A new relationship starts at the selected concept.
  await click(action(page, 'add-relationship')[0]);
  add = form(page, 'add-relationship');
  assert.equal(named(add, 'from')[0].value, 'Product');
  named(add, 'relationshipId')[0].value = 'madeFrom';
  named(add, 'label')[0].value = '由…组成';
  await pick(named(add, 'to')[0], 'BomEntry');
  await click(action(add, 'apply-add-relationship')[0]);
  assert.match(add.textContent, /请选择连接列/);
  named(add, 'joinFrom')[0].value = 'product_id';
  named(add, 'joinTo')[0].value = 'product_id';
  await click(action(add, 'apply-add-relationship')[0]);
  await settled(2);
  assert.deepEqual(posts()[1][1].ops, [{ op: 'addRelationship', relationship: { id: 'madeFrom', label: '由…组成', from: 'Product', to: 'BomEntry',
    cardinality: 'many-to-one', join: [{ from: 'product_id', to: 'product_id' }] } }]);
  await until(() => at(page, 'data-edge-choice', 'madeFrom')?.attributes['aria-pressed'] === 'true');

  // Merging Product into BomEntry keeps BomEntry selected and reports what was dropped.
  await choose(page, 'concept', 'Product');
  await click(action(page, 'merge-concept')[0]);
  const merge = form(page, 'merge-concept');
  assert.ok(!named(merge, 'into')[0].childNodes.some(option => option.attributes.value === 'Product'));
  await click(action(merge, 'apply-merge')[0]);
  assert.match(merge.textContent, /请选择要并入的概念/);
  named(merge, 'into')[0].value = 'BomEntry';
  await click(action(merge, 'apply-merge')[0]);
  await settled(3);
  assert.deepEqual(posts()[2][1].ops, [{ op: 'mergeConcepts', from: 'Product', into: 'BomEntry' }]);
  await until(() => at(page, 'data-node', 'BomEntry')?.attributes['aria-pressed'] === 'true');
  assert.equal(at(page, 'data-node', 'Product'), undefined);
  assert.ok(server.state.model.concepts.find(item => item.id === 'BomEntry').synonyms.includes('成品'));

  // A concept with relationships is deleted only together with them.
  await click(action(page, 'delete-item')[0]);
  const remove = form(page, 'delete-item');
  assert.match(remove.textContent, /同时删除 2 个相关关系/);
  await click(action(remove, 'apply-delete')[0]);
  assert.match(remove.textContent, /请勾选同时删除这些关系/);
  named(remove, 'cascade')[0].checked = true;
  await click(action(remove, 'apply-delete')[0]);
  await settled(4);
  assert.deepEqual(posts()[3][1].ops, [{ op: 'deleteConcept', id: 'BomEntry', cascade: true }]);
  await until(() => !at(page, 'data-node', 'BomEntry'));
  assert.match(inspector(page).textContent, /在关系图中选择概念或关系/);

  await choose(page, 'relationship', 'quotedBy');
  await click(action(page, 'delete-item')[0]);
  await click(action(form(page, 'delete-item'), 'apply-delete')[0]);
  await settled(5);
  assert.deepEqual(posts()[4][1].ops, [{ op: 'deleteRelationship', id: 'quotedBy' }]);
});

test('a rejected change is shown in place with its code, and a conflict offers to reload', async t => {
  let reply;
  const { page, events } = await open(t, { respond: call => call.path === 'semantic/ontology/ops' ? reply : null });
  await choose(page, 'concept', 'BomEntry');
  const edit = form(page, 'edit-concept');
  named(edit, 'label')[0].value = '用料';
  reply = [422, { error: { code: 'ONTOLOGY_OPS_INVALID', details: ['/ops/0 updateConcept: column ' + attack + ' does not exist'] } }];
  await click(action(edit, 'apply-edit')[0]);
  assert.match(edit.textContent, /本体编辑未通过校验.*没有做任何修改.*错误码 ONTOLOGY_OPS_INVALID/);
  assert.ok(edit.textContent.includes('第 1 项（修改概念）：column ' + attack + ' does not exist'));
  assert.equal(page.all('img').length, 0);
  // The input stays for another try.
  assert.equal(named(edit, 'label')[0].value, '用料');

  reply = [409, { error: { code: 'REVISION_CONFLICT' } }];
  await click(action(edit, 'apply-edit')[0]);
  assert.match(edit.textContent, /已保存的修订已更新.*错误码 REVISION_CONFLICT.*其他人已修改草稿/);
  click(action(edit, 'reload')[0]);
  assert.deepEqual(events, [['refresh', undefined]]);
});

test('undo, redo and going back several steps from the history', async t => {
  const { page, posts, settled, server, calls } = await open(t);
  const rename = async (id, label) => {
    await choose(page, 'concept', id);
    named(form(page, 'edit-concept'), 'label')[0].value = label;
    await click(action(form(page, 'edit-concept'), 'apply-edit')[0]);
  };
  await rename('BomEntry', '一');
  await settled(1);
  await rename('BomEntry', '二');
  await settled(2);
  await rename('SupplierQuote', '三');
  await settled(3);
  assert.equal(at(page, 'data-history', 'undo').childNodes.length, 3);
  const label = id => server.state.model.concepts.find(item => item.id === id).label;

  await click(action(page, 'undo')[0]);
  await settled(4);
  assert.equal(label('SupplierQuote'), '供应商报价');
  assert.match(at(page, 'data-notice', '').textContent, /已撤销：修改概念 SupplierQuote 的标签/);
  assert.equal(action(page, 'redo')[0].disabled, false);
  await click(action(page, 'redo')[0]);
  await settled(5);
  assert.equal(at(page, 'data-history', 'redo'), undefined);
  assert.equal(label('SupplierQuote'), '三');

  // Back to before the first rename: three undo requests, each with the version the previous one returned.
  const back = action(at(page, 'data-history', 'undo'), 'undo-to');
  assert.deepEqual(back.map(item => item.textContent), ['撤销此步', '撤销到此处（2 步）', '撤销到此处（3 步）']);
  await click(back[2]);
  await settled(8);
  assert.deepEqual(posts().slice(5).map(([path, body]) => [path, body.expectedVersion]), [['undo', 8], ['undo', 9], ['undo', 10]]);
  assert.deepEqual([label('BomEntry'), label('SupplierQuote')], ['物料清单条目', '供应商报价']);
  assert.match(at(page, 'data-notice', '').textContent, /已撤销：修改概念 SupplierQuote 的标签；修改概念 BomEntry 的标签；修改概念 BomEntry 的标签/);
  assert.equal(action(page, 'undo')[0].disabled, true);
  assert.deepEqual(action(at(page, 'data-history', 'redo'), 'redo-to').map(item => item.textContent),
    ['重做此步', '重做到此处（2 步）', '重做到此处（3 步）']);
  await click(action(at(page, 'data-history', 'redo'), 'redo-to')[1]);
  await settled(10);
  assert.equal(label('BomEntry'), '二');

  // A run that stops midway says how far it got.
  server.state.undo.splice(0, 1);
  await click(action(at(page, 'data-history', 'undo'), 'undo-to')[1]);
  await until(() => page.textContent.includes('已撤销 1 步，其余未完成'));
  assert.equal(posts().length, 12);
  assert.match(page.textContent, /没有可撤销或重做的编辑.*错误码 ONTOLOGY_HISTORY_EMPTY/);
  // Each change redraws the tab with the history read again.
  assert.equal(calls.filter(call => call.path === 'semantic/ontology/history').length, 8);
});

test('long changes show all their lines on request', async t => {
  const { page, server } = await open(t);
  const summary = Array.from({ length: 7 }, (_, index) => '第 ' + index + ' 行');
  const id = 'f'.repeat(64);
  server.state.changes.set(id, { summary });
  server.state.undo.push({ change: id, actor: 'editor-east', at: '2026-12-29T04:00:00.000Z', count: 7, summary: summary.slice(0, 5) });
  const again = await open(t, { respond: call => server.respond(call) });
  await click(action(again.page, 'change-detail')[0]);
  await until(() => again.page.textContent.includes('第 6 行'));
  assert.match(at(again.page, 'data-change', id).textContent, /第 4 行，等 7 项/);
  assert.equal(page.all('img').length, 0);
});
