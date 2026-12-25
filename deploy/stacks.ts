import * as cdk from 'aws-cdk-lib';
import { aws_athena as athena, aws_ec2 as ec2, aws_ecs as ecs, aws_ecr_assets as assets,
  aws_elasticloadbalancingv2 as elb, aws_glue as glue, aws_iam as iam, aws_lakeformation as lake,
  aws_logs as logs, aws_s3 as s3, aws_secretsmanager as secrets } from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { fileURLToPath } from 'node:url';

const db = 'replenishment_poc';

export class SageData extends cdk.Stack {
  readonly bucket: s3.Bucket;
  readonly workgroup: athena.CfnWorkGroup;

  constructor(scope: Construct, id: string, props: cdk.StackProps) {
    super(scope, id, props);
    this.bucket = new s3.Bucket(this, 'Data', {
      bucketName: `sage-data-${this.account}-${this.region}`,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      versioned: true,
      lifecycleRules: [{ prefix: 'results/', expiration: cdk.Duration.days(14),
        noncurrentVersionExpiration: cdk.Duration.days(7) }],
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });
    const database = new glue.CfnDatabase(this, 'CatalogDatabase', {
      catalogId: this.account, databaseInput: { name: db },
    });
    database.applyRemovalPolicy(cdk.RemovalPolicy.RETAIN);
    const seedPrincipalArn = this.node.tryGetContext('seedPrincipalArn') as string | undefined;
    if (seedPrincipalArn) {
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
        bytesScannedCutoffPerQuery: 100_000_000,
        engineVersion: { selectedEngineVersion: 'Athena engine version 3' },
        resultConfiguration: {
          outputLocation: this.bucket.s3UrlForObject('results/' + name + '/'),
          encryptionConfiguration: { encryptionOption: 'SSE_S3' },
        },
      },
    });
    const seed = workgroup('SeedWorkgroup', 'sage-seed', false);
    this.workgroup = workgroup('QueryWorkgroup', 'sage-query', true);
    for (const [key, value] of Object.entries({
      DataBucket: this.bucket.bucketName, DatabaseName: database.ref,
      SeedWorkgroupName: seed.name, QueryWorkgroupName: this.workgroup.name,
    })) new cdk.CfnOutput(this, key, { value });
  }

  grantQuery(role: iam.IRole) {
    const resource = (service: string, type: string, name: string) =>
      this.formatArn({ service, resource: type, resourceName: name,
        arnFormat: cdk.ArnFormat.SLASH_RESOURCE_NAME });
    role.addToPrincipalPolicy(new iam.PolicyStatement({
      actions: ['lakeformation:GetDataAccess'], resources: ['*'],
      conditions: { StringEquals: { 'aws:RequestedRegion': this.region } },
    }));
    role.addToPrincipalPolicy(new iam.PolicyStatement({
      actions: ['athena:StartQueryExecution', 'athena:StopQueryExecution', 'athena:GetQueryExecution',
        'athena:GetQueryResults', 'athena:GetQueryResultsStream', 'athena:GetWorkGroup'],
      resources: [resource('athena', 'workgroup', this.workgroup.name)],
    }));
    role.addToPrincipalPolicy(new iam.PolicyStatement({
      actions: ['athena:GetDataCatalog', 'athena:GetDatabase', 'athena:GetTableMetadata', 'athena:ListTableMetadata'],
      resources: [resource('athena', 'datacatalog', 'AwsDataCatalog')],
    }));
    role.addToPrincipalPolicy(new iam.PolicyStatement({
      actions: ['glue:GetDatabase', 'glue:GetTable', 'glue:GetTables', 'glue:GetPartitions',
        'glue:GetPartition', 'glue:BatchGetPartition'],
      resources: [this.formatArn({ service: 'glue', resource: 'catalog' }),
        resource('glue', 'database', db), resource('glue', 'table', db + '/*')],
    }));
    role.addToPrincipalPolicy(new iam.PolicyStatement({
      actions: ['s3:GetBucketLocation', 's3:ListBucketMultipartUploads'],
      resources: [this.bucket.bucketArn],
    }));
    role.addToPrincipalPolicy(new iam.PolicyStatement({
      actions: ['s3:ListBucket'], resources: [this.bucket.bucketArn],
      conditions: { StringLike: { 's3:prefix': ['data/*', 'results/sage-query/*'] } },
    }));
    role.addToPrincipalPolicy(new iam.PolicyStatement({
      actions: ['s3:GetObject'], resources: [this.bucket.arnForObjects('data/*')],
    }));
    role.addToPrincipalPolicy(new iam.PolicyStatement({
      actions: ['s3:GetObject', 's3:PutObject', 's3:AbortMultipartUpload', 's3:ListMultipartUploadParts'],
      resources: [this.bucket.arnForObjects('results/sage-query/*')],
    }));
  }
}

export class SageRuntime extends cdk.Stack {
  constructor(scope: Construct, id: string, props: cdk.StackProps, data: SageData) {
    super(scope, id, props);
    const ingressCidr = this.node.tryGetContext('ingressCidr') as string | undefined;
    const certificateArn = this.node.tryGetContext('certificateArn') as string | undefined;
    const sessionAccess = this.node.tryGetContext('sessionAccess') === 'true';
    const model = this.node.tryGetContext('deepSeekModel') as string | undefined;
    const modelSecretArn = this.node.tryGetContext('deepSeekSecretArn') as string | undefined;
    if (ingressCidr && (ingressCidr.split('/')[1] === '0' || !certificateArn)) {
      throw new Error('Direct ingress requires a restricted CIDR and a regional ACM certificate.');
    }
    if (Boolean(model) !== Boolean(modelSecretArn)) {
      throw new Error('Provide both deepSeekModel and deepSeekSecretArn, or leave both unset for fixed QA.');
    }

    const vpc = new ec2.Vpc(this, 'Network', { maxAzs: 2, natGateways: 1 });
    vpc.addGatewayEndpoint('S3Endpoint', { service: ec2.GatewayVpcEndpointAwsService.S3 });
    const cluster = new ecs.Cluster(this, 'Cluster', {
      vpc, defaultCloudMapNamespace: { name: 'sage.internal' },
    });
    const taskSg = (id: string) => new ec2.SecurityGroup(this, id, { vpc, allowAllOutbound: false });
    const ontopSg = taskSg('OntopSecurity');
    const agentSg = taskSg('AgentSecurity');
    for (const sg of [ontopSg, agentSg]) sg.addEgressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(443));
    // Simba v2 can stream result rows over 444. Validate the China endpoint and driver in the deployment smoke test.
    ontopSg.addEgressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(444));
    ontopSg.addIngressRule(agentSg, ec2.Port.tcp(8080));
    agentSg.addEgressRule(ontopSg, ec2.Port.tcp(8080));

    const task = (name: string, dir: string, file: string, memoryLimitMiB: number, cpu: number) => {
      const definition = new ecs.FargateTaskDefinition(this, name + 'Task', { cpu, memoryLimitMiB });
      const container = definition.addContainer(name, {
        image: ecs.ContainerImage.fromAsset(fileURLToPath(new URL('../' + dir, import.meta.url)), {
          file, platform: assets.Platform.LINUX_AMD64,
          exclude: ['.env*', '**/.env*', '**/*.jar'],
        }),
        logging: ecs.LogDrivers.awsLogs({ streamPrefix: name, logRetention: logs.RetentionDays.ONE_MONTH }),
      });
      container.addPortMappings({ containerPort: 8080 });
      return { definition, container };
    };
    const ontop = task('Ontop', 'runtime/ontop', 'Dockerfile', 2048, 1024);
    data.grantQuery(ontop.definition.taskRole);
    const queryGrants = this.node.tryGetContext('lakeFormationQueryGrants');
    if (queryGrants === 'true' || queryGrants === 'database') {
      const principal = { dataLakePrincipalIdentifier: ontop.definition.taskRole.roleArn };
      new lake.CfnPrincipalPermissions(this, 'OntopCatalogPermission', {
        principal, resource: { database: { catalogId: this.account, name: db } },
        permissions: ['DESCRIBE'], permissionsWithGrantOption: [],
      });
      const tableGrants = queryGrants === 'true' ? {
        Inventory: 'inventory_snapshot', BillOfMaterials: 'bill_of_materials',
        Qualification: 'supplier_qualification', Quote: 'supplier_quote',
      } : {};
      for (const [name, table] of Object.entries(tableGrants)) {
        new lake.CfnPrincipalPermissions(this, 'OntopTablePermission' + name, {
          principal, resource: { table: { catalogId: this.account, databaseName: db, name: table } },
          permissions: ['SELECT'], permissionsWithGrantOption: [],
        });
      }
    }
    ontop.container.addEnvironment('SAGE_AWS_REGION', this.region);
    ontop.container.addEnvironment('SAGE_WORKGROUP', data.workgroup.name);
    ontop.container.addEnvironment('SAGE_DATABASE', db);
    ontop.container.addEnvironment('SAGE_OUTPUT', data.bucket.s3UrlForObject('results/sage-query/'));
    const agent = task('Agent', 'runtime/agent', 'Dockerfile', 512, 256);
    agent.container.addEnvironment('SAGE_SPARQL_URL', 'http://ontop.sage.internal:8080/sparql');
    if (modelSecretArn && model) {
      const key = secrets.Secret.fromSecretCompleteArn(this, 'DeepSeekKey', modelSecretArn);
      agent.container.addSecret('DEEPSEEK_API_KEY', ecs.Secret.fromSecretsManager(key));
      agent.container.addEnvironment('DEEPSEEK_MODEL', model);
    }
    const service = (id: string, definition: ecs.FargateTaskDefinition, sg: ec2.SecurityGroup) =>
      new ecs.FargateService(this, id, {
        cluster, taskDefinition: definition, securityGroups: [sg],
        assignPublicIp: false, minHealthyPercent: 100, circuitBreaker: { rollback: true },
        vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
        ...(id === 'OntopService' ? { cloudMapOptions: { name: 'ontop' } } : {}),
      });
    const ontopService = service('OntopService', ontop.definition, ontopSg);
    const agentService = service('AgentService', agent.definition, agentSg);
    for (const [target, contextKey] of [
      [ontopService, 'ontopRolloutNonce'], [agentService, 'agentRolloutNonce'],
    ] as const) {
      const rolloutNonce = this.node.tryGetContext(contextKey) as string | undefined;
      if (rolloutNonce) {
        const resource = target.node.defaultChild as ecs.CfnService;
        resource.addPropertyOverride('ForceNewDeployment', {
          EnableForceNewDeployment: true, ForceNewDeploymentNonce: rolloutNonce,
        });
      }
    }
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
    if (sessionAccess) {
      const connectorSg = taskSg('SessionSecurity');
      connectorSg.addEgressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(443));
      connectorSg.addEgressRule(lbSg, ec2.Port.tcp(port));
      lbSg.addIngressRule(connectorSg, ec2.Port.tcp(port));
      const connector = new ec2.Instance(this, 'SessionConnector', {
        vpc, securityGroup: connectorSg, vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
        instanceType: new ec2.InstanceType('t3.micro'),
        machineImage: ec2.MachineImage.latestAmazonLinux2023(),
        requireImdsv2: true, ssmSessionPermissions: true,
        blockDevices: [{ deviceName: '/dev/xvda', volume: ec2.BlockDeviceVolume.ebs(8, { encrypted: true }) }],
      });
      cdk.Tags.of(connector).add('SageSessionConnector', 'true');
      new cdk.CfnOutput(this, 'SessionInstanceId', { value: connector.instanceId });
    }
    new cdk.CfnOutput(this, 'OntopQueryRoleArn', { value: ontop.definition.taskRole.roleArn });
    new cdk.CfnOutput(this, 'WebHost', { value: lb.loadBalancerDnsName });
    new cdk.CfnOutput(this, 'WebPort', { value: String(port) });
  }
}
