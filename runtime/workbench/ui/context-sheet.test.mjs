import assert from 'node:assert/strict';
import { test } from 'node:test';
import { installDocument } from '../test-support/fake-dom.mjs';
import { coverageMap, flowSteps, flowStrip, sheetLayout } from './context-sheet.mjs';

installDocument();

const rev = letter => letter.repeat(64);
const states = steps => Object.fromEntries(steps.map(step => [step.key, step.current ? 'current' : step.done ? 'done' : 'ahead']));
const scanned = { scans: [{ status: 'succeeded', finishedAt: '2026-12-29T05:21:00Z' }] };

test('exactly one step of the flow needs work, and it is the first that does', () => {
  assert.deepEqual(states(flowSteps({})), { scan: 'current', draft: 'ahead', gate: 'ahead', review: 'ahead', live: 'ahead' });
  assert.deepEqual(states(flowSteps({ ...scanned, draft: { revision: rev('a') } })),
    { scan: 'done', draft: 'current', gate: 'ahead', review: 'ahead', live: 'ahead' });
  const submitted = { ...scanned, draft: { revision: rev('b') }, review: { revision: rev('b'), gate: { status: 'failed' } }, approved: { revision: rev('c') } };
  assert.deepEqual(states(flowSteps(submitted)), { scan: 'done', draft: 'done', gate: 'current', review: 'ahead', live: 'done' });
  submitted.review.gate.status = 'passed';
  assert.deepEqual(states(flowSteps(submitted)), { scan: 'done', draft: 'done', gate: 'done', review: 'current', live: 'done' });
  const live = { ...scanned, draft: { revision: rev('c') }, approved: { revision: rev('c'), quality: { status: 'passed' } } };
  assert.deepEqual(states(flowSteps(live)), { scan: 'done', draft: 'done', gate: 'done', review: 'done', live: 'done' });
  const strip = flowStrip('shop', submitted);
  assert.equal(strip.all('a').filter(node => node.attributes['aria-current'] === 'step').length, 1);
  assert.equal(strip.all('a').find(node => node.attributes['aria-current']).attributes.href, '/contexts/shop/releases');
});

const model = {
  sources: [{ id: 'orders', table: 'orders' }, { id: 'customers', table: 'customers' }, { id: 'products', table: 'products' }, { id: 'refunds', table: 'refunds' }],
  concepts: [{ id: 'Orders', label: '订单', source: 'orders' }, { id: 'Customers', label: '<b>客户</b>', source: 'customers' }],
  relationships: [{ id: 'placedBy', label: '下单客户', from: 'Orders', to: 'Customers', cardinality: 'many-to-one' },
    { id: 'self', label: '自身', from: 'Orders', to: 'Orders', cardinality: 'one-to-one' }],
  metrics: [{ id: 'gmv', source: 'orders', dimensions: ['region_code', 'Customers.member_level'] }]
};

test('tables are placed three to a row, unmodelled ones are marked, and only links between tables are drawn', () => {
  const plan = sheetLayout(model);
  assert.deepEqual(plan.regions.map(region => [region.label, region.modelled]), [['A1', true], ['A2', true], ['A3', false], ['B1', false]]);
  assert.deepEqual(plan.links.map(item => item.relationship.id), ['placedBy']);
  assert.ok(plan.regions[3].y > plan.regions[0].y && plan.regions[3].x === plan.regions[0].x);
  assert.deepEqual(sheetLayout(model), plan);
});

test('the map summarises coverage, lists open gaps and escapes model text', () => {
  const coverage = { questions: [{ evaluationId: 'covered', question: '华北 GMV？', status: 'covered', gaps: [] },
    { evaluationId: 'refund', question: '退款率<script>', status: 'partial', gaps: [{ kind: 'concept' }, { kind: 'metric' }] }] };
  const map = coverageMap('shop', { model, coverage, revision: rev('a'), label: '草稿' });
  assert.match(map.textContent, /共 4 张表，已建模 2 张，关系 1 条，能力问题缺口 1 个/);
  const gaps = map.all(node => node.attributes['data-gap']);
  assert.deepEqual(gaps.map(node => node.attributes['data-gap']), ['refund']);
  assert.match(gaps[0].textContent, /退款率<script>缺概念、缺指标/);
  assert.equal(map.all('script').length, 0);
  assert.ok(map.all(node => node.attributes['data-region'] === 'products' && node.attributes['data-modelled'] === 'false').length);
  const empty = coverageMap('shop', { model: { sources: [] }, coverage: null, revision: rev('a'), label: '草稿' });
  assert.match(empty.textContent, /此修订还没有数据表/);
});
