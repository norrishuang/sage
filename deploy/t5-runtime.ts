import {
  aws_ec2 as ec2, aws_ecs as ecs, aws_ecr_assets as assets, aws_iam as iam,
  aws_logs as logs, ArnFormat, CfnOutput, IgnoreMode, RemovalPolicy, Stack, type StackProps,
  custom_resources as cr, Duration,
} from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { t5Arn, t5UpstreamEnvironment } from './t5-config.js';
import { t5Port } from './t5-vocbench.js';

const root = fileURLToPath(new URL('../', import.meta.url));

export function t5RuntimeImage(): ecs.ContainerImage {
  const allowRoot = new Set(['runtime', 'deploy', 'extensions']);
  return ecs.ContainerImage.fromAsset(root, {
    file: 'deploy/t5-runtime/Dockerfile',
    platform: assets.Platform.LINUX_AMD64,
    ignoreMode: IgnoreMode.DOCKER,
    exclude: [
      ...readdirSync(root).filter(entry => !allowRoot.has(entry)),
      'runtime/*', '!runtime/domains', 'runtime/domains/*',
      '!runtime/domains/package.json', '!runtime/domains/package-lock.json', '!runtime/domains/*.mjs',
      '!runtime/domains/catalog.json', '!runtime/domains/manifest.schema.json',
      '!runtime/domains/ui', '!runtime/domains/manifests', 'runtime/domains/*.test.mjs',
      'deploy/*', '!deploy/t5-runtime',
      'extensions/*', '!extensions/vocbench', 'extensions/vocbench/*', '!extensions/vocbench/t5-bootstrap.mjs',
    ],
  });
}

interface T5BootstrapProps extends StackProps {
  vpcId: string;
  zones: string[];
  vocbenchSecurityGroup: string;
  issuer: string;
  invocation?: { id: string; flag: string; cluster: string; subnets: string[] };
}

export class T5Bootstrap extends Stack {
  constructor(scope: Construct, id: string, props: T5BootstrapProps) {
    super(scope, id, props);
    const vpc = ec2.Vpc.fromVpcAttributes(this, 'Vpc', { vpcId: props.vpcId, availabilityZones: props.zones });
    const security = new ec2.SecurityGroup(this, 'BootstrapSecurity', { vpc, allowAllOutbound: false });
    security.addEgressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(443));
    const vocbench = ec2.SecurityGroup.fromSecurityGroupId(this, 'VocBench', props.vocbenchSecurityGroup, {
      allowAllOutbound: false,
    });
    security.connections.allowTo(vocbench, ec2.Port.tcp(t5Port));

    const role = new iam.Role(this, 'BootstrapTaskRole', {
      assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com', {
        conditions: {
          StringEquals: { 'aws:SourceAccount': this.account },
          ArnLike: { 'aws:SourceArn': this.formatArn({ service: 'ecs', resource: '*' }) },
        },
      }),
    });
    const task = new ecs.FargateTaskDefinition(this, 'BootstrapTask', { cpu: 256, memoryLimitMiB: 512, taskRole: role });
    task.addToTaskRolePolicy(new iam.PolicyStatement({
      actions: ['secretsmanager:GetSecretValue', 'secretsmanager:DescribeSecret'],
      resources: [t5Arn('editor'), t5Arn('reviewer'), t5Arn('sealer'), t5Arn('bootstrap')],
    }));
    const logsGroup = new logs.LogGroup(this, 'Logs', {
      retention: logs.RetentionDays.ONE_MONTH, removalPolicy: RemovalPolicy.RETAIN,
    });
    task.addContainer('Bootstrap', {
      image: t5RuntimeImage(),
      environment: t5UpstreamEnvironment(props.issuer, true),
      command: ['node', 'extensions/vocbench/t5-bootstrap.mjs'],
      logging: ecs.LogDrivers.awsLogs({ logGroup: logsGroup, streamPrefix: 't5-bootstrap' }),
      readonlyRootFilesystem: true,
    });
    new CfnOutput(this, 'TaskDefinition', { value: task.taskDefinitionArn });
    new CfnOutput(this, 'TaskSecurityGroup', { value: security.securityGroupId });
    new CfnOutput(this, 'LogGroup', { value: logsGroup.logGroupName });
    if (props.invocation) {
      const { id: invocationId, flag, cluster, subnets } = props.invocation;
      const clusterArn = this.formatArn({ service: 'ecs', resource: 'cluster', resourceName: cluster,
        arnFormat: ArnFormat.SLASH_RESOURCE_NAME });
      const run: cr.AwsSdkCall = {
        service: 'ECS', action: 'runTask', physicalResourceId: cr.PhysicalResourceId.of('SageT5BootstrapInvocation'),
        parameters: {
          cluster: clusterArn, taskDefinition: task.taskDefinitionArn, launchType: 'FARGATE', count: 1,
          startedBy: 'sage-t5-bootstrap', clientToken: invocationId,
          networkConfiguration: { awsvpcConfiguration: { subnets,
            securityGroups: [security.securityGroupId], assignPublicIp: 'DISABLED' } },
          overrides: { containerOverrides: [{ name: 'Bootstrap', environment: [{ name: flag, value: '1' }] }] },
        },
        outputPaths: ['tasks.0.taskArn'], logging: cr.Logging.withDataHidden(),
      };
      const invoke = new cr.AwsCustomResource(this, 'RunBootstrap', {
        onCreate: run, onUpdate: run, installLatestAwsSdk: false, timeout: Duration.minutes(1),
        policy: cr.AwsCustomResourcePolicy.fromStatements([
          new iam.PolicyStatement({
            actions: ['ecs:RunTask'], resources: [task.taskDefinitionArn],
            conditions: { ArnEquals: { 'ecs:cluster': clusterArn } },
          }),
          new iam.PolicyStatement({
            actions: ['iam:PassRole'], resources: [task.taskRole.roleArn, task.obtainExecutionRole().roleArn],
            conditions: { StringEquals: { 'iam:PassedToService': 'ecs-tasks.amazonaws.com' } },
          }),
        ]),
      });
      new CfnOutput(this, 'BootstrapTaskArn', { value: invoke.getResponseField('tasks.0.taskArn') });
    }
  }
}
