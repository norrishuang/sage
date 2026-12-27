import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const [started, ...paths] = process.argv.slice(2);
const since = Date.parse(started);
assert(Number.isFinite(since) && paths.length,
  'Usage: node scripts/t9-audit.mjs START_ISO_TIME ACCEPTANCE_JSONL [...]');
const report = (kind, fields) => console.log(JSON.stringify({ kind, ...fields }));
const observe = process.env.SAGE_T9_OBSERVE_PROFILE ?? 'sage-observe';
const aws = (profile, ...args) => JSON.parse(execFileSync('aws', [
  '--profile', profile, '--region', 'cn-northwest-1', '--no-cli-pager', '--output', 'json', ...args,
], { encoding: 'utf8', timeout: 60_000 }));
const output = (stack, name) => {
  const value = aws('cn', 'cloudformation', 'describe-stacks', '--stack-name', stack).Stacks[0].Outputs
    .find(item => item.OutputKey === name)?.OutputValue;
  assert(value, stack + ' must output ' + name);
  return value;
};
const records = paths.flatMap(path => readFileSync(path, 'utf8').split('\n').filter(Boolean).map(JSON.parse));
const accepted = records.filter(row => row.requestId && row.scenario !== 'Client overlap window');
const requests = new Set(accepted.map(row => row.requestId));
assert(requests.size);
function traces(group, event) {
  return aws(observe, 'logs', 'filter-log-events', '--log-group-name', group,
    '--filter-pattern', '{ $.event = "' + event + '" }', '--start-time', String(since)).events
    .map(item => ({ ...JSON.parse(item.message), logTimestamp: item.timestamp }))
    .filter(item => requests.has(item.requestId));
}
const runtime = output('SageRuntime', 'AgentCoreRuntimeId');
const domains = output('SageDomains', 'LogGroup');
const agent = traces('/aws/bedrock-agentcore/runtimes/' + runtime + '-WEB', 'sage.agentcore');
const audit = traces(domains, 'sage.audit');
const ontop = traces(domains, 'sage.ontop.query');
const failedOntop = traces(domains, 'sage.t8.ontop_unavailable');
const cube = traces(output('SageT7Metrics', 'LogGroup'), 't7.cube.query');
const finishedWithTools = [];
for (const input of accepted) {
  const trace = audit.find(item => item.requestId === input.requestId);
  assert(trace, 'Missing CloudWatch Domains audit: ' + input.requestId);
  assert.equal(trace.status, input.http ?? input.status, input.scenario);
  if (input.releaseId) assert.equal(trace.releaseId, input.releaseId);
  if (input.snapshotId) assert.equal(trace.snapshotId, input.snapshotId);
  if (input.event) {
    assert.equal(trace.t8?.eventId, input.event.eventId);
    assert.equal(trace.t8?.pointerVersion, input.event.pointerVersion);
    assert.equal(trace.releaseId, input.event.releaseId);
  }
  const phases = agent.filter(item => item.requestId === input.requestId).map(item => item.phase);
  if (trace.agent?.invocations?.length) {
    for (const invocation of trace.agent.invocations) {
      assert.match(invocation.requestId, /^[a-f0-9-]{36}$/i);
      assert(phases.includes(invocation.phase), 'Missing AgentCore app event for ' + input.requestId);
    }
  }
  const engineEvents = [...cube, ...ontop, ...failedOntop].filter(item => item.requestId === input.requestId);
  if (trace.agent && trace.tools?.length) {
    assert.deepEqual(trace.agent.phases, ['plan', 'render']);
    assert.equal(trace.agent.invocations.length, 2);
    for (const tool of trace.tools) assert(engineEvents.some(event => event.revision === tool.revision),
      'Missing engine event for ' + input.requestId + ', tool ' + tool.toolId);
    finishedWithTools.push(trace);
  }
  report('Joined Domains, AgentCore and tool events', {
    scenario: input.scenario, requestId: input.requestId, action: trace.action, status: trace.status,
    code: trace.errorCode, at: trace.at, durationMs: trace.durationMs, releasePinnedAt: trace.releasePinnedAt,
    releaseId: trace.releaseId, snapshotId: trace.snapshotId, dataAsOf: trace.dataAsOf, switch: trace.t8,
    invocations: trace.agent?.invocations, engines: engineEvents.map(({ event, revision, logTimestamp, operation }) =>
      ({ event, revision, logTimestamp, operation })),
  });
}
assert(finishedWithTools.length);
for (const record of records.filter(row => row.scenario === 'Client overlap window')) {
  const trace = audit.find(item => item.requestId === record.requestId);
  assert.equal(trace.releaseId, record.previousReleaseId);
  assert(Date.parse(trace.releasePinnedAt) < Date.parse(record.event.at));
  assert(record.finishedAt > Date.parse(record.event.at));
  report('In-flight release pin', { requestId: record.requestId, event: record.event,
    pinnedAt: trace.releasePinnedAt, finishedAt: new Date(record.finishedAt).toISOString() });
}
const inventory = /sage_t7_replenishment["`]?\.["`]?inventory_snapshot/i;
const supply = /sage_t9_replenishment["`]?\.["`]?supply_snapshot/i;
const knownSnapshot = 'replenishment-east-2026-06-15t0100z';
const ontopWorkgroup = output('SageT8', 'OntopWorkgroup');
for (const workgroup of [output('SageT7Metrics', 'WorkgroupName'), ontopWorkgroup]) {
  const { QueryExecutionIds: ids } = aws(observe, 'athena', 'list-query-executions',
    '--work-group', workgroup, '--max-items', '250');
  const executions = [];
  for (let index = 0; index < ids.length; index += 50) {
    const batch = aws(observe, 'athena', 'batch-get-query-execution',
      '--query-execution-ids', ...ids.slice(index, index + 50));
    executions.push(...batch.QueryExecutions.filter(item =>
      Date.parse(item.Status.SubmissionDateTime) >= since && ['SUCCEEDED', 'FAILED'].includes(item.Status.State)
      && (inventory.test(item.Query) || supply.test(item.Query))
      && item.Query.includes(knownSnapshot) && item.Query.includes('EAST') && item.Query.includes('2026-06-15')));
  }
  const successful = executions.filter(item => item.Status.State === 'SUCCEEDED');
  assert(successful.some(item => inventory.test(item.Query)), 'Missing successful physical inventory SQL in ' + workgroup);
  if (workgroup === ontopWorkgroup) assert(successful.some(item => supply.test(item.Query)),
    'Missing successful physical supply SQL');
  for (const item of executions) {
    const submittedAt = Date.parse(item.Status.SubmissionDateTime);
    const table = supply.test(item.Query) ? 'supply' : 'inventory';
    const engines = workgroup === ontopWorkgroup
      ? item.Status.State === 'FAILED' ? failedOntop : ontop
      : cube;
    const matching = engines.filter(event => {
      const trace = audit.find(record => record.requestId === event.requestId);
      if (event.operation && (event.operation.includes('supply') !== (table === 'supply'))) return false;
      return trace && submittedAt >= Date.parse(trace.at) && submittedAt <= event.logTimestamp;
    });
    report('Physical Athena query correlated by scope and engine time window', {
      workgroup, table, queryExecutionId: item.QueryExecutionId, state: item.Status.State, submittedAt: item.Status.SubmissionDateTime,
      scannedBytes: item.Statistics.DataScannedInBytes, requestIds: [...new Set(matching.map(record => record.requestId))],
    });
  }
}
