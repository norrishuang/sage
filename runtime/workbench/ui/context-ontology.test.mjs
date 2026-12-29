import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { importOntology } from '../semantic/ontology-import.mjs';
import { checkSemanticModel } from '../semantic/model.mjs';
import { action, click, Element, installDocument, named, until } from '../test-support/fake-dom.mjs';
import { launch, rawWrite } from '../test-support/ui-harness.mjs';
import { layout } from './context-ontology-graph.mjs';
import { ontologyTab } from './context-ontology.mjs';
import { serveUi } from './static.mjs';

installDocument();

const demo = () => JSON.parse(readFileSync(new URL('../../../fixtures/demo/replenishment/semantic-model.json', import.meta.url)));
const revisions = { draft: 'a'.repeat(64), approved: 'c'.repeat(64) };
const attack = '<img src=x onerror=alert(1)>';
const have = (page, name) => page.all(node => node.attributes[name] !== undefined);
const at = (page, name, value) => have(page, name).find(node => node.attributes[name] === value);
const pick = (node, value) => { node.value = value; return node.fire('change'); };
const form = (page, name) => at(page, 'data-form', name);

async function open(t, { role = 'editor', subject = 'editor-east', model = demo(), state = {}, respond = () => null } = {}) {
  const data = { configured: true, databases: ['sage_demo'], version: 3, draft: { revision: revisions.draft, version: 3 }, review: null, approved: null,
    scans: [], history: [], ...state };
  const current = { model, data };
  const session = await launch(t, { subject, base: '/v1/contexts/replenishment/', respond: call => respond(call, current)
    ?? (call.path === 'semantic' ? [200, current.data] : call.path.startsWith('semantic/revisions/') ? [200, { model: current.model }] : null) });
  const page = new Element('main');
  page.append(...await ontologyTab({ id: 'replenishment', name: '补货', grants: [{ role, plants: ['EAST'] }] }, session.actions));
  return { ...session, page, current };
}

test('the graph layout is deterministic and keeps concepts apart', () => {
  const { concepts, relationships } = demo();
  const plan = layout(concepts, relationships);
  assert.deepEqual(layout(concepts.toReversed(), relationships), { ...plan });
  const many = Array.from({ length: 40 }, (_, i) => ({ id: 'C' + i }));
  const edges = [...Array.from({ length: 25 }, (_, i) => ({ id: 'e' + i, label: 'x', from: 'C0', to: 'C' + (i + 1) })),
    { id: 'self', label: 'x', from: 'C1', to: 'C1' }, { id: 'back', label: 'x', from: 'C1', to: 'C0' }, { id: 'gone', label: 'x', from: 'C1', to: 'Nope' }];
  const { nodes, edges: lines, width, height } = layout(many, edges);
  assert.equal(nodes.length, 40);
  assert.equal(lines.length, 27);
  assert.equal(new Set(lines.map(line => line.path)).size, 27);
  for (const [index, a] of nodes.entries()) {
    assert.ok(a.x >= 0 && a.y >= 0 && a.x + a.width <= width && a.y + a.height <= height, a.id);
    for (const b of nodes.slice(index + 1)) {
      assert.ok(a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y, a.id + ' overlaps ' + b.id);
    }
  }
  assert.equal(layout([], []).nodes.length, 0);
  for (const name of ['context-ontology', 'context-ontology-graph', 'context-ontology-import']) {
    let status;
    assert.equal(serveUi({ method: 'GET' }, { writeHead: value => { status = value; }, end() {} }, '/sage-ui/' + name + '.mjs'), true);
    assert.equal(status, 200);
  }
});

test('the graph opens a concept with its column mappings, and readers can only view and export', async t => {
  const model = demo();
  model.concepts[1].label = attack;
  const { page } = await open(t, { role: 'reviewer', subject: 'reviewer-east', model, state: { approved: { revision: revisions.approved } } });
  assert.match(page.textContent, /已生效修订 cccccccccccc/);
  assert.equal(have(page, 'data-node').length, model.concepts.length);
  assert.equal(have(page, 'data-edge').length, model.relationships.length);
  const node = at(page, 'data-node', 'InventoryPosition');
  assert.equal(node.namespaceURI, 'http://www.w3.org/2000/svg');
  await node.fire('keydown', { key: 'Enter' });
  assert.equal(at(page, 'data-node', 'InventoryPosition').attributes['aria-pressed'], 'true');
  const card = at(page, 'data-concept', 'InventoryPosition');
  assert.match(card.textContent, /组件库存头寸.*sage_demo\.inventory_snapshot.*inventory_snapshot_id.*工厂 plantplant_id/);
  click(at(page, 'data-view', 'list'));
  assert.equal(have(page, 'data-concept').length, model.concepts.length);
  assert.ok(page.textContent.includes(attack));
  assert.equal(page.all('img').length, 0);
  assert.equal(have(page, 'data-action').length, 0);
  assert.equal(form(page, 'ontology-import'), undefined);
  assert.deepEqual(have(page, 'data-export').map(link => [link.attributes.href, link.attributes['data-route']]),
    [['/v1/contexts/replenishment/semantic/revisions/' + revisions.approved + '/ontology.ttl', undefined]]);
});

test('labels, synonyms and column mappings are edited, confirmed and saved as a draft', async t => {
  const model = demo();
  model.concepts[1].origin = 'llm';
  model.relationships[0].origin = 'import';
  const { page, writes, events } = await open(t, { model, respond: call => call.method === 'PUT' ? [200, { version: 4 }] : null });
  assert.match(page.textContent, /草稿 aaaaaaaaaaaa/);
  click(at(page, 'data-view', 'list'));
  const item = id => at(page, 'data-concept', id);
  // Only the LLM element needs a confirmation.
  assert.equal(action(page, 'confirm-item').length, 1);
  click(action(item(model.concepts[1].id), 'confirm-item')[0]);
  assert.equal(action(page, 'confirm-item').length, 0);

  click(action(item('InventoryPosition'), 'edit-item')[0]);
  let edit = form(page, 'edit-concept');
  named(edit, 'label')[0].value = ' ';
  await edit.fire('submit');
  assert.match(edit.textContent, /请输入名称/);
  named(edit, 'label')[0].value = '库存';
  named(edit, 'synonyms')[0].value = '存货\n存货\n stock ';
  const columns = named(edit, 'propertyColumn');
  assert.equal(columns[0].value, 'plant_id');
  assert.equal(columns[0].childNodes.length, model.sources[0].columns.length + 1);
  columns[0].value = 'plant_name';
  click(action(edit, 'add-property')[0]);
  await edit.fire('submit');
  assert.match(edit.textContent, /属性标识须以小写字母开头/);
  named(edit, 'propertyId')[0].value = 'snapshotKey';
  named(edit, 'propertyLabel').at(-1).value = '快照编号';
  await edit.fire('submit');
  assert.match(edit.textContent, /请填写属性 snapshotKey 的名称和列/);
  named(edit, 'propertyColumn').at(-1).value = 'inventory_snapshot_id';
  // A second open form is not lost silently.
  const other = page.all(node => node.attributes['data-relationship'] !== undefined)[0];
  click(action(other, 'edit-item')[0]);
  await edit.fire('submit');
  assert.match(edit.textContent, /请先应用或取消其他正在编辑的内容/);
  const relation = form(page, 'edit-relationship');
  click(action(relation, 'cancel-edit')[0]);
  await edit.fire('submit');
  assert.equal(form(page, 'edit-concept'), undefined);
  assert.match(item('InventoryPosition').textContent, /库存.*人工确认/);

  click(action(page.all(node => node.attributes['data-relationship'] !== undefined)[0], 'edit-item')[0]);
  edit = form(page, 'edit-relationship');
  named(edit, 'label')[0].value = '用于';
  named(edit, 'cardinality')[0].value = 'many-to-many';
  click(action(page, 'save-ontology')[0]);
  assert.match(page.textContent, /请先应用或取消正在编辑的内容/);
  await edit.fire('submit');
  await click(action(page, 'save-ontology')[0]);
  const [{ path, method, body }] = writes();
  assert.deepEqual([method, path, body.expectedVersion], ['PUT', 'semantic/draft', 3]);
  assert.deepEqual(checkSemanticModel(body.model), []);
  const saved = body.model.concepts.find(concept => concept.id === 'InventoryPosition');
  assert.deepEqual([saved.label, saved.synonyms, saved.origin], ['库存', ['存货', 'stock'], 'human']);
  assert.equal(saved.properties[0].column, 'plant_name');
  assert.deepEqual(saved.properties.at(-1), { id: 'snapshotKey', label: '快照编号', column: 'inventory_snapshot_id' });
  // Everything that was not edited is sent back unchanged.
  assert.deepEqual(saved.properties.slice(1, -1), model.concepts[0].properties.slice(1));
  assert.deepEqual(body.model.concepts[1], { ...model.concepts[1], origin: 'human' });
  assert.deepEqual(body.model.relationships[0], { ...model.relationships[0], label: '用于', cardinality: 'many-to-many', origin: 'human' });
  assert.deepEqual(body.model.metrics, model.metrics);
  assert.deepEqual(events, [['refresh', '草稿已保存。']]);
});

test('changing the table resets columns that it does not have', async t => {
  const { page } = await open(t);
  click(at(page, 'data-node', 'BomEntry'));
  click(action(at(page, 'data-concept', 'BomEntry'), 'edit-item')[0]);
  const edit = form(page, 'edit-concept');
  pick(named(edit, 'source')[0], 'supplier-quote');
  assert.deepEqual([named(edit, 'key')[0].value, named(edit, 'labelColumn')[0].value, named(edit, 'propertyColumn')[0].value], ['', '', '']);
  await edit.fire('submit');
  assert.match(edit.textContent, /请选择主键列/);
});

test('an import keeps the file, offers the missing mappings and sends them with the new version', async t => {
  const text = `@prefix : <https://example.org/#> . @prefix owl: <http://www.w3.org/2002/07/owl#> . @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
    @prefix sage: <urn:sage:vocab#> . :Quote a owl:Class ; rdfs:label "报价" . :Bom a owl:Class ; sage:mappedTo "bill-of-materials" .
    :unitPriceCny a owl:DatatypeProperty ; rdfs:domain :Quote . :product_name a owl:DatatypeProperty ; rdfs:domain :Bom .
    :forBom a owl:ObjectProperty ; rdfs:domain :Quote ; rdfs:range :Bom . :loose a owl:DatatypeProperty .`;
  // The real importer answers, so the page and the API agree on ids and mappings.
  const { page, writes, events } = await open(t, { respond: (call, current) => {
    if (call.path !== 'semantic/ontology/import') return null;
    const { operationId, expectedVersion, ...input } = call.body;
    assert.equal(expectedVersion, current.data.version);
    const { model, ...report } = importOntology({ ...input, model: current.model, baseIri: 'https://data.example.com/' });
    if (model) Object.assign(current, { model, data: { ...current.data, version: expectedVersion + 1 } });
    return [200, { draft: current.data.draft, version: current.data.version, ...report }];
  } });
  await click(action(page, 'import-ontology')[0]);
  assert.match(form(page, 'ontology-import').textContent, /请选择文件或粘贴/);
  const file = named(page, 'ontologyFile')[0];
  file.files = [{ size: 2 ** 21 }];
  await file.fire('change');
  assert.match(form(page, 'ontology-import').textContent, /超过 1 MB/);
  file.files = [{ size: text.length, text: async () => text }];
  await file.fire('change');
  await click(action(page, 'import-ontology')[0]);
  await until(() => form(page, 'ontology-mappings'));
  assert.equal(events.length, 0);
  assert.match(page.textContent, /概念 1，属性 0，关系 0/);
  assert.equal(have(page, 'data-node').length, 5);

  const mapping = form(page, 'ontology-mappings');
  const pending = name => at(mapping, 'data-pending', 'https://example.org/#' + name);
  assert.match(pending('loose').textContent, /未声明定义域/);
  assert.equal(named(pending('loose'), 'column').length, 0);
  // Names that match a column are suggested once the table is known.
  assert.equal(named(pending('product_name'), 'column')[0].value, 'product_name');
  pick(named(pending('Quote'), 'source')[0], 'supplier-quote');
  assert.equal(named(pending('unitPriceCny'), 'column')[0].value, 'unit_price_cny');
  named(pending('Quote'), 'key')[0].value = 'supplier_quote_id';
  named(pending('forBom'), 'joinFrom')[0].value = 'component_id';
  await click(action(page, 'apply-mappings')[0]);
  assert.match(mapping.textContent, /请补全关系「forBom」的连接列/);
  named(pending('forBom'), 'joinTo')[0].value = 'component_id';
  await click(action(page, 'apply-mappings')[0]);
  await until(() => writes().length === 2 && have(page, 'data-node').length === 6);
  const [first, second] = writes().map(call => call.body);
  assert.deepEqual([first.expectedVersion, first.format, first.mappings, second.expectedVersion, second.text], [3, 'turtle', undefined, 4, text]);
  assert.deepEqual(second.mappings, { concepts: { Quote: { source: 'supplier-quote', key: ['supplier_quote_id'], properties: { unitPriceCny: 'unit_price_cny' } },
    Bom: { properties: { productName: 'product_name' } } }, relationships: { forBom: { join: [{ from: 'component_id', to: 'component_id' }] } } });
  assert.match(page.textContent, /概念 2，属性 2，关系 1/);
  // What is left needs a change in the file.
  assert.equal(action(page, 'apply-mappings').length, 0);
  assert.match(page.textContent, /需要修改文件的属性/);
});

test('an import waits for unsaved edits, shows server details and finishes with a notice', async t => {
  const replies = [[422, { error: { code: 'ONTOLOGY_INVALID', details: ['Turtle: ' + attack] } }],
    [200, { version: 4, counts: { concepts: 2, properties: 0, relationships: 1 }, pending: [], skipped: [], removed: [] }]];
  const { page, events, writes, origin } = await open(t, { model: { ...demo(), concepts: demo().concepts.map(item => ({ ...item, origin: 'llm' })) },
    respond: call => call.method === 'POST' ? replies.shift() : null });
  named(page, 'ontology')[0].value = ':a';
  click(at(page, 'data-node', 'BomEntry'));
  click(action(page, 'confirm-item')[0]);
  await click(action(page, 'import-ontology')[0]);
  assert.match(form(page, 'ontology-import').textContent, /未保存的修改/);
  assert.equal(writes().length, 0);

  const clean = await open(t, { respond: call => call.method === 'POST' ? replies.shift() : null });
  named(clean.page, 'ontology')[0].value = ':a';
  await click(action(clean.page, 'import-ontology')[0]);
  assert.match(form(clean.page, 'ontology-import').textContent, /本体文件或映射无法解析/);
  assert.ok(clean.page.textContent.includes(attack));
  await click(action(clean.page, 'import-ontology')[0]);
  assert.deepEqual(clean.events, [['refresh', '已导入 2 个概念和 1 个关系到草稿。']]);
  assert.equal(events.length, 0);
  const port = new URL(origin).port;
  assert.equal(await rawWrite(port, 'PUT', '/v1/contexts/replenishment/semantic/ontology/import'), 405);
});
