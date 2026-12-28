import * as cdk from 'aws-cdk-lib';
import {
  aws_athena as athena, aws_glue as glue, aws_iam as iam, aws_lakeformation as lake,
  aws_s3 as s3,
} from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { athenaScanLimit, freshDns, freshName, freshTable } from './fresh-config.js';

export const qualityTable = { database: 'sage_t6_replenishment', table: 'supplier_qualification' };
const scope = { domainId: 'replenishment', plant: 'EAST' };
const sourceId = 'supplier-qualification-east';
const candidateId = 'ontology';
const workgroupName = 'sage-t6-qualification';
const inputPrefix = 'inputs/qualification';
const resultPrefix = 'results/sage-t6-qualification/';
const exportName = 'SageT6Data:Bucket';

export function qualityServiceEnvironment(construct: Construct, bindings: { snapshotId: string; snapshotAt: string }[]): Record<string, string> {
  const sampleIds = bindings.map(({ snapshotId }) => snapshotId);
  return {
    SAGE_T6_BUCKET: cdk.Fn.importValue(freshName(construct, exportName)),
    SAGE_T6_WORKGROUP: freshName(construct, workgroupName),
    SAGE_T6_RDF4J_URL: `http://${freshDns(construct, 'rdf4j.extensions.sage.internal')}:8080/rdf4j-server/`,
    SAGE_T6_CANDIDATES_JSON: JSON.stringify([{ ...scope, candidateId, sourceId, sampleIds, defaultSampleId: sampleIds[0] }]),
    SAGE_T6_SAMPLE_BINDINGS_JSON: JSON.stringify(bindings.map(({ snapshotId, snapshotAt }) =>
      ({ ...scope, ...freshTable(construct, qualityTable), snapshotId, snapshotAt }))),
  };
}

export class QualityStack extends cdk.Stack {
  constructor(scopeConstruct: Construct, id: string, props: cdk.StackProps) {
    super(scopeConstruct, id, props);
    const { database: databaseName, table: tableName } = freshTable(this, qualityTable);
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
    const locationRole = new iam.Role(this, 'LocationRole', {
      assumedBy: new iam.ServicePrincipal('lakeformation.amazonaws.com'),
    });
    locationRole.addToPolicy(new iam.PolicyStatement({
      actions: ['s3:ListBucket'], resources: [bucket.bucketArn],
      conditions: { StringLike: { 's3:prefix': [inputPrefix, inputPrefix + '/*'] } },
    }));
    locationRole.addToPolicy(new iam.PolicyStatement({
      actions: ['s3:GetObject'], resources: [bucket.arnForObjects(inputPrefix + '/*')],
    }));
    const location = new lake.CfnResource(this, 'Location', {
      resourceArn: bucket.arnForObjects(inputPrefix),
      roleArn: locationRole.roleArn,
      useServiceLinkedRole: false,
      hybridAccessEnabled: false,
    });
    location.node.addDependency(locationRole);
    const database = new glue.CfnDatabase(this, 'Catalog', {
      catalogId: this.account,
      databaseInput: {
        name: databaseName,
        description: 'SAGE supplier qualification catalog',
        locationUri: bucket.s3UrlForObject(inputPrefix + '/'),
      },
    });
    database.addPropertyOverride('DatabaseInput.CreateTableDefaultPermissions', []);
    location.addDependency(database);
    const table = new glue.CfnTable(this, 'Qualification', {
      catalogId: this.account,
      databaseName: database.ref,
      tableInput: {
        name: tableName,
        description: 'SAGE supplier qualification snapshots',
        tableType: 'EXTERNAL_TABLE',
        parameters: { classification: 'csv', EXTERNAL: 'TRUE' },
        storageDescriptor: {
          columns: [
            { name: 'qualification_id', type: 'string' },
            { name: 'plant_id', type: 'string' },
            { name: 'snapshot_id', type: 'string' },
            { name: 'valid_from', type: 'date' },
            { name: 'valid_to', type: 'date' },
          ],
          location: bucket.s3UrlForObject(inputPrefix + '/'),
          inputFormat: 'org.apache.hadoop.mapred.TextInputFormat',
          outputFormat: 'org.apache.hadoop.hive.ql.io.HiveIgnoreKeyTextOutputFormat',
          serdeInfo: {
            serializationLibrary: 'org.apache.hadoop.hive.serde2.lazy.LazySimpleSerDe',
            parameters: { 'field.delim': ',', 'serialization.null.format': '\\N' },
          },
        },
      },
    });
    table.addDependency(location);
    database.applyRemovalPolicy(cdk.RemovalPolicy.RETAIN);
    table.applyRemovalPolicy(cdk.RemovalPolicy.RETAIN);
    new cdk.CfnOutput(this, 'Database', { value: database.ref });
    new cdk.CfnOutput(this, 'Table', { value: table.ref });
    new cdk.CfnOutput(this, 'InputLocation', { value: bucket.s3UrlForObject(inputPrefix + '/') });
    const workgroup = new athena.CfnWorkGroup(this, 'Extraction', {
      name: freshName(this, workgroupName),
      description: 'SAGE T6 bounded qualification extraction',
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
    const role = iam.Role.fromRoleArn(this, 'DomainsTaskRole', cdk.Fn.importValue(freshName(this, 'SageT4Data:ProbeRoleArn')), {
      mutable: false,
    });
    const arn = (service: string, type: string, name: string) => this.formatArn({
      service, resource: type, resourceName: name, arnFormat: cdk.ArnFormat.SLASH_RESOURCE_NAME,
    });
    new iam.CfnPolicy(this, 'SamplePermissions', {
      policyName: 'sage-t6-qualification',
      roles: [role.roleName],
      policyDocument: new iam.PolicyDocument({ statements: [
        new iam.PolicyStatement({
          actions: ['glue:GetDatabase', 'glue:GetTable', 'glue:GetPartitions'],
          resources: [this.formatArn({ service: 'glue', resource: 'catalog' }),
            arn('glue', 'database', databaseName), arn('glue', 'table', databaseName + '/' + tableName)],
        }),
        new iam.PolicyStatement({
          actions: ['athena:StartQueryExecution', 'athena:GetQueryExecution', 'athena:StopQueryExecution',
            'athena:GetQueryResults'],
          resources: [arn('athena', 'workgroup', workgroup.name)],
        }),
        new iam.PolicyStatement({
          actions: ['s3:GetBucketLocation', 's3:ListBucketMultipartUploads'], resources: [bucket.bucketArn],
        }),
        new iam.PolicyStatement({
          actions: ['s3:ListBucket'], resources: [bucket.bucketArn],
          conditions: { StringLike: { 's3:prefix': [resultPrefix, resultPrefix + '*'] } },
        }),
        new iam.PolicyStatement({
          actions: ['s3:GetObject', 's3:PutObject', 's3:AbortMultipartUpload', 's3:ListMultipartUploadParts'],
          resources: [bucket.arnForObjects(resultPrefix + '*')],
        }),
        new iam.PolicyStatement({
          actions: ['s3:GetObject', 's3:PutObject'], resources: [bucket.arnForObjects('t6/*')],
        }),
      ] }),
    });
    const principal = { dataLakePrincipalIdentifier: role.roleArn };
    new lake.CfnPrincipalPermissions(this, 'DatabaseDescribe', {
      principal,
      resource: { database: { catalogId: this.account, name: database.ref } },
      permissions: ['DESCRIBE'], permissionsWithGrantOption: [],
    });
    new lake.CfnPrincipalPermissions(this, 'TableRead', {
      principal,
      resource: { table: { catalogId: this.account, databaseName: database.ref, name: table.ref } },
      permissions: ['DESCRIBE', 'SELECT'], permissionsWithGrantOption: [],
    });
    new cdk.CfnOutput(this, 'Bucket', { value: bucket.bucketName, exportName: freshName(this, exportName) });
    new cdk.CfnOutput(this, 'Workgroup', { value: workgroup.name });
  }
}
