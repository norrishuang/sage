// The release gate on the semantic lifecycle: rules with the service identity and standard questions as the submitter,
// started at submission and required before an approval. Pass, failure, pending, warnings only, and no checks at all.
import assert from 'node:assert/strict';
import test from 'node:test';
import { SageError } from '../errors.mjs';
import { loadRegistry } from '../release/registry.mjs';
import { createEvaluations } from './evaluations.mjs';
import { loadSemanticModel } from './model.mjs';
import { createQualityGate, gateDetails, gateStatus } from './quality-gate.mjs';
import { createRules } from './rules.mjs';
import { configureSemantic } from './service.mjs';

const catalog = loadRegistry().catalog;
const demo = () => structuredClone(loadSemanticModel(new URL('../../../fixtures/demo/replenishment/semantic-model.json', import.meta.url)));
const env = { SAGE_SEMANTIC_DOMAINS_JSON: JSON.stringify({ replenishment: { databases: ['sage_demo'] } }) };
const editor = { issuer: 'https://idp', subject: 'editor', bearer: 'Bearer editor',
  grants: [{ role: 'editor', domainId: 'replenishment', plants: ['EAST'] }] };
const reviewer = { issuer: 'https://idp', subject: 'reviewer', grants: [{ role: 'reviewer', domainId: 'replenishment', plants: ['EAST'] }] };
const domainId = 'replenishment';

const rule = (id, kind, extra) => ({ id, label: id + ' 规则', kind, source: 'supplier-quote', severity: 'error', status: 'active',
  origin: 'human', ...extra });
const rules = [
  rule('quoteKeyUnique', 'unique', { columns: ['supplier_quote_id'] }),
  rule('priceRange', 'range', { columns: ['unit_price_cny'], params: { min: 0 }, severity: 'warning' }),
  rule('oldRule', 'not_null', { columns: ['supplier_id'], status: 'disabled' })
];
const question = (id, text, value, extra) => ({ id, question: text, expected: { kind: 'value', value }, required: true, status: 'active',
  origin: 'human', ...extra });
const questions = [
  question('shortage', '华东缺多少件？', 120),
  question('components', '华东有几种组件短缺？', 3, { required: false })
];

function memoryStore() {
  let state = { sequence: 0, version: 0, draft: null, review: null, approved: null, scans: [], history: [], operations: {} };
  let etag = 0;
  const artifacts = new Map();
  return {
    state: () => state,
    load: async () => ({ state: structuredClone(state), etag: String(etag) }),
    save: async (scope, tag, next) => tag === String(etag) && Boolean((state = structuredClone(next)) && ++etag),
    putArtifact: async (scope, kind, id, value) => { artifacts.set(kind + ':' + id, value); },
    getArtifact: async (scope, kind, id) => artifacts.get(kind + ':' + id) ?? null
  };
}

// violations: rows each kind of rule finds. answers: what the agent returns per question; a function can hold it back.
function fixture({ model = { ...demo(), rules, evaluations: questions }, violations = { unique: 0, range: 0 }, answers = {} } = {}) {
  const store = memoryStore();
  const tasks = [];
  const semantic = configureSemantic(env, catalog, { store });
  const executor = { calls: 0, async execute(sql) {
    this.calls += 1;
    const count = /GROUP BY/.test(sql) ? violations.unique : /unit_price_cny" </.test(sql) ? violations.range : 0;
    if (count instanceof Error) throw count;
    return { columns: [], rows: [{ violations: count, samples: null }], truncated: false, queryExecutionId: '20000000-0000-4000-8000-000000000001',
      bytesScanned: 10, executionMs: 1 };
  } };
  const asked = [];
  const ask = async (input, who) => {
    asked.push({ question: input.question, target: input.target, bearer: who.bearer });
    const value = await (typeof answers[input.question] === 'function' ? answers[input.question]() : answers[input.question] ?? 120);
    return { status: 'answered', answer: String(value), sql: 'SELECT 1', queryExecutionId: '20000000-0000-4000-8000-000000000002',
      columns: [{ name: 'n', type: 'bigint' }], rows: [{ n: value }], truncated: false, errorCode: null };
  };
  const audits = [];
  const gate = createQualityGate({ semantic, rules: createRules({ semantic, executor }), evaluations: createEvaluations({ semantic, ask }),
    audit: event => audits.push(event), schedule: task => { tasks.push(task); }, waitMs: 50 });
  semantic.setQualityGate(gate);
  const call = (action, payload, actor = editor) => semantic.handle({ action, domainId, actor: { issuer: actor.issuer, subject: actor.subject }, payload });
  async function submit(version = 1) {
    const { review } = await call('semantic.submit', { operationId: 'submit-' + version, expectedVersion: version });
    await gate.start({ domainId, revision: review.revision, actor: editor });
    return review.revision;
  }
  const approve = (revision, operationId = 'approve') => call('semantic.review', { operationId, revision, decision: 'approve' }, reviewer);
  const settle = async () => {
    while (tasks.length) await Promise.all(tasks.splice(0).map(task => task()));
    await new Promise(resolve => setTimeout(resolve, 5));
  };
  return { store, semantic, gate, executor, asked, audits, call, submit, approve, settle, model, violations };
}

const rejection = (code, check) => error => {
  assert.ok(error instanceof SageError, String(error));
  assert.equal(error.code, code);
  check?.(error);
  return true;
};

test('an approval waits for the submission checks, refuses blocking results and passes with warnings only', async () => {
  let release;
  const held = new Promise(resolve => { release = resolve; });
  const f = fixture({ violations: { unique: 2, range: 0 }, answers: { '华东缺多少件？': () => held.then(() => 120), '华东有几种组件短缺？': 4 } });
  await f.call('semantic.draft', { operationId: 'edit', expectedVersion: 0, model: f.model });
  const revision = await f.submit();

  // Questions ran as the submitter on the draft; the rules wait in the background.
  assert.deepEqual(f.asked.map(({ target, bearer }) => [target, bearer]), [['draft', 'Bearer editor'], ['draft', 'Bearer editor']]);
  const pending = await f.gate.report({ domainId, revision });
  assert.deepEqual([pending.status, pending.rules.status, pending.evaluations.status], ['pending', 'running', 'running']);
  await assert.rejects(f.approve(revision), rejection('QUALITY_GATE_PENDING'));
  assert.equal(f.store.state().history.at(-1).event, 'review.submitted', 'a pending gate is not a failed review');

  release();
  await f.settle();
  // The error rule found duplicates. The warning rule and the optional question do not block.
  await assert.rejects(f.approve(revision, 'approve-2'), rejection('QUALITY_GATE_FAILED', error => {
    assert.deepEqual(error.details, ['rule quoteKeyUnique: violated 2 rows']);
    assert.deepEqual(error.gate.warnings.map(({ kind, id }) => [kind, id]), [['evaluation', 'components']]);
  }));
  const failed = f.store.state().history.at(-1);
  assert.equal(failed.event, 'review.failed');
  assert.deepEqual([failed.quality.status, failed.quality.blocking[0].id, failed.quality.rules.trigger], ['failed', 'quoteKeyUnique', 'submit']);
  assert.equal(f.store.state().approved, null);
  // Only active rules ran, and the disabled one was left out.
  const [ruleRun] = await f.semantic.ruleRuns(domainId);
  assert.deepEqual([ruleRun.revision, ruleRun.trigger, ruleRun.counts.rules], [revision, 'submit', 2]);

  // The data is fixed and an editor runs the checks again. A warning rule now fails, which only warns.
  f.violations.unique = 0;
  f.violations.range = 3;
  await assert.rejects(f.gate.rerun({ domainId, payload: { revision }, actor: reviewer }), rejection('FORBIDDEN'));
  await f.gate.rerun({ domainId, payload: { revision }, actor: editor });
  await f.settle();
  const result = await f.approve(revision, 'approve-3');
  assert.equal(result.approved.revision, revision);
  assert.equal(result.approved.quality.status, 'passed');
  assert.deepEqual(result.approved.quality.warnings.map(({ id }) => id).sort(), ['components', 'priceRange']);
  assert.equal(f.store.state().history.at(-1).quality.status, 'passed');
  assert.ok(f.audits.some(event => event.part === 'approval' && event.outcome === 'passed'));
});

test('a Context without active rules or required questions passes, and warning questions never block', async () => {
  const empty = fixture({ model: demo() });
  await empty.call('semantic.draft', { operationId: 'edit', expectedVersion: 0, model: empty.model });
  const revision = await empty.submit();
  await empty.settle();
  const approved = await empty.approve(revision);
  assert.deepEqual([approved.approved.quality.status, approved.approved.quality.rules.status, approved.approved.quality.evaluations.status],
    ['passed', 'none', 'none']);
  assert.equal(empty.executor.calls, 0);
  assert.equal(empty.asked.length, 0);

  // Only warnings: a warning rule that errors and an optional question that fails.
  const warnings = fixture({ model: { ...demo(), rules: [rules[1]], evaluations: [questions[1]] },
    violations: { unique: 0, range: new SageError('SQL_TIMEOUT') }, answers: { '华东有几种组件短缺？': 9 } });
  await warnings.call('semantic.draft', { operationId: 'edit', expectedVersion: 0, model: warnings.model });
  const other = await warnings.submit();
  await warnings.settle();
  const passed = await warnings.approve(other);
  assert.equal(passed.approved.quality.status, 'passed');
  assert.deepEqual(passed.approved.quality.warnings.map(({ id, outcome, errorCode }) => [id, outcome, errorCode ?? null]),
    [['priceRange', 'error', 'SQL_TIMEOUT'], ['components', 'failed', null]]);
});

test('an approval runs missing rules itself but cannot ask questions, so they fail until an editor runs them', async () => {
  const f = fixture();
  await f.call('semantic.draft', { operationId: 'edit', expectedVersion: 0, model: f.model });
  // Submitted without starting the gate, as a revision submitted before the gate existed.
  const { review } = await f.call('semantic.submit', { operationId: 'submit', expectedVersion: 1 });
  await assert.rejects(f.approve(review.revision), rejection('QUALITY_GATE_FAILED', error => {
    assert.deepEqual(error.details, ['evaluations: missing']);
    assert.deepEqual([error.gate.rules.status, error.gate.rules.trigger], ['passed', 'approval']);
  }));
  assert.equal(f.asked.length, 0, 'the reviewer asked nothing');

  // The submitter's rerun asks them; the rule run of the approval still counts.
  await f.gate.rerun({ domainId, payload: { revision: review.revision }, actor: editor });
  await assert.rejects(f.gate.rerun({ domainId, payload: { revision: review.revision }, actor: editor }), rejection('QUALITY_GATE_PENDING'));
  await f.settle();
  assert.equal((await f.approve(review.revision, 'approve-2')).approved.quality.status, 'passed');

  // A rule that cannot run blocks like a violation.
  const broken = fixture({ violations: { unique: new SageError('SQL_SCAN_LIMIT'), range: 0 } });
  await broken.call('semantic.draft', { operationId: 'edit', expectedVersion: 0, model: broken.model });
  const revision = await broken.submit();
  await broken.settle();
  await assert.rejects(broken.approve(revision), rejection('QUALITY_GATE_FAILED', error => {
    assert.deepEqual(error.details, ['rule quoteKeyUnique: error SQL_SCAN_LIMIT']);
  }));
});

test('a new draft withdraws the submission and its gate; the next submission checks the new revision', async () => {
  const f = fixture({ violations: { unique: 1, range: 0 } });
  await f.call('semantic.draft', { operationId: 'edit', expectedVersion: 0, model: f.model });
  const first = await f.submit();
  await f.settle();
  await assert.rejects(f.approve(first), rejection('QUALITY_GATE_FAILED'));
  // The editor disables the failing rule, which is a new revision.
  const fixed = { ...f.model, rules: f.model.rules.map(item => item.id === 'quoteKeyUnique' ? { ...item, status: 'disabled' } : item) };
  await f.call('semantic.draft', { operationId: 'edit-2', expectedVersion: 1, model: fixed });
  assert.equal(f.store.state().review, null);
  await assert.rejects(f.gate.rerun({ domainId, payload: { revision: first }, actor: editor }), rejection('WORKFLOW_CONFLICT'));
  const second = await f.submit(2);
  assert.notEqual(second, first);
  await f.settle();
  assert.equal((await f.approve(second, 'approve-2')).approved.revision, second);
});

test('the gate status needs every blocking part, and details name each reason', () => {
  const part = (status, blocks = true) => ({ status, blocks });
  assert.equal(gateStatus([part('passed'), part('none', false)]), 'passed');
  assert.equal(gateStatus([part('running'), part('passed')]), 'pending');
  assert.equal(gateStatus([part('running'), part('stale')]), 'failed');
  assert.equal(gateStatus([part('missing', false), part('failed', false)]), 'passed');
  assert.deepEqual(gateDetails({ rules: { blocks: true, status: 'unavailable', errorCode: 'NOT_IMPLEMENTED' },
    evaluations: { blocks: true, status: 'failed' }, blocking: [{ kind: 'evaluation', id: 'shortage', outcome: 'failed', reason: 'VALUE_MISMATCH' }] }),
  ['rules: unavailable NOT_IMPLEMENTED', 'evaluation shortage: failed VALUE_MISMATCH']);
});
