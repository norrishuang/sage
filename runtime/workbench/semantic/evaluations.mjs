// Standard questions as a regression check: each one is asked through the same agent as the Playground, as the person
// who runs it, and its structured result is compared with the expected one. Run summaries stay in the semantic state,
// per-question results in an immutable artifact, like rule runs.
import { createHash, randomUUID } from 'node:crypto';
import { permits, permitted } from '../authz/identity.mjs';
import { fail, SageError } from '../errors.mjs';
import { askValues } from '../mcp/scoped-sql.mjs';
import { compareAnswer } from './evaluation-compare.mjs';

// An agent turn takes up to 90 seconds and its AgentCore call up to 105.
export const evaluationTimeoutMs = 110_000;
// Unstarted questions give up before the run counts as lost (evaluationStaleMs in service.mjs).
const runBudgetMs = 50 * 60 * 1000;
const keptRows = 50;
const keptColumns = 30;
const keptCell = 200;
const keptAnswer = 2000;
const expectedRows = 50;
const expectedColumns = 30;
const expectedCell = 1000;
const revisionPattern = /^[a-f0-9]{64}$/;
const evaluationPattern = /^[a-z][A-Za-z0-9]{0,63}$/;
const runPattern = /^[a-f0-9-]{36}$/;
const slugPattern = /^[a-z][a-z0-9-]{0,63}$/;
const operationPattern = /^[a-zA-Z0-9._-]{1,128}$/;
const codePattern = /^[A-Z][A-Z_]{1,40}$/;
const scopeValuePattern = /^[A-Z][A-Z0-9_-]{0,31}$/;

// Questions that run when no ids are given: confirmed and with something to compare.
export const regression = evaluation => evaluation.status === 'active' && Boolean(evaluation.expected);

// The part of a question that decides its result. A result counts for every revision with the same definition.
export function evaluationDefinition({ question, scopeValues, expected, compare, tolerance }) {
  return createHash('sha256').update(JSON.stringify([question, scopeValues ?? null, expected ?? null, compare ?? null,
    tolerance ?? null])).digest('hex');
}

const clip = (value, limit = keptCell) => {
  const text = typeof value === 'object' && value !== null ? JSON.stringify(value) : value;
  return typeof text === 'string' && text.length > limit ? text.slice(0, limit) + '…' : text;
};

// What is kept of one answer: enough to see why it passed or failed.
function observedOf(answer) {
  const columns = (Array.isArray(answer?.columns) ? answer.columns : []).slice(0, keptColumns)
    .map(column => typeof column === 'string' ? { name: column, type: 'varchar' } : { name: String(column?.name), type: String(column?.type ?? '') });
  const rows = (Array.isArray(answer?.rows) ? answer.rows : []);
  return { status: answer?.status, errorCode: typeof answer?.errorCode === 'string' ? answer.errorCode : null,
    sql: typeof answer?.sql === 'string' ? answer.sql : null, queryExecutionId: answer?.queryExecutionId ?? null,
    sqlProvider: answer?.sqlProvider ?? null, truncated: answer?.truncated === true, columns, rows,
    answer: clip(answer?.answer ?? null, keptAnswer) };
}

const kept = observed => ({ ...observed, rowCount: observed.rows.length, rows: observed.rows.slice(0, keptRows)
  .map(row => Object.fromEntries(observed.columns.map(({ name }) => [name, clip(row?.[name] ?? null)]))) });

function within(ms, promise) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new SageError('EVALUATION_TIMEOUT')), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function summarize(results) {
  const count = outcome => results.filter(item => item.outcome === outcome).length;
  return { evaluations: results.length, passed: count('passed'), failed: count('failed'), error: count('error'),
    unchecked: count('unchecked'),
    // Required questions that failed or could not be checked; a release gate fails closed on both.
    blocking: results.filter(item => item.required && item.outcome !== 'passed').length };
}

// Viewers see result rows and answers when their scope values cover every value the run could read.
export function showsRows(grants, domainId, values) {
  const viewer = grants.filter(grant => grant.domainId === domainId && permits(grant, 'ontologies.read'));
  const covered = new Set(viewer.flatMap(grant => grant.plants ?? []));
  return viewer.length > 0 && values.every(value => covered.has(value));
}

export const trimResults = (results, show) => show ? results : results.map(({ observed, mismatch, ...result }) => ({ ...result,
  ...(observed ? { observed: { status: observed.status, errorCode: observed.errorCode, sql: observed.sql,
    queryExecutionId: observed.queryExecutionId, sqlProvider: observed.sqlProvider, truncated: observed.truncated,
    columns: observed.columns, rowCount: observed.rowCount } } : {}),
  ...(mismatch ? { mismatch: { row: mismatch.row, column: mismatch.column, expected: mismatch.expected } } : {}),
  ...(observed || mismatch ? { rowsHidden: true } : {}) }));

const camel = slug => slug.replace(/-([a-z0-9])/g, (_, letter) => letter.toUpperCase()).slice(0, 60);
const plainNumber = value => typeof value === 'number' && !Number.isInteger(value);

// The expected result of a verified query, from the rows it returns now.
function expectedOf({ columns, rows }, sql) {
  if (columns.length > expectedColumns || rows.length > expectedRows
    || rows.some(row => columns.some(({ name }) => typeof row[name] === 'string' && row[name].length > expectedCell))) {
    fail('EVALUATION_TOO_LARGE');
  }
  const cell = value => value === undefined ? null : typeof value === 'object' && value !== null ? JSON.stringify(value) : value;
  const table = rows.map(row => columns.map(({ name }) => cell(row[name])));
  // Floating point results can differ in the last digits between runs.
  const tolerance = table.flat().some(plainNumber) ? { tolerance: { rel: 0.000001 } } : {};
  if (rows.length === 1 && columns.length === 1) {
    return { expected: { kind: 'value', column: columns[0].name, value: table[0][0] },
      ...(tolerance.tolerance ? { compare: 'tolerance', ...tolerance } : { compare: 'exact' }) };
  }
  const ordered = /\border\s+by\b/i.test(sql);
  return { expected: { kind: 'rows', columns: columns.map(({ name }) => name), rows: table },
    compare: ordered ? tolerance.tolerance ? 'tolerance' : 'exact' : 'unordered', ...tolerance };
}

// ask(input, actor) answers one question like a Playground turn: input { domainId, revision, target, question, focus },
// actor the person who runs it, as the caller passes it. It resolves to the checked semantic turn with its errorCode.
// scopedSql runs verified queries as the caller, for generate. limitAsk counts a run like one Playground question.
export function createEvaluations({ semantic, ask, scopedSql, limitAsk = async () => {}, limitSql = async () => {},
  audit = () => {}, now = () => new Date(), clock = Date.now, newId = randomUUID, timeoutMs = evaluationTimeoutMs, concurrency = 2 } = {}) {
  // The pointer the agent answers from. Any other revision is not what a Playground user can ask.
  async function targetOf(domainId, revision) {
    const state = await semantic.handle({ action: 'semantic.state', domainId });
    if (state.approved?.revision === revision) return 'approved';
    if (state.draft?.revision === revision) return 'draft';
    fail('REVISION_CONFLICT');
  }

  async function begin({ domainId, revision, ids, actor, trigger = 'manual', select = regression }) {
    if (!ask) fail('NOT_IMPLEMENTED');
    if (!permitted(actor.grants, domainId, 'ask')) fail('FORBIDDEN');
    const target = await targetOf(domainId, revision);
    const model = await semantic.getModel(domainId, revision);
    const all = model.evaluations ?? [];
    const evaluations = ids ? ids.map(id => all.find(item => item.id === id) ?? fail('NOT_FOUND')) : all.filter(select);
    const values = askValues(actor.grants, domainId);
    const run = { id: newId(), revision, target, trigger, at: now().toISOString(), by: { issuer: actor.issuer, subject: actor.subject },
      values, status: 'running', counts: summarize([]) };
    return { run, context: { domainId, revision, target, model, values, actor }, evaluations };
  }

  async function check(evaluation, { domainId, revision, target, model, values, actor }, deadline) {
    const base = { evaluationId: evaluation.id, question: evaluation.question, required: evaluation.required,
      status: evaluation.status, definition: evaluationDefinition(evaluation),
      ...(evaluation.scopeValues ? { scopeValues: evaluation.scopeValues } : {}) };
    if (clock() > deadline) return { ...base, outcome: 'error', errorCode: 'EVALUATION_TIMEOUT', durationMs: 0 };
    const started = clock();
    let observed;
    if (evaluation.scopeValues?.some(value => !values.includes(value))) {
      // The agent would refuse this person the same way, so it is not asked.
      observed = observedOf({ status: 'failed', errorCode: 'FORBIDDEN', sql: null, queryExecutionId: null, columns: [], rows: [] });
    } else {
      const focus = evaluation.scopeValues ? Object.fromEntries((model.scopes ?? []).map(({ id }) => [id, evaluation.scopeValues])) : {};
      try {
        observed = observedOf(await within(timeoutMs, ask({ domainId, revision, target, question: evaluation.question, focus }, actor)));
      } catch (error) {
        const errorCode = typeof error?.code === 'string' && codePattern.test(error.code) ? error.code : 'TOOL_UNAVAILABLE';
        return { ...base, outcome: 'error', errorCode, durationMs: clock() - started };
      }
    }
    const verdict = evaluation.expected ? compareAnswer(evaluation, observed) : { outcome: 'unchecked' };
    return { ...base, ...verdict, durationMs: clock() - started, observed: kept(observed) };
  }

  async function finish({ run, context, evaluations }) {
    const deadline = clock() + runBudgetMs;
    const results = new Array(evaluations.length);
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(concurrency, evaluations.length) }, async () => {
      while (next < evaluations.length) {
        const index = next++;
        results[index] = await check(evaluations[index], context, deadline);
      }
    }));
    const done = { ...run, status: 'completed', finishedAt: now().toISOString(), counts: summarize(results) };
    await semantic.recordEvaluationRun(context.domainId, { ...done, results });
    audit({ contextId: context.domainId, run: done.id, revision: done.revision, trigger: done.trigger, counts: done.counts });
    return { ...done, results };
  }

  // Runs the selected questions of one revision as actor and records the run. Returns every result untrimmed, so
  // callers trim them for their viewer. actor: { issuer, subject, grants } and whatever ask needs, such as the bearer.
  // ids: these questions in this order; otherwise those that select accepts, active ones with an expected result by
  // default. A gate before approval can call this with trigger 'approval'.
  async function runEvaluations(input) {
    return finish(await begin(input));
  }

  function checkRevision(payload) {
    if (!revisionPattern.test(payload?.revision ?? '')) fail('BAD_REQUEST');
  }

  // Starts every selected question and returns the running run. The run continues after the response, because a
  // set of agent turns outlasts an HTTP request; GET runs/:run shows its result.
  async function run({ domainId, payload, actor, record = {} }) {
    checkRevision(payload);
    const { evaluationIds: ids } = payload;
    if (ids !== undefined && (!Array.isArray(ids) || !ids.length || ids.length > 128 || new Set(ids).size !== ids.length
      || !ids.every(id => typeof id === 'string' && evaluationPattern.test(id)))) fail('BAD_REQUEST');
    Object.assign(record, { revision: payload.revision });
    const started = await begin({ domainId, revision: payload.revision, ids, actor });
    await limitAsk(actor, record);
    await semantic.recordEvaluationRun(domainId, started.run, { exclusive: true });
    Object.assign(record, { evaluationRun: started.run.id, evaluations: started.evaluations.length });
    launch(started).catch(() => {});
    return { run: started.run };
  }

  // Finishes a recorded run after the response. A run that cannot finish is recorded as failed and rejects.
  function launch(started) {
    const { domainId } = started.context;
    return finish(started).catch(async error => {
      const errorCode = error instanceof SageError ? error.code : 'TOOL_UNAVAILABLE';
      audit({ contextId: domainId, run: started.run.id, outcome: 'failed', errorCode });
      await semantic.recordEvaluationRun(domainId, { ...started.run, status: 'failed', errorCode, finishedAt: now().toISOString() })
        .catch(() => {});
      throw error;
    });
  }

  // Starts a run for the release gate: input as for runEvaluations. It runs beside a run that a person started, and
  // done settles with the finished run.
  async function start(input) {
    const started = await begin(input);
    await semantic.recordEvaluationRun(input.domainId, started.run);
    return { run: started.run, done: launch(started) };
  }

  // One question, answered before the response.
  async function runOne({ domainId, evaluationId, payload, actor, grants, record = {} }) {
    checkRevision(payload);
    if (!evaluationPattern.test(evaluationId ?? '')) fail('BAD_REQUEST');
    Object.assign(record, { revision: payload.revision, evaluationId });
    const started = await begin({ domainId, revision: payload.revision, ids: [evaluationId], actor });
    await limitAsk(actor, record);
    const result = await finish(started);
    Object.assign(record, { evaluationRun: result.id, counts: result.counts });
    return { run: { ...result, results: trimResults(result.results, showsRows(grants, domainId, visibleValues(result))) } };
  }

  // A question is asked only for values of the person who runs it, so those values bound what the run read.
  const visibleValues = found => found.values;

  // Run summaries, newest first. They carry no results.
  const list = async ({ domainId }) => ({ runs: await semantic.evaluationRuns(domainId) });

  async function detail({ domainId, runId, grants }) {
    if (!runPattern.test(runId ?? '')) fail('NOT_FOUND');
    const found = await semantic.evaluationRun(domainId, runId);
    return { run: { ...found, results: trimResults(found.results, showsRows(grants, domainId, visibleValues(found))) } };
  }

  // Adds a pending question to the draft whose expected result is what the verified query returns now, as the caller.
  // A person confirms it by setting its status to active.
  async function generate({ domainId, payload, actor, identity = actor, grants, groups, record = {} }) {
    const { operationId, expectedVersion, verifiedQuery, id } = payload;
    if (!operationPattern.test(operationId ?? '') || !Number.isSafeInteger(expectedVersion)
      || !slugPattern.test(verifiedQuery ?? '') || (id !== undefined && !evaluationPattern.test(id ?? ''))) fail('BAD_REQUEST');
    if (!scopedSql?.available) fail('NOT_IMPLEMENTED');
    Object.assign(record, { verifiedQuery });
    const state = await semantic.handle({ action: 'semantic.state', domainId });
    if (state.version !== expectedVersion) fail('REVISION_CONFLICT');
    const base = state.draft ?? state.approved;
    if (!base) fail('WORKFLOW_CONFLICT');
    record.revision = base.revision;
    const caller = scopedSql.access(identity, grants, domainId, groups);
    if (caller.access) record.dataAccess = caller.access;
    const { stored, model } = await semantic.guarded(domainId, base.revision, caller.values);
    const query = stored.verifiedQueries?.find(item => item.id === verifiedQuery) ?? fail('NOT_FOUND');
    const taken = new Set((stored.evaluations ?? []).map(item => item.id));
    if (id !== undefined && taken.has(id)) fail('BAD_REQUEST');
    let evaluationId = id ?? camel(query.id);
    for (let suffix = 2; taken.has(evaluationId); suffix++) evaluationId = camel(query.id) + suffix;
    await limitSql(identity, record);
    const result = await scopedSql.execute(query.sql, { model, database: stored.sources[0].database, identity, caller,
      maxRows: expectedRows });
    Object.assign(record, { queryExecutionId: result.queryExecutionId, bytesScanned: result.bytesScanned, rows: result.rows.length });
    if (result.truncated) fail('EVALUATION_TOO_LARGE');
    // The values the query read become the scope of the question, so other people ask it for the same rows.
    const values = [...new Set(Object.values(result.check?.scopes ?? {}).flatMap(scopes => Object.values(scopes)).flat())]
      .filter(value => typeof value === 'string' && scopeValuePattern.test(value)).slice(0, 16);
    const evaluation = { id: evaluationId, question: query.question.slice(0, 2000),
      ...(values.length && stored.scopes?.length ? { scopeValues: values } : {}), ...expectedOf(result, query.sql),
      required: false, status: 'pending', verifiedQuery: query.id, origin: 'human' };
    const saved = await semantic.handle({ action: 'semantic.draft', domainId, actor: { issuer: identity.issuer, subject: identity.subject },
      payload: { operationId, expectedVersion, model: { ...stored, evaluations: [...stored.evaluations ?? [], evaluation] } } });
    Object.assign(record, { evaluationId, draft: saved.draft?.revision });
    return { ...saved, evaluation };
  }

  return { runEvaluations, run, start, runOne, list, detail, generate };
}
