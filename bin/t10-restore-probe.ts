import * as cdk from 'aws-cdk-lib';
import { aws_ec2 as ec2, aws_ecr as ecr, aws_ecs as ecs, aws_efs as efs, aws_iam as iam,
  aws_lambda as lambda, aws_logs as logs, custom_resources as cr } from 'aws-cdk-lib';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const app = new cdk.App();
const account = process.env.CDK_DEFAULT_ACCOUNT;
const region = 'cn-northwest-1';
if (!account || process.env.CDK_DEFAULT_REGION !== region) throw new Error('Use the Ningxia CDK environment.');

function setting(key: string, pattern: RegExp): string {
  const value: unknown = app.node.tryGetContext(key);
  if (typeof value !== 'string' || !pattern.test(value)) throw new Error('Invalid ' + key);
  return value;
}
const alias = setting('source', /^(extensions|vocbench)$/);
const run = setting('run', /^t10-[a-z0-9-]{1,40}$/);
const filesystem = setting('restoredFs', /^fs-[a-f0-9]+$/);
const sourceFilesystems = [setting('extensions', /^fs-[a-f0-9]+$/), setting('vocbench', /^fs-[a-f0-9]+$/)];
if (sourceFilesystems.includes(filesystem)) throw new Error('Refusing to mount any source EFS.');
const stack = new cdk.Stack(app, 'SageT10RestoreProbe-' + alias, { env: { account, region } });
const attempt = app.node.tryGetContext('probeAttempt') ?? '1';
if (typeof attempt !== 'string' || !/^[1-9][0-9]?$/.test(attempt)) throw new Error('Invalid probe attempt.');
const cluster = new ecs.CfnCluster(stack, 'Cluster');
const vpcId = setting('vpc', /^vpc-[a-f0-9]+$/);
const subnet = setting('subnet', /^subnet-[a-f0-9]+$/);
const security = new ec2.CfnSecurityGroup(stack, 'Network', { vpcId, groupDescription: 'Isolated recovery probe',
  securityGroupEgress: [{ cidrIp: '0.0.0.0/0', ipProtocol: 'tcp', fromPort: 443, toPort: 443 }] });
const mountSecurity = new ec2.CfnSecurityGroup(stack, 'MountNetwork', {
  vpcId, groupDescription: 'NFS for isolated recovery probe',
  securityGroupEgress: [{ cidrIp: '127.0.0.1/32', ipProtocol: 'tcp', fromPort: 9, toPort: 9 }],
  securityGroupIngress: [{ sourceSecurityGroupId: security.attrGroupId, ipProtocol: 'tcp', fromPort: 2049, toPort: 2049 }],
});
new ec2.CfnSecurityGroupEgress(stack, 'ToMount', {
  groupId: security.attrGroupId, destinationSecurityGroupId: mountSecurity.attrGroupId,
  ipProtocol: 'tcp', fromPort: 2049, toPort: 2049,
});
const mount = new efs.CfnMountTarget(stack, 'Mount', {
  fileSystemId: filesystem, subnetId: subnet, securityGroups: [mountSecurity.attrGroupId],
});
const access = new efs.CfnAccessPoint(stack, 'Access', {
  fileSystemId: filesystem, posixUser: { uid: '0', gid: '0' }, rootDirectory: { path: '/' },
});
const fsArn = stack.formatArn({ service: 'elasticfilesystem', resource: 'file-system', resourceName: filesystem,
  arnFormat: cdk.ArnFormat.SLASH_RESOURCE_NAME });
const task = new ecs.FargateTaskDefinition(stack, 'Task', { cpu: 1024, memoryLimitMiB: 4096 });
task.addToTaskRolePolicy(new iam.PolicyStatement({
  actions: ['elasticfilesystem:ClientMount', 'elasticfilesystem:ClientRootAccess'], resources: [fsArn],
  conditions: { StringEquals: { 'elasticfilesystem:AccessPointArn': access.attrArn } },
}));
task.addVolume({
  name: 'Recovered', efsVolumeConfiguration: { fileSystemId: filesystem, transitEncryption: 'ENABLED',
    authorizationConfig: { accessPointId: access.attrAccessPointId, iam: 'ENABLED' } },
});
const logGroup = new logs.LogGroup(stack, 'Logs', {
  retention: logs.RetentionDays.ONE_WEEK, removalPolicy: cdk.RemovalPolicy.DESTROY,
});
const repository = ecr.Repository.fromRepositoryName(stack, 'Repository',
  setting('repository', /^cdk-hnb659fds-container-assets-\d{12}-cn-northwest-1$/));
const image = setting('image', /^(?:sha256:)?[0-9a-f]{64}$/);
const command = readFileSync(fileURLToPath(new URL('../scripts/t10-restore-probe-container.sh', import.meta.url)), 'utf8');
const container = task.addContainer('Probe', {
  image: ecs.ContainerImage.fromEcrRepository(repository, image),
  entryPoint: ['/bin/bash', '-c'], command: [command],
  environment: { SAGE_PROBE: alias,
    ...(alias === 'extensions' ? {
      SAGE_GRAPH_SHA256: setting('graphSha256', /^[0-9a-f]{64}$/),
      SAGE_GRAPH_SIZE: setting('graphSize', /^[0-9]{1,8}$/),
    } : { SAGE_SHARD: setting('shard', /^version-[a-zA-Z0-9._-]{1,100}$/) }),
  },
  logging: ecs.LogDrivers.awsLogs({ streamPrefix: 't10', logGroup }),
});
container.addMountPoints({ sourceVolume: 'Recovered', containerPath: '/recovered', readOnly: true });
const launch: cr.AwsSdkCall = {
  service: 'ECS', action: 'runTask', outputPaths: ['tasks.0.taskArn'],
  logging: cr.Logging.withDataHidden(), physicalResourceId: cr.PhysicalResourceId.of(run + '-' + alias + '-' + attempt),
  parameters: { cluster: cluster.attrArn, taskDefinition: task.taskDefinitionArn, launchType: 'FARGATE',
    clientToken: run + '-' + alias + '-' + attempt,
    networkConfiguration: { awsvpcConfiguration: {
      subnets: [subnet], securityGroups: [security.attrGroupId], assignPublicIp: 'DISABLED',
    } },
  },
};
const launched = new cr.AwsCustomResource(stack, 'Launch', {
  onCreate: launch, onUpdate: launch,
  logGroup: new logs.LogGroup(stack, 'LaunchLogs', {
    retention: logs.RetentionDays.ONE_WEEK, removalPolicy: cdk.RemovalPolicy.DESTROY,
  }),
  policy: cr.AwsCustomResourcePolicy.fromStatements([
    new iam.PolicyStatement({ actions: ['ecs:RunTask'], resources: [task.taskDefinitionArn],
      conditions: { ArnEquals: { 'ecs:cluster': cluster.attrArn } } }),
    new iam.PolicyStatement({ actions: ['iam:PassRole'], resources: [task.taskRole.roleArn, task.obtainExecutionRole().roleArn],
      conditions: { StringEquals: { 'iam:PassedToService': 'ecs-tasks.amazonaws.com' } } }),
  ]), installLatestAwsSdk: false,
});
launched.node.addDependency(mount, task.taskRole);
const observer = new lambda.Function(stack, 'Observer', {
  runtime: lambda.Runtime.PYTHON_3_12, handler: 'probe_status.handler',
  timeout: cdk.Duration.seconds(20),
  code: lambda.Code.fromAsset(fileURLToPath(new URL('../deploy/t10-restore', import.meta.url)), { exclude: ['__pycache__'] }),
  logGroup: new logs.LogGroup(stack, 'ObserverLogs', {
    retention: logs.RetentionDays.ONE_WEEK, removalPolicy: cdk.RemovalPolicy.DESTROY,
  }),
  environment: { CLUSTER: cluster.attrArn, TASK: launched.getResponseField('tasks.0.taskArn'),
    LOG_GROUP: logGroup.logGroupName },
});
observer.addToRolePolicy(new iam.PolicyStatement({
  actions: ['ecs:DescribeTasks'], resources: [launched.getResponseField('tasks.0.taskArn')],
}));
logGroup.grantRead(observer);
observer.addPermission('OperatorInvoke', { principal: new iam.ArnPrincipal(
  setting('operatorArn', new RegExp('^arn:aws-cn:iam::' + account + ':(user|role)/[a-zA-Z0-9_+=,.@/-]+$'))) });
new cdk.CfnOutput(stack, 'CopyFunction', { value: observer.functionName });
new cdk.CfnOutput(stack, 'TaskArn', { value: launched.getResponseField('tasks.0.taskArn') });
