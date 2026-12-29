import assert from 'node:assert/strict';
import test from 'node:test';
import { fakeS3 } from '../test-support/fake-s3.mjs';
import { checkSemanticModel } from '../semantic/model.mjs';
import { chineseNumber, createDocumentStore, createS3Objects, extractSections, maxDocumentBytes } from './store.mjs';

const actor = { issuer: 'https://idp', subject: 'carol' };
const sop = [
  '电商订单退款标准作业程序',
  '',
  '1 目的',
  '规范线上订单退款的审批与记录。',
  '2 范围',
  '适用于华北区和西部区全部门店。',
  '3 程序',
  '3.1 申请',
  '客户在签收后 7 天内提交退款申请，客服在系统中登记。',
  '3.2 审批',
  '金额超过 500 元的退款需要区域经理审批。',
  '1. 打开退款工单，核对订单号。',
  '10 件以上的批量退款，需同时通知仓库。',
  '第四章 记录',
  '退款记录保存三年。',
  '五、附则'
].join('\r\n');

test('numbered SOP headings become sections with deterministic ids and 300-character summaries', () => {
  const { sections, truncated } = extractSections(sop, { title: '退款 SOP' });
  assert.equal(truncated, false);
  assert.deepEqual(sections.map(({ id, title }) => [id, title]), [
    ['0', '退款 SOP'], ['1', '1 目的'], ['2', '2 范围'], ['3', '3 程序'], ['3.1', '3.1 申请'], ['3.2', '3.2 审批'],
    ['ch4', '第四章 记录'], ['5', '五、附则']]);
  assert.equal(sections[0].summary, '电商订单退款标准作业程序');
  // A numbered line that reads like a sentence stays in the body of its section.
  assert.equal(sections[5].summary, '金额超过 500 元的退款需要区域经理审批。 1. 打开退款工单，核对订单号。 10 件以上的批量退款，需同时通知仓库。');
  assert.equal(sections.at(-1).summary, undefined);
  assert.deepEqual(extractSections(sop, { title: '退款 SOP' }), { sections, truncated });
  const long = extractSections('1 目的\n' + '字'.repeat(1000)).sections[0].summary;
  assert.equal([...long].length, 300);
  assert.equal(chineseNumber('十二'), 12);
  assert.equal(chineseNumber('一百零五'), 105);
});

test('Markdown headings win over numbers, ignore code fences and get unique ids', () => {
  const markdown = ['# 术语表', '介绍', '## 1.2 GMV', 'GMV 指成交总额。', '```', '# not a heading', '```', '## 退款率 ##',
    '退款金额除以 GMV。', '## 退款率', '重复标题。', '#没有空格'].join('\n');
  const { sections } = extractSections(markdown, { title: '术语' });
  assert.deepEqual(sections.map(({ id, title, summary }) => [id, title, summary]), [
    ['h1', '术语表', '介绍'], ['1.2', '1.2 GMV', 'GMV 指成交总额。 ``` # not a heading ```'], ['h3', '退款率', '退款金额除以 GMV。'],
    ['h4', '退款率', '重复标题。 #没有空格']]);
  // Plain text without headings is one section.
  assert.deepEqual(extractSections('只有一段文字。', { title: '说明' }).sections, [{ id: '1', title: '说明', summary: '只有一段文字。' }]);
  const many = Array.from({ length: 300 }, (_, index) => `## 条目 ${index}\n内容`).join('\n');
  const capped = extractSections(many);
  assert.equal(capped.sections.length, 256);
  assert.equal(capped.truncated, true);
});

test('uploads create immutable revisions, replay by operation and expose model documents', async () => {
  const s3 = fakeS3();
  let clock = 0;
  const store = createDocumentStore({ objects: createS3Objects({ bucket: 'state', client: s3 }),
    now: () => new Date(Date.UTC(2026, 11, 29, 0, 0, clock++)) });
  const first = await store.put({ domainId: 'ecommerce', actor, operationId: 'up-1',
    document: { kind: 'sop', title: 'Refund SOP', version: 'v1', text: sop } });
  assert.equal(first.document.id, 'refund-sop');
  assert.equal(first.document.revision, 1);
  assert.equal(first.document.sections.length, 8);
  const replay = await store.put({ domainId: 'ecommerce', actor, operationId: 'up-1',
    document: { kind: 'sop', title: 'Refund SOP', version: 'v1', text: sop } });
  assert.equal(replay.replayed, true);
  assert.equal(replay.document.revision, 1);
  await assert.rejects(store.put({ domainId: 'ecommerce', actor, operationId: 'up-1',
    document: { kind: 'sop', title: 'Other', text: sop } }), { code: 'OPERATION_CONFLICT' });
  // The same content again is not a new revision.
  assert.equal((await store.put({ domainId: 'ecommerce', actor, operationId: 'up-2',
    document: { id: 'refund-sop', kind: 'sop', title: 'Refund SOP', version: 'v1', text: sop } })).unchanged, true);
  const second = await store.put({ domainId: 'ecommerce', actor, operationId: 'up-3',
    document: { id: 'refund-sop', kind: 'sop', title: 'Refund SOP', version: 'v2', text: '# 退款\n新流程' } });
  assert.equal(second.document.revision, 2);
  assert.deepEqual(second.document.sections, [{ id: 'h1', title: '退款', summary: '新流程' }]);
  const chinese = await store.put({ domainId: 'ecommerce', actor, operationId: 'up-4',
    document: { kind: 'glossary', title: '术语表', text: 'GMV：成交总额' } });
  assert.equal(chinese.document.id, 'doc');

  const listed = await store.list('ecommerce');
  assert.deepEqual(listed.map(({ id, revision, kind }) => [id, revision, kind]), [['refund-sop', 2, 'sop'], ['doc', 1, 'glossary']]);
  const old = await store.revision('ecommerce', 'refund-sop', 1);
  assert.equal(old.text, sop);
  assert.equal(old.document.version, 'v1');
  assert.deepEqual(old.document.sections, first.document.sections);
  await assert.rejects(store.revision('ecommerce', 'refund-sop', 3), { code: 'NOT_FOUND' });
  assert.ok([...s3.objects.keys()].every(key => key.startsWith('documents/ecommerce/')));
  assert.equal([...s3.objects.keys()].filter(key => key.endsWith('.txt')).length, 3);

  const documents = await store.modelDocuments('ecommerce');
  assert.deepEqual(documents[0], { id: 'refund-sop', kind: 'sop', title: 'Refund SOP', version: 'v2', concepts: [],
    sections: [{ id: 'h1', title: '退款', summary: '新流程' }] });
  const model = { schemaVersion: 'sage.semantic/v1', domain: { id: 'ecommerce', name: '电商' },
    sources: [{ id: 'orders', kind: 'glue-table', database: 'sales_mart', table: 'orders', columns: [{ name: 'order_id', type: 'string' }] }],
    concepts: [{ id: 'Order', label: '订单', source: 'orders', key: ['order_id'] }], documents };
  assert.deepEqual(checkSemanticModel(model), []);
});

test('uploads are limited to 256 KB of text and valid fields', async () => {
  const store = createDocumentStore({ objects: createS3Objects({ bucket: 'state', client: fakeS3() }) });
  const put = (document, operationId = 'x') => store.put({ domainId: 'ecommerce', actor, operationId, document });
  await assert.rejects(put({ kind: 'sop', title: 'big', text: 'a'.repeat(maxDocumentBytes + 1) }), { code: 'DOCUMENT_TOO_LARGE' });
  // The limit counts UTF-8 bytes.
  await assert.rejects(put({ kind: 'sop', title: 'big', text: '字'.repeat(90_000) }), { code: 'DOCUMENT_TOO_LARGE' });
  assert.equal((await put({ kind: 'sop', title: 'fits', text: 'a'.repeat(maxDocumentBytes) })).document.revision, 1);
  for (const document of [{ kind: 'memo', title: 't', text: 'x' }, { kind: 'sop', title: '', text: 'x' }, { kind: 'sop', title: 't', text: '' },
    { kind: 'sop', title: 't', text: 'a\u0000b' }, { kind: 'sop', title: 't', text: 'x', id: 'Bad' }, { kind: 'sop', title: 't', text: 'x', extra: 1 },
    { kind: 'sop', title: 't', text: 'x', version: 'v'.repeat(33) }]) {
    await assert.rejects(put(document, 'y'), { code: 'BAD_REQUEST' });
  }
  await assert.rejects(store.put({ domainId: 'ecommerce', actor, operationId: 'bad id', document: { kind: 'sop', title: 't', text: 'x' } }),
    { code: 'BAD_REQUEST' });
});
