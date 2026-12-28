import * as cdk from 'aws-cdk-lib';
import { aws_athena as athena, aws_ec2 as ec2, aws_ecs as ecs, aws_ecr_assets as assets,
  aws_glue as glue, aws_iam as iam, aws_lakeformation as lake,
  aws_kms as kms, aws_logs as logs, aws_s3 as s3 } from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { fileURLToPath } from 'node:url';
import { readdirSync } from 'node:fs';

import { defineFreshCoreFixtures } from './fresh-core.js';
import { athenaScanLimit, freshDns, freshName, lightweightDeployment } from './fresh-config.js';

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

  grantQuery(role: iam.IRole, { table, workgroup = this.workgroup.name }: { table?: string; workgroup?: string } = {}) {
    const resource = (service: string, type: string, name: string) =>
      this.formatArn({ service, resource: type, resourceName: name,
        arnFormat: cdk.ArnFormat.SLASH_RESOURCE_NAME });
    const dataPrefix = table ? 'data/' + table + '/*' : 'data/*';
    const resultsPrefix = 'results/' + workgroup + '/*';
    role.addToPrincipalPolicy(new iam.PolicyStatement({
      actions: ['lakeformation:GetDataAccess'], resources: ['*'],
      conditions: { StringEquals: { 'aws:RequestedRegion': this.region } },
    }));
    role.addToPrincipalPolicy(new iam.PolicyStatement({
      actions: ['athena:StartQueryExecution', 'athena:StopQueryExecution', 'athena:GetQueryExecution',
        'athena:GetQueryResults', 'athena:GetQueryResultsStream', 'athena:GetWorkGroup'],
      resources: [resource('athena', 'workgroup', workgroup)],
    }));
    role.addToPrincipalPolicy(new iam.PolicyStatement({
      actions: ['athena:GetDataCatalog', 'athena:GetDatabase', 'athena:GetTableMetadata', 'athena:ListTableMetadata'],
      resources: [resource('athena', 'datacatalog', 'AwsDataCatalog')],
    }));
    role.addToPrincipalPolicy(new iam.PolicyStatement({
      actions: ['glue:GetDatabase', 'glue:GetTable', 'glue:GetTables', 'glue:GetPartitions',
        'glue:GetPartition', 'glue:BatchGetPartition'],
      resources: [this.formatArn({ service: 'glue', resource: 'catalog' }),
        resource('glue', 'database', this.databaseName), resource('glue', 'table', this.databaseName + '/' + (table ?? '*'))],
    }));
    role.addToPrincipalPolicy(new iam.PolicyStatement({
      actions: ['s3:GetBucketLocation', 's3:ListBucketMultipartUploads'],
      resources: [this.bucket.bucketArn],
    }));
    role.addToPrincipalPolicy(new iam.PolicyStatement({
      actions: ['s3:ListBucket'], resources: [this.bucket.bucketArn],
      conditions: { StringLike: { 's3:prefix': [dataPrefix, resultsPrefix] } },
    }));
    role.addToPrincipalPolicy(new iam.PolicyStatement({
      actions: ['s3:GetObject'], resources: [this.bucket.arnForObjects(dataPrefix)],
    }));
    role.addToPrincipalPolicy(new iam.PolicyStatement({
      actions: ['s3:GetObject', 's3:PutObject', 's3:AbortMultipartUpload', 's3:ListMultipartUploadParts'],
      resources: [this.bucket.arnForObjects(resultsPrefix)],
    }));
  }
}


export class SageRuntime extends cdk.Stack {
  readonly vpc: ec2.Vpc;
  readonly cluster: ecs.Cluster;
  readonly workbenchSecurity: ec2.SecurityGroup;
  readonly contextAgent: { security: ec2.SecurityGroup; arn: string; endpoint: string };
  readonly sessionSecurity: ec2.SecurityGroup;

  constructor(scope: Construct, id: string, props: cdk.StackProps, data: SageData) {
    super(scope, id, props);
    // The lightweight topology runs only the AgentCore Context agent, without the Ontop and agent tasks.
    const lightweight = lightweightDeployment(this);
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
    const ontopHost = freshDns(this, 'ontop.sage.internal');
    const ontopSg = lightweight ? undefined : taskSg('OntopSecurity');
    const agentSg = lightweight ? undefined : taskSg('AgentSecurity');
    for (const sg of [ontopSg, agentSg]) sg?.addEgressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(443));
    // Simba v2 can stream result rows over 444. Validate the China endpoint and driver in the deployment smoke test.
    ontopSg?.addEgressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(444));

    const task = (name: string, dir: string, file: string, memoryLimitMiB: number, cpu: number) => {
      const definition = new ecs.FargateTaskDefinition(this, name + 'Task', { cpu, memoryLimitMiB });
      const container = definition.addContainer(name, {
        image: ecs.ContainerImage.fromAsset(fileURLToPath(new URL('../' + dir, import.meta.url)), {
          file, platform: assets.Platform.LINUX_AMD64,
          exclude: ['node_modules', '.env*', '**/.env*', '**/*.jar'],
        }),
        ...(name === 'Ontop' ? {
          entryPoint: ['/bin/sh', '-ec'],
          command: ['sed "s/replenishment_poc/$SAGE_DATABASE/g" /opt/ontop/replenishment.r2rml.ttl > /tmp/sage-mapping.ttl; '
            + 'sed "s|/opt/ontop/replenishment.r2rml.ttl|/tmp/sage-mapping.ttl|" /opt/ontop/sage-start.sh > /tmp/sage-start.sh; '
            + 'exec /bin/sh /tmp/sage-start.sh'],
        } : {}),
        logging: ecs.LogDrivers.awsLogs({ streamPrefix: name, logGroup: new logs.LogGroup(this, name + 'Logs', {
          retention: logs.RetentionDays.ONE_YEAR, removalPolicy: cdk.RemovalPolicy.RETAIN,
        }) }),
      });
      container.addPortMappings({ containerPort: 8080 });
      return { definition, container };
    };
    // The advanced topology runs the Ontop SPARQL endpoint and the agent task definition beside AgentCore.
    const ontop = lightweight ? undefined : task('Ontop', 'runtime/ontop', 'Dockerfile', 2048, 1024);
    const agent = lightweight ? undefined : task('Agent', 'runtime/agent', 'Dockerfile', 512, 256);
    if (ontop && agent) {
      data.grantQuery(ontop.definition.taskRole);
      const principal = { dataLakePrincipalIdentifier: ontop.definition.taskRole.roleArn };
      new lake.CfnPrincipalPermissions(this, 'OntopCatalogPermission', {
        principal, resource: { database: { catalogId: this.account, name: data.databaseName } },
        permissions: ['DESCRIBE'], permissionsWithGrantOption: [],
      });
      for (const [name, table] of Object.entries({
        Inventory: 'inventory_snapshot', BillOfMaterials: 'bill_of_materials',
        Qualification: 'supplier_qualification', Quote: 'supplier_quote',
      })) {
        new lake.CfnPrincipalPermissions(this, 'OntopTablePermission' + name, {
          principal, resource: { table: { catalogId: this.account, databaseName: data.databaseName, name: table } },
          permissions: ['SELECT'], permissionsWithGrantOption: [],
        });
      }
      ontop.container.addEnvironment('SAGE_AWS_REGION', this.region);
      ontop.container.addEnvironment('SAGE_WORKGROUP', data.workgroup.name);
      ontop.container.addEnvironment('SAGE_DATABASE', data.databaseName);
      ontop.container.addEnvironment('SAGE_OUTPUT', data.bucket.s3UrlForObject('results/' + data.workgroup.name + '/'));
      agent.container.addEnvironment('SAGE_SPARQL_URL', `http://${ontopHost}:8080/sparql`);
      agent.container.addEnvironment('SAGE_EXTERNAL_MODEL', 'disabled');
    }
    if (ontop && ontopSg) {
      new ecs.FargateService(this, 'OntopService', {
        cluster, taskDefinition: ontop.definition, securityGroups: [ontopSg],
        assignPublicIp: false, minHealthyPercent: 100, circuitBreaker: { rollback: true },
        vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS }, cloudMapOptions: { name: 'ontop' },
      });
    }

    const runtimeName = freshName(this, 'sage_grounding', '_');
    const endpointName = 'WEB';
    const runtimeSg = taskSg('AgentCoreSecurity');
    // The private runtime pulls from ECR and contacts CloudWatch over the existing NAT route.
    runtimeSg.addEgressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(443));
    if (this.node.tryGetContext('sageContextDeepSeek')) {
      runtimeSg.addEgressRule(ec2.Peer.ipv4(this.node.getContext('sageProductionVpcCidr')), ec2.Port.tcp(8443));
    }
    if (ontopSg) {
      ontopSg.addIngressRule(runtimeSg, ec2.Port.tcp(8080));
      runtimeSg.addEgressRule(ontopSg, ec2.Port.tcp(8080));
    }

    const root = fileURLToPath(new URL('../', import.meta.url));
    const image = new assets.DockerImageAsset(this, 'AgentCoreImage', {
      platform: assets.Platform.LINUX_ARM64,
      directory: root, file: 'runtime/agent/Dockerfile.context', ignoreMode: cdk.IgnoreMode.DOCKER,
      exclude: [
        ...readdirSync(root).filter(entry => entry !== 'runtime'),
        'runtime/*', '!runtime/agent', '!runtime/workbench',
        'runtime/agent/*', '!runtime/agent/Dockerfile.context', '!runtime/agent/package.json',
        '!runtime/agent/package-lock.json', '!runtime/agent/agent.mjs', '!runtime/agent/context-agent.mjs',
        '!runtime/agent/semantic-agent.mjs',
        '!runtime/agent/governed.mjs', '!runtime/agent/index.html', '!runtime/agent/queries',
        '!runtime/agent/expedited-replenishment-sop.txt',
        'runtime/workbench/*', '!runtime/workbench/ask', 'runtime/workbench/ask/*', '!runtime/workbench/ask/result.mjs',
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
          ...(lightweight ? {} : { SAGE_SPARQL_URL: `http://${ontopHost}:8080/sparql` }),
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
    if (agent) {
      agent.definition.taskRole.addToPrincipalPolicy(new iam.PolicyStatement({
        actions: ['bedrock-agentcore:InvokeAgentRuntime'], resources: [runtimeArn, endpoint.getAtt('AgentRuntimeEndpointArn').toString()],
      }));
      agent.container.addEnvironment('AWS_REGION', this.region);
      agent.container.addEnvironment('SAGE_AGENTCORE_ARN', runtimeArn);
      agent.container.addEnvironment('SAGE_AGENTCORE_QUALIFIER', endpointName);
    }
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
    if (ontop) new cdk.CfnOutput(this, 'OntopQueryRoleArn', { value: ontop.definition.taskRole.roleArn });
  }
}
