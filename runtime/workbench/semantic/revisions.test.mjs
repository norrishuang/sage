import assert from 'node:assert/strict';
import test from 'node:test';
import { loadSemanticModel } from './model.mjs';
import { diffModels, listRevisions } from './revisions.mjs';

const demo = () => structuredClone(loadSemanticModel(new URL('../../../fixtures/demo/replenishment/semantic-model.json', import.meta.url)));
const at = minute => '2026-12-28T01:' + String(minute).padStart(2, '0') + ':00.000Z';
const [a, b, c] = ['a', 'b', 'c'].map(letter => letter.repeat(64));
const editor = { subject: 'editor' };
const reviewer = { subject: 'reviewer' };

test('the diff lists added, removed and changed elements per kind, down to columns, properties and sections', () => {
  const before = demo();
  const after = demo();
  after.domain.description = '新说明';
  after.sources[0].columns.pop();
  after.sources[0].columns[0].description = '新描述';
  const removed = before.sources[0].columns.at(-1).name;
  after.concepts[0].properties = [...(after.concepts[0].properties ?? []), { id: 'extra', label: '补充', column: 'plant_id' }];
  after.metrics.pop();
  after.metrics[0].expression = 'SUM(1)';
  after.relationships = [];
  after.verifiedQueries.push({ ...after.verifiedQueries[0], id: 'new-query', question: '新问题' });
  after.documents[0].sections[0].title = '新标题';
  const changes = Object.fromEntries(diffModels(before, after).map(item => [item.kind, item]));
  assert.deepEqual(Object.keys(changes), ['context', 'sources', 'concepts', 'relationships', 'metrics', 'verifiedQueries', 'documents']);
  assert.equal(changes.context.changed[0].fields[0].after, '新说明');
  const [source] = changes.sources.changed;
  assert.deepEqual(source.fields, []);
  assert.deepEqual(source.columns.removed, [{ id: removed }]);
  assert.deepEqual(source.columns.changed.map(({ id, fields }) => [id, fields.map(({ field }) => field)]), [[after.sources[0].columns[0].name, ['description']]]);
  assert.deepEqual(changes.concepts.changed[0].properties.added, [{ id: 'extra', label: '补充' }]);
  assert.equal(changes.relationships.removed.length, before.relationships.length);
  assert.deepEqual(changes.metrics.changed[0].fields, [{ field: 'expression', before: before.metrics[0].expression, after: 'SUM(1)' }]);
  assert.equal(changes.metrics.removed[0].id, before.metrics.at(-1).id);
  assert.deepEqual(changes.verifiedQueries.added, [{ id: 'new-query', label: '新问题' }]);
  assert.deepEqual(changes.documents.changed[0].sections.changed[0].fields.map(({ after: value }) => value), ['新标题']);
});

test('the diff ignores key order, reports a pure reordering, caps long values and accepts no base', () => {
  const model = demo();
  const reversed = { ...model, concepts: model.concepts.map(item => Object.fromEntries(Object.entries(item).reverse())) };
  assert.deepEqual(diffModels(model, reversed), []);
  const reordered = demo();
  reordered.sources[0].columns.reverse();
  assert.deepEqual(diffModels(model, reordered)[0].changed[0].fields, [{ field: 'columns', reordered: true }]);
  const long = demo();
  long.metrics[0].description = 'x'.repeat(3000);
  assert.equal(diffModels(model, long)[0].changed[0].fields[0].after.length, 2001);
  const added = Object.fromEntries(diffModels(null, model).map(item => [item.kind, item.added.length]));
  assert.deepEqual([added.context, added.sources, added.verifiedQueries], [1, model.sources.length, 2]);
});

test('revisions are listed with their origin, latest review and check results', () => {
  const checks = { verification: { status: 'passed', queries: 2 }, access: { created: 1 } };
  const rows = listRevisions({
    scans: [{ id: 's1', status: 'succeeded', revision: a, startedBy: editor, finishedAt: at(1) }, { id: 's2', status: 'failed', startedBy: editor, finishedAt: at(2) },
      { id: 's3', status: 'succeeded', revision: c, startedBy: editor, finishedAt: at(9) }],
    history: [{ event: 'draft.scan', revision: a, actor: editor, at: at(1), scanId: 's1' }, { event: 'review.submitted', revision: a, actor: editor, at: at(2) },
      { event: 'review.failed', revision: a, actor: reviewer, at: at(3), verification: { status: 'failed', queries: 2, errors: ['x'] } },
      { event: 'review.approve', revision: a, actor: reviewer, at: at(4), reason: '可以', ...checks },
      { event: 'draft.edit', revision: b, actor: editor, at: at(5) }, { event: 'review.submitted', revision: b, actor: editor, at: at(6) },
      { event: 'review.reject', revision: b, actor: reviewer, at: at(7), reason: '不行' },
      { event: 'draft.adopt', revision: a, actor: editor, at: at(8) }],
    draft: { revision: a, updatedBy: editor, updatedAt: at(8), via: 'adopt' }, review: null, approved: { revision: a, approvedBy: reviewer, approvedAt: at(4) }
  });
  assert.deepEqual(rows.map(({ revision, source, current }) => [revision, source, current]),
    [[c, 'scan', []], [a, 'scan', ['draft', 'approved']], [b, 'edit', []]]);
  const [, first, second] = rows;
  assert.deepEqual([first.author, first.createdAt, first.adoptedAt, first.decision, first.reason, first.reviewedBy], [editor, at(1), at(8), 'approve', '可以', reviewer]);
  assert.deepEqual([first.verification, first.access], [checks.verification, checks.access]);
  assert.deepEqual([second.decision, second.reason, second.verification], ['reject', '不行', null]);
});

test('current revisions stay listed after their events left the history', () => {
  const rows = listRevisions({ scans: [], history: [], draft: { revision: a, updatedBy: editor, updatedAt: at(3), via: 'edit' },
    review: { revision: a, submittedBy: editor, submittedAt: at(4) },
    approved: { revision: b, approvedBy: reviewer, approvedAt: at(1), verification: { status: 'passed', queries: 0 }, access: { created: 2 } } });
  assert.deepEqual(rows.map(({ revision, source, submittedBy, decision, access, current }) => [revision, source, submittedBy, decision, access, current]),
    [[a, 'edit', editor, null, null, ['draft', 'review']], [b, null, null, 'approve', { created: 2 }, ['approved']]]);
});
