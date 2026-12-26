import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { chinaAws } from './t4-tunnel.mjs';

const [report, logGroupArgument] = process.argv.slice(2);
assert(report, 'Usage: node scripts/t5-audit.mjs ACCEPTANCE_JSONL [LOG_GROUP]');
const rows = readFileSync(report, 'utf8').trim().split('\n').map(line => JSON.parse(line));
const timeline = rows.map(row => Date.parse(row.at));
const ids = new Set(rows.flatMap(row => row.requestIds ?? (row.requestId ? [row.requestId] : [])));
assert(timeline.length && timeline.every(Number.isFinite) && ids.size > 0);
process.env.AWS_PROFILE = 'cn';
process.env.AWS_REGION = 'cn-northwest-1';
const logGroup = logGroupArgument ?? chinaAws('cloudformation', 'describe-stacks', '--stack-name', 'SageDomains',
  '--query', "Stacks[0].Outputs[?OutputKey=='LogGroup'].OutputValue | [0]", '--output', 'text');
const attempts = 12;
const traces = new Map();

for (let attempt = 0; attempt < attempts; attempt++) {
  const response = execFileSync('aws', ['logs', 'filter-log-events', '--log-group-name', logGroup,
    '--start-time', String(Math.min(...timeline) - 30_000), '--end-time', String(Math.max(...timeline) + 30_000),
    '--filter-pattern', '{ $.event = "sage.audit" }', '--profile', process.env.SAGE_T5_OBSERVE_PROFILE ?? 'cn',
    '--region', 'cn-northwest-1', '--no-cli-pager'], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 30_000, maxBuffer: 4 * 1024 * 1024,
  });
  for (const entry of JSON.parse(response).events) {
    const trace = JSON.parse(entry.message);
    if (ids.has(trace.requestId) || /^t5\.(import|edit|editor|mapping|submit|review|export)$/.test(trace.action)) {
      traces.set(trace.requestId, trace);
    }
  }
  if ([...ids].every(id => traces.has(id))) break;
  if (attempt + 1 < attempts) await delay(5_000);
}

for (const { requestId, action, actor, status, at, errorCode, t5 } of traces.values()) {
  console.log(JSON.stringify({
    requestId, action, actor: actor?.subject, status, at, errorCode,
    ...(t5 ? { revision: t5.revision, statusAfter: t5.status } : {}),
  }));
}
assert([...ids].every(id => traces.has(id)), 'One or more request IDs have no CloudWatch audit entry.');
