import * as cdk from 'aws-cdk-lib';
import { aws_glue as glue, aws_iam as iam, aws_lakeformation as lake, aws_s3 as s3 } from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { freshName, freshTable } from './fresh-config.js';

export const supplyTable = { database: 'sage_t9_replenishment', table: 'supply_snapshot' };
export const supplyColumns = [
  'plant_id', 'snapshot_id', 'snapshot_at_utc', 'record_kind', 'record_id', 'component_id',
  'product_id', 'product_name', 'supplier_id', 'supplier_name', 'valid_from', 'valid_to',
  'quote_version', 'unit_price_cny',
];

export class SupplyStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: cdk.StackProps) {
    super(scope, id, props);
    const source = freshTable(this, supplyTable);
    const prefix = 'inputs/supply';
    const bucket = new s3.Bucket(this, 'Data', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      versioned: true,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });
    const locationRole = new iam.Role(this, 'LocationRole', {
      assumedBy: new iam.ServicePrincipal('lakeformation.amazonaws.com'),
    });
    locationRole.addToPolicy(new iam.PolicyStatement({
      actions: ['s3:ListBucket'], resources: [bucket.bucketArn],
      conditions: { StringLike: { 's3:prefix': [prefix, prefix + '/*'] } },
    }));
    locationRole.addToPolicy(new iam.PolicyStatement({
      actions: ['s3:GetObject'], resources: [bucket.arnForObjects(prefix + '/*')],
    }));
    const location = new lake.CfnResource(this, 'Location', {
      resourceArn: bucket.arnForObjects(prefix),
      roleArn: locationRole.roleArn,
      useServiceLinkedRole: false,
      hybridAccessEnabled: false,
    });
    location.node.addDependency(locationRole);
    const database = new glue.CfnDatabase(this, 'Catalog', {
      catalogId: this.account,
      databaseInput: {
        name: source.database,
        description: 'SAGE replenishment supply catalog',
        locationUri: bucket.s3UrlForObject(prefix + '/'),
      },
    });
    database.addPropertyOverride('DatabaseInput.CreateTableDefaultPermissions', []);
    const table = new glue.CfnTable(this, 'Supply', {
      catalogId: this.account,
      databaseName: database.ref,
      tableInput: {
        name: source.table,
        tableType: 'EXTERNAL_TABLE',
        parameters: { classification: 'csv', EXTERNAL: 'TRUE' },
        storageDescriptor: {
          columns: supplyColumns.map(name => ({ name, type: 'string' })),
          location: bucket.s3UrlForObject(prefix + '/'),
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
    new cdk.CfnOutput(this, 'InputLocation', { value: bucket.s3UrlForObject(prefix + '/') });
    const roleArn = cdk.Fn.importValue(freshName(this, 'SageT4Data:ProbeRoleArn'));
    const principal = { dataLakePrincipalIdentifier: roleArn };
    new lake.CfnPrincipalPermissions(this, 'DatabaseDescribe', {
      principal,
      resource: { database: { catalogId: this.account, name: database.ref } },
      permissions: ['DESCRIBE'], permissionsWithGrantOption: [],
    });
    new lake.CfnPrincipalPermissions(this, 'TableRead', {
      principal,
      resource: { table: { catalogId: this.account, databaseName: database.ref, name: table.ref } },
      permissions: ['SELECT', 'DESCRIBE'], permissionsWithGrantOption: [],
    });
    new cdk.CfnOutput(this, 'SupplyTable', { value: `${source.database}.${source.table}` });
  }
}

export function askServiceConfig(scope: Construct, role: iam.IRole, runtimeArn: string, qualifier: string, mode: string) {
  const stack = cdk.Stack.of(scope);
  const source = freshTable(scope, supplyTable);
  const glueArn = (resource: string) => stack.formatArn({ service: 'glue', resource });
  const policy = new iam.CfnPolicy(scope, 'T9Access', {
    policyName: 'sage-t9-runtime-and-supply',
    roles: [role.roleName],
    policyDocument: new iam.PolicyDocument({ statements: [
      new iam.PolicyStatement({
        actions: ['bedrock-agentcore:InvokeAgentRuntime'],
        resources: [runtimeArn, runtimeArn + '/runtime-endpoint/' + qualifier],
      }),
      new iam.PolicyStatement({
        actions: ['glue:GetDatabase', 'glue:GetTable', 'glue:GetTables', 'glue:GetPartitions',
          'glue:GetPartition', 'glue:BatchGetPartition'],
        resources: [glueArn('catalog'), glueArn('database/' + source.database),
          glueArn('table/' + source.database + '/' + source.table)],
      }),
    ] }),
  });
  return {
    policy,
    taskEnvironment: {
      AWS_REGION: stack.region,
      SAGE_AGENTCORE_ARN: runtimeArn,
      SAGE_AGENTCORE_QUALIFIER: qualifier,
      SAGE_T9_MODE: mode,
    },
  };
}
