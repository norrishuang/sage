import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { chinaAws } from './t4-tunnel.mjs';

const paths = process.argv.slice(2);
assert(paths.length, 'Usage: node scripts/t6-audit.mjs ACCEPTANCE_JSONL [...]');
const rows = paths.flatMap(path => readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse));
const ids = new Set(rows.map(row => row.requestId).filter(Boolean));
const reportIds = new Set(rows.map(row => row.reportId).filter(Boolean));
const times = rows.map(row => Date.parse(row.at));
assert(ids.size && times.every(Number.isFinite));
process.env.AWS_PROFILE = 'cn';
const logGroup = chinaAws('cloudformation', 'describe-stacks', '--stack-name', 'SageDomains',
  '--query', "Stacks[0].Outputs[?OutputKey=='LogGroup'].OutputValue | [0]", '--output', 'text');
const bucket = chinaAws('cloudformation', 'describe-stacks', '--stack-name', 'SageT6Data',
  '--query', "Stacks[0].Outputs[?OutputKey=='Bucket'].OutputValue | [0]", '--output', 'text');

function inspect(...args) {
  const profile = process.env.SAGE_T6_OBSERVE_PROFILE ?? 'cn';
  return JSON.parse(execFileSync('aws', ['--profile', profile, '--region', 'cn-northwest-1', '--no-cli-pager', '--output',
    'json', ...args], { encoding: 'utf8', timeout: 45_000, maxBuffer: 8 * 1024 * 1024 }));
}

const traces = new Map();
for (let i = 0; i < 10; i++) {
  const { events } = inspect('logs', 'filter-log-events', '--log-group-name', logGroup,
    '--start-time', String(Math.min(...times) - 30_000), '--end-time', String(Math.max(...times) + 30_000),
    '--filter-pattern', '{ $.event = "sage.audit" }');
  for (const event of events) {
    const entry = JSON.parse(event.message);
    if (ids.has(entry.requestId)) traces.set(entry.requestId, entry);
  }
  if (traces.size === ids.size) break;
  await delay(3_000);
}
assert.equal(traces.size, ids.size, 'Some acceptance requests have no CloudWatch audit event.');

const executions = new Map();
for (const { requestId, at, action, status, errorCode, t6, t6Probes, t4Probes } of traces.values()) {
  if (action === 'release.publish' && status === 501 && t6) assert.equal(t6.gate, 'passed');
  for (const probe of [...t6Probes ?? [], ...t4Probes ?? []]) {
    executions.set(probe.queryExecutionId, probe);
  }
  console.log(JSON.stringify({ kind: 'audit', requestId, at, action, status, errorCode, t6, t6Probes, t4Probes }));
}

for (const [queryExecutionId, audit] of executions) {
  const { QueryExecution } = inspect('athena', 'get-query-execution', '--query-execution-id', queryExecutionId);
  assert.equal(QueryExecution.Status.State, audit.state);
  assert.notEqual(QueryExecution.Statistics.ResultReuseInformation?.ReusedPreviousResult, true);
  assert(['sage-t4-probe', 'sage-t6-qualification'].includes(QueryExecution.WorkGroup));
  console.log(JSON.stringify({ kind: 'athena', queryExecutionId, workgroup: QueryExecution.WorkGroup,
    state: QueryExecution.Status.State, dataScannedInBytes: QueryExecution.Statistics.DataScannedInBytes,
    reusedPreviousResult: QueryExecution.Statistics.ResultReuseInformation?.ReusedPreviousResult ?? null }));
}

const { Status } = inspect('s3api', 'get-bucket-versioning', '--bucket', bucket);
assert.equal(Status, 'Enabled');
for (const reportId of reportIds) {
  assert.match(reportId, /^[a-f0-9]{64}$/);
  const { Versions, DeleteMarkers } = inspect('s3api', 'list-object-versions', '--bucket', bucket,
    '--prefix', 't6/replenishment/EAST/ontology/reports/' + reportId + '.json');
  assert(Versions?.length === 1 && Versions[0].IsLatest && !DeleteMarkers?.length, 'Expected one immutable S3 report version.');
  console.log(JSON.stringify({ kind: 'report-object', reportId, versionId: Versions[0].VersionId, bytes: Versions[0].Size }));
}
