// Coverage heuristics on the demo model: what each competency question binds to and which kind of element is missing.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { buildIndex } from '../context/retrieval.mjs';
import { competency, coverageReport, unrecognizedTerms } from './coverage.mjs';

const demo = () => JSON.parse(readFileSync(new URL('../../../fixtures/demo/replenishment/semantic-model.json', import.meta.url), 'utf8'));
const ask = (id, question, extra) => ({ id, question, required: false, status: 'active', ...extra });
const report = (questions, change = model => model) => {
  const model = change(demo());
  model.evaluations = questions;
  return coverageReport(model);
};
const only = (questions, change) => report(questions, change).questions[0];
const kinds = result => result.gaps.map(gap => gap.kind);

test('a question the model answers binds to its metric, verified query, properties and sections', () => {
  const result = only([ask('shortage', '华东工厂下周缺多少件？')]);
  assert.equal(result.status, 'covered');
  assert.deepEqual(result.gaps, []);
  assert.deepEqual(result.bindings.metrics.map(item => item.id), ['shortageUnits']);
  assert.ok(result.bindings.verifiedQueries.some(item => item.id === 'plant-shortage-summary'));
  assert.deepEqual(result.bindings.concepts, [{ id: 'InventoryPosition', label: '组件库存头寸' }]);
  assert.ok(result.bindings.properties.some(item => item.id === 'inventory-snapshot.plant_id' && item.scope === 'plant' && item.label === '工厂'));
  assert.ok(result.bindings.sections.some(item => item.documentId === 'expedited-replenishment' && item.sectionId === '3.1'));
  // Lists and attributes are no aggregate, and need no metric.
  assert.equal(only([ask('suppliers', '缺料组件有哪些合格供应商和报价？')]).status, 'covered');
  assert.equal(only([ask('products', '哪些成品会受影响')]).status, 'covered');
});

test('a term no element names is a missing concept; a question that matches nothing is uncovered', () => {
  const satisfaction = only([ask('satisfaction', '各供应商的客户满意度是多少？')]);
  assert.equal(satisfaction.status, 'partial');
  assert.deepEqual(satisfaction.gaps, [{ kind: 'concept', terms: ['客户满意度'] }]);
  assert.ok(satisfaction.bindings.concepts.some(item => item.id === 'SupplierQualification'));

  const weather = only([ask('weather', '今天天气怎么样？')]);
  assert.equal(weather.status, 'uncovered');
  assert.deepEqual(weather.gaps, [{ kind: 'concept', terms: ['天气'] }]);
  assert.deepEqual(Object.values(weather.bindings).flat(), []);

  // Time words, interrogatives and analysis verbs are never modelled, so they are not missing; plurals find singulars.
  const index = buildIndex(demo());
  assert.deepEqual(unrecognizedTerms(index, '各工厂最近30天的缺口件数统计情况'), []);
  assert.deepEqual(unrecognizedTerms(index, 'which products are affected by component shortages'), ['affected']);
  assert.deepEqual(unrecognizedTerms(index, '华东 BOM 的退货率'), ['退货率']);
});

test('two bound tables without a relationship path are a missing relationship', () => {
  const unlinked = model => ({ ...model, relationships: model.relationships.filter(item => item.id !== 'usedInProduct') });
  const result = only([ask('impact', '缺料组件影响哪些成品')], unlinked);
  assert.equal(result.status, 'partial');
  assert.deepEqual(result.gaps, [{ kind: 'relationship', concepts: [
    { id: 'BomEntry', label: '物料清单条目', source: 'bill-of-materials' },
    { id: 'InventoryPosition', label: '组件库存头寸', source: 'inventory-snapshot' }] }]);
  assert.equal(only([ask('impact', '缺料组件影响哪些成品')]).status, 'covered');
});

test('a bound column the best metric cannot be grouped by is a missing dimension', () => {
  const result = only([ask('byProduct', '各成品的缺口件数是多少？')]);
  assert.equal(result.status, 'partial');
  // One gap for the best metric only, although 短缺组件数 matches as well.
  assert.deepEqual(result.gaps, [{ kind: 'dimension', metric: { id: 'shortageUnits', label: '缺口件数' },
    column: 'bill-of-materials.product_id', label: '成品', concept: 'BomEntry' }]);
  // Allowed dimensions, including columns joined to them and Concept.column references, are no gap.
  assert.equal(only([ask('byPlant', '各工厂的缺口件数')]).status, 'covered');
  assert.equal(only([ask('byTime', '按快照时点统计缺口件数')]).status, 'covered');
  assert.equal(only([ask('bySupplier', '供应商的最低报价是多少')]).status, 'covered');
  // A scope the metric is not broken down by is a missing dimension too.
  const unscoped = model => ({ ...model, metrics: model.metrics.map(metric => metric.id === 'shortageUnits'
    ? { ...metric, dimensions: metric.dimensions.filter(name => name !== 'plant_id') } : metric) });
  assert.deepEqual(only([ask('byPlant', '各工厂的缺口件数')], unscoped).gaps, [{ kind: 'dimension',
    metric: { id: 'shortageUnits', label: '缺口件数' }, column: 'inventory-snapshot.plant_id', label: '工厂', concept: 'InventoryPosition',
    scope: 'plant' }]);
});

test('an aggregate question without a metric or verified query is a missing metric', () => {
  const result = only([ask('versions', '各供应商的报价版本数量')]);
  assert.deepEqual(result.gaps, [{ kind: 'metric', signal: '数量' }]);
  assert.equal(result.status, 'partial');
  const withoutMetrics = model => ({ ...model, metrics: [], verifiedQueries: [] });
  assert.ok(kinds(only([ask('count', '华东有几种组件短缺？')], withoutMetrics)).includes('metric'));
  assert.ok(!kinds(only([ask('count', '华东有几种组件短缺？')])).includes('metric'));
});

test('only standard questions without an expected result that are not disabled count, and the rate is of covered ones', () => {
  const questions = [ask('shortage', '华东工厂下周缺多少件？'), ask('weather', '今天天气怎么样？', { status: 'pending' }),
    ask('byProduct', '各成品的缺口件数是多少？'), ask('off', '哪些成品会受影响', { status: 'disabled' }),
    ask('checked', '华东缺多少件？', { expected: { kind: 'value', value: 120 } })];
  assert.deepEqual(questions.filter(competency).map(item => item.id), ['shortage', 'weather', 'byProduct']);
  const result = report(questions);
  assert.deepEqual(result.counts, { questions: 3, covered: 1, partial: 1, uncovered: 1 });
  assert.equal(result.rate, 1 / 3);
  assert.deepEqual(result.questions.map(item => [item.evaluationId, item.question, item.status]),
    [['shortage', '华东工厂下周缺多少件？', 'covered'], ['weather', '今天天气怎么样？', 'uncovered'], ['byProduct', '各成品的缺口件数是多少？', 'partial']]);
  assert.deepEqual(report([]), { counts: { questions: 0, covered: 0, partial: 0, uncovered: 0 }, rate: null, questions: [] });
  // Deterministic: the same model gives the same report.
  assert.equal(JSON.stringify(report(questions)), JSON.stringify(result));
});
