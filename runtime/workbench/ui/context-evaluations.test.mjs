import assert from 'node:assert/strict';
import { test } from 'node:test';
import { action, click, Element, installDocument, until } from '../test-support/fake-dom.mjs';
import { launch } from '../test-support/ui-harness.mjs';
import { evaluationsSection, expectedText } from './context-evaluations.mjs';

installDocument();

const draft = 'd'.repeat(64);
const attack = '<img src=x onerror=alert(1)>';
const runId = '00000000-0000-4000-8000-000000000001';
const model = { schemaVersion: 'sage.semantic/v1', domain: { id: 'replenishment', name: '补货' },
  verifiedQueries: [{ id: 'plant-shortage-summary', question: '华东缺多少件？', sql: 'SELECT 1', sources: ['s'] }],
  evaluations: [
    { id: 'shortage', question: '华东缺多少件？' + attack, expected: { kind: 'value', column: 'units', value: 120 }, required: true, status: 'active' },
    { id: 'generated', question: '华东短缺明细', expected: { kind: 'rows', columns: ['a', 'b'], rows: [[1, 2]] }, required: false,
      status: 'pending', verifiedQuery: 'plant-shortage-summary', origin: 'human' }
  ] };
const result = (id, outcome, extra = {}) => ({ evaluationId: id, question: id, outcome, required: true, durationMs: 1200,
  observed: { status: 'answered', sql: 'SELECT units', columns: [{ name: 'units', type: 'bigint' }], rows: [{ units: 99 }], answer: attack }, ...extra });
const completed = { id: runId, revision: draft, status: 'completed', at: '2026-12-29T01:00:00Z', by: { subject: 'editor-east' }, values: ['EAST'],
  counts: { evaluations: 2, passed: 1, failed: 1, error: 0, unchecked: 0, blocking: 1 } };

async function open(t, { role = 'editor', respond = () => null, runs = [completed] } = {}) {
  const session = await launch(t, { subject: role === 'editor' ? 'editor-east' : 'reviewer-east', base: '/v1/contexts/replenishment/',
    respond: (call, calls) => respond(call, calls)
      ?? (call.path === 'semantic' ? [200, { version: 7, draft: { revision: draft } }]
        : call.path === 'semantic/revisions/' + draft ? [200, { model }]
          : call.path === 'semantic/evaluations/runs' ? [200, { runs }]
            : call.path === 'semantic/evaluations/runs/' + runId ? [200, { run: { ...completed, results: [result('shortage', 'failed',
              { reason: 'VALUE_MISMATCH', mismatch: { row: 0, column: 'units', expected: 120, actual: 99 } })] } }] : null) });
  const page = new Element('main');
  page.append(await evaluationsSection({ id: 'replenishment', member: { grants: [{ role, plants: ['EAST'] }] } }, session.actions, { pollMs: 5 }));
  return { ...session, page };
}

test('the expected result reads as a value, rows or a refusal with its comparison', () => {
  assert.equal(expectedText(model.evaluations[0]), 'units = 120 · 精确');
  assert.equal(expectedText({ expected: { kind: 'rows', columns: ['a'], rows: [[1], [2]] }, compare: 'tolerance', tolerance: { rel: 0.01 } }),
    '2 行 × 1 列 · 数值容差（相对 0.01）');
  assert.equal(expectedText({ expected: { kind: 'refusal', errorCode: 'SQL_REJECTED' } }), '应拒绝，错误码 SQL_REJECTED');
  assert.equal(expectedText({}), '无预期结果（不作为回归检查）');
});

test('editors see questions with their latest result, run them all and follow the run until it completes', async t => {
  let reads = 0;
  const { page, calls } = await open(t, { respond: call => {
    if (call.method === 'POST' && call.path === 'semantic/evaluations/run') return [200, { run: { ...completed, id: '00000000-0000-4000-8000-000000000002', status: 'running' } }];
    if (call.path === 'semantic/evaluations/runs/00000000-0000-4000-8000-000000000002') {
      reads++;
      return [200, { run: { ...completed, id: '00000000-0000-4000-8000-000000000002', status: reads > 1 ? 'completed' : 'running',
        results: reads > 1 ? [result('shortage', 'passed'), result('generated', 'error', { errorCode: 'EVALUATION_TIMEOUT', observed: undefined })] : [] } }];
    }
    return null;
  } });
  const shortage = page.all(node => node.attributes['data-evaluation'] === 'shortage')[0];
  assert.match(shortage.textContent, /华东缺多少件？<img src=x onerror=alert\(1\)> 启用 阻断发布/);
  assert.match(shortage.textContent, /最近一次结果未通过 取值与预期不同.*第 1 行 units = 120.*实际99/);
  assert.equal(shortage.all('img').length, 0);
  assert.match(page.all(node => node.attributes['data-evaluation'] === 'generated')[0].textContent, /待确认.*请核对后确认/);

  click(action(page, 'run-evaluations')[0]);
  await until(() => page.all(node => node.attributes['data-run-detail']).length === 1);
  const detail = page.all(node => node.attributes['data-run-detail'])[0];
  assert.match(detail.textContent, /有阻断.*2 题：通过 1，未通过 1.*通过.*无法检查 回答超时/);
  assert.deepEqual(calls.find(call => call.method === 'POST').body, { revision: draft });
});

test('a pending question is confirmed by saving the draft, and one question runs on its own', async t => {
  const { page, writes, events } = await open(t, { respond: call => {
    if (call.method === 'PUT' && call.path === 'semantic/draft') return [200, { draft: { revision: 'e'.repeat(64) }, version: 8 }];
    if (call.method === 'POST' && call.path === 'semantic/evaluations/shortage/run') {
      return [200, { run: { ...completed, results: [{ ...result('shortage', 'passed'), rowsHidden: true, observed: { sql: 'SELECT units' } }] } }];
    }
    if (call.method === 'POST' && call.path === 'semantic/evaluations/generate') return [200, { draft: { revision: 'f'.repeat(64) }, version: 9,
      evaluation: { id: 'plantShortageSummary', question: '华东缺多少件？', status: 'pending', verifiedQuery: 'plant-shortage-summary' } }];
    return null;
  } });
  click(action(page, 'confirm-evaluation')[0]);
  await until(() => /已确认，将在后续运行中检查。/.test(page.textContent));
  const put = writes()[0];
  assert.deepEqual([put.body.expectedVersion, put.body.model.evaluations.map(({ status }) => status), typeof put.body.operationId],
    [7, ['active', 'active'], 'string']);
  click(action(page, 'run-evaluation')[0]);
  await until(() => page.all(node => node.attributes['data-run-detail']).length === 1);
  assert.match(page.all(node => node.attributes['data-run-detail'])[0].textContent, /通过.*无权查看的维度取值/);
  click(action(page, 'generate-evaluation')[0]);
  await until(() => page.all(node => node.attributes['data-evaluation'] === 'plantShortageSummary').length);
  assert.deepEqual([writes().at(-1).body.verifiedQuery, writes().at(-1).body.expectedVersion], ['plant-shortage-summary', 8]);
  assert.deepEqual(events, []);
});

test('readers see questions and runs without controls, and the section stays out of a deployment without the backend', async t => {
  const { page } = await open(t, { role: 'reviewer', runs: [] });
  assert.deepEqual(['run-evaluations', 'run-evaluation', 'confirm-evaluation', 'generate-evaluation'].map(name => action(page, name).length), [0, 0, 0, 0]);
  assert.match(page.textContent, /华东缺多少件/);
  const missing = await launch(t, { subject: 'editor-east', base: '/v1/contexts/replenishment/',
    respond: () => [501, { error: { code: 'NOT_IMPLEMENTED' } }] });
  assert.equal(await evaluationsSection({ id: 'replenishment', member: { grants: [{ role: 'editor' }] } }, missing.actions), null);
});
