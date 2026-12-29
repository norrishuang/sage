// Release gate: a reviewer approves a revision only after its active rules and its required standard questions passed
// on exactly that revision. Rules run with the service identity, at submission and again at approval when no run
// exists. Questions run at submission as the submitter, because reviewers cannot ask; only editors run them again.
// Warning rules and optional questions are reported but never block.
import { permitted } from '../authz/identity.mjs';
import { fail, SageError } from '../errors.mjs';

// A gate rule run that has not finished by then was lost with its task. Question runs go stale in service.mjs.
export const gateRuleStaleMs = 30 * 60 * 1000;
// How long an approval waits for rules it has to run itself before it answers QUALITY_GATE_PENDING.
export const approvalWaitMs = 60_000;
// Recent runs of the revision that are read to find one that checked every gate item.
const searchDepth = 10;
const listLimit = 50;
const revisionPattern = /^[a-f0-9]{64}$/;

export const gateRules = model => (model.rules ?? []).filter(rule => rule.status === 'active');
// Required questions block; other active questions with an expected result run beside them as warnings.
export const gateQuestion = evaluation => evaluation.status === 'active' && (evaluation.required === true || Boolean(evaluation.expected));
export const gateQuestions = model => (model.evaluations ?? []).filter(gateQuestion);

const blockingStates = ['failed', 'missing', 'stale', 'unavailable'];

// Overall status of the parts that can block: failed when one cannot pass as it stands, pending while one still runs.
export function gateStatus(parts) {
  const blocking = parts.filter(part => part.blocks);
  if (blocking.some(part => blockingStates.includes(part.status))) return 'failed';
  return blocking.some(part => part.status === 'running') ? 'pending' : 'passed';
}

// One line per reason, for the error details of a refused approval.
export function gateDetails(report) {
  const lines = [];
  for (const [name, part] of [['rules', report.rules], ['evaluations', report.evaluations]]) {
    if (part.blocks && part.status !== 'passed' && part.status !== 'failed') {
      lines.push(name + ': ' + part.status + (part.errorCode ? ' ' + part.errorCode : ''));
    }
  }
  for (const item of report.blocking) {
    lines.push(item.kind + ' ' + item.id + ': ' + item.outcome + [item.violations !== undefined && item.violations + ' rows',
      item.reason, item.errorCode].filter(Boolean).map(text => ' ' + text).join(''));
  }
  return lines.slice(0, listLimit);
}

const ruleItem = (result, labels) => ({ kind: 'rule', id: result.ruleId, ...(labels.get(result.ruleId) ? { label: labels.get(result.ruleId) } : {}),
  severity: result.severity, outcome: result.outcome, ...(result.outcome === 'violated' ? { violations: result.violations } : {}),
  ...(result.errorCode ? { errorCode: result.errorCode } : {}) });
const questionItem = result => ({ kind: 'evaluation', id: result.evaluationId, question: String(result.question ?? '').slice(0, 200),
  required: result.required === true, outcome: result.outcome, ...(result.reason ? { reason: result.reason } : {}),
  ...(result.errorCode ? { errorCode: result.errorCode } : {}) });

// rules: createRules(...); evaluations: createEvaluations(...). limitAsk counts a question run like Playground questions.
export function createQualityGate({ semantic, rules, evaluations, limitAsk = async () => {}, audit = () => {},
  now = () => new Date(), waitMs = approvalWaitMs, schedule = task => { task().catch(() => {}); } }) {
  const fresh = (entry, ms) => entry?.status === 'running' && now().getTime() - Date.parse(entry.at) < ms;
  const record = (domainId, revision, name, entry) => semantic.recordGate(domainId, revision,
    gate => ({ ...gate, [name]: entry })).catch(() => {});

  // The newest run of the revision whose results include every id, with those results.
  async function covering(summaries, load, ids, field) {
    for (const summary of summaries.slice(0, searchDepth)) {
      const run = await load(summary.id);
      const found = new Map(run.results.map(result => [result[field], result]));
      if (ids.every(id => found.has(id))) return run;
    }
    return null;
  }

  async function rulePart(domainId, revision, model, tracking) {
    const active = gateRules(model);
    const required = active.filter(rule => rule.severity === 'error').length;
    const base = { blocks: required > 0, checks: active.length, required };
    if (!active.length) return { ...base, status: 'none', blocking: [], warnings: [] };
    const runs = (await semantic.ruleRuns(domainId)).filter(run => run.revision === revision);
    const run = await covering(runs, id => semantic.ruleRun(domainId, id), active.map(rule => rule.id), 'ruleId');
    if (run) {
      const ids = new Set(active.map(rule => rule.id));
      const labels = new Map(active.map(rule => [rule.id, rule.label]));
      const open = run.results.filter(result => ids.has(result.ruleId) && result.outcome !== 'passed').map(result => ruleItem(result, labels));
      const blocking = open.filter(item => item.severity === 'error');
      return { ...base, status: blocking.length ? 'failed' : 'passed', runId: run.id, trigger: run.trigger, at: run.finishedAt ?? run.at,
        counts: run.counts, blocking, warnings: open.filter(item => item.severity !== 'error') };
    }
    const entry = tracking?.rules;
    const status = entry?.status === 'running' ? fresh(entry, gateRuleStaleMs) ? 'running' : 'stale'
      : entry?.status === 'failed' ? 'unavailable' : 'missing';
    return { ...base, status, ...(entry?.errorCode ? { errorCode: entry.errorCode } : {}), blocking: [], warnings: [] };
  }

  async function questionPart(domainId, revision, model, tracking) {
    const questions = gateQuestions(model);
    const required = questions.filter(item => item.required === true);
    const base = { blocks: required.length > 0, checks: questions.length, required: required.length };
    if (!questions.length) return { ...base, status: 'none', blocking: [], warnings: [] };
    const all = (await semantic.evaluationRuns(domainId)).filter(run => run.revision === revision);
    const done = all.filter(run => run.status === 'completed');
    const run = await covering(done, id => semantic.evaluationRun(domainId, id), (required.length ? required : questions).map(item => item.id),
      'evaluationId');
    if (run) {
      const ids = new Set(questions.map(item => item.id));
      const open = run.results.filter(result => ids.has(result.evaluationId) && result.outcome !== 'passed').map(questionItem);
      const blocking = open.filter(item => item.required);
      return { ...base, status: blocking.length ? 'failed' : 'passed', runId: run.id, trigger: run.trigger, at: run.finishedAt ?? run.at,
        counts: run.counts, blocking, warnings: open.filter(item => !item.required) };
    }
    const entry = tracking?.evaluations;
    const started = entry?.runId && all.find(item => item.id === entry.runId);
    let status;
    let errorCode = entry?.errorCode;
    if (started) {
      status = started.status === 'running' ? 'running' : started.errorCode === 'EVALUATION_ABANDONED' ? 'stale' : 'unavailable';
      errorCode = started.errorCode ?? errorCode;
    } else {
      status = entry?.status === 'running' ? fresh(entry, gateRuleStaleMs) ? 'running' : 'stale'
        : entry?.status === 'failed' ? 'unavailable' : 'missing';
    }
    return { ...base, status, ...(errorCode ? { errorCode } : {}), blocking: [], warnings: [] };
  }

  // The gate of one revision as it stands now, from the recorded runs. Reading it runs nothing.
  async function report({ domainId, revision }) {
    const [model, state] = await Promise.all([semantic.getModel(domainId, revision), semantic.handle({ action: 'semantic.state', domainId })]);
    const tracking = state.review?.revision === revision ? state.review.gate ?? null : null;
    const [rulesPart, questionsPart] = await Promise.all([rulePart(domainId, revision, model, tracking),
      questionPart(domainId, revision, model, tracking)]);
    return { revision, status: gateStatus([rulesPart, questionsPart]), checkedAt: now().toISOString(),
      ...(tracking ? { startedAt: tracking.startedAt, startedBy: tracking.by } : {}),
      rules: rulesPart, evaluations: questionsPart,
      blocking: [...rulesPart.blocking, ...questionsPart.blocking].slice(0, listLimit),
      warnings: [...rulesPart.warnings, ...questionsPart.warnings].slice(0, listLimit) };
  }

  // Runs the active rules once; a second caller while a run is fresh does nothing. It never throws.
  // claimed: the caller has already marked the rules as running.
  async function runRules(domainId, revision, { trigger, by, claimed = false }) {
    const claim = claimed ? { changed: true } : await semantic.recordGate(domainId, revision, gate => fresh(gate?.rules, gateRuleStaleMs)
      ? undefined : { ...gate, rules: { status: 'running', at: now().toISOString() } }).catch(() => ({ changed: true }));
    if (!claim.changed) return;
    try {
      const run = await rules.execute({ domainId, revision, trigger, by });
      audit({ contextId: domainId, revision, part: 'rules', trigger, run: run.id, counts: run.counts });
      await record(domainId, revision, 'rules', { status: 'completed', runId: run.id, at: run.finishedAt });
    } catch (error) {
      const errorCode = error instanceof SageError ? error.code : 'TOOL_UNAVAILABLE';
      audit({ contextId: domainId, revision, part: 'rules', trigger, outcome: 'failed', errorCode });
      await record(domainId, revision, 'rules', { status: 'failed', errorCode, at: now().toISOString() });
    }
  }

  // Asks the gate questions as actor. The start is awaited, so a refusal is recorded before this returns.
  async function runQuestions(domainId, revision, actor, trigger) {
    try {
      await limitAsk(actor, {});
      const { run, done } = await evaluations.start({ domainId, revision, actor, trigger, select: gateQuestion });
      await record(domainId, revision, 'evaluations', { status: 'running', runId: run.id, at: run.at });
      done.then(finished => {
        audit({ contextId: domainId, revision, part: 'evaluations', trigger, run: run.id, counts: finished.counts });
        return record(domainId, revision, 'evaluations', { status: 'completed', runId: run.id, at: finished.finishedAt });
      }, error => record(domainId, revision, 'evaluations', { status: 'failed', runId: run.id,
        errorCode: error instanceof SageError ? error.code : 'TOOL_UNAVAILABLE', at: now().toISOString() }));
    } catch (error) {
      const errorCode = error instanceof SageError ? error.code : 'TOOL_UNAVAILABLE';
      audit({ contextId: domainId, revision, part: 'evaluations', trigger, outcome: 'failed', errorCode });
      await record(domainId, revision, 'evaluations', { status: 'failed', errorCode, at: now().toISOString() });
    }
  }

  // Starts the checks of a submitted revision. actor: the person who submitted or reruns them, with what ask needs.
  // force: run again although checks were started for this submission; refused while they still run.
  async function start({ domainId, revision, actor, trigger = 'submit', force = false }) {
    const model = await semantic.getModel(domainId, revision);
    const ruleCount = gateRules(model).length;
    const questionCount = gateQuestions(model).length;
    const at = now().toISOString();
    const by = { issuer: actor.issuer, subject: actor.subject };
    const claim = await semantic.recordGate(domainId, revision, gate => {
      if (gate && !force) return undefined;
      if (gate && (fresh(gate.rules, gateRuleStaleMs) || fresh(gate.evaluations, gateRuleStaleMs))) fail('QUALITY_GATE_PENDING');
      return { startedAt: at, by, trigger, rules: ruleCount ? { status: 'running', at } : { status: 'skipped', at },
        evaluations: questionCount ? { status: 'running', at } : { status: 'skipped', at } };
    });
    if (!claim.changed) return claim.gate;
    if (ruleCount) schedule(() => runRules(domainId, revision, { trigger, by, claimed: true }));
    if (questionCount) await runQuestions(domainId, revision, actor, trigger);
    return (await semantic.recordGate(domainId, revision, () => undefined)).gate;
  }

  // Called by the approval. Runs the rules when no run of this revision exists, waits for them a bounded time, and
  // throws QUALITY_GATE_FAILED or QUALITY_GATE_PENDING with the report in error.gate. Returns the passed report.
  async function require({ domainId, revision, actor }) {
    let current = await report({ domainId, revision });
    if (current.rules.blocks && current.rules.status === 'missing') {
      let timer;
      await Promise.race([runRules(domainId, revision, { trigger: 'approval', by: { issuer: actor.issuer, subject: actor.subject } }),
        new Promise(resolve => { timer = setTimeout(resolve, waitMs); })]);
      clearTimeout(timer);
      current = await report({ domainId, revision });
    }
    audit({ contextId: domainId, revision, part: 'approval', outcome: current.status,
      blocking: current.blocking.length, warnings: current.warnings.length });
    if (current.status === 'passed') return current;
    const code = current.status === 'pending' ? 'QUALITY_GATE_PENDING' : 'QUALITY_GATE_FAILED';
    throw Object.assign(new SageError(code), { details: gateDetails(current), gate: current });
  }

  const pending = async (domainId, revision) => {
    const state = await semantic.handle({ action: 'semantic.state', domainId });
    if (state.review?.revision !== revision) fail('WORKFLOW_CONFLICT');
  };

  // GET: the gate of a revision. Any reader of the Context may see it; it names items and outcomes only.
  async function detail({ domainId, revision }) {
    if (!revisionPattern.test(revision ?? '')) fail('NOT_FOUND');
    return { gate: await report({ domainId, revision }) };
  }

  // POST: an editor runs the checks of the revision under review again, as themselves.
  async function rerun({ domainId, payload, actor, record: trace = {} }) {
    if (!revisionPattern.test(payload?.revision ?? '')) fail('BAD_REQUEST');
    trace.revision = payload.revision;
    await pending(domainId, payload.revision);
    const model = await semantic.getModel(domainId, payload.revision);
    // Questions run as this person, so they need the ask permission like any other run.
    if (gateQuestions(model).length && !permitted(actor.grants, domainId, 'ask')) fail('FORBIDDEN');
    await start({ domainId, revision: payload.revision, actor, trigger: 'rerun', force: true });
    return { gate: await report({ domainId, revision: payload.revision }) };
  }

  return { start, report, require, detail, rerun };
}
