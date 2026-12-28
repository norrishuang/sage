import * as cdk from 'aws-cdk-lib';
import {
  aws_athena as athena, aws_ec2 as ec2, aws_ecr_assets as assets, aws_ecr as ecr, aws_ecs as ecs, aws_glue as glue,
  aws_iam as iam, aws_lakeformation as lake, aws_logs as logs, aws_s3 as s3,
  aws_servicediscovery as discovery, custom_resources as cr,
} from 'aws-cdk-lib';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { Construct } from 'constructs';
import { athenaScanLimit, bucketRemoval, dataRemoval, freshDns, freshName, freshNamespace, freshTable, productionDeployment } from './fresh-config.js';

type Model = { revision: string; modelDigest: string; definitionDigest: string; content: string; port: number };
const require = createRequire(import.meta.url);
const models = require('../extensions/cube/t7-models.cjs') as {
  source: { database: string; table: string };
  snapshots: { id: string; dataAsOf: string }[];
  loadModels: () => Model[];
  serviceEnvironment: () => Record<string, string>;
};
export const metricsTable = models.source;
function modelsFor(scope: Construct): Model[] {
  const pinned = models.loadModels();
  if (!freshNamespace(scope)) return pinned;
  const { database } = freshTable(scope, metricsTable);
  return pinned.map(model => {
    const content = model.content.replace(metricsTable.database + '.', database + '.');
    const revision = createHash('sha256').update(content).digest('hex');
    return { ...model, content, revision, modelDigest: revision };
  });
}

export function metricsServiceEnvironment(scope?: Construct, snapshots?: { id: string; dataAsOf: string }[]): Record<string, string> {
  const environment = models.serviceEnvironment();
  if (!scope || !freshNamespace(scope)) return environment;
  const [binding] = JSON.parse(environment.SAGE_T7_BINDINGS_JSON);
  const [effective, draft] = modelsFor(scope);
  return {
    ...environment,
    SAGE_T7_CUBE_URL: `http://${freshDns(scope, 'cube.metrics.sage.internal')}:14000`,
    SAGE_T7_BINDINGS_JSON: JSON.stringify([{
      ...binding, ...freshTable(scope, metricsTable),
      ...(productionDeployment(scope) ? { sourceId: 'inventory-east' } : {}),
      ...(snapshots ? { snapshots, defaultSnapshotId: snapshots[0].id } : {}),
      modelRevision: effective.revision, draftModelRevision: draft.revision,
    }]),
  };
}
export const cubePort = 14000;
export const metricsSecurityExport = 'SageT7Metrics:SecurityGroup';

const workgroupName = 'sage-t7-metrics';
const prefix = 'fixture/replenishment/inventory/t7-v1';

interface T7Props extends cdk.StackProps {
  vpcId: string;
  availabilityZones: string[];
  privateSubnetIds: string[];
  clusterName: string;
  domainsSecurityGroupId: string;
  imageRepository?: string;
  imageDigest?: string;
  connectorSecurityGroupId?: string;
}

export class MetricsStack extends cdk.Stack {
  readonly taskDefinitionArn: string;
  readonly namespaceId: string;
  constructor(scope: Construct, id: string, props: T7Props) {
    super(scope, id, props);
    const production = productionDeployment(this);
    const inputPrefix = production ? 'inputs/metrics-inventory' : prefix;
    const fixtureKey = prefix + '/snapshots.csv';
    const catalogSource = freshTable(this, metricsTable);
    const { database: databaseName, table: tableName } = catalogSource;
    const [latest, older] = models.snapshots;
    const fixtureRows = [
      ['t7-001', latest.id, 'EAST', 'A', '2026-06-15 01:00:00', 80, 40, 120],
      ['t7-002', latest.id, 'EAST', 'B', '2026-06-15 01:00:00', 35, 0, 35],
      ['t7-003', older.id, 'EAST', 'A', '2026-06-14 01:00:00', 0, 0, 500],
      ['t7-004', older.id, 'EAST', 'B', '2026-06-14 01:00:00', 35, 0, 35],
      ['t7-005', 'replenishment-south-2026-06-15t0100z', 'SOUTH', 'A', '2026-06-15 01:00:00', 100, 0, 210],
    ].map(row => row.join(',')).join('\n') + '\n';
    const bucket = new s3.Bucket(this, 'Data', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL, encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true, versioned: true, ...bucketRemoval(this),
    });
    const seed = production ? undefined : new cr.AwsCustomResource(this, 'Seed', {
      onCreate: {
        service: 'S3', action: 'putObject',
        parameters: { Bucket: bucket.bucketName, Key: fixtureKey, Body: fixtureRows,
          IfNoneMatch: '*', ContentType: 'text/csv' },
        physicalResourceId: cr.PhysicalResourceId.of('sage-t7-inventory-v1'),
        outputPaths: ['VersionId'], logging: cr.Logging.withDataHidden(),
      },
      policy: cr.AwsCustomResourcePolicy.fromStatements([
        new iam.PolicyStatement({ actions: ['s3:PutObject'], resources: [bucket.arnForObjects(fixtureKey)] }),
      ]),
      installLatestAwsSdk: false,
    });
    const locationRole = new iam.Role(this, 'LocationRole', {
      assumedBy: new iam.ServicePrincipal('lakeformation.amazonaws.com'),
    });
    locationRole.addToPolicy(new iam.PolicyStatement({
      actions: ['s3:ListBucket'], resources: [bucket.bucketArn],
      conditions: { StringLike: { 's3:prefix': [inputPrefix, inputPrefix + '/*'] } },
    }));
    locationRole.addToPolicy(new iam.PolicyStatement({
      actions: ['s3:GetObject'], resources: [bucket.arnForObjects(production ? inputPrefix + '/*' : fixtureKey)],
    }));
    const location = new lake.CfnResource(this, 'Location', {
      resourceArn: bucket.arnForObjects(inputPrefix), roleArn: locationRole.roleArn,
      useServiceLinkedRole: false, hybridAccessEnabled: false,
    });
    location.node.addDependency(locationRole);
    if (seed) location.node.addDependency(seed);
    const database = new glue.CfnDatabase(this, 'Catalog', {
      catalogId: this.account,
      databaseInput: { name: databaseName, description: production ? 'SAGE inventory metrics catalog' : 'SAGE T7 synthetic inventory snapshots',
        locationUri: bucket.s3UrlForObject(inputPrefix + '/') },
    });
    database.addPropertyOverride('DatabaseInput.CreateTableDefaultPermissions', []);
    location.addDependency(database);
    const table = new glue.CfnTable(this, 'Inventory', {
      catalogId: this.account, databaseName: database.ref,
      tableInput: {
        name: tableName, description: production ? 'SAGE inventory metrics snapshots' : 'SAGE T7 synthetic inventory in two business snapshots',
        tableType: 'EXTERNAL_TABLE', parameters: { classification: 'csv', EXTERNAL: 'TRUE' },
        storageDescriptor: {
          columns: [
            { name: 'inventory_snapshot_id', type: 'string' },
            { name: 'snapshot_id', type: 'string' },
            { name: 'plant_id', type: 'string' },
            { name: 'component_id', type: 'string' },
            { name: 'snapshot_at_utc', type: 'timestamp' },
            { name: 'stock_units', type: 'int' },
            { name: 'scheduled_receipt_units', type: 'int' },
            { name: 'demand_units', type: 'int' },
          ],
          location: bucket.s3UrlForObject(inputPrefix + '/'),
          inputFormat: 'org.apache.hadoop.mapred.TextInputFormat',
          outputFormat: 'org.apache.hadoop.hive.ql.io.HiveIgnoreKeyTextOutputFormat',
          serdeInfo: {
            serializationLibrary: 'org.apache.hadoop.hive.serde2.lazy.LazySimpleSerDe',
            parameters: { 'field.delim': ',' },
          },
        },
      },
    });
    table.addDependency(location);
    if (production) {
      database.applyRemovalPolicy(dataRemoval(this));
      table.applyRemovalPolicy(dataRemoval(this));
      new cdk.CfnOutput(this, 'Database', { value: database.ref });
      new cdk.CfnOutput(this, 'Table', { value: table.ref });
      new cdk.CfnOutput(this, 'InputLocation', { value: bucket.s3UrlForObject(inputPrefix + '/') });
    }
    const workgroup = new athena.CfnWorkGroup(this, 'Workgroup', {
      name: freshName(this, workgroupName), description: 'SAGE T7 revision-bound metrics',
      ...(freshNamespace(this) ? { recursiveDeleteOption: true } : {}),
      workGroupConfiguration: {
        enforceWorkGroupConfiguration: true, publishCloudWatchMetricsEnabled: true,
        bytesScannedCutoffPerQuery: athenaScanLimit(this, 10_000_000),
        engineVersion: { selectedEngineVersion: 'Athena engine version 3' },
      },
    });
    workgroup.addPropertyOverride('WorkGroupConfiguration.ManagedQueryResultsConfiguration', { Enabled: true });

    const vpc = ec2.Vpc.fromVpcAttributes(this, 'Vpc', {
      vpcId: props.vpcId, availabilityZones: props.availabilityZones,
    });
    const subnets = props.privateSubnetIds.map((subnetId, index) => {
      const subnet = ec2.Subnet.fromSubnetId(this, 'PrivateSubnet' + index, subnetId);
      cdk.Annotations.of(subnet).acknowledgeWarning('@aws-cdk/aws-ec2:noSubnetRouteTableId',
        'ECS uses only the private subnet IDs.');
      return subnet;
    });
    const cluster = ecs.Cluster.fromClusterAttributes(this, 'Cluster', { clusterName: props.clusterName,
      vpc, securityGroups: [] });
    const namespace = new discovery.PrivateDnsNamespace(this, 'Namespace', { name: freshDns(this, 'metrics.sage.internal'), vpc });
    const sg = new ec2.SecurityGroup(this, 'Security', { vpc, allowAllOutbound: false });
    sg.addIngressRule(ec2.Peer.securityGroupId(props.domainsSecurityGroupId), ec2.Port.tcp(cubePort));
    if (props.connectorSecurityGroupId) {
      const connector = ec2.SecurityGroup.fromSecurityGroupId(this, 'Connector', props.connectorSecurityGroupId, {
        allowAllOutbound: false,
      });
      sg.connections.allowFrom(connector, ec2.Port.tcp(cubePort));
    }
    sg.addEgressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(443));
    const taskRole = new iam.Role(this, 'CubeRole', {
      assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com', {
        conditions: {
          StringEquals: { 'aws:SourceAccount': this.account },
          ArnLike: { 'aws:SourceArn': this.formatArn({ service: 'ecs', resource: '*' }) },
        },
      }),
    });
    const task = new ecs.FargateTaskDefinition(this, 'Task', { cpu: 1024, memoryLimitMiB: 4096, taskRole });
    const arn = (service: string, resource: string, resourceName: string) => this.formatArn({
      service, resource, resourceName, arnFormat: cdk.ArnFormat.SLASH_RESOURCE_NAME,
    });
    const metadata = new iam.PolicyStatement({
      actions: ['glue:GetDatabase', 'glue:GetTable', 'glue:GetPartitions'],
      resources: [this.formatArn({ service: 'glue', resource: 'catalog' }), arn('glue', 'database', databaseName),
        arn('glue', 'table', databaseName + '/' + tableName)],
    });
    const grants = new iam.CfnPolicy(this, 'CubePermissions', {
      policyName: 'sage-t7-cube-read', roles: [taskRole.roleName],
      policyDocument: new iam.PolicyDocument({ statements: [
        metadata,
        new iam.PolicyStatement({ actions: ['lakeformation:GetDataAccess'], resources: ['*'] }),
        new iam.PolicyStatement({
          actions: ['athena:GetWorkGroup', 'athena:StartQueryExecution', 'athena:StopQueryExecution',
            'athena:GetQueryExecution', 'athena:GetQueryResults'],
          resources: [arn('athena', 'workgroup', workgroup.ref)],
        }),
      ] }),
    });
    const probeRoleArn = cdk.Fn.importValue(freshName(this, 'SageT4Data:ProbeRoleArn'));
    new iam.CfnPolicy(this, 'T4Metadata', {
      policyName: 'sage-t7-t4-catalog', roles: [cdk.Fn.select(1, cdk.Fn.split('role/', probeRoleArn))],
      policyDocument: new iam.PolicyDocument({ statements: [metadata] }),
    });
    const lfTableGrants = [taskRole.roleArn, probeRoleArn].map((roleArn, index) => {
      const principal = { dataLakePrincipalIdentifier: roleArn };
      new lake.CfnPrincipalPermissions(this, 'DatabaseDescribe' + index, {
        principal, resource: { database: { catalogId: this.account, name: database.ref } },
        permissions: ['DESCRIBE'], permissionsWithGrantOption: [],
      });
      return new lake.CfnPrincipalPermissions(this, 'InventoryRead' + index, {
        principal, resource: { table: { catalogId: this.account, databaseName: database.ref, name: table.ref } },
        permissions: ['DESCRIBE', 'SELECT'], permissionsWithGrantOption: [],
      });
    });

    const logGroup = new logs.LogGroup(this, 'Logs', {
      retention: logs.RetentionDays.ONE_MONTH, removalPolicy: dataRemoval(this),
    });
    const image = (() => {
      if (props.imageRepository && props.imageDigest) {
        const repository = ecr.Repository.fromRepositoryName(this, 'CubeRepository', props.imageRepository);
        return ecs.ContainerImage.fromEcrRepository(repository, props.imageDigest);
      }
      if (!freshNamespace(this)) throw new Error('Pin the Cube image by ECR digest.');
      return ecs.ContainerImage.fromAsset(fileURLToPath(new URL('../extensions/cube/', import.meta.url)), {
        platform: assets.Platform.LINUX_AMD64, exclude: ['node_modules', '.cubestore', '.env*'],
      });
    })();
    const addContainer = (name: string, script: string, environment: Record<string, string>, memoryLimitMiB: number) =>
      task.addContainer(name, {
        image, entryPoint: ['node'],
        command: ['-e', readFileSync(new URL('../extensions/cube/' + script, import.meta.url), 'utf8')],
        environment, memoryLimitMiB,
        logging: ecs.LogDrivers.awsLogs({ logGroup, streamPrefix: 'cube-t7' }),
        ...(name === 'Gateway' ? { healthCheck: {
          command: ['CMD', 'node', '-e',
            "fetch('http://127.0.0.1:14000/ready').then(r=>process.exit(r.status===204?0:1)).catch(()=>process.exit(1))"],
          interval: cdk.Duration.seconds(10), timeout: cdk.Duration.seconds(5),
          retries: 3, startPeriod: cdk.Duration.seconds(30),
        } } : {}),
      });
    const pinned = modelsFor(this);
    for (const [index, model] of pinned.entries()) {
      addContainer('Model' + index, 't7-engine.cjs', {
        MODEL_CONTENT: model.content, MODEL_REVISION: model.revision, MODEL_DIGEST: model.modelDigest,
        MODEL_PORT: String(model.port), AWS_REGION: this.region, T7_WORKGROUP: workgroup.ref,
      }, 1600);
    }
    const gateway = addContainer('Gateway', 't7-gateway.cjs', {
      T7_ROUTES: JSON.stringify(pinned.map(({ revision, modelDigest, port }) => ({ revision, modelDigest, port }))),
      T7_SNAPSHOTS: JSON.stringify(models.snapshots), T7_SOURCE: JSON.stringify(catalogSource),
    }, 256);
    gateway.addPortMappings({ containerPort: cubePort });
    const service = new ecs.FargateService(this, 'Service', {
      cluster, taskDefinition: task, securityGroups: [sg],
      vpcSubnets: { subnets },
      desiredCount: 1, minHealthyPercent: 100, assignPublicIp: false, circuitBreaker: { rollback: true },
      cloudMapOptions: { name: 'cube', cloudMapNamespace: namespace, dnsTtl: cdk.Duration.seconds(10),
        container: gateway, containerPort: cubePort },
    });
    service.node.addDependency(grants, ...lfTableGrants);
    new cdk.CfnOutput(this, 'SecurityGroup', { value: sg.securityGroupId, exportName: freshName(this, metricsSecurityExport) });
    new cdk.CfnOutput(this, 'LogGroup', { value: logGroup.logGroupName });
    new cdk.CfnOutput(this, 'ClusterName', { value: cluster.clusterName });
    new cdk.CfnOutput(this, 'ServiceName', { value: service.serviceName });
    if (seed) new cdk.CfnOutput(this, 'FixtureVersion', { value: seed.getResponseField('VersionId') });
    new cdk.CfnOutput(this, 'WorkgroupName', { value: workgroup.ref });
    if (freshNamespace(this)) new cdk.CfnOutput(this, 'ServiceHost', { value: 'cube.' + namespace.namespaceName });
    this.taskDefinitionArn = task.taskDefinitionArn;
    this.namespaceId = namespace.namespaceId;
    new cdk.CfnOutput(this, 'ModelBindings', { value: JSON.stringify(pinned.map(({ revision, definitionDigest }) =>
      ({ revision, definitionDigest }))) });
  }
}
