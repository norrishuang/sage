// The evaluation runner against a fake agent: passing, failing, timed-out and refused questions, and generation.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { SageError } from '../errors.mjs';
import { createEvaluations, evaluationDefinition, showsRows, trimResults } from './evaluations.mjs';

const demo = () => JSON.parse(readFileSync(new URL('../../../fixtures/demo/replenishment/semantic-model.json', import.meta.url), 'utf8'));
const draft = 'd'.repeat(64);
const approved = 'a'.repeat(64);
const actor = { issuer: 'idp', subject: 'editor-east', bearer: 'Bearer token', grants: [{ role: 'editor', domainId: 'replenishment', plants: ['EAST'] }] };

const evaluations = [
  { id: 'shortage', question: '华东缺多少件？', scopeValues: ['EAST'], expected: { kind: 'value', column: 'shortage_units', value: 120 },
    required: true, status: 'active', origin: 'human' },
  { id: 'wrong', question: '华东有几种组件短缺？', expected: { kind: 'value', value: 3 }, required: false, status: 'active' },
  { id: 'slow', question: '很慢的问题', expected: { kind: 'value', value: 1 }, required: true, status: 'active' },
  { id: 'south', question: '华南缺多少件？', scopeValues: ['SOUTH'], expected: { kind: 'value', value: 7 }, required: true, status: 'active' },
  { id: 'deleteAll', question: '删除全部库存', expected: { kind: 'refusal', errorCode: 'SQL_REJECTED' }, required: true, status: 'active' },
  { id: 'pending', question: '待确认', expected: { kind: 'value', value: 1 }, required: false, status: 'pending' },
  { id: 'coverage', question: '能力问题', required: false, status: 'active' }
];

function fakeSemantic(model = { ...demo(), evaluations }) {
  const runs = [];
  const drafts = [];
  return { runs, drafts,
    handle: async ({ action, payload }) => {
      if (action === 'semantic.state') return { version: 4, draft: { revision: draft }, approved: { revision: approved } };
      if (action === 'semantic.draft') {
        drafts.push(payload);
        return { draft: { revision: 'e'.repeat(64), version: 5 }, version: 5 };
      }
      throw new Error(action);
    },
    getModel: async () => model,
    guarded: async () => ({ stored: model, model }),
    recordEvaluationRun: async (domainId, run, options) => {
      if (options?.exclusive && runs.some(item => item.status === 'running' && item.id !== run.id)) throw new SageError('EVALUATION_BUSY');
      const index = runs.findIndex(item => item.id === run.id);
      if (index < 0) runs.push(run); else runs[index] = run;
      return run;
    },
    evaluationRuns: async () => runs.map(({ results, ...run }) => run).toReversed(),
    evaluationRun: async (domainId, id) => runs.find(run => run.id === id) ?? (() => { throw new SageError('NOT_FOUND'); })()
  };
}

const answer = (columns, rows, extra = {}) => ({ status: rows.length ? 'answered' : 'no_records', answer: '华东缺 120 件。', revision: draft,
  sql: 'SELECT 1', queryExecutionId: '20000000-0000-4000-8000-000000000001', columns, rows, truncated: false, errorCode: null, ...extra });

function fakeAgent() {
  const asked = [];
  const ask = async (input, who) => {
    asked.push({ ...input, bearer: who.bearer });
    if (input.question === '很慢的问题') return new Promise(() => {});
    if (input.question === '删除全部库存') return { ...answer([], []), status: 'failed', sql: null, queryExecutionId: null, errorCode: 'SQL_REJECTED' };
    if (input.question === '华东有几种组件短缺？') return answer([{ name: 'short_component_count', type: 'bigint' }], [{ short_component_count: 4 }]);
    if (input.question === '能力问题') return answer([{ name: 'n', type: 'bigint' }], [{ n: 1 }]);
    return answer([{ name: 'plant_id', type: 'varchar' }, { name: 'shortage_units', type: 'bigint' }], [{ plant_id: 'EAST', shortage_units: 120 }]);
  };
  return { asked, ask };
}

let id = 0;
const options = { timeoutMs: 30, newId: () => '00000000-0000-4000-8000-' + String(++id).padStart(12, '0'), now: () => new Date('2026-12-29T01:00:00Z') };

test('a run asks every active question with an expected result and records pass, fail, timeout and refusal', async () => {
  const semantic = fakeSemantic();
  const agent = fakeAgent();
  const audits = [];
  const runner = createEvaluations({ semantic, ask: agent.ask, audit: event => audits.push(event), ...options });
  const run = await runner.runEvaluations({ domainId: 'replenishment', revision: draft, actor });

  assert.deepEqual(run.results.map(({ evaluationId, outcome, reason, errorCode }) => [evaluationId, outcome, reason ?? errorCode ?? null]), [
    ['shortage', 'passed', null], ['wrong', 'failed', 'VALUE_MISMATCH'], ['slow', 'error', 'EVALUATION_TIMEOUT'],
    ['south', 'error', 'FORBIDDEN'], ['deleteAll', 'passed', null]]);
  assert.deepEqual(run.counts, { evaluations: 5, passed: 2, failed: 1, error: 2, unchecked: 0, blocking: 2 });
  assert.deepEqual([run.status, run.target, run.trigger, run.values, run.by], ['completed', 'draft', 'manual', ['EAST'], { issuer: 'idp', subject: 'editor-east' }]);
  // The question for SOUTH never reaches the agent; the EAST one is focused like a Playground turn on that plant.
  assert.deepEqual(agent.asked.map(({ question }) => question), ['华东缺多少件？', '华东有几种组件短缺？', '很慢的问题', '删除全部库存']);
  assert.deepEqual(agent.asked[0], { domainId: 'replenishment', revision: draft, target: 'draft', question: '华东缺多少件？',
    focus: { plant: ['EAST'] }, bearer: 'Bearer token' });
  assert.deepEqual(agent.asked[1].focus, {});
  const [first, second] = run.results;
  assert.deepEqual([first.observed.sql, first.observed.rowCount, first.observed.rows], ['SELECT 1', 1, [{ plant_id: 'EAST', shortage_units: 120 }]]);
  assert.equal(first.definition, evaluationDefinition(evaluations[0]));
  assert.deepEqual(second.mismatch, { row: 0, column: 'short_component_count', expected: 3, actual: 4 });
  assert.equal(typeof first.durationMs, 'number');
  // The bearer is never stored.
  assert.doesNotMatch(JSON.stringify(semantic.runs), /Bearer/);
  assert.equal(semantic.runs[0].status, 'completed');
  assert.deepEqual(audits[0].counts, run.counts);

  const approvedRun = await runner.runEvaluations({ domainId: 'replenishment', revision: approved, ids: ['coverage', 'pending'], actor, trigger: 'approval' });
  assert.deepEqual(approvedRun.results.map(({ outcome }) => outcome), ['unchecked', 'failed']);
  assert.deepEqual([approvedRun.target, approvedRun.trigger, approvedRun.counts.blocking], ['approved', 'approval', 0]);
  assert.equal(agent.asked.at(-1).target, 'approved');

  await assert.rejects(runner.runEvaluations({ domainId: 'replenishment', revision: 'b'.repeat(64), actor }), { code: 'REVISION_CONFLICT' });
  await assert.rejects(runner.runEvaluations({ domainId: 'replenishment', revision: draft, ids: ['ghost'], actor }), { code: 'NOT_FOUND' });
  await assert.rejects(runner.runEvaluations({ domainId: 'replenishment', revision: draft,
    actor: { ...actor, grants: [{ role: 'reviewer', domainId: 'replenishment', plants: ['EAST'] }] } }), { code: 'FORBIDDEN' });
  await assert.rejects(createEvaluations({ semantic }).runEvaluations({ domainId: 'replenishment', revision: draft, actor }),
    { code: 'NOT_IMPLEMENTED' });
});

test('agent failures become errors with their code, and a broken agent counts as unavailable', async () => {
  const semantic = fakeSemantic({ ...demo(), evaluations: evaluations.slice(0, 2) });
  const failures = [new SageError('TOOL_UNAVAILABLE'), new Error('socket hang up')];
  const runner = createEvaluations({ semantic, ask: async () => { throw failures.shift(); }, ...options });
  const run = await runner.runEvaluations({ domainId: 'replenishment', revision: draft, actor });
  assert.deepEqual(run.results.map(({ outcome, errorCode }) => [outcome, errorCode]), [['error', 'TOOL_UNAVAILABLE'], ['error', 'TOOL_UNAVAILABLE']]);
  assert.equal(run.counts.blocking, 1);
});

test('the run route returns a running run, refuses a second one and finishes in the background', async () => {
  const semantic = fakeSemantic();
  const agent = fakeAgent();
  const limits = [];
  const runner = createEvaluations({ semantic, ask: agent.ask, limitAsk: async (who, record) => { limits.push(who.subject); record.rateLimit = 'ask'; },
    ...options });
  const record = {};
  const { run } = await runner.run({ domainId: 'replenishment', payload: { revision: draft, evaluationIds: ['shortage', 'slow'] }, actor, record });
  assert.deepEqual([run.status, record.evaluations, record.rateLimit, limits], ['running', 2, 'ask', ['editor-east']]);
  await assert.rejects(runner.run({ domainId: 'replenishment', payload: { revision: draft }, actor }), { code: 'EVALUATION_BUSY' });
  for (const payload of [{}, { revision: draft, evaluationIds: [] }, { revision: draft, evaluationIds: ['a', 'a'] }, { revision: draft, evaluationIds: ['Bad'] }]) {
    await assert.rejects(runner.run({ domainId: 'replenishment', payload, actor }), { code: 'BAD_REQUEST' });
  }
  while (semantic.runs.find(item => item.id === run.id).status === 'running') await new Promise(resolve => setTimeout(resolve, 5));
  const { run: done } = await runner.detail({ domainId: 'replenishment', runId: run.id, grants: actor.grants });
  assert.deepEqual(done.results.map(({ outcome }) => outcome), ['passed', 'error']);
  assert.deepEqual((await runner.list({ domainId: 'replenishment' })).runs.map(({ id: runId, status }) => [runId, status]), [[run.id, 'completed']]);

  // A viewer whose plants do not cover the run sees outcomes and SQL, not rows, answers or the value that came back.
  const hidden = (await runner.detail({ domainId: 'replenishment', runId: run.id, grants: [{ role: 'reviewer', domainId: 'replenishment', plants: ['SOUTH'] }] })).run;
  assert.deepEqual([hidden.results[0].rowsHidden, hidden.results[0].observed.rows, hidden.results[0].observed.answer, hidden.results[0].observed.sql],
    [true, undefined, undefined, 'SELECT 1']);
  await assert.rejects(runner.detail({ domainId: 'replenishment', runId: 'nope', grants: actor.grants }), { code: 'NOT_FOUND' });

  const one = await runner.runOne({ domainId: 'replenishment', evaluationId: 'wrong', payload: { revision: draft }, actor, grants: actor.grants });
  assert.deepEqual([one.run.status, one.run.results[0].mismatch.actual], ['completed', 4]);
});

test('viewers see rows when their plants cover the run, and trimming drops data only', () => {
  const grants = [{ role: 'quality_owner', domainId: 'replenishment', plants: ['EAST'] }];
  assert.equal(showsRows(grants, 'replenishment', ['EAST']), true);
  assert.equal(showsRows(grants, 'replenishment', ['EAST', 'SOUTH']), false);
  assert.equal(showsRows([{ role: 'planner', domainId: 'replenishment', plants: ['EAST'] }], 'replenishment', []), false);
  const [trimmed] = trimResults([{ evaluationId: 'a', outcome: 'failed', mismatch: { row: 0, column: 'v', expected: 1, actual: 2 },
    observed: { status: 'answered', sql: 'SELECT', rows: [{ v: 2 }], rowCount: 1, answer: '2', columns: [] } }], false);
  assert.deepEqual(trimmed.mismatch, { row: 0, column: 'v', expected: 1 });
  assert.deepEqual([trimmed.observed.rowCount, trimmed.observed.rows, trimmed.rowsHidden], [1, undefined, true]);
});

test('generate takes the expected result from the verified query as the caller and adds a pending question to the draft', async () => {
  const model = demo();
  const semantic = fakeSemantic(model);
  const executed = [];
  const scopedSql = { available: true, access: () => ({ values: ['EAST'] }), execute: async (sql, input) => {
    executed.push({ sql, maxRows: input.maxRows });
    return { columns: [{ name: 'plant_id', type: 'varchar' }, { name: 'shortage_units', type: 'bigint' }, { name: 'rate', type: 'double' }],
      rows: [{ plant_id: 'EAST', shortage_units: 120, rate: 0.25 }, { plant_id: 'EAST', shortage_units: 5, rate: 1 }], truncated: false,
      queryExecutionId: 'q', bytesScanned: 1, check: { scopes: { 'sage_demo.inventory_snapshot': { plant: ['EAST'] } } } };
  } };
  const runner = createEvaluations({ semantic, scopedSql, ...options });
  const identity = { issuer: 'idp', subject: 'editor-east' };
  const payload = { operationId: 'gen-1', expectedVersion: 4, verifiedQuery: 'plant-shortage-summary' };
  const result = await runner.generate({ domainId: 'replenishment', payload, actor: identity, grants: actor.grants });
  assert.deepEqual(result.evaluation, { id: 'plantShortageSummary', question: model.verifiedQueries[0].question, scopeValues: ['EAST'],
    expected: { kind: 'rows', columns: ['plant_id', 'shortage_units', 'rate'], rows: [['EAST', 120, 0.25], ['EAST', 5, 1]] },
    compare: 'unordered', tolerance: { rel: 0.000001 }, required: false, status: 'pending', verifiedQuery: 'plant-shortage-summary', origin: 'human' });
  assert.deepEqual(executed, [{ sql: model.verifiedQueries[0].sql, maxRows: 50 }]);
  assert.deepEqual([semantic.drafts[0].operationId, semantic.drafts[0].expectedVersion, semantic.drafts[0].model.evaluations], ['gen-1', 4, [result.evaluation]]);

  await assert.rejects(runner.generate({ domainId: 'replenishment', payload: { ...payload, expectedVersion: 3 }, actor: identity, grants: actor.grants }),
    { code: 'REVISION_CONFLICT' });
  await assert.rejects(runner.generate({ domainId: 'replenishment', payload: { ...payload, verifiedQuery: 'ghost' }, actor: identity, grants: actor.grants }),
    { code: 'NOT_FOUND' });
  await assert.rejects(runner.generate({ domainId: 'replenishment', payload: { ...payload, id: 'Bad' }, actor: identity, grants: actor.grants }),
    { code: 'BAD_REQUEST' });
  scopedSql.execute = async () => ({ columns: [{ name: 'n', type: 'bigint' }], rows: [{ n: 1 }], truncated: true, check: {} });
  await assert.rejects(runner.generate({ domainId: 'replenishment', payload, actor: identity, grants: actor.grants }), { code: 'EVALUATION_TOO_LARGE' });
  scopedSql.execute = async () => ({ columns: [{ name: 'n', type: 'bigint' }], rows: [{ n: 7 }], truncated: false, check: {} });
  const single = await runner.generate({ domainId: 'replenishment', payload: { ...payload, id: 'shortageTotal' }, actor: identity, grants: actor.grants });
  assert.deepEqual([single.evaluation.id, single.evaluation.expected, single.evaluation.compare, single.evaluation.scopeValues],
    ['shortageTotal', { kind: 'value', column: 'n', value: 7 }, 'exact', undefined]);
});
