import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import modelConfig from '../extensions/cube/t7-models.cjs';

const input = process.argv.slice(2);
assert(input.length, 'Usage: node scripts/t7-audit.mjs ACCEPTANCE_JSONL [...]');
const env = { ...process.env };
const localObserve = '.sage-local/observe-aws-config';
const awsConfig = env.SAGE_T7_OBSERVE_CONFIG ?? env.AWS_CONFIG_FILE ?? (existsSync(localObserve) ? localObserve : undefined);
if (awsConfig) env.AWS_CONFIG_FILE = awsConfig;
const profile = process.env.SAGE_T7_OBSERVE_PROFILE ?? 'sage-observe';
function observe(...args) {
  return JSON.parse(execFileSync('aws', ['--profile', profile, '--region', 'cn-northwest-1', '--output', 'json',
    '--no-cli-pager', ...args], { env, encoding: 'utf8', timeout: 35_000 }));
}
function output(stack, name) {
  const { Stacks } = observe('cloudformation', 'describe-stacks', '--stack-name', stack);
  const value = Stacks[0].Outputs.find(item => item.OutputKey === name)?.OutputValue;
  assert(value, 'Missing ' + stack + ' stack output ' + name);
  return value;
}
const records = input.flatMap(path => readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse));
const api = records.filter(record => record.provenance && record.requestId);
const requests = records.filter(record => record.requestId);
assert(api.length > 0, 'No successful metrics requests available to audit');
const from = Math.min(...requests.map(record => Date.parse(record.at))) - 120_000;
const until = Math.max(...requests.map(record => Date.parse(record.at))) + 120_000;
function auditLog(logGroup, pattern) {
  const { events } = observe('logs', 'filter-log-events', '--log-group-name', logGroup,
    '--start-time', String(from), '--end-time', String(until), '--filter-pattern', pattern);
  const outputEvents = [];
  for (const { message } of events) {
    try { outputEvents.push(JSON.parse(message)); } catch {}
  }
  return outputEvents;
}
const cubeGroup = output('SageT7Metrics', 'LogGroup');
const domainsGroup = output('SageDomains', 'LogGroup');
let cube;
let domains;
for (let attempt = 0; attempt < 8; attempt++) {
  cube = auditLog(cubeGroup, '{ $.event = "t7.cube.query" }');
  domains = auditLog(domainsGroup, '{ $.event = "sage.audit" }');
  if (api.every(record => cube.some(event => event.requestId === record.requestId)) &&
      requests.every(record => domains.some(event => event.requestId === record.requestId))) break;
  await delay(3000);
}
const workgroup = output('SageT7Metrics', 'WorkgroupName');
const { QueryExecutionIds } = observe('athena', 'list-query-executions', '--work-group', workgroup);
const executions = [];
for (let index = 0; index < QueryExecutionIds.length; index += 50) {
  const { QueryExecutions } = observe('athena', 'batch-get-query-execution', '--query-execution-ids',
    ...QueryExecutionIds.slice(index, index + 50));
  executions.push(...QueryExecutions.filter(query => query.WorkGroup === workgroup &&
    Date.parse(query.Status.SubmissionDateTime) >= from && Date.parse(query.Status.SubmissionDateTime) <= until &&
    query.Query.includes('sage_t7_replenishment.inventory_snapshot')));
}
const [effective, draft] = modelConfig.loadModels();

function queryMatches(execution, event) {
  const sql = execution.Query;
  const isDraft = sql.includes('stock_units + scheduled_receipt_units');
  const componentGrouping = /GROUP BY\s+1,\s*2/i.test(sql);
  const component = sql.match(/(?:["`]?component_id["`]?)\s*=\s*'([A-Z0-9-]+)'/i)?.[1];
  return isDraft === (event.revision === draft.revision) && componentGrouping === (event.groupBy === 'component') &&
    component === event.component && sql.includes("'" + event.snapshotId + "'");
}
for (const record of api) {
  const event = cube.find(item => item.requestId === record.requestId);
  assert(event, 'Missing Cube audit for ' + record.requestId);
  const trace = domains.find(item => item.requestId === record.requestId);
  assert(trace, 'Missing Domains audit for ' + record.requestId);
  assert.equal(trace.status, 200);
  assert.equal(trace.policyDecision, 'allowed');
  assert.equal(trace.metrics.modelRevision, event.revision);
  assert.equal(trace.metrics.sourceSha256, record.provenance.source.sha256);
  assert.equal(trace.snapshotId, event.snapshotId);
  assert.equal(event.revision, record.provenance.modelRevision);
  assert.equal(event.modelDigest, record.provenance.modelDigest);
  assert.equal(event.snapshotId, record.provenance.snapshotId);
  assert([effective.revision, draft.revision].includes(event.revision));
  const matches = executions.filter(execution => queryMatches(execution, { ...event, component: record.component }));
  assert(matches.length, 'Missing matching Athena execution for ' + record.scenario);
  console.log(JSON.stringify({ scenario: record.scenario, requestId: record.requestId, revision: event.revision,
    snapshotId: event.snapshotId, athenaExecutionIds: matches.map(execution => execution.QueryExecutionId) }));
}
for (const record of requests.filter(record => record.scenario === 'Register inventory through T4' ||
    record.scenario === 'Rescan the dedicated T7 source')) {
  const trace = domains.find(item => item.requestId === record.requestId);
  assert(trace?.t4Probes?.length, 'Missing registered-source Athena probe for ' + record.requestId);
  console.log(JSON.stringify({ scenario: record.scenario, requestId: record.requestId,
    sourceId: record.id, t4Probes: trace.t4Probes }));
}
for (const record of requests.filter(record => record.status >= 400)) {
  const trace = domains.find(item => item.requestId === record.requestId);
  assert(trace, 'Missing Domains rejection audit for ' + record.requestId);
  assert.equal(trace.status, record.status);
  assert.equal(trace.errorCode, record.code);
  assert(!cube.some(event => event.requestId === record.requestId), 'Rejected request reached Cube');
  console.log(JSON.stringify({ scenario: record.scenario, requestId: record.requestId,
    status: trace.status, code: trace.errorCode, cubeInvoked: false }));
}
for (const execution of executions) {
  assert.equal(execution.Status.State, 'SUCCEEDED');
  assert.match(execution.Query, /plant_id["`]?\s*=\s*'EAST'/i);
  const instants = [...execution.Query.matchAll(/snapshot_at_utc["`]?\s*(?:>=|<=)\s*from_iso8601_timestamp\('([^']+)'\)/gi)]
    .map(match => match[1]);
  assert.equal(instants.length, 2);
  assert.equal(instants[0], instants[1]);
  assert.match(execution.Query, /snapshot_id["`]?\s*=\s*'replenishment-east-/i);
  console.log(JSON.stringify({ athenaExecutionId: execution.QueryExecutionId, workgroup,
    state: execution.Status.State, scannedBytes: execution.Statistics.DataScannedInBytes,
    submittedAt: execution.Status.SubmissionDateTime, sql: execution.Query }));
}
