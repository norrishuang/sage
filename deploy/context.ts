import * as cdk from 'aws-cdk-lib';
import { aws_athena as athena, aws_ec2 as ec2, aws_ecs as ecs, aws_ecr_assets as assets, aws_iam as iam,
  aws_lakeformation as lake, aws_logs as logs, aws_s3 as s3 } from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { fileURLToPath } from 'node:url';
import { db, SageData, SageRuntime } from './stacks.js';

export class SageContext extends cdk.Stack {
  constructor(scope: Construct, id: string, props: cdk.StackProps, data: SageData, runtime: SageRuntime) {
    super(scope, id, props);
    const connector = runtime.sessionSecurity;
    if (!connector) throw new Error('contextWorkbench requires sessionAccess=true.');

    const agent = runtime.contextAgent;
    if (!agent) throw new Error('contextWorkbench requires AgentCore Runtime.');
    const artifacts = new s3.Bucket(this, 'Artifacts', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL, encryption: s3.BucketEncryption.S3_MANAGED,
      versioned: true, enforceSSL: true, removalPolicy: cdk.RemovalPolicy.RETAIN,
    });
    const results = data.bucket.s3UrlForObject('results/sage-context/');
    const workgroup = new athena.CfnWorkGroup(this, 'WorkspaceQueries', {
      name: 'sage-context', recursiveDeleteOption: true,
      workGroupConfiguration: {
        enforceWorkGroupConfiguration: true, publishCloudWatchMetricsEnabled: true,
        bytesScannedCutoffPerQuery: 100_000_000,
        engineVersion: { selectedEngineVersion: 'Athena engine version 3' },
        resultConfiguration: { outputLocation: results, encryptionConfiguration: { encryptionOption: 'SSE_S3' } },
      },
    });
    const role = new iam.Role(this, 'WorkbenchRole', {
      roleName: `sage-context-query-${this.region}`,
      assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com'),
    });
    role.addToPrincipalPolicy(new iam.PolicyStatement({
      actions: ['bedrock-agentcore:InvokeAgentRuntime'], resources: [agent.arn, agent.endpoint],
    }));
    data.grantQuery(role, { workgroup: workgroup.name });
    role.addToPrincipalPolicy(new iam.PolicyStatement({
      actions: ['s3:GetObject', 's3:PutObject'],
      resources: [artifacts.arnForObjects('workspace/*')],
    }));
    role.addToPrincipalPolicy(new iam.PolicyStatement({
      actions: ['s3:ListBucket'], resources: [artifacts.bucketArn],
      conditions: { StringLike: { 's3:prefix': ['workspace/*'] } },
    }));
    new lake.CfnPrincipalPermissions(this, 'CatalogPermission', {
      principal: { dataLakePrincipalIdentifier: role.roleArn },
      resource: { database: { catalogId: this.account, name: db } },
      permissions: ['DESCRIBE'], permissionsWithGrantOption: [],
    });

    const vpc = runtime.vpc;
    const security = new ec2.SecurityGroup(this, 'WorkbenchSecurity', { vpc, allowAllOutbound: false });
    security.addEgressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(443));
    security.addEgressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(444));
    new ec2.CfnSecurityGroupEgress(this, 'FromSession', {
      groupId: connector.securityGroupId, destinationSecurityGroupId: security.securityGroupId,
      ipProtocol: 'tcp', fromPort: 8080, toPort: 8080,
    });
    new ec2.CfnSecurityGroupIngress(this, 'SessionIngress', {
      groupId: security.securityGroupId, sourceSecurityGroupId: connector.securityGroupId,
      ipProtocol: 'tcp', fromPort: 8080, toPort: 8080,
    });
    new ec2.CfnSecurityGroupEgress(this, 'AgentToolEgress', {
      groupId: agent.security.securityGroupId, destinationSecurityGroupId: security.securityGroupId,
      ipProtocol: 'tcp', fromPort: 8083, toPort: 8083,
    });
    new ec2.CfnSecurityGroupIngress(this, 'AgentToolIngress', {
      groupId: security.securityGroupId, sourceSecurityGroupId: agent.security.securityGroupId,
      ipProtocol: 'tcp', fromPort: 8083, toPort: 8083,
    });
    const cluster = new ecs.Cluster(this, 'Cluster', {
      vpc, defaultCloudMapNamespace: { name: 'context.sage.internal' },
    });
    const task = new ecs.FargateTaskDefinition(this, 'WorkbenchTask', {
      cpu: 1024, memoryLimitMiB: 4096, taskRole: role,
    });
    const container = task.addContainer('Workbench', {
      image: ecs.ContainerImage.fromAsset(fileURLToPath(new URL('../runtime/context/', import.meta.url)), {
        platform: assets.Platform.LINUX_AMD64, exclude: ['node_modules', '.env*'],
      }),
      environment: {
        AWS_REGION: this.region, SAGE_DATABASE: db, SAGE_OUTPUT: results, SAGE_WORKGROUP: workgroup.name,
        SAGE_CONTEXT_BUCKET: artifacts.bucketName, SAGE_AGENTCORE_ARN: agent.arn,
      },
      logging: ecs.LogDrivers.awsLogs({ streamPrefix: 'workbench', logRetention: logs.RetentionDays.ONE_MONTH }),
      stopTimeout: cdk.Duration.seconds(45),
      healthCheck: {
        command: ['CMD', 'node', '-e', "fetch('http://127.0.0.1:8080/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"],
        startPeriod: cdk.Duration.seconds(30),
      },
    });
    container.addPortMappings({ containerPort: 8080 }, { containerPort: 8083 });
    const service = new ecs.FargateService(this, 'WorkbenchService', {
      cluster, taskDefinition: task, securityGroups: [security], assignPublicIp: false,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS }, circuitBreaker: { rollback: true },
      cloudMapOptions: { name: 'workbench' },
    });
    service.node.addDependency(workgroup);
    new cdk.CfnOutput(this, 'WorkbenchHost', { value: 'workbench.context.sage.internal' });
    new cdk.CfnOutput(this, 'WorkbenchRoleArn', { value: role.roleArn });
    new cdk.CfnOutput(this, 'ArtifactsBucket', { value: artifacts.bucketName });
  }
}
