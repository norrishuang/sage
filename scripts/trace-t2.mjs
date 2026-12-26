import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const [smokeReport, logGroup] = process.argv.slice(2);
if (!smokeReport || !logGroup) throw new Error('Usage: node scripts/trace-t2.mjs SMOKE_JSONL LOG_GROUP');
const requests = readFileSync(smokeReport, 'utf8').trim().split('\n').map(line => JSON.parse(line));
const routed = requests.filter(request => request.path !== '/health');
if (!routed.length || routed.some(request => !request.requestId || !request.passed)) {
  throw new Error('Trace matching requires a passing smoke report with request IDs.');
}

const profile = process.env.SAGE_T2_OBSERVE_PROFILE ?? process.env.AWS_PROFILE ?? 'cn';
const region = process.env.AWS_REGION ?? 'cn-northwest-1';
const first = Math.min(...routed.map(request => Date.parse(request.at)));
const last = Math.max(...routed.map(request => Date.parse(request.at)));
const filter = '{ $.event = "sage.audit" }';
const fields = ['event', 'requestId', 'at', 'action', 'actor', 'identityDecision', 'policyDecision',
  'domainId', 'plant', 'releaseId', 'contentSha256', 'dataAsOf', 'snapshotId', 'tools',
  'resolution', 'errorCode', 'status', 'durationMs'];

function matchingTraces() {
  const stdout = execFileSync('aws', ['logs', 'filter-log-events', '--log-group-name', logGroup,
    '--start-time', String(first - 10_000), '--end-time', String(last + 60_000), '--filter-pattern', filter,
    '--profile', profile, '--region', region, '--no-cli-pager', '--output', 'json'],
  { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
  const byId = new Map();
  for (const event of JSON.parse(stdout).events) {
    const trace = JSON.parse(event.message);
    if (!routed.some(request => request.requestId === trace.requestId)) continue;
    if (byId.has(trace.requestId)) throw new Error('CloudWatch returned duplicate traces for one request.');
    byId.set(trace.requestId, trace);
  }
  return byId;
}

let traces;
for (let attempt = 0; attempt < 12; attempt++) {
  traces = matchingTraces();
  if (traces.size === routed.length) break;
  await new Promise(resolve => setTimeout(resolve, 5000));
}

let failed = false;
for (const request of routed) {
  const trace = traces.get(request.requestId);
  const sameFields = ['requestId', 'status', 'errorCode', 'domainId', 'plant', 'releaseId', 'contentSha256'];
  const passed = trace && Object.keys(trace).every(field => fields.includes(field))
    && sameFields.every(field => request[field] === undefined || request[field] === trace[field])
    && (request.status === 401 ? trace.identityDecision === 'unauthenticated' && !trace.actor
      : trace.identityDecision === 'authenticated' && Boolean(trace.actor?.subject))
    && (request.status !== 403 || trace.policyDecision === 'denied')
    && (!request.view || Boolean(trace.tools?.length && trace.snapshotId && trace.dataAsOf
      && trace.policyDecision === 'allowed'));
  if (!passed) failed = true;
  const summary = trace && Object.fromEntries(fields.filter(field => field in trace).map(field => [field, trace[field]]));
  console.log(JSON.stringify({ name: request.name, requestId: request.requestId, passed: Boolean(passed), trace: summary }));
}
process.exitCode = failed ? 1 : 0;
