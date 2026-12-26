import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

const [logGroup, ...reports] = process.argv.slice(2);
assert(logGroup && reports.length, 'Usage: node scripts/t4-trace.mjs LOG_GROUP API_JSONL...');
const requests = reports.flatMap(path => readFileSync(path, 'utf8').trim().split('\n').map(line => JSON.parse(line)));
assert(requests.length && requests.every(request => request.passed && request.requestId));
const ids = new Set(requests.map(request => request.requestId));
const first = Math.min(...requests.map(request => Date.parse(request.at)));
const last = Math.max(...requests.map(request => Date.parse(request.at)));
const traces = new Map();
const profile = process.env.SAGE_T2_OBSERVE_PROFILE ?? process.env.AWS_PROFILE ?? 'cn';
let attempts = 0;

while (traces.size < ids.size && attempts++ < 12) {
  const output = execFileSync('aws', ['logs', 'filter-log-events', '--log-group-name', logGroup,
    '--start-time', String(first - 60_000), '--end-time', String(last + 60_000),
    '--filter-pattern', '{ $.event = "sage.audit" }', '--profile', profile, '--region', 'cn-northwest-1',
    '--no-cli-pager', '--output', 'json'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 8 * 1024 * 1024 });
  for (const { message } of JSON.parse(output).events) {
    const trace = JSON.parse(message);
    if (ids.has(trace.requestId)) traces.set(trace.requestId, trace);
  }
  if (traces.size < ids.size) await delay(5000);
}

const queryIds = requests.flatMap(request => (traces.get(request.requestId)?.t4Probes ?? [])
  .map(probe => probe.queryExecutionId));
assert(queryIds.length > 0 && queryIds.every(id => /^[a-f0-9-]{36}$/i.test(id)));
const athenaOutput = execFileSync('aws', ['athena', 'batch-get-query-execution',
  '--query-execution-ids', ...queryIds, '--profile', profile, '--region', 'cn-northwest-1',
  '--query', `{executions:QueryExecutions[].{id:QueryExecutionId,workgroup:WorkGroup,
    database:QueryExecutionContext.Database,state:Status.State,
    authorizationOrColumnError:contains(to_string(Status.StateChangeReason), 'not authorized to access requested resources') ||
      contains(to_string(Status.StateChangeReason), 'Lake Formation'),
    namedRenamedColumn:contains(Query, 'planned_demand_7d_units'),
    errorType:Status.AthenaError.ErrorType,reused:Statistics.ResultReuseInformation.ReusedPreviousResult,
    scanned:Statistics.DataScannedInBytes}}`, '--no-cli-pager', '--output', 'json'],
{ encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
const executions = new Map(JSON.parse(athenaOutput).executions.map(execution => [execution.id, execution]));

const probeIds = new Set();
for (const request of requests) {
  const trace = traces.get(request.requestId);
  assert(trace, 'No CloudWatch audit event for ' + request.requestId);
  assert.equal(trace.status, request.status, request.scenario);
  const t4Probes = trace.t4Probes ?? [];
  if (['AWS-readable table options', 'fresh source scan'].includes(request.scenario)) {
    assert.equal(t4Probes.length, 1, request.scenario);
    const [probe] = t4Probes;
    assert.match(probe.queryExecutionId, /^[a-f0-9-]{36}$/i);
    assert(!probeIds.has(probe.queryExecutionId), 'A separate live request reused a previous query ID.');
    probeIds.add(probe.queryExecutionId);
    assert.equal(probe.state, request.phase === 'revoke' ? 'FAILED' : 'SUCCEEDED');
    assert.notEqual(probe.reusedPreviousResult, true);
    const execution = executions.get(probe.queryExecutionId);
    assert(execution, 'Athena could not retrieve the audited execution.');
    assert.equal(execution.workgroup, 'sage-t4-probe');
    assert.equal(execution.database, 'sage_t4_replenishment');
    assert.equal(execution.state, probe.state);
    assert.equal(execution.namedRenamedColumn, ['rename', 'revoke'].includes(request.phase));
    assert.notEqual(execution.reused, true);
    if (probe.state === 'SUCCEEDED') {
      assert(probe.dataScannedInBytes > 0, 'Probe did not physically read the fixture.');
      assert.equal(execution.scanned, probe.dataScannedInBytes);
    } else {
      assert.equal(execution.scanned, 0);
      assert(execution.authorizationOrColumnError, 'Athena did not report denied access to the probe columns.');
    }
  } else assert.equal(t4Probes.length, 0, request.scenario + ' must skip Athena.');
  console.log(JSON.stringify({ requestId: request.requestId, phase: request.phase, scenario: request.scenario,
    action: trace.action, actor: trace.actor?.subject, status: trace.status, t4Probes,
    awsExecutions: t4Probes.map(({ queryExecutionId }) => executions.get(queryExecutionId)) }));
}
