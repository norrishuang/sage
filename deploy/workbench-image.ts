import {
  aws_ec2 as ec2, aws_ecs as ecs, aws_ecr_assets as assets, aws_iam as iam,
  aws_logs as logs, aws_route53 as route53, CfnOutput, Duration, IgnoreMode, RemovalPolicy, Stack, type StackProps,
} from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { freshDns } from './fresh-config.js';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { vocbenchSecretArn, vocbenchUpstreamEnvironment, type VocBenchWorkspace } from './vocbench-identities.js';
import { vocbenchHost, vocbenchPort } from './vocbench.js';

const root = fileURLToPath(new URL('../', import.meta.url));

export function workbenchImage(): ecs.ContainerImage {
  const allowRoot = new Set(['runtime', 'deploy', 'extensions', 'fixtures', 'docs']);
  return ecs.ContainerImage.fromAsset(root, {
    file: 'deploy/workbench-image/Dockerfile',
    platform: assets.Platform.LINUX_AMD64,
    ignoreMode: IgnoreMode.DOCKER,
    exclude: [
      ...readdirSync(root).filter(entry => !allowRoot.has(entry)),
      'runtime/*', '!runtime/workbench', 'runtime/workbench/node_modules', 'runtime/workbench/**/*.test.mjs',
      'runtime/workbench/test-support', 'runtime/workbench/ontop/Dockerfile',
      'deploy/*', '!deploy/workbench-image',
      'extensions/*', '!extensions/vocbench', 'extensions/vocbench/*', '!extensions/vocbench/t5-bootstrap.mjs',
      'docs/*', '!docs/guide',
      'fixtures/*', '!fixtures/demo', 'fixtures/demo/*', '!fixtures/demo/replenishment',
      'fixtures/demo/replenishment/*', '!fixtures/demo/replenishment/semantic-model.json', '!fixtures/demo/replenishment/sop',
      'fixtures/demo/replenishment/sop/*', '!fixtures/demo/replenishment/sop/expedited-replenishment.txt',
    ],
  });
}

interface VocBenchInitializationProps extends StackProps {
  vpcId: string;
  zones: string[];
  vocbenchSecurityGroup: string;
  issuer: string;
  workspace: VocBenchWorkspace;
}

export class VocBenchInitializationStack extends Stack {
  constructor(scope: Construct, id: string, props: VocBenchInitializationProps) {
    super(scope, id, props);
    const vpc = ec2.Vpc.fromVpcAttributes(this, 'Vpc', { vpcId: props.vpcId, availabilityZones: props.zones });
    // The immutable first-run tool allows only the legacy bootstrap hostname.
    // This zone is associated exclusively with the new deployment's VPC.
    new route53.CnameRecord(this, 'BootstrapAlias', {
      zone: new route53.PrivateHostedZone(this, 'BootstrapZone', { zoneName: 't5.sage.internal', vpc }),
      recordName: vocbenchHost, domainName: freshDns(this, vocbenchHost), ttl: Duration.seconds(10),
    });
    const security = new ec2.SecurityGroup(this, 'BootstrapSecurity', { vpc, allowAllOutbound: false });
    security.addEgressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(443));
    const vocbench = ec2.SecurityGroup.fromSecurityGroupId(this, 'VocBench', props.vocbenchSecurityGroup, {
      allowAllOutbound: false,
    });
    security.connections.allowTo(vocbench, ec2.Port.tcp(vocbenchPort));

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
      resources: [vocbenchSecretArn('editor', this), vocbenchSecretArn('reviewer', this), vocbenchSecretArn('sealer', this), vocbenchSecretArn('bootstrap', this)],
    }));
    const logsGroup = new logs.LogGroup(this, 'Logs', {
      retention: logs.RetentionDays.ONE_MONTH, removalPolicy: RemovalPolicy.RETAIN,
    });
    task.addContainer('Bootstrap', {
      image: workbenchImage(),
      environment: {
        ...vocbenchUpstreamEnvironment(props.issuer, true, this, props.workspace),
        SAGE_VOCBENCH_WAIT_FOR_READY: 'true',
        SAGE_T5_ST_URL: `http://${vocbenchHost}:${vocbenchPort}`,
      },
      command: ['node', 'extensions/vocbench/t5-bootstrap.mjs'],
      logging: ecs.LogDrivers.awsLogs({ logGroup: logsGroup, streamPrefix: 't5-bootstrap' }),
      readonlyRootFilesystem: true,
    });
    new CfnOutput(this, 'TaskDefinition', { value: task.taskDefinitionArn });
    new CfnOutput(this, 'TaskSecurityGroup', { value: security.securityGroupId });
    new CfnOutput(this, 'LogGroup', { value: logsGroup.logGroupName });
  }
}
