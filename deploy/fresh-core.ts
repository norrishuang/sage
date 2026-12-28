import {
  Stack, aws_glue as glue, aws_iam as iam, aws_lakeformation as lake, aws_logs as logs, aws_s3 as s3,
  aws_s3_deployment as deployment,
} from 'aws-cdk-lib';
import { dataRemoval, demoSeeding, productionDeployment } from './fresh-config.js';
import { fileURLToPath } from 'node:url';

const tables = {
  inventory_snapshot: {
    inventory_snapshot_id: 'string', plant_id: 'string', plant_name: 'string', component_id: 'string',
    component_name: 'string', snapshot_at_utc: 'timestamp', available_units: 'int', net_demand_7d_units: 'int',
  },
  bill_of_materials: {
    bom_entry_id: 'string', plant_id: 'string', component_id: 'string', product_id: 'string', product_name: 'string',
  },
  supplier_qualification: {
    supplier_qualification_id: 'string', plant_id: 'string', component_id: 'string', supplier_id: 'string',
    supplier_name: 'string', valid_from: 'date', valid_to: 'date',
  },
  supplier_quote: {
    supplier_quote_id: 'string', plant_id: 'string', component_id: 'string', supplier_id: 'string',
    quote_version: 'string', unit_price_cny: 'decimal(10,2)',
  },
};

export function defineFreshCoreFixtures(stack: Stack, database: glue.CfnDatabase, bucket: s3.Bucket) {
  const production = productionDeployment(stack);
  const upload = {
    sources: [deployment.Source.asset(fileURLToPath(new URL('../fixtures/athena/fresh-core/', import.meta.url)))],
    destinationBucket: bucket, destinationKeyPrefix: 'data', prune: false,
  };
  const seed = production ? undefined : new deployment.BucketDeployment(stack, 'CoreFixture', upload);
  if (production && demoSeeding(stack)) {
    const demo = new deployment.BucketDeployment(stack, 'DemoFixture', {
      ...upload, retainOnDelete: true,
      logGroup: new logs.LogGroup(stack, 'DemoFixtureLogs', {
        retention: logs.RetentionDays.ONE_YEAR, removalPolicy: dataRemoval(stack),
      }),
    });
    // The upload adds the sample files only. It must never remove objects a customer added beside them.
    demo.handlerRole.addToPrincipalPolicy(new iam.PolicyStatement({
      effect: iam.Effect.DENY, actions: ['s3:DeleteObject*'], resources: [bucket.arnForObjects('*')],
    }));
  }
  const role = new iam.Role(stack, 'FixtureLocationRole', {
    assumedBy: new iam.ServicePrincipal('lakeformation.amazonaws.com'),
  });
  role.addToPolicy(new iam.PolicyStatement({
    actions: ['s3:ListBucket'], resources: [bucket.bucketArn],
    conditions: { StringLike: { 's3:prefix': ['data', 'data/*'] } },
  }));
  role.addToPolicy(new iam.PolicyStatement({ actions: ['s3:GetObject'], resources: [bucket.arnForObjects('data/*')] }));
  const location = new lake.CfnResource(stack, 'FixtureLocation', {
    resourceArn: bucket.arnForObjects('data'), roleArn: role.roleArn,
    useServiceLinkedRole: false, hybridAccessEnabled: false,
  });
  location.node.addDependency(role, database);
  if (seed) location.node.addDependency(seed);
  for (const [name, columns] of Object.entries(tables)) {
    const table = new glue.CfnTable(stack, 'Fixture-' + name, {
      catalogId: stack.account, databaseName: database.ref,
      tableInput: {
        name, tableType: 'EXTERNAL_TABLE', parameters: { classification: 'csv', EXTERNAL: 'TRUE' },
        storageDescriptor: {
          columns: Object.entries(columns).map(([column, type]) => ({ name: column, type })),
          location: bucket.s3UrlForObject('data/' + name + '/'),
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
    if (production) table.applyRemovalPolicy(dataRemoval(stack));
  }
}
