import * as cdk from 'aws-cdk-lib';
import {
  aws_athena as athena, aws_glue as glue, aws_iam as iam, aws_lakeformation as lake, aws_s3 as s3,
} from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { athenaScanLimit, freshName, freshTable } from './fresh-config.js';
import { qualityTable } from './quality.js';
import { metricsTable } from './metrics.js';
import { supplyColumns, supplyTable } from './supply.js';

const databaseName = 'sage_t4_replenishment';
const tableName = 'inventory';
const workgroupName = 'sage-t4-probe';
const inputPrefix = 'inputs/source-inventory';
const resultPrefix = 'results/sage-t4-probe/';
const demandColumn = 'net_demand_7d_units';

const exportName = (scope: Construct, name: string) => freshName(scope, 'SageT4Data:' + name);

export function sourcesServiceConfig(scope: Construct) {
  const taskRole = iam.Role.fromRoleArn(scope, 'T4TaskRole', cdk.Fn.importValue(exportName(scope, 'ProbeRoleArn')), {
    mutable: false,
  });
  return {
    taskRole,
    taskEnvironment: {
      SAGE_T4_BUCKET: cdk.Fn.importValue(exportName(scope, 'Bucket')),
      SAGE_T4_WORKGROUP: freshName(scope, workgroupName),
      SAGE_T4_BINDINGS_JSON: JSON.stringify([{
        domainId: 'replenishment', plant: 'EAST',
        tables: [{
          database: freshName(scope, databaseName, '_'), table: tableName,
          dependencies: [
            { kind: 'mapping', id: 'inventory-inventory_snapshot', columns: [
              demandColumn, 'available_units', 'inventory_snapshot_id', 'plant_id', 'component_id', 'snapshot_at_utc',
            ] },
            { kind: 'metric', id: 'inventory.shortage_units', columns: [demandColumn, 'available_units'] },
            { kind: 'metric', id: 'inventory.shortage_components', columns: [demandColumn, 'available_units', 'component_id'] },
          ],
        }, {
          ...freshTable(scope, qualityTable), dependencies: [{ kind: 'mapping', id: 'ontology', columns: [
            'qualification_id', 'valid_from', 'valid_to',
          ] }],
        }, {
          ...freshTable(scope, metricsTable), dependencies: [
            { kind: 'metric', id: 'inventory.shortage_units', columns: ['stock_units', 'demand_units'] },
            { kind: 'metric', id: 'inventory.shortage_components', columns: ['stock_units', 'demand_units', 'component_id'] },
            { kind: 'metric', id: 'inventory.available_units', columns: ['stock_units', 'scheduled_receipt_units'] },
            { kind: 'metric', id: 'inventory.demand_units', columns: ['demand_units'] },
          ],
        }, {
          ...freshTable(scope, supplyTable), dependencies: [{ kind: 'mapping', id: 'supply', columns: supplyColumns }],
        }],
      }]),
    },
  };
}

export class SourcesStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: cdk.StackProps) {
    super(scope, id, props);
    const catalogName = freshName(this, databaseName, '_');
    const group = freshName(this, workgroupName);
    const bucket = new s3.Bucket(this, 'Data', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      versioned: true,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
      lifecycleRules: [{
        prefix: resultPrefix,
        expiration: cdk.Duration.days(7),
        noncurrentVersionExpiration: cdk.Duration.days(1),
        abortIncompleteMultipartUploadAfter: cdk.Duration.days(1),
      }],
    });

    const lakeRole = new iam.Role(this, 'LocationRole', {
      assumedBy: new iam.ServicePrincipal('lakeformation.amazonaws.com'),
    });
    lakeRole.addToPolicy(new iam.PolicyStatement({
      actions: ['s3:ListBucket'],
      resources: [bucket.bucketArn],
      conditions: { StringLike: { 's3:prefix': [inputPrefix, inputPrefix + '/*'] } },
    }));
    lakeRole.addToPolicy(new iam.PolicyStatement({
      actions: ['s3:GetObject'], resources: [bucket.arnForObjects(inputPrefix + '/*')],
    }));
    const location = new lake.CfnResource(this, 'Location', {
      resourceArn: bucket.arnForObjects(inputPrefix),
      roleArn: lakeRole.roleArn,
      useServiceLinkedRole: false,
      hybridAccessEnabled: false,
    });
    location.node.addDependency(lakeRole);

    const database = new glue.CfnDatabase(this, 'Catalog', {
      catalogId: this.account,
      databaseInput: {
        name: catalogName,
        description: 'SAGE replenishment source catalog',
        locationUri: bucket.s3UrlForObject(inputPrefix + '/'),
        createTableDefaultPermissions: [],
      },
    });
    // Keep IAMAllowedPrincipals out even if the account enables it for new databases.
    database.addPropertyOverride('DatabaseInput.CreateTableDefaultPermissions', []);
    location.addDependency(database);
    const table = new glue.CfnTable(this, 'Inventory', {
      catalogId: this.account,
      databaseName: database.ref,
      tableInput: {
        name: tableName,
        description: 'SAGE inventory source',
        tableType: 'EXTERNAL_TABLE',
        parameters: { classification: 'csv', EXTERNAL: 'TRUE' },
        storageDescriptor: {
          columns: [
            { name: 'inventory_snapshot_id', type: 'string' },
            { name: 'plant_id', type: 'string' },
            { name: 'component_id', type: 'string' },
            { name: 'snapshot_at_utc', type: 'timestamp' },
            { name: 'available_units', type: 'int' },
            { name: demandColumn, type: 'int' },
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
    database.applyRemovalPolicy(cdk.RemovalPolicy.RETAIN);
    table.applyRemovalPolicy(cdk.RemovalPolicy.RETAIN);
    new cdk.CfnOutput(this, 'InputLocation', { value: bucket.s3UrlForObject(inputPrefix + '/') });

    const workgroup = new athena.CfnWorkGroup(this, 'Probe', {
      name: group,
      description: 'SAGE T4 synthetic EAST inventory read probe',
      recursiveDeleteOption: true,
      workGroupConfiguration: {
        enforceWorkGroupConfiguration: true,
        publishCloudWatchMetricsEnabled: true,
        bytesScannedCutoffPerQuery: athenaScanLimit(this),
        engineVersion: { selectedEngineVersion: 'Athena engine version 3' },
        resultConfiguration: {
          outputLocation: bucket.s3UrlForObject(resultPrefix),
          encryptionConfiguration: { encryptionOption: 'SSE_S3' },
          expectedBucketOwner: this.account,
        },
      },
    });

    const role = new iam.Role(this, 'ProbeTaskRole', {
      assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com', {
        conditions: {
          StringEquals: { 'aws:SourceAccount': this.account },
          ArnLike: { 'aws:SourceArn': this.formatArn({ service: 'ecs', resource: '*' }) },
        },
      }),
    });
    const resource = (service: string, type: string, name: string) => this.formatArn({
      service, resource: type, resourceName: name, arnFormat: cdk.ArnFormat.SLASH_RESOURCE_NAME,
    });
    const inventoryMetadataArns = [
      this.formatArn({ service: 'glue', resource: 'catalog' }),
      resource('glue', 'database', catalogName),
      resource('glue', 'table', catalogName + '/' + tableName),
    ];
    role.addToPolicy(new iam.PolicyStatement({
      actions: ['glue:GetDatabase', 'glue:GetTable', 'glue:GetPartitions'],
      resources: inventoryMetadataArns,
    }));
    role.addToPolicy(new iam.PolicyStatement({
      actions: ['athena:StartQueryExecution', 'athena:GetQueryExecution', 'athena:StopQueryExecution'],
      resources: [resource('athena', 'workgroup', workgroup.name)],
    }));
    role.addToPolicy(new iam.PolicyStatement({
      actions: ['lakeformation:GetDataAccess'],
      resources: ['*'],
      conditions: { StringEquals: { 'aws:RequestedRegion': this.region } },
    }));
    role.addToPolicy(new iam.PolicyStatement({
      actions: ['s3:GetObject', 's3:PutObject'], resources: [bucket.arnForObjects('t4/*')],
    }));
    role.addToPolicy(new iam.PolicyStatement({
      actions: ['s3:GetBucketLocation', 's3:ListBucketMultipartUploads'], resources: [bucket.bucketArn],
    }));
    role.addToPolicy(new iam.PolicyStatement({
      actions: ['s3:ListBucket'], resources: [bucket.bucketArn],
      conditions: { StringLike: { 's3:prefix': [resultPrefix, resultPrefix + '*'] } },
    }));
    role.addToPolicy(new iam.PolicyStatement({
      actions: ['s3:GetObject', 's3:PutObject', 's3:AbortMultipartUpload', 's3:ListMultipartUploadParts'],
      resources: [bucket.arnForObjects(resultPrefix + '*')],
    }));

    const principal = { dataLakePrincipalIdentifier: role.roleArn };
    new lake.CfnPrincipalPermissions(this, 'DatabaseDescribe', {
      principal,
      resource: { database: { catalogId: this.account, name: database.ref } },
      permissions: ['DESCRIBE'], permissionsWithGrantOption: [],
    });
    const inventory = { catalogId: this.account, databaseName: database.ref, name: table.ref };
    new lake.CfnPrincipalPermissions(this, 'TableRead', {
      principal, resource: { table: inventory },
      permissions: ['DESCRIBE', 'SELECT'], permissionsWithGrantOption: [],
    });

    for (const [name, value] of Object.entries({
      Bucket: bucket.bucketName, ProbeRoleArn: role.roleArn, Workgroup: workgroup.name,
      Database: database.ref, Table: table.ref, DemandColumnName: demandColumn,
    })) new cdk.CfnOutput(this, name, {
      value, exportName: ['Bucket', 'ProbeRoleArn'].includes(name) ? exportName(this, name) : undefined,
    });
  }
}
