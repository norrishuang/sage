// Daily rule checks of every approved revision, inside the Workbench process. Several tasks run the scheduler; a lease
// object in S3, written with a conditional put, lets one of them run the checks of a day. Standard questions are not
// scheduled: they run as a person, with that person's token.
import { randomUUID } from 'node:crypto';
import { CloudWatchClient, PutMetricDataCommand } from '@aws-sdk/client-cloudwatch';
import { SageError } from '../errors.mjs';
import { gateRules } from './quality-gate.mjs';

export const metricNamespace = 'SAGE';
export const failureMetric = 'QualityRuleFailures';
// A task that took the lease and stopped leaves the day to another task after this long.
export const leaseMs = 2 * 60 * 60 * 1000;
const tickMs = 5 * 60 * 1000;
const timePattern = /^([01]\d|2[0-3]):([0-5]\d)$/;

// SAGE_QUALITY_SCHEDULE_UTC: HH:MM in UTC. Absent or empty turns the schedule off.
export function readScheduleTime(value) {
  if (value === undefined || value === '') return null;
  const match = timePattern.exec(value);
  if (!match) throw new Error('SAGE_QUALITY_SCHEDULE_UTC must be HH:MM in UTC');
  return { hour: Number(match[1]), minute: Number(match[2]) };
}

// document(key) returns { load() -> { value, etag }, save(value, etag) -> boolean } with S3 conditional writes:
// save without etag creates the object only when it does not exist, with etag replaces only that version.
export function createLease({ document, owner = randomUUID(), now = () => new Date(), ttlMs = leaseMs }) {
  async function acquire(day) {
    const lease = document(day);
    const { value, etag } = await lease.load();
    if (value?.status === 'done') return null;
    if (value && Date.parse(value.expiresAt) > now().getTime()) return null;
    const held = { owner, status: 'running', acquiredAt: now().toISOString(), expiresAt: new Date(now().getTime() + ttlMs).toISOString() };
    if (!await lease.save(held, value ? etag : null)) return null;
    return {
      async complete(summary) {
        const current = await lease.load();
        if (current.value?.owner !== owner) return false;
        return lease.save({ ...current.value, status: 'done', finishedAt: now().toISOString(), ...summary }, current.etag);
      }
    };
  }
  return { acquire };
}

// PutMetricData of the failures of one Context: one value with its ContextId and one without, for a single alarm.
export function createMetricPublisher({ client = new CloudWatchClient({ maxAttempts: 3 }), namespace = metricNamespace } = {}) {
  return ({ contextId, failures }) => client.send(new PutMetricDataCommand({ Namespace: namespace, MetricData: [
    { MetricName: failureMetric, Dimensions: [{ Name: 'ContextId', Value: contextId }], Value: failures, Unit: 'Count' },
    { MetricName: failureMetric, Value: failures, Unit: 'Count' }
  ] }), { abortSignal: AbortSignal.timeout(5000) });
}

// The Contexts a daily check covers: the configured ones and the managed ones. managed maps each id to its record,
// so only its keys are ids.
export const scheduledContexts = (configured, managed) => [...new Set([...configured, ...managed.keys()])];

// contexts() lists the Context IDs to check; rules is createRules(...); log writes one structured line.
export function createQualitySchedule({ time, contexts, semantic, rules, lease, publish = async () => {}, log = () => {},
  now = () => new Date(), intervalMs = tickMs, timers = { setTimeout, clearTimeout } }) {
  const finished = new Set();
  let timer;
  let running;

  async function check(domainId) {
    const approved = await semantic.approved(domainId);
    if (!approved || !gateRules(approved.model).length) return null;
    const entry = { event: 'sage.semantic.quality.schedule', contextId: domainId, revision: approved.revision };
    let failures;
    try {
      const run = await rules.execute({ domainId, revision: approved.revision, trigger: 'schedule' });
      failures = run.counts.blocking;
      Object.assign(entry, { run: run.id, counts: run.counts, outcome: failures ? 'failed' : 'passed',
        ...(failures ? { blocking: run.results.filter(item => item.severity === 'error' && item.outcome !== 'passed')
          .slice(0, 20).map(({ ruleId, outcome, violations, errorCode }) => ({ ruleId, outcome, violations, errorCode })) } : {}) });
    } catch (error) {
      // A check that cannot run fails closed, like an approval.
      failures = Math.max(1, gateRules(approved.model).filter(rule => rule.severity === 'error').length);
      Object.assign(entry, { outcome: 'failed', errorCode: error instanceof SageError ? error.code : 'TOOL_UNAVAILABLE' });
    }
    log(entry);
    try {
      await publish({ contextId: domainId, failures });
    } catch {
      log({ event: 'sage.semantic.quality.schedule', contextId: domainId, outcome: 'metric_failed' });
    }
    return { contextId: domainId, failures };
  }

  // Runs the checks of today when its time has passed and no task has run them. Returns what it did.
  async function tick() {
    const at = now();
    const day = at.toISOString().slice(0, 10);
    const due = Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate(), time.hour, time.minute);
    if (at.getTime() < due || finished.has(day)) return { day, ran: false };
    let held;
    try {
      held = await lease.acquire(day);
    } catch {
      log({ event: 'sage.semantic.quality.schedule', day, outcome: 'lease_failed' });
      return { day, ran: false };
    }
    // Another task has the lease. It is read again on the next tick in case that task stops.
    if (!held) return { day, ran: false };
    finished.add(day);
    const results = [];
    for (const domainId of await contexts().catch(() => [])) {
      try {
        const result = await check(domainId);
        if (result) results.push(result);
      } catch (error) {
        log({ event: 'sage.semantic.quality.schedule', contextId: domainId, outcome: 'failed',
          errorCode: error instanceof SageError ? error.code : 'TOOL_UNAVAILABLE' });
      }
    }
    const failed = results.filter(item => item.failures).length;
    log({ event: 'sage.semantic.quality.schedule', day, outcome: 'completed', contexts: results.length, failed });
    await held.complete({ contexts: results.length, failed }).catch(() => {});
    return { day, ran: true, results };
  }

  function next() {
    timer = timers.setTimeout(() => {
      running = tick().catch(() => {}).finally(() => { running = undefined; if (timer) next(); });
    }, intervalMs);
    timer?.unref?.();
  }

  return {
    tick,
    start() {
      if (timer) return;
      timer = true;
      next();
    },
    async stop() {
      if (timer && timer !== true) timers.clearTimeout(timer);
      timer = undefined;
      await running;
    }
  };
}
