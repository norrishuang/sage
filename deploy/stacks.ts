import * as cdk from 'aws-cdk-lib';
import { aws_athena as athena, aws_ec2 as ec2, aws_ecs as ecs, aws_ecr_assets as assets,
  aws_glue as glue, aws_iam as iam, aws_kms as kms, aws_logs as logs, aws_s3 as s3 } from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { fileURLToPath } from 'node:url';
import { readdirSync } from 'node:fs';

import { defineFreshCoreFixtures } from './fresh-core.js';
import { athenaScanLimit, freshDns, freshName } from './fresh-config.js';

export const db = 'replenishment_poc';

export class SageData extends cdk.Stack {
  readonly bucket: s3.Bucket;
  readonly workgroup: athena.CfnWorkGroup;
  readonly databaseName: string;

  constructor(scope: Construct, id: string, props: cdk.StackProps) {
    super(scope, id, props);
    this.databaseName = freshName(this, db, '_');
    this.bucket = new s3.Bucket(this, 'Data', {
      bucketName: freshName(this, `sage-data-${this.account}-${this.region}`),
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      versioned: true,
      lifecycleRules: [{ prefix: 'results/', expiration: cdk.Duration.days(14),
        noncurrentVersionExpiration: cdk.Duration.days(7) }],
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });
    const database = new glue.CfnDatabase(this, 'CatalogDatabase', {
      catalogId: this.account, databaseInput: {
        name: this.databaseName, locationUri: this.bucket.s3UrlForObject('data/'),
      },
    });
    database.applyRemovalPolicy(cdk.RemovalPolicy.RETAIN);
    database.addPropertyOverride('DatabaseInput.CreateTableDefaultPermissions', []);
    defineFreshCoreFixtures(this, database, this.bucket);
    const workgroup = (id: string, name: string, enforce: boolean) => new athena.CfnWorkGroup(this, id, {
      name, recursiveDeleteOption: true,
      workGroupConfiguration: {
        enforceWorkGroupConfiguration: enforce,
        publishCloudWatchMetricsEnabled: true,
        bytesScannedCutoffPerQuery: athenaScanLimit(this),
        engineVersion: { selectedEngineVersion: 'Athena engine version 3' },
        resultConfiguration: {
          outputLocation: this.bucket.s3UrlForObject('results/' + name + '/'),
          encryptionConfiguration: { encryptionOption: 'SSE_S3' },
        },
      },
    });
    const seed = workgroup('SeedWorkgroup', freshName(this, 'sage-seed'), false);
    this.workgroup = workgroup('QueryWorkgroup', freshName(this, 'sage-query'), true);
    for (const [key, value] of Object.entries({
      DataBucket: this.bucket.bucketName, DatabaseName: database.ref,
      SeedWorkgroupName: seed.name, QueryWorkgroupName: this.workgroup.name,
    })) new cdk.CfnOutput(this, key, { value });
  }
}

export class SageRuntime extends cdk.Stack {
  readonly vpc: ec2.Vpc;
  readonly cluster: ecs.Cluster;
  readonly workbenchSecurity: ec2.SecurityGroup;
  readonly contextAgent: { security: ec2.SecurityGroup; arn: string; endpoint: string };
  readonly sessionSecurity: ec2.SecurityGroup;

  constructor(scope: Construct, id: string, props: cdk.StackProps) {
    super(scope, id, props);
    const contextMcp = this.node.getContext('sageContextMcpUrl') as string;

    const vpc = this.vpc = new ec2.Vpc(this, 'Network', {
      maxAzs: 2, natGateways: 2, ipAddresses: ec2.IpAddresses.cidr(this.node.getContext('sageProductionVpcCidr')),
    });
    vpc.addGatewayEndpoint('S3Endpoint', { service: ec2.GatewayVpcEndpointAwsService.S3 });
    const cluster = this.cluster = new ecs.Cluster(this, 'Cluster', {
      vpc, defaultCloudMapNamespace: { name: freshDns(this, 'sage.internal') },
    });
    const taskSg = (id: string) => new ec2.SecurityGroup(this, id, { vpc, allowAllOutbound: false });
    this.workbenchSecurity = taskSg('WorkbenchNetworkClient');
    const runtimeName = freshName(this, 'sage_grounding', '_');
    const endpointName = 'WEB';
    const runtimeSg = taskSg('AgentCoreSecurity');
    // The private runtime pulls from ECR and contacts CloudWatch over the existing NAT route.
    runtimeSg.addEgressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(443));
    if (this.node.tryGetContext('sageContextDeepSeek')) {
      runtimeSg.addEgressRule(ec2.Peer.ipv4(this.node.getContext('sageProductionVpcCidr')), ec2.Port.tcp(8443));
    }
    const root = fileURLToPath(new URL('../', import.meta.url));
    const image = new assets.DockerImageAsset(this, 'AgentCoreImage', {
      platform: assets.Platform.LINUX_ARM64,
      directory: root, file: 'runtime/agent/Dockerfile.context', ignoreMode: cdk.IgnoreMode.DOCKER,
      exclude: [
        ...readdirSync(root).filter(entry => entry !== 'runtime'),
        'runtime/*', '!runtime/agent',
        'runtime/agent/*', '!runtime/agent/Dockerfile.context', '!runtime/agent/package.json',
        '!runtime/agent/package-lock.json', '!runtime/agent/agent.mjs', '!runtime/agent/mcp-client.mjs',
        '!runtime/agent/semantic-agent.mjs',
      ],
    });
    const role = new iam.Role(this, 'AgentCoreExecution', {
      assumedBy: new iam.ServicePrincipal('bedrock-agentcore.amazonaws.com', {
        conditions: {
          StringEquals: { 'aws:SourceAccount': this.account },
          ArnLike: { 'aws:SourceArn': this.formatArn({ service: 'bedrock-agentcore', resource: '*' }) },
        },
      }),
    });
    const pullImage = image.repository.grantPull(role);
    const logResource = this.formatArn({
      service: 'logs', resource: 'log-group', resourceName: '/aws/bedrock-agentcore/runtimes/' + runtimeName + '*',
      arnFormat: cdk.ArnFormat.COLON_RESOURCE_NAME,
    });
    const runtimePolicy = new iam.Policy(this, 'AgentCoreRuntimePermissions', {
      roles: [role], statements: [
        new iam.PolicyStatement({ actions: ['logs:DescribeLogGroups'], resources: ['*'] }),
        // AgentCore initializes its DEFAULT endpoint before CloudFormation can create WEB.
        new iam.PolicyStatement({ actions: ['logs:CreateLogGroup'], resources: [logResource + '-DEFAULT'] }),
        new iam.PolicyStatement({
          actions: ['logs:CreateLogStream', 'logs:DescribeLogStreams', 'logs:PutLogEvents'],
          resources: [logResource],
        }),
        new iam.PolicyStatement({
          actions: ['bedrock-agentcore:GetWorkloadAccessToken'],
          resources: [
            this.formatArn({ service: 'bedrock-agentcore', resource: 'workload-identity-directory/default' }),
            this.formatArn({ service: 'bedrock-agentcore',
              resource: 'workload-identity-directory/default/workload-identity/' + runtimeName + '-*' }),
          ],
        }),
      ],
    });

    const caBase64 = this.node.tryGetContext('sageContextMcpCaBase64') as string | undefined;
    const runtime = new cdk.CfnResource(this, 'GroundingRuntime', {
      type: 'AWS::BedrockAgentCore::Runtime',
      properties: {
        AgentRuntimeName: runtimeName, RoleArn: role.roleArn, ProtocolConfiguration: 'HTTP',
        AgentRuntimeArtifact: { ContainerConfiguration: { ContainerUri: image.imageUri } },
        NetworkConfiguration: { NetworkMode: 'VPC', NetworkModeConfig: {
          Subnets: vpc.selectSubnets({ subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS }).subnetIds,
          SecurityGroups: [runtimeSg.securityGroupId],
        } },
        RequestHeaderConfiguration: {
          RequestHeaderAllowlist: ['X-Amzn-Bedrock-AgentCore-Runtime-Custom-SageAuthorization'],
        },
        EnvironmentVariables: {
          SAGE_HOST_MODE: 'agentcore',
          SAGE_CONTEXT_MCP_URL: contextMcp,
          ...(caBase64 ? { SAGE_CONTEXT_MCP_CA_BASE64: caBase64 } : {}),
          SAGE_EXTERNAL_MODEL: 'disabled',
        },
      },
    });
    runtime.node.addDependency(runtimePolicy);
    pullImage.applyBefore(runtime);
    const endpoint = new cdk.CfnResource(this, 'GroundingWebEndpoint', {
      type: 'AWS::BedrockAgentCore::RuntimeEndpoint',
      properties: { AgentRuntimeId: runtime.getAtt('AgentRuntimeId').toString(), Name: endpointName,
        AgentRuntimeVersion: runtime.getAtt('AgentRuntimeVersion').toString() },
    });
    const logsKey = new kms.Key(this, 'AgentCoreLogsKey', { enableKeyRotation: true, removalPolicy: cdk.RemovalPolicy.RETAIN });
    logsKey.addToResourcePolicy(new iam.PolicyStatement({
      principals: [new iam.ServicePrincipal('logs.' + this.region + '.amazonaws.com')],
      actions: ['kms:Encrypt', 'kms:Decrypt', 'kms:ReEncrypt*', 'kms:GenerateDataKey*', 'kms:DescribeKey'],
      resources: ['*'],
      conditions: { ArnLike: { 'kms:EncryptionContext:aws:logs:arn': logResource } },
    }));
    const runtimeLogs = new logs.LogGroup(this, 'AgentCoreWebLogs', {
      logGroupName: cdk.Fn.join('', ['/aws/bedrock-agentcore/runtimes/', runtime.getAtt('AgentRuntimeId').toString(), '-', endpointName]),
      encryptionKey: logsKey, retention: logs.RetentionDays.ONE_YEAR, removalPolicy: cdk.RemovalPolicy.RETAIN,
    });
    endpoint.node.addDependency(runtimeLogs);
    const runtimeArn = runtime.getAtt('AgentRuntimeArn').toString();
    this.contextAgent = { security: runtimeSg, arn: runtimeArn, endpoint: endpoint.getAtt('AgentRuntimeEndpointArn').toString() };
    new cdk.CfnOutput(this, 'AgentCoreRuntimeId', { value: runtime.getAtt('AgentRuntimeId').toString() });
    new cdk.CfnOutput(this, 'AgentCoreQualifier', { value: endpointName });

    const connectorSg = this.sessionSecurity = taskSg('SessionSecurity');
    connectorSg.addEgressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(443));
    const connector = new ec2.Instance(this, 'SessionConnector', {
      vpc, securityGroup: connectorSg, vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
      instanceType: new ec2.InstanceType('t3.micro'),
      machineImage: ec2.MachineImage.latestAmazonLinux2023(),
      requireImdsv2: true, ssmSessionPermissions: true,
      blockDevices: [{ deviceName: '/dev/xvda', volume: ec2.BlockDeviceVolume.ebs(8, { encrypted: true }) }],
    });
    cdk.Aspects.of(connector).add({
      visit: node => {
        if (node instanceof ec2.CfnLaunchTemplate) node.launchTemplateName = freshName(this, 'session-connector');
      },
    });
    cdk.Tags.of(connector).add('SageSessionConnector', 'true');
    new cdk.CfnOutput(this, 'SessionInstanceId', { value: connector.instanceId });
    new cdk.CfnOutput(this, 'VpcId', { value: vpc.vpcId });
    new cdk.CfnOutput(this, 'PrivateSubnets', {
      value: cdk.Fn.join(',', vpc.privateSubnets.map(subnet => subnet.subnetId)),
    });
  }
}
