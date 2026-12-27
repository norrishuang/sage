import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import models from '../extensions/cube/t7-models.cjs';

const files = process.argv.slice(2);
assert(files.length, 'Usage: node scripts/t8-audit.mjs ACCEPTANCE_JSONL [...]');
const records = files.flatMap(file => readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse));
const requests = records.filter(record => record.requestId && !record.scenario.startsWith('Client observed old request finish')
  && record.code !== 'METHOD_NOT_ALLOWED');
assert(requests.length);
const start = Math.min(...records.map(record => Date.parse(record.at))) - 30_000;
const end = Math.max(...records.map(record => Date.parse(record.at))) + 30_000;
const aws = (profile, ...args) => JSON.parse(execFileSync('aws', [
  '--profile', profile, '--region', 'cn-northwest-1', '--no-cli-pager', '--output', 'json', ...args,
], { encoding: 'utf8', timeout: 35_000 }));
const describe = (stack, name) => {
  const value = aws('cn', 'cloudformation', 'describe-stacks', '--stack-name', stack).Stacks[0].Outputs
    .find(output => output.OutputKey === name)?.OutputValue;
  assert(value, stack + ' must output ' + name);
  return value;
};
const profile = process.env.SAGE_T8_OBSERVE_PROFILE ?? 'sage-observe';
const logGroup = describe('SageDomains', 'LogGroup');
const cubeGroup = describe('SageT7Metrics', 'LogGroup');
const log = (scenario, evidence) => console.log(JSON.stringify({ scenario, ...evidence }));

function events(group, pattern) {
  return aws(profile, 'logs', 'filter-log-events', '--log-group-name', group, '--filter-pattern', pattern,
    '--start-time', String(start), '--end-time', String(end)).events.map(event => ({
    stream: event.logStreamName, timestamp: event.timestamp, ...JSON.parse(event.message),
  }));
}

const requestIds = new Set(requests.map(record => record.requestId));
let domainEvents;
let traces;
let cubeQueries;
for (let attempt = 0; attempt < 6; attempt++) {
  domainEvents = events(logGroup, '{ $.event = "sage.audit" }');
  traces = domainEvents.filter(trace => requestIds.has(trace.requestId));
  cubeQueries = events(cubeGroup, '{ $.event = "t7.cube.query" }').filter(trace => requestIds.has(trace.requestId));
  if (requests.every(record => traces.some(trace => trace.requestId === record.requestId))) break;
  await delay(3_000);
}
for (const request of requests) {
  const trace = traces.find(item => item.requestId === request.requestId);
  assert(trace, 'Missing Domains audit for ' + request.requestId);
  assert.equal(trace.status, request.status);
  if (request.code) assert.equal(trace.errorCode, request.code);
  if (request.event) {
    assert.equal(trace.t8?.eventId, request.event.eventId);
    assert.equal(trace.t8?.pointerVersion, request.event.pointerVersion);
    assert.equal(trace.releaseId, request.event.releaseId);
  }
  log('Domains request', { requestId: trace.requestId, name: request.scenario, at: trace.at, durationMs: trace.durationMs,
    releasePinnedAt: trace.releasePinnedAt, releaseId: trace.releaseId, action: trace.action, operationId: trace.operationId,
    status: trace.status, errorCode: trace.errorCode, t8: trace.t8, t8Probes: trace.t8Probes, tools: trace.tools });
}
for (const observed of records.filter(record => record.scenario.startsWith('Client observed old request finish'))) {
  const answer = traces.find(trace => trace.requestId === observed.requestId);
  const change = requests.find(record => record.event?.eventId === (observed.eventId ?? observed.rollbackEventId))?.event;
  assert.equal(answer?.releaseId, observed.oldReleaseId);
  assert.equal(change?.previousReleaseId, observed.oldReleaseId);
  assert(Date.parse(answer.releasePinnedAt) < Date.parse(change.at));
  assert(Date.parse(observed.finishedAt) > Date.parse(observed.switchedAt));
  log('In-flight pin across ' + change.action, { requestId: observed.requestId, oldReleaseId: observed.oldReleaseId,
    finishedAt: observed.finishedAt, switchedAt: observed.switchedAt, pinAt: answer.releasePinnedAt,
    eventAt: change.at, oldToolRevision: answer.tools[0].revision });
}
for (const interrupted of records.filter(record => record.scenario === 'Client stopped waiting for publish response')) {
  const attempts = domainEvents.filter(trace => trace.operationId === interrupted.operationId
    && trace.action === 'release.publish' && trace.status === 200);
  assert(attempts.length >= 2);
  assert.equal(attempts.filter(trace => trace.t8?.replayed === false).length, 1);
  assert.equal(new Set(attempts.map(trace => trace.t8?.eventId)).size, 1);
  log('Interrupted publication recovery', { operationId: interrupted.operationId,
    attempts: attempts.map(trace => ({ requestId: trace.requestId, at: trace.at, ...trace.t8 })) });
}
const [snapshot] = models.snapshots;
for (const trace of cubeQueries) {
  assert.equal(trace.plant, 'EAST');
  assert.equal(trace.snapshotId, snapshot.id);
  assert.equal(trace.snapshotAt, snapshot.dataAsOf);
  log('Cube gateway response', { requestId: trace.requestId, revision: trace.revision, groupBy: trace.groupBy,
    rows: trace.rows, snapshotAt: trace.snapshotAt, stream: trace.stream });
}
const ontop = describe('SageT8', 'OntopWorkgroup');
const t7 = describe('SageT7Metrics', 'WorkgroupName');
assert(cubeQueries.some(trace => trace.revision === models.loadModels()[1].revision));
for (const workgroup of [ontop, t7]) {
  const accepted = [];
  const { QueryExecutionIds } = aws(profile, 'athena', 'list-query-executions', '--work-group', workgroup, '--max-items', '250');
  for (let index = 0; index < QueryExecutionIds.length; index += 50) {
    const { QueryExecutions } = aws(profile, 'athena', 'batch-get-query-execution', '--query-execution-ids',
      ...QueryExecutionIds.slice(index, index + 50));
    accepted.push(...QueryExecutions.filter(query => {
      const submitted = Date.parse(query.Status.SubmissionDateTime);
      return submitted >= start && submitted <= end
        && /sage_t7_replenishment["`]?\.["`]?inventory_snapshot/i.test(query.Query);
    }));
  }
  const successful = accepted.filter(query => query.Status.State === 'SUCCEEDED');
  assert(successful.length, 'No physical inventory query in ' + workgroup);
  assert(successful.some(query => query.Query.includes(snapshot.id) && query.Query.includes('EAST')
    && query.Query.includes('2026-06-15') && query.Query.includes('scheduled_receipt_units')));
  for (const query of accepted) {
    log('Athena physical execution', { workgroup, queryExecutionId: query.QueryExecutionId, state: query.Status.State,
      submittedAt: query.Status.SubmissionDateTime, scannedBytes: query.Statistics.DataScannedInBytes, sql: query.Query });
  }
}
const bucket = describe('SageT8', 'ReleaseBucket');
const key = 't8/replenishment/domain/state.json';
const { Versions: versions } = aws('cn', 's3api', 'list-object-versions', '--bucket', bucket, '--prefix', key);
assert(versions?.length >= 2);
const current = versions.find(item => item.Key === key && item.IsLatest);
assert(current?.VersionId);
const temp = mkdtempSync(join(tmpdir(), 'sage-t8-audit-'));
try {
  const output = join(temp, 'state.json');
  const { VersionId } = aws(profile, 's3api', 'get-object', '--bucket', bucket, '--key', key, output);
  assert.equal(VersionId, current.VersionId);
  const { activeReleaseId, pointerVersion, history } = JSON.parse(readFileSync(output, 'utf8'));
  assert.equal(activeReleaseId, 'replenishment-2026-12-26.1');
  assert.equal(history.length, pointerVersion);
  log('S3 pointer persistence', { bucket, key, versionId: current.VersionId, timestamp: current.LastModified,
    activeReleaseId, pointerVersion, historySize: history.length, versionCount: versions.filter(item => item.Key === key).length });
} finally {
  rmSync(temp, { recursive: true });
}
