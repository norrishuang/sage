// Synthesizes the production app offline and checks the templates.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const work = mkdtempSync(join(tmpdir(), 'sage-cdk-'));
after(() => rmSync(work, { recursive: true, force: true }));

const example = name => JSON.parse(readFileSync(root + 'config/' + name, 'utf8'));
const lightweight = example('production.example.json');
const tsx = join(root, 'node_modules/.bin/tsx');
let runs = 0;

function run(config, script = 'bin/production.ts') {
  const directory = join(work, String(++runs));
  const file = directory + '.json';
  writeFileSync(file, JSON.stringify(config));
  const result = spawnSync(tsx, [script, file], { cwd: root, encoding: 'utf8', env: {
    PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: tmpdir(), AWS_REGION: 'cn-northwest-1', JSII_DEPRECATED: 'quiet',
    SAGE_DEPLOY_CONFIG: file, CDK_OUTDIR: directory, CDK_CONTEXT_JSON: JSON.stringify({
      ['availability-zones:account=' + config.account + ':region=cn-northwest-1']:
        ['cn-northwest-1a', 'cn-northwest-1b', 'cn-northwest-1c'],
      ['availability-zones:account=' + config.account + ':region=cn-north-1']: ['cn-north-1a', 'cn-north-1b', 'cn-north-1d'],
    }),
  } });
  return { ...result, directory };
}

function synth(config) {
  const { status, stderr, directory } = run(config);
  assert.equal(status, 0, stderr);
  const manifest = JSON.parse(readFileSync(join(directory, 'manifest.json'), 'utf8'));
  assert.equal(manifest.missing, undefined, 'synthesis needs no AWS lookups');
  const suffix = '.template.json';
  const stacks = Object.fromEntries(readdirSync(directory).filter(name => name.endsWith(suffix)).map(name =>
    [name.slice(config.namespace.length + 1, -suffix.length), JSON.parse(readFileSync(join(directory, name), 'utf8'))]));
  return { stacks, directory, manifest };
}

const resources = (template, type) => Object.values(template.Resources).filter(resource => resource.Type === type);
const alarmsOf = template => resources(template, 'AWS::CloudWatch::Alarm');
const container = template => resources(template, 'AWS::ECS::TaskDefinition')
  .flatMap(task => task.Properties.ContainerDefinitions).find(({ Name }) => Name === 'Domains');
const environment = template => Object.fromEntries(container(template).Environment.map(({ Name, Value }) => [Name, Value]));
const without = (config, ...fields) => Object.fromEntries(Object.entries(config).filter(([key]) => !fields.includes(key)));

const light = synth(lightweight);
const demoDatabase = 'sage_prod_replenishment_poc';

test('the deployment has the Data, Runtime, Rdf4j and Workbench stacks, also without a mode', () => {
  assert.deepEqual(Object.keys(light.stacks).sort(), ['Data', 'Rdf4j', 'Runtime', 'Workbench']);
  const { stacks } = synth(without(lightweight, 'mode'));
  assert.deepEqual(Object.keys(stacks).sort(), ['Data', 'Rdf4j', 'Runtime', 'Workbench']);
  assert.deepEqual(stacks.Workbench.Resources, light.stacks.Workbench.Resources);
});

test('the deployment has no VocBench, Cube or Ontop resources', () => {
  for (const [name, template] of Object.entries(light.stacks)) {
    const ids = Object.keys(template.Resources).join('\n');
    assert.doesNotMatch(ids, /vocbench|cube|ontop/i, name);
    assert.doesNotMatch(JSON.stringify(without(template, 'Metadata')), /vocbench|cube|ontop|SageT\d|SAGE_T[45678]_/i, name);
  }
  assert.equal(resources(light.stacks.Runtime, 'AWS::ECS::TaskDefinition').length, 0);
  assert.equal(resources(light.stacks.Runtime, 'AWS::BedrockAgentCore::Runtime').length, 1);
  assert.equal(resources(light.stacks.Rdf4j, 'AWS::ECS::Service').length, 1);
  assert.equal(environment(light.stacks.Workbench).SAGE_DEPLOYMENT_MODE, 'lightweight');
});

test('the Workbench owns a private state bucket and its task role', () => {
  const { Workbench } = light.stacks;
  const [bucket, ...others] = resources(Workbench, 'AWS::S3::Bucket');
  assert.equal(others.length, 0);
  assert.equal(bucket.DeletionPolicy, 'Retain');
  assert.equal(bucket.Properties.VersioningConfiguration.Status, 'Enabled');
  assert.ok(bucket.Properties.BucketEncryption);
  assert.ok(Object.values(bucket.Properties.PublicAccessBlockConfiguration).every(value => value === true));
  const [policy] = resources(Workbench, 'AWS::S3::BucketPolicy');
  assert.ok(policy.Properties.PolicyDocument.Statement.some(statement => statement.Effect === 'Deny'
    && statement.Condition.Bool['aws:SecureTransport'] === 'false'));
  const roleId = Object.keys(Workbench.Resources).find(key => /^TaskRole/.test(key));
  const [task] = resources(Workbench, 'AWS::ECS::TaskDefinition');
  assert.deepEqual(task.Properties.TaskRoleArn, { 'Fn::GetAtt': [roleId, 'Arn'] });
});

test('the Workbench runs semantic Context MCP against the graph store', () => {
  const { Workbench } = light.stacks;
  const values = environment(Workbench);
  assert.equal(values.SAGE_CONTEXT_ATHENA_WORKGROUP, values.SAGE_CONTEXT_SQL_WORKGROUP);
  assert.equal(values.SAGE_SEMANTIC_BASE_IRI, lightweight.ontologyBaseIri + '/');
  assert.match(values.SAGE_SEMANTIC_GRAPH_URL, /^http:\/\/rdf4j\.extensions\.sage-prod\.sage\.internal:8080\//);
  assert.equal(values.SAGE_CONTEXT_MCP_ORIGIN, 'https://workbench.example.com');
  for (const type of ['AWS::EC2::SecurityGroupEgress', 'AWS::EC2::SecurityGroupIngress']) {
    assert.ok(resources(Workbench, type).some(({ Properties }) => Properties.FromPort === 8080
      && /Rdf4j/.test(JSON.stringify(Properties))), type + ' to RDF4J');
  }
  // The demo stays available beside the customer domain in the example.
  assert.deepEqual(Object.keys(JSON.parse(values.SAGE_SEMANTIC_DOMAINS_JSON)), ['sales', 'replenishment']);
  // The stack reads the demo tables and the graph store by name, so they have to be deployed first.
  const { dependencies } = light.manifest.artifacts['sage-prod-Workbench'];
  for (const name of ['sage-prod-Data', 'sage-prod-Rdf4j', 'sage-prod-Runtime']) assert.ok(dependencies.includes(name), name);
});

{
  const { stacks, directory } = light;
  test('the Workbench has a retained conversation table and rate limits', () => {
    const [table, ...others] = resources(stacks.Workbench, 'AWS::DynamoDB::Table');
    assert.equal(others.length, 0);
    assert.equal(table.DeletionPolicy, 'Retain');
    assert.deepEqual(table.Properties.KeySchema, [{ AttributeName: 'id', KeyType: 'HASH' }]);
    assert.deepEqual(table.Properties.AttributeDefinitions, [{ AttributeName: 'id', AttributeType: 'S' }]);
    assert.deepEqual(table.Properties.TimeToLiveSpecification, { AttributeName: 'expiresAt', Enabled: true });
    assert.equal(table.Properties.BillingMode, 'PAY_PER_REQUEST');
    assert.equal(table.Properties.PointInTimeRecoverySpecification.PointInTimeRecoveryEnabled, false);
    assert.equal(table.Properties.SSESpecification.SSEEnabled, true);
    const { Properties: { PolicyDocument, Roles } } = stacks.Workbench.Resources.ConversationAccess;
    assert.equal(Roles.length, 1);
    assert.deepEqual(PolicyDocument.Statement[0].Action, ['GetItem', 'PutItem', 'UpdateItem', 'DeleteItem', 'ConditionCheckItem']
      .map(action => 'dynamodb:' + action));
    const values = environment(stacks.Workbench);
    assert.equal(stacks.Workbench.Resources[values.SAGE_CONVERSATION_TABLE.Ref].Type, 'AWS::DynamoDB::Table');
    assert.deepEqual(JSON.parse(values.SAGE_RATE_LIMIT_JSON), { askPerMinute: 20, sqlPerMinute: 60 });
  });

  test('the demo data is added without deleting objects', () => {
    const [upload, ...others] = resources(stacks.Data, 'Custom::CDKBucketDeployment');
    assert.equal(others.length, 0);
    assert.equal(upload.Properties.Prune, false);
    assert.equal(upload.Properties.RetainOnDelete ?? true, true);
    assert.equal(upload.Properties.DestinationBucketKeyPrefix, 'data');
    assert.ok(resources(stacks.Data, 'AWS::IAM::Policy').flatMap(policy => policy.Properties.PolicyDocument.Statement)
      .some(({ Effect, Action }) => Effect === 'Deny' && Action === 's3:DeleteObject*'));
    const tables = resources(stacks.Data, 'AWS::Glue::Table');
    assert.equal(tables.length, 4);
    assert.ok(tables.every(table => table.DeletionPolicy === 'Retain'));
    assert.deepEqual(JSON.parse(environment(stacks.Workbench).SAGE_DEMO_SEMANTIC_JSON),
      { domainId: 'replenishment', database: demoDatabase });
  });

  test('the Workbench image context contains the demo model and no other fixtures', () => {
    const assets = JSON.parse(readFileSync(join(directory, 'sage-prod-Workbench.assets.json'), 'utf8'));
    const image = Object.values(assets.dockerImages).find(({ source }) =>
      source.dockerFile === 'deploy/workbench-image/Dockerfile');
    const demo = join(directory, image.source.directory, 'fixtures/demo/replenishment');
    assert.deepEqual(readdirSync(demo).sort(), ['semantic-model.json', 'sop']);
    assert.ok(existsSync(join(demo, 'sop/expedited-replenishment.txt')));
    assert.deepEqual(readdirSync(join(demo, '../..')), ['demo']);
  });

  test('the Workbench has alarms with namespaced names', () => {
    const alarms = alarmsOf(stacks.Workbench);
    assert.deepEqual(alarms.map(({ Properties }) => Properties.AlarmName).filter(Boolean).sort(), [
      'context-sql-failed-queries', 'conversation-table-throttles', 'quality-rule-failures', 'workbench-cpu', 'workbench-memory',
      'workbench-response-time-p95', 'workbench-target-5xx'].map(name => 'sage-prod-' + name));
    assert.equal(alarms.length, 8, 'and the existing healthy-host alarm');
  });
}

test('the alarm topic receives alarm and OK notifications', () => {
  for (const { Properties } of alarmsOf(light.stacks.Workbench)) {
    assert.deepEqual(Properties.AlarmActions, [lightweight.alarmTopicArn]);
    assert.deepEqual(Properties.OKActions, [lightweight.alarmTopicArn]);
  }
  const { stacks } = synth(without(lightweight, 'alarmTopicArn'));
  assert.ok(alarmsOf(stacks.Workbench).every(({ Properties }) => !Properties.AlarmActions));
});

test('the demo can be disabled, and the settings reach the Workbench', () => {
  const { stacks } = synth({ ...without(lightweight, 'accessGroups', 'alarmTopicArn'), demo: { enabled: false },
    rateLimits: { askPerMinute: 5 } });
  assert.equal(resources(stacks.Data, 'Custom::CDKBucketDeployment').length, 0);
  const values = environment(stacks.Workbench);
  assert.equal(values.SAGE_DEMO_SEMANTIC_JSON, undefined);
  assert.deepEqual(Object.keys(JSON.parse(values.SAGE_SEMANTIC_DOMAINS_JSON)), ['sales']);
  assert.deepEqual(JSON.parse(values.SAGE_RATE_LIMIT_JSON), { askPerMinute: 5, sqlPerMinute: 60 });
});

test('the demo model is not installed over customer data in the demo domain', () => {
  const { stacks } = synth({ ...lightweight, semantic: { domains: [{ id: 'replenishment', databases: ['customer_stock'] }] } });
  const values = environment(stacks.Workbench);
  assert.equal(values.SAGE_DEMO_SEMANTIC_JSON, undefined);
  assert.deepEqual(JSON.parse(values.SAGE_SEMANTIC_DOMAINS_JSON).replenishment.databases, ['customer_stock']);
});

test('configuration validation rejects invalid settings', () => {
  const reader = join(work, 'read-config.ts');
  writeFileSync(reader, `import { readFileSync, writeFileSync } from 'node:fs';
import { readProductionConfig } from ${JSON.stringify(join(root, 'deploy/production-config.ts'))};
const cases = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const file = process.argv[2] + '.case';
console.log(JSON.stringify(cases.map((config: unknown) => {
  writeFileSync(file, JSON.stringify(config));
  try { readProductionConfig(file); return null; } catch (error) { return (error as Error).message; }
})));`);
  const topic = 'arn:aws-cn:sns:cn-northwest-1:111122223333:sage-alarms';
  const cases = [
    [lightweight, null], [without(lightweight, 'mode'), null],
    [{ ...lightweight, mode: 'light' }, /^mode/], [{ ...lightweight, mode: null }, /^mode/],
    // The advanced mode was removed, and its settings are refused rather than ignored.
    [{ ...lightweight, mode: 'advanced' }, /advanced deployment mode was removed.*mode/],
    ...['vocbenchBaseIri', 'inventorySnapshots', 'qualificationSnapshots'].map(key =>
      [{ ...without(lightweight, 'mode'), [key]: [] }, new RegExp('advanced deployment mode was removed. Remove ' + key)]),
    [without(lightweight, 'ontologyBaseIri'), /ontologyBaseIri/],
    [{ ...lightweight, ontologyBaseIri: 'http://data.example.com/' }, /ontologyBaseIri/],
    ...[0, 1001, 1.5, '20', null].map(askPerMinute => [{ ...lightweight, rateLimits: { askPerMinute } }, /rateLimits\.askPerMinute/]),
    [{ ...lightweight, rateLimits: { sqlPerMinute: 0 } }, /rateLimits\.sqlPerMinute/], [{ ...lightweight, rateLimits: 20 }, /rateLimits/],
    ...['arn:aws:sns:cn-northwest-1:111122223333:sage', 'arn:aws-cn:sns:cn-north-1:111122223333:sage',
      'arn:aws-cn:sns:cn-northwest-1:444455556666:sage', topic + '.fifo', 7]
      .map(alarmTopicArn => [{ ...lightweight, alarmTopicArn }, /alarmTopicArn/]),
    [{ ...lightweight, demo: { enabled: 'yes' } }, /demo\.enabled/],
    [{ ...lightweight, qualityChecks: { enabled: false } }, null], [{ ...lightweight, qualityChecks: { timeUtc: '23:59' } }, null],
    ...['24:00', '7:00', '07:5', ' 07:00', 7].map(timeUtc => [{ ...lightweight, qualityChecks: { timeUtc } }, /qualityChecks\.timeUtc/]),
    [{ ...lightweight, qualityChecks: { enabled: 'no' } }, /qualityChecks\.enabled/], [{ ...lightweight, qualityChecks: true }, /qualityChecks/],
    [{ ...lightweight, oidc: { ...lightweight.oidc, roles: { someone: ['editor'] } } }, null],
  ];
  const input = join(work, 'cases.json');
  writeFileSync(input, JSON.stringify(cases.map(([config]) => config)));
  const messages = JSON.parse(execFileSync(tsx, [reader, input], { cwd: root, encoding: 'utf8' }));
  cases.forEach(([config, expected], index) => {
    if (expected) assert.match(messages[index] ?? 'accepted', expected, JSON.stringify(config).slice(0, 80));
    else assert.equal(messages[index], null);
  });
});

const qualityPolicy = template => resources(template, 'AWS::IAM::Policy').find(({ Properties }) => Properties.PolicyName === 'sage-quality-metrics');

test('daily quality checks run by default, publish only to the SAGE namespace and alarm on failures', () => {
  for (const { stacks } of [light]) {
    assert.equal(environment(stacks.Workbench).SAGE_QUALITY_SCHEDULE_UTC, '18:00');
    assert.deepEqual(qualityPolicy(stacks.Workbench).Properties.PolicyDocument.Statement, [{ Action: 'cloudwatch:PutMetricData',
      Effect: 'Allow', Resource: '*', Condition: { StringEquals: { 'cloudwatch:namespace': 'SAGE' } } }]);
    const alarm = alarmsOf(stacks.Workbench).find(({ Properties }) => Properties.AlarmName === 'sage-prod-quality-rule-failures');
    assert.deepEqual([alarm.Properties.Namespace, alarm.Properties.MetricName, alarm.Properties.Statistic, alarm.Properties.Period,
      alarm.Properties.Threshold, alarm.Properties.ComparisonOperator, alarm.Properties.TreatMissingData, alarm.Properties.Dimensions],
    ['SAGE', 'QualityRuleFailures', 'Sum', 86400, 0, 'GreaterThanThreshold', 'notBreaching', undefined]);
  }
  const { stacks: moved } = synth({ ...lightweight, qualityChecks: { timeUtc: '03:30' } });
  assert.equal(environment(moved.Workbench).SAGE_QUALITY_SCHEDULE_UTC, '03:30');
  const { stacks: off } = synth({ ...lightweight, qualityChecks: { enabled: false } });
  assert.equal(environment(off.Workbench).SAGE_QUALITY_SCHEDULE_UTC, undefined);
  assert.equal(qualityPolicy(off.Workbench), undefined);
  assert.ok(!alarmsOf(off.Workbench).some(({ Properties }) => Properties.AlarmName === 'sage-prod-quality-rule-failures'));
});

test('the model relay listener forwards every relay action the semantic agent calls', () => {
  const agent = readFileSync(new URL('../runtime/agent/semantic-agent.mjs', import.meta.url), 'utf8');
  const actions = [...new Set([...agent.matchAll(/relay\('([a-z]+)'/g)].map(match => match[1]))];
  assert.ok(actions.includes('bind') && actions.includes('sql'), actions.join(','));
  const deepSeek = { model: 'deepseek-v4-flash', secretArn: 'arn:aws-cn:secretsmanager:cn-northwest-1:' + lightweight.account + ':secret:sage/deepseek-AbCdEf' };
  for (const { stacks } of [synth({ ...lightweight, deepSeek })]) {
    const paths = resources(stacks.Workbench, 'AWS::ElasticLoadBalancingV2::ListenerRule')
      .flatMap(rule => rule.Properties.Conditions).flatMap(condition => condition.PathPatternConfig?.Values ?? condition.Values ?? []);
    assert.ok(paths.length, 'the relay listener has rules');
    for (const action of actions) assert.ok(paths.includes('/internal/model/semantic-' + action), action + ' in ' + JSON.stringify(paths));
  }
});

test('the deployment goes to cn-northwest-1 unless the configuration names another China region', () => {
  const regions = manifest => [...new Set(Object.values(manifest.artifacts).filter(item => item.type === 'aws:cloudformation:stack')
    .map(item => item.environment.split('/').at(-1)))];
  assert.deepEqual(regions(light.manifest), ['cn-northwest-1']);
  // Every ARN of the configuration must be in the deployment region.
  const inNorth = JSON.parse(JSON.stringify(lightweight).replaceAll('cn-northwest-1', 'cn-north-1'));
  assert.deepEqual(regions(synth({ ...inNorth, region: 'cn-north-1' }).manifest), ['cn-north-1']);
  for (const region of ['us-east-1', 'cn-north-2', 7]) {
    const { status, stderr } = run({ ...lightweight, region });
    assert.notEqual(status, 0);
    assert.match(stderr, /region must be one of cn-northwest-1, cn-north-1/);
  }
  const { status, stderr } = run({ ...lightweight, region: 'cn-north-1' });
  assert.notEqual(status, 0);
  assert.match(stderr, /Invalid ingress\.certificateArn/);
});
