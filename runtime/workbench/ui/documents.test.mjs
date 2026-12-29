import assert from 'node:assert/strict';
import { test } from 'node:test';
import { action, click, Element, installDocument, named, until } from '../test-support/fake-dom.mjs';
import { launch } from '../test-support/ui-harness.mjs';
import { semanticPage } from './semantic.mjs';

installDocument();

const attack = '<img src=x onerror=alert(1)><script>alert(2)</script>';
const at = '2026-12-28T01:00:00.000Z';
const semantic = { configured: true, databases: ['sage_demo'], version: 3, draft: null, review: null, approved: null, scans: [], history: [] };
const documents = [{
  id: 'expedite-sop', kind: 'sop', title: '加急补货 SOP', version: '2026-12', revision: 2, updatedBy: { subject: 'editor-east' }, updatedAt: at,
  sections: [{ id: '3.1', title: '判定短缺', summary: attack }, { id: '3.2', title: '审批', summary: '主管审批' }]
}, { id: 'glossary', kind: 'glossary', title: attack, revision: 1, sections: [] }];

async function openDocuments(t, { subject = 'editor-east', role = 'editor', respond = () => null, list = documents } = {}) {
  const session = await launch(t, { subject, base: '/v1/domains/replenishment/', respond: (call, calls) => respond(call, calls) ??
    (call.path === 'semantic' ? [200, semantic] : call.path === 'documents' && call.method === 'GET' ? [200, { documents: list }] : null) });
  const domain = { id: 'replenishment', name: '补货', grants: [{ role, plants: ['EAST'] }] };
  const page = new Element('main');
  page.append(...(await semanticPage([domain], { issuer: 'idp', subject }, () => session.actions, null, { pollMs: 20 })).flat(Infinity));
  const panel = page.all(node => node.attributes['data-panel'] === 'documents')[0];
  return { ...session, page, panel };
}

const file = (text, name = 'sop.md') => new File([text], name, { type: 'text/markdown' });

test('documents of the domain are listed with sections and revisions, and their text stays inert', async t => {
  const { panel } = await openDocuments(t, { respond: call => call.path === 'documents/expedite-sop/revisions/1'
    ? [200, { document: { ...documents[0], revision: 1, version: '2026-06' }, text: '# 3.1 判定短缺\n' + attack }] : null });
  const [sop, glossary] = panel.all(node => node.attributes['data-document']);
  assert.match(sop.textContent, /加急补货 SOPSOP/);
  assert.match(sop.textContent, /2026-12/);
  assert.match(sop.textContent, /修订 2/);
  assert.match(sop.textContent, /章节（2）3\.1 判定短缺/);
  assert.ok(sop.textContent.includes(attack));
  assert.ok(glossary.textContent.startsWith(attack + '术语表'));
  assert.deepEqual(action(sop, 'open-revision').map(node => node.textContent), ['修订 2（最新）', '修订 1']);
  await click(action(sop, 'open-revision')[1]);
  const shown = sop.all(node => node.attributes['data-revision-text'] === '1')[0];
  assert.equal(shown.textContent, '# 3.1 判定短缺\n' + attack);
  assert.match(sop.textContent, /修订 1 · 加急补货 SOP/);
  assert.match(sop.textContent, /2026-06/);
  assert.equal(panel.all(node => ['img', 'script'].includes(node.tag)).length, 0);
});

test('an editor uploads a Markdown file or pasted text, and revisions keep the document id', async t => {
  let failures = 1;
  const { panel, events, writes } = await openDocuments(t, { respond: call => call.method === 'POST' && call.path === 'documents'
    ? (failures-- > 0 ? [503, { error: { code: 'TOOL_UNAVAILABLE' } }] : [200, { document: { id: 'new', revision: 1 } }]) : null });
  const form = panel.all(node => node.attributes['data-form'] === 'document')[0];
  await click(action(form, 'save-document')[0]);
  assert.match(form.textContent, /请输入文档标题/);
  named(form, 'title')[0].value = '退货政策';
  await click(action(form, 'save-document')[0]);
  assert.match(form.textContent, /请选择文本或 Markdown 文件，或粘贴文档内容/);
  named(form, 'kind')[0].value = 'policy';
  named(form, 'version')[0].value = 'v3';
  named(form, 'file')[0].files = [file('## 1 退货\n七天内可退。')];
  named(form, 'text')[0].value = '被文件内容取代';
  await click(action(form, 'save-document')[0]);
  await click(form.all(node => node.tag === 'button' && node.textContent === '重试')[0]);
  const [first, second] = writes();
  assert.deepEqual(second.body, first.body);
  const { operationId, ...body } = first.body;
  assert.match(operationId, /^[a-f0-9-]{36}$/);
  assert.deepEqual(body, { document: { kind: 'policy', title: '退货政策', version: 'v3', text: '## 1 退货\n七天内可退。' } });
  assert.deepEqual(events, [['refresh', '文档「退货政策」已保存为修订 1。']]);

  click(action(panel, 'revise-document')[0]);
  assert.match(form.textContent, /上传新修订 · 加急补货 SOP/);
  assert.equal(named(form, 'kind')[0].value, 'sop');
  assert.equal(named(form, 'title')[0].value, '加急补货 SOP');
  named(form, 'file')[0].files = [];
  named(form, 'text')[0].value = '3.1 判定短缺\n缺口大于零。';
  await click(action(form, 'save-document')[0]);
  const third = writes()[2];
  assert.notEqual(third.body.operationId, operationId);
  assert.deepEqual(third.body.document, { id: 'expedite-sop', kind: 'sop', title: '加急补货 SOP', text: '3.1 判定短缺\n缺口大于零。' });
  click(action(form, 'cancel-revision')[0]);
  assert.match(form.textContent, /上传新文档/);
  assert.equal(named(form, 'title')[0].value, '');
});

test('oversized and non-UTF-8 documents are rejected before upload, and server limits are explained', async t => {
  const { panel, writes } = await openDocuments(t, { respond: call => call.method === 'POST'
    ? [413, { error: { code: 'BODY_TOO_LARGE' } }] : null });
  const form = panel.all(node => node.attributes['data-form'] === 'document')[0];
  named(form, 'title')[0].value = '大文件';
  named(form, 'file')[0].files = [file('x'.repeat(256 * 1024 + 1))];
  await click(action(form, 'save-document')[0]);
  assert.match(form.textContent, /文档过大/);
  assert.match(form.textContent, /最多 256 KB/);
  named(form, 'file')[0].files = [new File([new Uint8Array([0xff, 0xfe, 0x00])], 'bad.txt')];
  await click(action(form, 'save-document')[0]);
  assert.match(form.textContent, /UTF-8/);
  named(form, 'file')[0].files = [];
  named(form, 'text')[0].value = '文'.repeat(90 * 1024);
  await click(action(form, 'save-document')[0]);
  assert.match(form.textContent, /文档过大/);
  // Within 256 KB of text, but JSON escaping pushes the body past the 300 KB the proxy accepts.
  named(form, 'text')[0].value = '"'.repeat(200 * 1024);
  await click(action(form, 'save-document')[0]);
  assert.match(form.textContent, /请求内容过长/);
  assert.equal(writes().length, 0);
  named(form, 'text')[0].value = 'x'.repeat(200 * 1024);
  await click(action(form, 'save-document')[0]);
  await until(() => writes().length === 1);
  assert.match(form.textContent, /请求内容过长/);
});

test('readers see documents without upload, and a missing backend is explained', async t => {
  const reviewer = await openDocuments(t, { subject: 'reviewer-east', role: 'reviewer' });
  assert.equal(reviewer.panel.all(node => node.attributes['data-form'] === 'document').length, 0);
  assert.equal(action(reviewer.panel, 'revise-document').length, 0);
  assert.equal(action(reviewer.panel, 'open-revision').length, 3);
  const missing = await openDocuments(t, { respond: call => call.path === 'documents' ? [404, { error: { code: 'NOT_FOUND' } }] : null });
  assert.match(missing.panel.textContent, /此环境尚未接入业务文档/);
  const failing = await openDocuments(t, { list: [], respond: call => call.path === 'documents'
    ? [503, { error: { code: 'TOOL_UNAVAILABLE' } }] : null });
  assert.match(failing.panel.textContent, /暂时无法读取业务数据/);
  const empty = await openDocuments(t, { list: [] });
  assert.match(empty.panel.textContent, /暂无文档/);
});
