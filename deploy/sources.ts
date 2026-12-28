import * as cdk from 'aws-cdk-lib';
import {
  aws_athena as athena, aws_glue as glue, aws_iam as iam,
  aws_lakeformation as lake, aws_lambda as lambda, aws_logs as logs, aws_s3 as s3,
  aws_s3_deployment as deployment, custom_resources as cr,
} from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { athenaScanLimit, bucketRemoval, dataRemoval, freshName, freshTable, productionDeployment } from './fresh-config.js';
import { qualityTable } from './quality.js';
import { metricsTable } from './metrics.js';
import { supplyColumns, supplyTable } from './supply.js';

const databaseName = 'sage_t4_replenishment';
const tableName = 'inventory';
const workgroupName = 'sage-t4-probe';
const sourcePrefix = 'fixture/replenishment/east/inventory';
const resultPrefix = 'results/sage-t4-probe/';
const demandColumn = 'net_demand_7d_units';

const exportName = (scope: Construct, name: string) => freshName(scope, 'SageT4Data:' + name);

export function sourcesServiceConfig(scope: Construct, enableT6 = false, enableT7 = false, enableT9 = false) {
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
        }, ...(enableT6 ? [{
          ...freshTable(scope, qualityTable), dependencies: [{ kind: 'mapping', id: 'ontology', columns: [
            'qualification_id', 'valid_from', 'valid_to',
          ] }],
        }] : []), ...(enableT7 ? [{
          ...freshTable(scope, metricsTable), dependencies: [
            { kind: 'metric', id: 'inventory.shortage_units', columns: ['stock_units', 'demand_units'] },
            { kind: 'metric', id: 'inventory.shortage_components', columns: ['stock_units', 'demand_units', 'component_id'] },
            { kind: 'metric', id: 'inventory.available_units', columns: ['stock_units', 'scheduled_receipt_units'] },
            { kind: 'metric', id: 'inventory.demand_units', columns: ['demand_units'] },
          ],
        }] : []), ...(enableT9 ? [{
          ...freshTable(scope, supplyTable), dependencies: [{ kind: 'mapping', id: 'supply', columns: supplyColumns }],
        }] : [])],
      }]),
    },
  };
}

export class SourcesStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: cdk.StackProps) {
    super(scope, id, props);
    const production = productionDeployment(this);
    const inputPrefix = production ? 'inputs/source-inventory' : sourcePrefix;
    const catalogName = freshName(this, databaseName, '_');
    const group = freshName(this, workgroupName);
    const sourceDemandColumn = production ? demandColumn : new cdk.CfnParameter(this, 'DemandColumn', {
      type: 'String',
      default: demandColumn,
      allowedValues: [demandColumn, 'planned_demand_7d_units'],
    }).valueAsString;
    const probeSelect = production ? undefined : new cdk.CfnParameter(this, 'ProbeSelect', {
      type: 'String',
      default: 'enabled',
      allowedValues: ['enabled', 'revoked'],
    });
    const bucket = new s3.Bucket(this, 'Data', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      versioned: true,
      ...bucketRemoval(this),
      lifecycleRules: [{
        prefix: resultPrefix,
        expiration: cdk.Duration.days(7),
        noncurrentVersionExpiration: cdk.Duration.days(1),
        abortIncompleteMultipartUploadAfter: cdk.Duration.days(1),
      }],
    });

    const seed = production ? undefined : new deployment.BucketDeployment(this, 'Fixture', {
      sources: [deployment.Source.data('inventory.csv',
        'T4-001,EAST,A,2026-06-15 01:00:00,80,120\nT4-002,EAST,B,2026-06-15 01:00:00,100,70\n')],
      destinationBucket: bucket,
      destinationKeyPrefix: inputPrefix,
      prune: false,
      retainOnDelete: true,
      logRetention: cdk.aws_logs.RetentionDays.ONE_WEEK,
    });

    seed?.handlerRole.addToPrincipalPolicy(new iam.PolicyStatement({
      effect: iam.Effect.DENY,
      actions: ['s3:*'],
      resources: [bucket.arnForObjects('t4/*'), bucket.arnForObjects(resultPrefix + '*')],
    }));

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
    if (seed) location.node.addDependency(seed);

    const database = new glue.CfnDatabase(this, 'Catalog', {
      catalogId: this.account,
      databaseInput: {
        name: catalogName,
        description: production ? 'SAGE replenishment source catalog' : 'SAGE T4 synthetic replenishment catalog',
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
        description: production ? 'SAGE inventory source' : 'SAGE T4 synthetic EAST inventory',
        tableType: 'EXTERNAL_TABLE',
        parameters: { classification: 'csv', EXTERNAL: 'TRUE' },
        storageDescriptor: {
          columns: [
            { name: 'inventory_snapshot_id', type: 'string' },
            { name: 'plant_id', type: 'string' },
            { name: 'component_id', type: 'string' },
            { name: 'snapshot_at_utc', type: 'timestamp' },
            { name: 'available_units', type: 'int' },
            { name: sourceDemandColumn, type: 'int' },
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
      new cdk.CfnOutput(this, 'InputLocation', { value: bucket.s3UrlForObject(inputPrefix + '/') });
    }

    const workgroup = new athena.CfnWorkGroup(this, 'Probe', {
      name: group,
      description: 'SAGE T4 synthetic EAST inventory read probe',
      recursiveDeleteOption: true,
      workGroupConfiguration: {
        enforceWorkGroupConfiguration: true,
        publishCloudWatchMetricsEnabled: true,
        bytesScannedCutoffPerQuery: athenaScanLimit(this, 10_000_000),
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
    if (probeSelect) {
      const tablePermission = new lake.CfnPermissions(this, 'TablePermission', {
        dataLakePrincipal: principal,
        resource: { tableResource: inventory },
        permissions: ['DESCRIBE'], permissionsWithGrantOption: [],
      });

      // The CloudFormation Permissions update grants the requested set but does not
      // revoke removed entries. Own SELECT explicitly through the Lake Formation API.
      const selectController = new lambda.Function(this, 'ProbeSelectController', {
        runtime: lambda.Runtime.NODEJS_22_X,
        handler: 'index.handler',
        timeout: cdk.Duration.seconds(20),
        logGroup: new logs.LogGroup(this, 'ProbeSelectLogs', { retention: logs.RetentionDays.ONE_WEEK }),
        code: lambda.Code.fromInline(`
const { LakeFormationClient, GrantPermissionsCommand, RevokePermissionsCommand } = require('@aws-sdk/client-lakeformation');
const client = new LakeFormationClient({ maxAttempts: 2 });
exports.handler = async event => {
  const { Account, Database, Table, RoleArn, State } = event.ResourceProperties;
  const PhysicalResourceId = 't4-probe-select:' + Database + '.' + Table;
  const remove = event.RequestType === 'Delete' || State === 'revoked';
  const command = remove ? RevokePermissionsCommand : GrantPermissionsCommand;
  try {
    await client.send(new command({
      CatalogId: Account,
      Principal: { DataLakePrincipalIdentifier: RoleArn },
      Resource: { Table: { CatalogId: Account, DatabaseName: Database, Name: Table } },
      Permissions: ['SELECT'],
    }));
  } catch (error) {
    if (event.RequestType !== 'Delete' || error.name !== 'EntityNotFoundException') throw error;
  }
  return { PhysicalResourceId };
};
`),
      });
      selectController.addToRolePolicy(new iam.PolicyStatement({
        actions: ['lakeformation:GrantPermissions', 'lakeformation:RevokePermissions'],
        resources: ['*'],
        conditions: { StringEquals: { 'aws:RequestedRegion': this.region } },
      }));
      selectController.addToRolePolicy(new iam.PolicyStatement({
        actions: ['glue:GetDatabase', 'glue:GetTable'],
        resources: inventoryMetadataArns,
      }));
      const controllerGrant = new lake.CfnPermissions(this, 'ControllerGrant', {
        dataLakePrincipal: { dataLakePrincipalIdentifier: selectController.role!.roleArn },
        resource: { tableResource: inventory },
        permissions: ['SELECT'], permissionsWithGrantOption: ['SELECT'],
      });
      const provider = new cr.Provider(this, 'ProbeSelectProvider', { onEventHandler: selectController });
      const managedSelect = new cdk.CustomResource(this, 'ProbeSelectPermission', {
        serviceToken: provider.serviceToken,
        properties: {
          Account: this.account, Database: database.ref, Table: table.ref, RoleArn: role.roleArn,
          State: probeSelect.valueAsString,
        },
      });
      managedSelect.node.addDependency(tablePermission, controllerGrant, selectController.role!);
    } else {
      new lake.CfnPrincipalPermissions(this, 'TableRead', {
        principal, resource: { table: inventory },
        permissions: ['DESCRIBE', 'SELECT'], permissionsWithGrantOption: [],
      });
    }

    for (const [name, value] of Object.entries({
      Bucket: bucket.bucketName, ProbeRoleArn: role.roleArn, Workgroup: workgroup.name,
      Database: database.ref, Table: table.ref, DemandColumnName: sourceDemandColumn,
      ...(probeSelect ? { ProbeSelectState: probeSelect.valueAsString } : {}),
    })) new cdk.CfnOutput(this, name, {
      value, exportName: ['Bucket', 'ProbeRoleArn'].includes(name) ? exportName(this, name) : undefined,
    });
  }
}
