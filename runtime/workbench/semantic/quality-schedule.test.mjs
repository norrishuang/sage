// Daily rule checks: the time of day, the S3 lease that lets one of several tasks run a day, the log line and the
// CloudWatch metric of failures.
import assert from 'node:assert/strict';
import test from 'node:test';
import { SageError } from '../errors.mjs';
import { createLease, createMetricPublisher, createQualitySchedule, readScheduleTime, scheduledContexts } from './quality-schedule.mjs';

// Objects with S3 conditional write semantics: no etag creates only a missing object, an etag replaces only that version.
function bucket() {
  const objects = new Map();
  let version = 0;
  return { objects, document: key => ({
    load: async () => {
      await null;
      const object = objects.get(key);
      return object ? { value: structuredClone(object.value), etag: object.etag } : { value: null, etag: null };
    },
    save: async (value, etag) => {
      await null;
      const object = objects.get(key);
      if (etag ? object?.etag !== etag : object) return false;
      objects.set(key, { value: structuredClone(value), etag: '"' + ++version + '"' });
      return true;
    }
  }) };
}

const rule = (id, severity = 'error') => ({ id, severity, status: 'active' });
const approved = {
  sales: { revision: 'a'.repeat(64), model: { rules: [rule('orderAmount'), rule('note', 'warning')] } },
  stock: { revision: 'b'.repeat(64), model: { rules: [rule('stockKey')] } },
  empty: { revision: 'c'.repeat(64), model: { rules: [{ ...rule('off'), status: 'disabled' }] } }
};

function scheduler(store, { at = '2026-12-29T03:00:00Z', owner, failing = {} } = {}) {
  const executed = [];
  const lines = [];
  const metrics = [];
  const now = () => new Date(at);
  const schedule = createQualitySchedule({ time: readScheduleTime('02:30'), now,
    contexts: async () => ['sales', 'stock', 'empty', 'draftOnly'],
    semantic: { approved: async id => approved[id] ?? null },
    rules: { execute: async ({ domainId, revision, trigger }) => {
      executed.push({ domainId, revision, trigger });
      await new Promise(resolve => setTimeout(resolve, 5));
      if (failing[domainId] instanceof Error) throw failing[domainId];
      const blocking = failing[domainId] ?? 0;
      return { id: domainId + '-run', counts: { rules: 2, passed: 2 - blocking, violated: blocking, error: 0, blocking },
        results: [{ ruleId: approved[domainId].model.rules[0].id, severity: 'error', outcome: blocking ? 'violated' : 'passed', violations: 4 }] };
    } },
    lease: createLease({ document: store.document, owner, now }),
    publish: async metric => { metrics.push(metric); }, log: line => lines.push(line) });
  return { schedule, executed, lines, metrics };
}

test('two schedulers at the same time check each approved revision once and report failures', async () => {
  const store = bucket();
  const first = scheduler(store, { owner: 'task-1', failing: { sales: 1 } });
  const second = scheduler(store, { owner: 'task-2', failing: { sales: 1 } });
  const [a, b] = await Promise.all([first.schedule.tick(), second.schedule.tick()]);
  assert.deepEqual([a.ran, b.ran].sort(), [false, true]);
  const winner = a.ran ? first : second;
  const loser = a.ran ? second : first;
  assert.equal(loser.executed.length, 0);
  // Contexts without an approved revision or active rules are skipped.
  assert.deepEqual(winner.executed, [{ domainId: 'sales', revision: 'a'.repeat(64), trigger: 'schedule' },
    { domainId: 'stock', revision: 'b'.repeat(64), trigger: 'schedule' }]);
  assert.deepEqual(winner.metrics, [{ contextId: 'sales', failures: 1 }, { contextId: 'stock', failures: 0 }]);
  const failed = winner.lines.find(line => line.contextId === 'sales');
  assert.deepEqual([failed.event, failed.outcome, failed.run, failed.blocking], ['sage.semantic.quality.schedule', 'failed', 'sales-run',
    [{ ruleId: 'orderAmount', outcome: 'violated', violations: 4, errorCode: undefined }]]);
  assert.equal(winner.lines.find(line => line.contextId === 'stock').outcome, 'passed');
  const lease = store.objects.get('2026-12-29').value;
  assert.deepEqual([lease.status, lease.contexts, lease.failed, lease.owner], ['done', 2, 1, a.ran ? 'task-1' : 'task-2']);

  // The day is done for every task, also one that starts later.
  assert.equal((await scheduler(store, { owner: 'task-3' }).schedule.tick()).ran, false);
  assert.equal((await winner.schedule.tick()).ran, false);
});

test('nothing runs before the configured time, and a lease that its task left expires', async () => {
  const store = bucket();
  const early = scheduler(store, { at: '2026-12-29T02:29:00Z' });
  assert.deepEqual(await early.schedule.tick(), { day: '2026-12-29', ran: false });
  assert.equal(store.objects.size, 0);

  // A task took the lease and stopped. Others wait until it expires, then one takes it over.
  store.objects.set('2026-12-29', { value: { owner: 'gone', status: 'running', expiresAt: '2026-12-29T04:00:00Z' }, etag: '"x"' });
  assert.equal((await scheduler(store, { at: '2026-12-29T03:59:00Z' }).schedule.tick()).ran, false);
  const later = scheduler(store, { at: '2026-12-29T04:01:00Z', owner: 'task-4' });
  assert.equal((await later.schedule.tick()).ran, true);
  assert.equal(store.objects.get('2026-12-29').value.owner, 'task-4');
});

test('a check that cannot run counts as failed, and a metric that cannot be sent is logged', async () => {
  const store = bucket();
  const broken = scheduler(store, { failing: { sales: new SageError('NOT_IMPLEMENTED') } });
  await broken.schedule.tick();
  assert.deepEqual(broken.metrics[0], { contextId: 'sales', failures: 1 });
  assert.equal(broken.lines[0].errorCode, 'NOT_IMPLEMENTED');

  const lines = [];
  const schedule = createQualitySchedule({ time: { hour: 0, minute: 0 }, now: () => new Date('2026-12-30T01:00:00Z'),
    contexts: async () => ['stock'], semantic: { approved: async id => approved[id] },
    rules: { execute: async () => ({ id: 'r', counts: { blocking: 0 }, results: [] }) },
    lease: createLease({ document: bucket().document }), publish: async () => { throw new Error('throttled'); }, log: line => lines.push(line) });
  await schedule.tick();
  assert.deepEqual(lines.map(({ outcome }) => outcome), ['passed', 'metric_failed', 'completed']);
});

test('the schedule time is HH:MM in UTC or off, and failures reach CloudWatch with and without the Context', async () => {
  assert.equal(readScheduleTime(undefined), null);
  assert.equal(readScheduleTime(''), null);
  assert.deepEqual(readScheduleTime('18:05'), { hour: 18, minute: 5 });
  for (const value of ['24:00', '7:00', '07:60', 'daily']) assert.throws(() => readScheduleTime(value), /SAGE_QUALITY_SCHEDULE_UTC/);

  const sent = [];
  const publish = createMetricPublisher({ client: { send: async command => { sent.push(command.input); } } });
  await publish({ contextId: 'sales', failures: 3 });
  assert.deepEqual(sent, [{ Namespace: 'SAGE', MetricData: [
    { MetricName: 'QualityRuleFailures', Dimensions: [{ Name: 'ContextId', Value: 'sales' }], Value: 3, Unit: 'Count' },
    { MetricName: 'QualityRuleFailures', Value: 3, Unit: 'Count' }] }]);
});

test('the timer runs ticks until it stops', async () => {
  const store = bucket();
  const pending = [];
  const timers = { setTimeout: callback => { pending.push(callback); return { unref() {} }; }, clearTimeout: () => { pending.length = 0; } };
  const { executed, lines } = scheduler(store);
  const schedule = createQualitySchedule({ time: { hour: 0, minute: 0 }, now: () => new Date('2026-12-29T00:10:00Z'),
    contexts: async () => ['stock'], semantic: { approved: async id => approved[id] },
    rules: { execute: async () => { executed.push('stock'); return { id: 'r', counts: { blocking: 0 }, results: [] }; } },
    lease: createLease({ document: store.document }), log: line => lines.push(line), timers });
  schedule.start();
  assert.equal(pending.length, 1);
  pending.shift()();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(executed, ['stock']);
  assert.equal(pending.length, 1, 'the next tick is armed');
  await schedule.stop();
  assert.equal(pending.length, 0);
});

test('the daily check covers configured and managed Contexts by id', () => {
  const managed = new Map([['ecommerce', { id: 'ecommerce', name: '电商' }], ['replenishment', { id: 'replenishment' }]]);
  assert.deepEqual(scheduledContexts(['replenishment'], managed), ['replenishment', 'ecommerce']);
  assert.deepEqual(scheduledContexts([], new Map()), []);
});
