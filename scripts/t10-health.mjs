import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const region = 'cn-northwest-1';
const observe = process.env.SAGE_T10_OBSERVE_PROFILE ?? 'cn';
const observationConfig = process.env.SAGE_T10_OBSERVE_CONFIG;
const stackNames = ['SageData', 'SageRuntime', 'SageExtensions', 'SageContext', 'SageDomains',
  'SageDomainsTestIdentity', 'SageT4Data', 'SageT5Credentials', 'SageT5VocBench', 'SageT5Bootstrap',
  'SageT6Data', 'SageT7Metrics', 'SageT8', 'SageT9Data'];
const completed = new Set(['CREATE_COMPLETE', 'UPDATE_COMPLETE', 'UPDATE_ROLLBACK_COMPLETE']);
const withHealthCheck = new Set(['Domains', 'Gateway', 'Workbench']);
const digest = /^sha256:[0-9a-f]{64}$/;

async function aws(profile, ...args) {
  const { stdout } = await exec('aws', ['--region', region, '--profile', profile, '--no-cli-pager', '--output', 'json', ...args], {
    timeout: 45_000,
    env: { ...process.env, ...(profile === observe && observationConfig && { AWS_CONFIG_FILE: observationConfig }) },
  });
  return JSON.parse(stdout);
}

const record = (kind, result) => console.log(JSON.stringify({ kind, at: new Date().toISOString(), ...result }));
const cloud = (...args) => aws('cn', 'cloudformation', ...args);
const ecs = (...args) => aws(observe, 'ecs', ...args);
let healthy = true;
const check = condition => { if (!condition) healthy = false; };
const { Stacks } = await cloud('describe-stacks');
assert.equal(Stacks.filter(stack => stackNames.includes(stack.StackName)).length, stackNames.length);
for (const { StackId, StackName, StackStatus, LastUpdatedTime } of Stacks.filter(stack => stackNames.includes(stack.StackName))) {
  check(completed.has(StackStatus));
  record('stack', { stack: StackName, stackId: StackId, status: StackStatus, updatedAt: LastUpdatedTime });
}

const services = (await Promise.all(stackNames.map(async stack => {
  const { StackResourceSummaries } = await cloud('list-stack-resources', '--stack-name', stack);
  return StackResourceSummaries.filter(resource => resource.ResourceType === 'AWS::ECS::Service')
    .map(({ LogicalResourceId, PhysicalResourceId }) => ({ stack, resource: LogicalResourceId, arn: PhysicalResourceId }));
}))).flat();
await Promise.all(services.map(async ({ stack, resource, arn }) => {
  const [cluster, service] = arn.split('/').slice(-2);
  assert(cluster && service, 'Expected an ECS service ARN with a cluster name.');
  const descriptions = await ecs('describe-services', '--cluster', cluster, '--services', service);
  const { taskDefinition, desiredCount, runningCount, pendingCount, deployments } = descriptions.services[0];
  const rollout = deployments.find(deployment => deployment.status === 'PRIMARY')?.rolloutState;
  const { taskArns } = await ecs('list-tasks', '--cluster', cluster, '--service-name', service, '--desired-status', 'RUNNING');
  const tasks = taskArns.length ? (await ecs('describe-tasks', '--cluster', cluster, '--tasks', ...taskArns)).tasks : [];
  check(desiredCount > 0 && runningCount === desiredCount && pendingCount === 0 && deployments.length === 1 &&
    rollout === 'COMPLETED' &&
    tasks.length === desiredCount && tasks.every(task => task.lastStatus === 'RUNNING' &&
      task.taskDefinitionArn === taskDefinition && task.containers.every(container =>
        container.lastStatus === 'RUNNING' && container.healthStatus !== 'UNHEALTHY' && digest.test(container.imageDigest) &&
        (!(withHealthCheck.has(container.name) || (stack === 'SageDomains' && container.name === 'Ontop')) ||
          container.healthStatus === 'HEALTHY'))));
  record('service', { stack, resource, taskDefinition, desiredCount, runningCount, pendingCount, rollout,
    tasks: tasks.map(task => ({ health: task.healthStatus, containers: task.containers.map(container => ({
      name: container.name, health: container.healthStatus, image: container.image, digest: container.imageDigest,
    })) })) });
}));

const outputs = Stacks.find(stack => stack.StackName === 'SageRuntime').Outputs;
const runtime = outputs.find(output => output.OutputKey === 'AgentCoreRuntimeId').OutputValue;
const qualifier = outputs.find(output => output.OutputKey === 'AgentCoreQualifier').OutputValue;
assert.equal(qualifier, 'WEB');
const control = (...args) => aws(observe, 'bedrock-agentcore-control', ...args);
const { status, liveVersion, targetVersion } = await control('get-agent-runtime-endpoint',
  '--agent-runtime-id', runtime, '--endpoint-name', qualifier);
check(status === 'READY' && liveVersion && (!targetVersion || targetVersion === liveVersion));
if (liveVersion) {
  const artifact = await control('get-agent-runtime', '--agent-runtime-id', runtime, '--agent-runtime-version', liveVersion);
  const image = artifact.agentRuntimeArtifact.containerConfiguration.containerUri;
  const [, repositoryTag] = image.split('/');
  const [repository, tag] = repositoryTag.split(':');
  const { imageDetails } = await aws(observe, 'ecr', 'describe-images', '--repository-name', repository,
    '--image-ids', `imageTag=${tag}`);
  check(digest.test(imageDetails[0]?.imageDigest));
  record('agentcore', { runtime, qualifier, status, liveVersion, image, digest: imageDetails[0]?.imageDigest });
}
assert(healthy, 'One or more active SAGE resources are not stable. See the reported health records.');
