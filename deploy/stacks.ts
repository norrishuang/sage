import * as cdk from 'aws-cdk-lib';
import { aws_athena as athena, aws_ec2 as ec2, aws_ecs as ecs, aws_ecr_assets as assets,
  aws_elasticloadbalancingv2 as elb, aws_glue as glue, aws_iam as iam, aws_lakeformation as lake,
  aws_kms as kms, aws_logs as logs, aws_s3 as s3, aws_secretsmanager as secrets } from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { fileURLToPath } from 'node:url';
import { readdirSync } from 'node:fs';

import { defineFreshCoreFixtures } from './fresh-core.js';
import { athenaScanLimit, bucketRemoval, dataRemoval, freshDns, freshName, freshNamespace, lightweightDeployment, productionDeployment } from './fresh-config.js';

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
      ...bucketRemoval(this),
    });
    const database = new glue.CfnDatabase(this, 'CatalogDatabase', {
      catalogId: this.account, databaseInput: {
        name: this.databaseName,
        ...(freshNamespace(this) ? { locationUri: this.bucket.s3UrlForObject('data/') } : {}),
      },
    });
    database.applyRemovalPolicy(dataRemoval(this));
    if (freshNamespace(this)) {
      database.addPropertyOverride('DatabaseInput.CreateTableDefaultPermissions', []);
      defineFreshCoreFixtures(this, database, this.bucket);
    }
    const seedPrincipalArn = this.node.tryGetContext('seedPrincipalArn') as string | undefined;
    if (seedPrincipalArn && !freshNamespace(this)) {
      if (!/^arn:aws-cn:iam::[0-9]{12}:(user|role)\/.+$/.test(seedPrincipalArn)) {
        throw new Error('seedPrincipalArn must be an AWS China IAM user or role ARN.');
      }
      new lake.CfnPrincipalPermissions(this, 'SeedCatalogPermission', {
        principal: { dataLakePrincipalIdentifier: seedPrincipalArn },
        resource: { database: { catalogId: this.account, name: database.ref } },
        permissions: ['CREATE_TABLE', 'DESCRIBE'],
        permissionsWithGrantOption: [],
      });
    }
    const workgroup = (id: string, name: string, enforce: boolean) => new athena.CfnWorkGroup(this, id, {
      name, recursiveDeleteOption: true,
      workGroupConfiguration: {
        enforceWorkGroupConfiguration: enforce,
        publishCloudWatchMetricsEnabled: true,
        bytesScannedCutoffPerQuery: athenaScanLimit(this, 100_000_000),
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
  readonly workbenchSecurity?: ec2.SecurityGroup;
  readonly contextAgent?: { security: ec2.SecurityGroup; arn: string; endpoint: string };
  readonly sessionSecurity?: ec2.SecurityGroup;

  constructor(scope: Construct, id: string, props: cdk.StackProps, data: SageData) {
    super(scope, id, props);
    const production = productionDeployment(this);
    // The lightweight topology runs only the AgentCore Context agent, without the Ontop and web agent tasks.
    const lightweight = lightweightDeployment(this);
    const ingressCidr = this.node.tryGetContext('ingressCidr') as string | undefined;
    const certificateArn = this.node.tryGetContext('certificateArn') as string | undefined;
    const sessionAccess = this.node.tryGetContext('sessionAccess') === 'true';
    const ontopPortal = this.node.tryGetContext('ontopPortal') === 'true';
    if (lightweight && (!production || ontopPortal)) {
      throw new Error('The lightweight topology is a production deployment without the Ontop portal.');
    }
    if (ontopPortal && !sessionAccess) {
      throw new Error('ontopPortal requires sessionAccess.');
    }
    const agentCoreMode = this.node.tryGetContext('agentCoreMode') as string | undefined;
    if (agentCoreMode && !['preview', 'active'].includes(agentCoreMode)) {
      throw new Error('agentCoreMode must be preview or active.');
    }
    const model = production ? undefined : this.node.tryGetContext('deepSeekModel') as string | undefined;
    const modelSecretArn = production ? undefined : this.node.tryGetContext('deepSeekSecretArn') as string | undefined;
    const externalModel = this.node.tryGetContext('externalModel');
    if (externalModel !== undefined && externalModel !== 'enabled' && externalModel !== 'disabled') {
      throw new Error('externalModel must be enabled or disabled.');
    }
    const modelDisabled = externalModel === 'disabled';
    const contextMcp = this.node.tryGetContext('sageContextMcpUrl') as string | undefined;
    if (ingressCidr && (ingressCidr.split('/')[1] === '0' || !certificateArn)) {
      throw new Error('Direct ingress requires a restricted CIDR and a regional ACM certificate.');
    }
    if (Boolean(model) !== Boolean(modelSecretArn)) {
      throw new Error('Provide both deepSeekModel and deepSeekSecretArn, or leave both unset for fixed QA.');
    }

    const vpc = this.vpc = new ec2.Vpc(this, 'Network', {
      maxAzs: 2, natGateways: production ? 2 : 1,
      ...(production ? { ipAddresses: ec2.IpAddresses.cidr(this.node.getContext('sageProductionVpcCidr')) } : {}),
    });
    vpc.addGatewayEndpoint('S3Endpoint', { service: ec2.GatewayVpcEndpointAwsService.S3 });
    const cluster = this.cluster = new ecs.Cluster(this, 'Cluster', {
      vpc, defaultCloudMapNamespace: { name: freshDns(this, 'sage.internal') },
    });
    const taskSg = (id: string) => new ec2.SecurityGroup(this, id, { vpc, allowAllOutbound: false });
    if (freshNamespace(this)) this.workbenchSecurity = taskSg('WorkbenchNetworkClient');
    const ontopHost = freshDns(this, 'ontop.sage.internal');
    const ontopSg = lightweight ? undefined : taskSg('OntopSecurity');
    const agentSg = lightweight ? undefined : taskSg('AgentSecurity');
    for (const sg of [ontopSg, agentSg]) sg?.addEgressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(443));
    // Simba v2 can stream result rows over 444. Validate the China endpoint and driver in the deployment smoke test.
    ontopSg?.addEgressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(444));
    if (ontopSg && agentSg && agentCoreMode !== 'active') {
      ontopSg.addIngressRule(agentSg, ec2.Port.tcp(8080));
      agentSg.addEgressRule(ontopSg, ec2.Port.tcp(8080));
    }

    const task = (name: string, dir: string, file: string, memoryLimitMiB: number, cpu: number) => {
      const definition = new ecs.FargateTaskDefinition(this, name + 'Task', { cpu, memoryLimitMiB });
      const container = definition.addContainer(name, {
        image: ecs.ContainerImage.fromAsset(fileURLToPath(new URL('../' + dir, import.meta.url)), {
          file, platform: assets.Platform.LINUX_AMD64,
          exclude: ['node_modules', '.env*', '**/.env*', '**/*.jar'],
        }),
        ...(name === 'Ontop' && freshNamespace(this) ? {
          entryPoint: ['/bin/sh', '-ec'],
          command: ['sed "s/replenishment_poc/$SAGE_DATABASE/g" /opt/ontop/replenishment.r2rml.ttl > /tmp/sage-mapping.ttl; '
            + 'sed "s|/opt/ontop/replenishment.r2rml.ttl|/tmp/sage-mapping.ttl|" /opt/ontop/sage-start.sh > /tmp/sage-start.sh; '
            + 'exec /bin/sh /tmp/sage-start.sh'],
        } : {}),
        logging: freshNamespace(this)
          ? ecs.LogDrivers.awsLogs({ streamPrefix: name, logGroup: new logs.LogGroup(this, name + 'Logs', {
            retention: production ? logs.RetentionDays.ONE_YEAR : logs.RetentionDays.ONE_MONTH,
            removalPolicy: production ? cdk.RemovalPolicy.RETAIN : cdk.RemovalPolicy.DESTROY,
          }) })
          : ecs.LogDrivers.awsLogs({ streamPrefix: name, logRetention: logs.RetentionDays.ONE_MONTH }),
      });
      container.addPortMappings({ containerPort: 8080 });
      return { definition, container };
    };
    const ontop = lightweight ? undefined : task('Ontop', 'runtime/ontop', 'Dockerfile', 2048, 1024);
    const agent = lightweight ? undefined : task('Agent', 'runtime/agent', 'Dockerfile', 512, 256);
    if (ontop && agent) {
      data.grantQuery(ontop.definition.taskRole);
      const queryGrants = freshNamespace(this) ? 'true' : this.node.tryGetContext('lakeFormationQueryGrants');
      if (queryGrants === 'true' || queryGrants === 'database') {
        const principal = { dataLakePrincipalIdentifier: ontop.definition.taskRole.roleArn };
        new lake.CfnPrincipalPermissions(this, 'OntopCatalogPermission', {
          principal, resource: { database: { catalogId: this.account, name: data.databaseName } },
          permissions: ['DESCRIBE'], permissionsWithGrantOption: [],
        });
        const tableGrants = queryGrants === 'true' ? {
          Inventory: 'inventory_snapshot', BillOfMaterials: 'bill_of_materials',
          Qualification: 'supplier_qualification', Quote: 'supplier_quote',
        } : {};
        for (const [name, table] of Object.entries(tableGrants)) {
          new lake.CfnPrincipalPermissions(this, 'OntopTablePermission' + name, {
            principal, resource: { table: { catalogId: this.account, databaseName: data.databaseName, name: table } },
            permissions: ['SELECT'], permissionsWithGrantOption: [],
          });
        }
      }
      ontop.container.addEnvironment('SAGE_AWS_REGION', this.region);
      ontop.container.addEnvironment('SAGE_WORKGROUP', data.workgroup.name);
      ontop.container.addEnvironment('SAGE_DATABASE', data.databaseName);
      ontop.container.addEnvironment('SAGE_OUTPUT', data.bucket.s3UrlForObject('results/' + data.workgroup.name + '/'));
      if (ontopPortal) ontop.container.addEnvironment('SAGE_ONTOP_PORTAL', 'true');
      agent.container.addEnvironment('SAGE_SPARQL_URL', `http://${ontopHost}:8080/sparql`);
      if (modelDisabled) agent.container.addEnvironment('SAGE_EXTERNAL_MODEL', 'disabled');
      if (modelSecretArn && model) {
        const key = secrets.Secret.fromSecretCompleteArn(this, 'DeepSeekKey', modelSecretArn);
        agent.container.addSecret('DEEPSEEK_API_KEY', ecs.Secret.fromSecretsManager(key));
        agent.container.addEnvironment('DEEPSEEK_MODEL', model);
      }
    }
    const service = (id: string, definition: ecs.FargateTaskDefinition, sg: ec2.SecurityGroup) =>
      new ecs.FargateService(this, id, {
        cluster, taskDefinition: definition, securityGroups: [sg],
        assignPublicIp: false, minHealthyPercent: 100, circuitBreaker: { rollback: true },
        vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
        ...(id === 'OntopService' ? { cloudMapOptions: { name: 'ontop' } } :
          agentCoreMode && model ? { cloudMapOptions: { name: 'model-relay' } } : {}),
      });
    const ontopService = ontop && ontopSg && service('OntopService', ontop.definition, ontopSg);
    const agentService = production || !agent || !agentSg ? undefined : service('AgentService', agent.definition, agentSg);
    for (const [target, contextKey] of [
      [ontopService, 'ontopRolloutNonce'], [agentService, 'agentRolloutNonce'],
    ] as const) {
      const rolloutNonce = this.node.tryGetContext(contextKey) as string | undefined;
      if (target && rolloutNonce) {
        const resource = target.node.defaultChild as ecs.CfnService;
        resource.addPropertyOverride('ForceNewDeployment', {
          EnableForceNewDeployment: true, ForceNewDeploymentNonce: rolloutNonce,
        });
      }
    }
    if (agentCoreMode) {
      const runtimeName = freshName(this, 'sage_grounding', '_');
      const endpointName = 'WEB';
      const runtimeSg = taskSg('AgentCoreSecurity');
      // The private runtime pulls from ECR and contacts CloudWatch over the existing NAT route.
      runtimeSg.addEgressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(443));
      if (contextMcp && this.node.tryGetContext('sageContextDeepSeek')) {
        runtimeSg.addEgressRule(ec2.Peer.ipv4(this.node.getContext('sageProductionVpcCidr')), ec2.Port.tcp(8443));
      }
      if (ontopSg) {
        ontopSg.addIngressRule(runtimeSg, ec2.Port.tcp(8080));
        runtimeSg.addEgressRule(ontopSg, ec2.Port.tcp(8080));
      }
      if (agent && agentSg && model && !modelDisabled) {
        agentSg.addIngressRule(runtimeSg, ec2.Port.tcp(8081));
        runtimeSg.addEgressRule(agentSg, ec2.Port.tcp(8081));
        agent.container.addPortMappings({ containerPort: 8081 });
        agent.container.addEnvironment('SAGE_ENABLE_MODEL_RELAY', 'true');
      }

      const root = fileURLToPath(new URL('../', import.meta.url));
      const image = new assets.DockerImageAsset(this, 'AgentCoreImage', {
        platform: assets.Platform.LINUX_ARM64,
        ...(contextMcp ? {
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
        } : {
          directory: fileURLToPath(new URL('../runtime/agent/', import.meta.url)),
          target: 'runtime', exclude: ['node_modules', '.env*', '**/.env*'],
        }),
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

      const runtime = new cdk.CfnResource(this, 'GroundingRuntime', {
        type: 'AWS::BedrockAgentCore::Runtime',
        properties: {
          AgentRuntimeName: runtimeName, RoleArn: role.roleArn, ProtocolConfiguration: 'HTTP',
          AgentRuntimeArtifact: { ContainerConfiguration: { ContainerUri: image.imageUri } },
          NetworkConfiguration: { NetworkMode: 'VPC', NetworkModeConfig: {
            Subnets: vpc.selectSubnets({ subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS }).subnetIds,
            SecurityGroups: [runtimeSg.securityGroupId],
          } },
          ...(contextMcp ? { RequestHeaderConfiguration: {
            RequestHeaderAllowlist: ['X-Amzn-Bedrock-AgentCore-Runtime-Custom-SageAuthorization'],
          } } : {}),
          EnvironmentVariables: {
            SAGE_HOST_MODE: 'agentcore',
            ...(contextMcp ? { SAGE_CONTEXT_MCP_URL: contextMcp } : {}),
            ...(contextMcp && this.node.tryGetContext('sageContextMcpCaBase64')
              ? { SAGE_CONTEXT_MCP_CA_BASE64: this.node.getContext('sageContextMcpCaBase64') } : {}),
            ...(this.node.tryGetContext('contextWorkbench') === 'true' ? { SAGE_CONTEXT_URL: 'http://workbench.context.sage.internal:8083' } : {}),
            ...(lightweight ? {} : { SAGE_SPARQL_URL: `http://${ontopHost}:8080/sparql` }),
            ...(modelDisabled ? { SAGE_EXTERNAL_MODEL: 'disabled' } : {}),
            ...(model && !modelDisabled ? { SAGE_MODEL_RELAY_URL: `http://${freshDns(this, 'model-relay.sage.internal')}:8081/intent` } : {}),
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
      const logsKey = new kms.Key(this, 'AgentCoreLogsKey', {
        enableKeyRotation: true, removalPolicy: production ? cdk.RemovalPolicy.RETAIN : cdk.RemovalPolicy.DESTROY,
      });
      logsKey.addToResourcePolicy(new iam.PolicyStatement({
        principals: [new iam.ServicePrincipal('logs.' + this.region + '.amazonaws.com')],
        actions: ['kms:Encrypt', 'kms:Decrypt', 'kms:ReEncrypt*', 'kms:GenerateDataKey*', 'kms:DescribeKey'],
        resources: ['*'],
        conditions: { ArnLike: { 'kms:EncryptionContext:aws:logs:arn': logResource } },
      }));
      const runtimeLogs = new logs.LogGroup(this, 'AgentCoreWebLogs', {
        logGroupName: cdk.Fn.join('', ['/aws/bedrock-agentcore/runtimes/', runtime.getAtt('AgentRuntimeId').toString(), '-', endpointName]),
        encryptionKey: logsKey, retention: production ? logs.RetentionDays.ONE_YEAR : logs.RetentionDays.ONE_MONTH,
        removalPolicy: production ? cdk.RemovalPolicy.RETAIN : cdk.RemovalPolicy.DESTROY,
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
        if (agentCoreMode === 'preview') agent.container.addEnvironment('SAGE_AGENTCORE_PREVIEW', 'true');
      }
      new cdk.CfnOutput(this, 'AgentCoreRuntimeId', { value: runtime.getAtt('AgentRuntimeId').toString() });
      new cdk.CfnOutput(this, 'AgentCoreQualifier', { value: endpointName });
    }
    if (sessionAccess) {
      const connectorSg = this.sessionSecurity = taskSg('SessionSecurity');
      connectorSg.addEgressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(443));
      if (ontopPortal && ontopSg) {
        connectorSg.addEgressRule(ontopSg, ec2.Port.tcp(8080));
        ontopSg.addIngressRule(connectorSg, ec2.Port.tcp(8080));
        new cdk.CfnOutput(this, 'OntopPortalHost', { value: ontopHost });
      }
      const connector = new ec2.Instance(this, 'SessionConnector', {
        vpc, securityGroup: connectorSg, vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
        instanceType: new ec2.InstanceType('t3.micro'),
        machineImage: ec2.MachineImage.latestAmazonLinux2023(),
        requireImdsv2: true, ssmSessionPermissions: true,
        blockDevices: [{ deviceName: '/dev/xvda', volume: ec2.BlockDeviceVolume.ebs(8, { encrypted: true }) }],
      });
      if (freshNamespace(this)) {
        cdk.Aspects.of(connector).add({
          visit: node => {
            if (node instanceof ec2.CfnLaunchTemplate) node.launchTemplateName = freshName(this, 'session-connector');
          },
        });
      }
      cdk.Tags.of(connector).add('SageSessionConnector', 'true');
      new cdk.CfnOutput(this, 'SessionInstanceId', { value: connector.instanceId });
    }
    if (agentService && agentSg) {
      const lbSg = taskSg('LoadBalancerSecurity');
      lbSg.addEgressRule(agentSg, ec2.Port.tcp(8080));
      agentSg.addIngressRule(lbSg, ec2.Port.tcp(8080));
      const lb = new elb.ApplicationLoadBalancer(this, 'Web', {
        vpc, internetFacing: false, securityGroup: lbSg, idleTimeout: cdk.Duration.seconds(150),
      });
      const port = certificateArn ? 443 : 80;
      const listener = lb.addListener('WebListener', {
        port, open: false,
        ...(certificateArn ? { certificates: [elb.ListenerCertificate.fromArn(certificateArn)] } : {}),
      });
      if (ingressCidr) lbSg.addIngressRule(ec2.Peer.ipv4(ingressCidr), ec2.Port.tcp(port));
      listener.addTargets('AgentTarget', {
        port: 8080, targets: [agentService], healthCheck: { path: '/health' },
      });
      if (this.sessionSecurity) {
        this.sessionSecurity.addEgressRule(lbSg, ec2.Port.tcp(port));
        lbSg.addIngressRule(this.sessionSecurity, ec2.Port.tcp(port));
      }
      new cdk.CfnOutput(this, 'WebHost', { value: lb.loadBalancerDnsName });
      new cdk.CfnOutput(this, 'WebPort', { value: String(port) });
    }
    if (production) {
      new cdk.CfnOutput(this, 'VpcId', { value: vpc.vpcId });
      new cdk.CfnOutput(this, 'PrivateSubnets', {
        value: cdk.Fn.join(',', vpc.privateSubnets.map(subnet => subnet.subnetId)),
      });
    }
    if (ontop) new cdk.CfnOutput(this, 'OntopQueryRoleArn', { value: ontop.definition.taskRole.roleArn });
  }
}
