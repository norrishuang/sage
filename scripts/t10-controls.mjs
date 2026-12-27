import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { chinaAws, withTunnel } from './t4-tunnel.mjs';
import { signTestIdentity, signerKeyArn } from './t2-identity.mjs';

const [phase] = process.argv.slice(2);
assert(['matrix', 'enabled', 'disabled', 'outage', 'recovered'].includes(phase),
  'Usage: node scripts/t10-controls.mjs {matrix|enabled|disabled|outage|recovered}');
assert(!process.env.NODE_DEBUG && !process.env.NODE_DEBUG_NATIVE);
process.env.AWS_PROFILE = 'cn';
process.env.AWS_REGION = 'cn-northwest-1';
process.env.SAGE_T2_SIGNING_PROFILE = 'cn';

const started = Date.now();
const synthetic = 't10-' + randomUUID();
const ordinalQuestion = '按 2026 年 6 月 15 日的记录，华东工厂第一种组件需要补货多少？哪些成品受影响？请引用 SOP。';
const requestIds = new Set();
const accessTokens = new Map();
const expectedAudits = new Map();
const privateMarkers = new Map([
  ['synthetic row', synthetic + '-row'],
  ['synthetic ontology', synthetic + '-ontology'],
  ['synthetic JWT claim', synthetic + '-jwt'],
  ['logged question', synthetic + '-local-question'],
  ['raw model-enabled sample question', ordinalQuestion],
  ['synthetic fixture row value', '供应商甲'],
  ['synthetic fixture ontology text', '同一工厂和组件在指定 UTC 时点的库存及七天净需求'],
  ['published SOP text', '排除已过期资质或报价'],
]);
const report = (scenario, fields) => console.log(JSON.stringify({
  phase, scenario, at: new Date().toISOString(), ...fields,
}));
const output = (stack, key) => chinaAws('cloudformation', 'describe-stacks', '--stack-name', stack,
  '--query', "Stacks[0].Outputs[?OutputKey=='" + key + "'].OutputValue | [0]", '--output', 'text');
const stackResources = stack => JSON.parse(chinaAws('cloudformation', 'describe-stack-resources',
  '--stack-name', stack, '--output', 'json')).StackResources;
const observe = (...args) => JSON.parse(execFileSync('aws', ['--profile',
  process.env.SAGE_T10_OBSERVE_PROFILE ?? 'cn', '--region', 'cn-northwest-1',
  '--no-cli-pager', '--output', 'json', ...args], {
  env: { ...process.env, ...(process.env.SAGE_T10_OBSERVE_CONFIG
    ? { AWS_CONFIG_FILE: process.env.SAGE_T10_OBSERVE_CONFIG } : {}) },
  encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'ignore'],
}));

function token(actor) {
  if (!actor) return undefined;
  const key = signerKeyArn();
  if (!accessTokens.has(actor)) accessTokens.set(actor, signTestIdentity(key, actor, {
    t10PrivacyCanary: privateMarkers.get('synthetic JWT claim'),
  }));
  return accessTokens.get(actor);
}

async function call(base, scenario, path, { actor, body, expected = 200, code, method } = {}) {
  const bearer = token(actor);
  const response = await fetch(base + path, {
    method: method ?? (body === undefined ? 'GET' : 'POST'),
    headers: { ...(bearer ? { authorization: 'Bearer ' + bearer } : {}), 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'error', signal: AbortSignal.timeout(140_000),
  });
  const data = await response.json();
  const requestId = response.headers.get('x-request-id');
  assert.match(requestId ?? '', /^[a-f0-9-]{36}$/, scenario + ' missing request ID');
  requestIds.add(requestId);
  report(scenario, { requestId, actor, http: response.status, code: data.error?.code,
    outcome: data.status, modelStatus: data.modelStatus, shortage: data.numbers?.shortage ?? data.shortage,
    releaseId: data.releaseId, snapshotId: data.snapshotId, dataAsOf: data.dataAsOf,
    contextId: /^[a-zA-Z0-9._-]{1,128}$/.test(data.context?.id ?? '') ? data.context.id : undefined });
  assert.equal(response.status, expected, scenario);
  if (code) assert.equal(data.error?.code, code, scenario);
  if (path.startsWith('/v1/')) {
    assert.equal(data.requestId, requestId);
    expectedAudits.set(requestId, { status: expected, code });
  }
  return { data, requestId };
}

const modelRequests = new Map();
let supplyRequest;
process.env.SAGE_T2_SIGNING_KEY_ARN ??= output('SageDomainsTestIdentity', 'SigningKeyArn');
if (phase === 'enabled' || phase === 'disabled') {
  const disabled = phase === 'disabled';
  await withTunnel(async base => {
    const explicit = await call(base, 'Explicit model request with supported fixed question', '/api/ask', {
      body: { question: '华东组件 A 缺多少件？', useModel: true },
    });
    assert.equal(explicit.data.shortage, 40);
    assert.equal(explicit.data.backend, 'agentcore');
    if (disabled) assert.equal(explicit.data.modelStatus, 'fixed');
    modelRequests.set(explicit.requestId, 200);

    const ordinal = await call(base, 'Explicit model request with model-dependent question', '/api/ask', {
      actor: 'planner-east', body: { question: ordinalQuestion,
        useModel: true, sampleRow: privateMarkers.get('synthetic row'),
        sampleOntology: privateMarkers.get('synthetic ontology'),
        sampleJwtClaim: privateMarkers.get('synthetic JWT claim') },
      expected: disabled ? 503 : 200,
    });
    modelRequests.set(ordinal.requestId, disabled ? 503 : 200);
    if (disabled) assert(/模型暂不可用/.test(ordinal.data.error), 'Missing user-facing model-unavailable message.');
    else {
      assert.equal(ordinal.data.modelStatus, 'used');
      assert.equal(ordinal.data.shortage, 40);
      assert.equal(ordinal.data.recommended.quoteId, 'QT-001');
    }
    await call(base, 'Fixed query without opt-in', '/api/ask', {
      body: { question: '华东组件 A 缺多少件？', useModel: false },
    });
  }, ['scripts/open-web.sh']);
  if (disabled) await withTunnel(async base => {
    const question = '华东未来七天有多少种组件缺料，共缺多少件？';
    const { data } = await call(base, 'Formal workbench still serves local QA', '/v1/ask', {
      actor: 'planner-east', body: { question },
    });
    assert.equal(data.numbers.shortage, 40);
    assert.equal(data.numbers.affected, 1);
    await call(base, 'Formal workbench rejects model opt-in', '/v1/ask', {
      actor: 'planner-east', body: { question, useModel: true }, expected: 403, code: 'FORBIDDEN',
    });
  });
} else {
  const domain = '/v1/domains/replenishment';
  const candidate = domain + '/candidates/ontology';
  const supply = '华东组件 A 哪家供应商能供货？';
  const aggregate = '华东未来七天有多少种组件缺料，共缺多少件？';
  await withTunnel(async base => {
    const ask = (scenario, question, options = {}) => call(base, scenario, '/v1/ask', {
      actor: 'planner-east', body: { question }, ...options,
    });
    if (phase === 'matrix') {
      const badBody = { t10NonWritableProbe: synthetic };
      const capabilities = [
        ['question', '/v1/ask', { body: { question: aggregate } }, ['planner-east', 'editor-east', 'admin']],
        ['edit', domain + '/ontologies/workspaces/EAST/edit', { body: badBody }, ['editor-east', 'admin']],
        ['review', candidate + '/review', { body: badBody }, ['reviewer-east', 'admin']],
        ['publish', candidate + '/publish', { body: badBody }, ['publisher-east', 'admin']],
        ['manage data', domain + '/sources', { body: badBody }, ['data-owner-east', 'admin']],
      ];
      for (const actor of ['planner-east', 'planner-south', 'editor-east', 'reviewer-east',
        'publisher-east', 'data-owner-east', 'admin', null]) {
        for (const [name, path, operation, allowed] of capabilities) {
          const accepted = allowed.includes(actor);
          const expected = actor === null ? 401 : accepted ? name === 'question' ? 200 : 400 : 403;
          if (actor === 'planner-south' && name === 'question') {
            // The planner has ask permission but no access to the EAST scope.
            await call(base, name, path, { actor, ...operation, expected: 403, code: 'FORBIDDEN' });
            continue;
          }
          await call(base, name, path, { actor, ...operation, expected,
            code: ({ 400: 'BAD_REQUEST', 401: 'UNAUTHENTICATED', 403: 'FORBIDDEN' })[expected] });
        }
      }
      const answered = await ask('Question with synthetic privacy marker',
        '华东组件 A 缺多少件？ ' + privateMarkers.get('logged question'));
      assert.equal(answered.data.numbers.shortage, 40);
      await ask('Formal external model remains unauthorized', aggregate, { body: { question: aggregate, useModel: true },
        expected: 403, code: 'FORBIDDEN' });
      const zero = await ask('A record with zero shortage', '华东组件 B 缺多少件？');
      assert.equal(zero.data.status, 'answered');
      assert.equal(zero.data.numbers.shortage, 0);
      const missing = await ask('No matching component record', '华东组件 Z 缺多少件？');
      assert.equal(missing.data.status, 'no_records');
      assert.equal(missing.data.numbers, undefined);
    } else {
      const blocked = phase === 'outage';
      const checkInventory = async () => {
        const inventory = await ask('Independent Ontop inventory query', '华东组件 A 的库存和需求是多少？');
        assert.equal(inventory.data.numbers.stock, 80);
        assert.equal(inventory.data.numbers.demand, 120);
      };
      // Select the healthy inventory mapping first when validating recovery from a supply read failure.
      if (!blocked) await checkInventory();
      const result = await ask('Scoped supply query', supply,
        blocked ? { expected: 503, code: 'TOOL_UNAVAILABLE' } : {});
      supplyRequest = result.requestId;
      if (!blocked) {
        assert.equal(result.data.status, 'answered');
        assert(result.data.evidence.some(item => item.quotes?.some(quote => quote.recordId === 'QT-001')));
      }
      const independent = await ask('Independent Cube query', aggregate);
      assert.equal(independent.data.numbers.shortage, 40);
      assert.equal(independent.data.numbers.affected, 1);
      if (blocked) await checkInventory();
    }
  });
}

const ended = Date.now();
const runtimeResources = stackResources('SageRuntime');
const runtimeResource = id => runtimeResources.find(row => row.LogicalResourceId === id).PhysicalResourceId;
const agentRuntimeId = output('SageRuntime', 'AgentCoreRuntimeId');
const groups = {
  domains: output('SageDomains', 'LogGroup'),
  cube: output('SageT7Metrics', 'LogGroup'),
  agentcore: '/aws/bedrock-agentcore/runtimes/' + agentRuntimeId + '-WEB',
  relay: runtimeResource('AgentTaskAgentLogGroupA3E9150D'),
  legacyOntop: runtimeResource('OntopTaskOntopLogGroup0FC8ABF9'),
  legacyContext: stackResources('SageContext').find(row =>
    row.ResourceType === 'AWS::Logs::LogGroup' && row.LogicalResourceId.startsWith('WorkbenchTask')).PhysicalResourceId,
};
for (const [actor, jwt] of accessTokens) {
  privateMarkers.set('JWT for test identity ' + actor, jwt);
  privateMarkers.set('encoded JWT claims for test identity ' + actor, jwt.split('.')[1]);
}

function readLogs() {
  const traces = [];
  const scanned = {};
  for (const [service, group] of Object.entries(groups)) {
    const { events } = observe('logs', 'filter-log-events', '--log-group-name', group,
      '--start-time', String(started), '--end-time', String(ended + 1000));
    scanned[service] = events.length;
    for (const { message, timestamp } of events) {
      for (const [kind, marker] of privateMarkers) assert(!message.includes(marker), 'Sensitive ' + kind + ' in ' + service);
      assert(!/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{24,}\.[A-Za-z0-9_-]{32,}\b/.test(message),
        'JWT-shaped material in ' + service);
      let trace;
      try { trace = JSON.parse(message); } catch { continue; }
      if (trace && requestIds.has(trace.requestId)) traces.push({ ...trace, service, timestamp });
    }
  }
  return { traces, scanned };
}

let observed;
for (let attempt = 0; attempt < 12; attempt++) {
  observed = readLogs();
  const joinedModels = [...modelRequests.keys()].every(id => ['agentcore', 'relay'].every(service =>
    observed.traces.some(trace => trace.requestId === id && trace.service === service
      && trace.event === 'sage.model.request'))
    && (phase === 'disabled' || observed.traces.some(trace =>
      trace.requestId === id && trace.event === 'sage.model.egress')));
  const joinedDomains = [...expectedAudits.keys()].every(id => observed.traces.some(trace =>
    trace.requestId === id && trace.event === 'sage.audit'));
  if (joinedModels && joinedDomains) break;
  if (attempt === 11) throw new Error('Expected request-correlated CloudWatch records did not arrive.');
  await delay(5000);
}
for (const [id, status] of modelRequests) {
  const traces = observed.traces.filter(trace => trace.requestId === id);
  const disabled = phase === 'disabled';
  for (const service of ['relay', 'agentcore']) {
    const request = traces.find(trace => trace.service === service && trace.event === 'sage.model.request');
    assert.equal(request.disabled, disabled);
    assert.equal(request.status, status);
  }
  const egress = traces.filter(trace => trace.event === 'sage.model.egress');
  assert.equal(egress.length, disabled ? 0 : 1);
  if (!disabled) {
    assert.equal(egress[0].service, 'relay');
    assert.equal(egress[0].provider, 'deepseek');
    assert.equal(egress[0].status, 200);
    assert.deepEqual(egress[0].bodyFields, ['max_tokens', 'messages', 'model', 'response_format', 'temperature', 'thinking']);
    assert.deepEqual(egress[0].messageRoles, ['system', 'user']);
  }
  report('Joined model control audit', { requestId: id, disabled, status,
    egress: egress.map(({ status, provider, bodyFields, messageRoles }) => ({ status, provider, bodyFields, messageRoles })) });
}
if (modelRequests.size) assert(!observed.traces.some(trace =>
  trace.event === 'sage.model.egress' && !modelRequests.has(trace.requestId)),
  'A request without opt-in reached model egress.');
if (modelRequests.size) {
  const { status, liveVersion } = observe('bedrock-agentcore-control', 'get-agent-runtime-endpoint',
    '--agent-runtime-id', agentRuntimeId, '--endpoint-name', 'WEB');
  assert.equal(status, 'READY');
  report('Live runtime metadata', { stackId: runtimeResources[0].StackId, agentRuntimeId, endpoint: 'WEB',
    version: liveVersion, ecsTaskDefinition: runtimeResource('AgentTask285670E7').split('/').at(-1) });
}
for (const { requestId, action, status, errorCode, releaseId, policyDecision, identityDecision } of
  observed.traces.filter(row => row.event === 'sage.audit')) {
  const expected = expectedAudits.get(requestId);
  assert.equal(status, expected.status);
  if (expected.code) assert.equal(errorCode, expected.code);
  report('Joined Domains audit', { requestId, action, status, errorCode, releaseId, policyDecision, identityDecision });
}
report('Privacy scan', { since: new Date(started).toISOString(), until: new Date(ended + 1000).toISOString(),
  groups, scanned: observed.scanned, markerMatches: 0, joinedRequests: modelRequests.size + expectedAudits.size });

if (supplyRequest) {
  const blocked = phase === 'outage';
  const resources = stackResources('SageT9Data');
  const data = resources.find(row => row.ResourceType === 'AWS::S3::Bucket' && row.LogicalResourceId.startsWith('Data'));
  const role = resources.find(row => row.ResourceType === 'AWS::IAM::Role' && row.LogicalResourceId.startsWith('LocationRole'));
  assert(data && role);
  const prefix = 'fixture/replenishment/east/supply/v1/';
  const { Policy } = observe('s3api', 'get-bucket-policy', '--bucket', data.PhysicalResourceId);
  const objectDenies = JSON.parse(Policy).Statement.filter(statement =>
    statement.Effect === 'Deny' && [statement.Action].flat().includes('s3:GetObject'));
  assert.equal(objectDenies.length, blocked ? 1 : 0);
  if (blocked) {
    assert.deepEqual([objectDenies[0].Resource].flat(), ['arn:aws-cn:s3:::' + data.PhysicalResourceId + '/' + prefix + '*']);
    const principals = [objectDenies[0].Principal.AWS].flat();
    assert.equal(principals.length, 1);
    assert(principals[0].endsWith('/' + role.PhysicalResourceId), 'Scope must match the Lake Formation registration role.');
  }
  report('Live supply bucket policy', { stackId: data.StackId, prefix, explicitObjectDeny: blocked });
  const trace = observed.traces.find(row => row.event === 'sage.audit' && row.requestId === supplyRequest);
  const engineEvent = blocked ? 'sage.t8.ontop_unavailable' : 'sage.ontop.query';
  const engine = observed.traces.find(row => row.event === engineEvent && row.requestId === supplyRequest);
  assert(engine, 'The requested supply backend event is missing.');
  const workgroup = output('SageT8', 'OntopWorkgroup');
  const { QueryExecutionIds: ids } = observe('athena', 'list-query-executions',
    '--work-group', workgroup, '--max-items', '50');
  assert(ids.length);
  const { QueryExecutions: queries } = observe('athena', 'batch-get-query-execution', '--query-execution-ids', ...ids);
  const supply = queries.filter(({ Status, Query }) => {
    const submitted = Date.parse(Status.SubmissionDateTime);
    return submitted >= Date.parse(trace.at) && submitted <= engine.timestamp
      && /sage_t9_replenishment["`]?\.["`]?supply_snapshot/i.test(Query)
      && Query.includes('EAST') && Query.includes('replenishment-east-2026-06-15t0100z')
      && Status.State === (blocked ? 'FAILED' : 'SUCCEEDED')
      && (!blocked || /access.?denied|permission|\b403\b/i.test(Status.StateChangeReason));
  });
  assert(supply.length, 'No matching physical Athena execution for the expected supply state.');
  for (const query of supply) {
    report('Athena supply access', { requestId: supplyRequest, workgroup, table: 'sage_t9_replenishment.supply_snapshot',
      queryExecutionId: query.QueryExecutionId, submittedAt: query.Status.SubmissionDateTime,
      state: query.Status.State, accessDenied: blocked, scannedBytes: query.Statistics.DataScannedInBytes });
  }
}
