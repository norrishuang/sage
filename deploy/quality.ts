import * as cdk from 'aws-cdk-lib';
import {
  aws_athena as athena, aws_glue as glue, aws_iam as iam, aws_lakeformation as lake,
  aws_s3 as s3, custom_resources as cr,
} from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { athenaScanLimit, bucketRemoval, dataRemoval, freshDns, freshName, freshTable, productionDeployment } from './fresh-config.js';

export const qualityTable = { database: 'sage_t6_replenishment', table: 'supplier_qualification' };
const scope = { domainId: 'replenishment', plant: 'EAST' };
const sourceId = 'qualification-t6-east';
const candidateId = 'ontology';
const workgroupName = 'sage-t6-qualification';
const fixturePrefix = 'fixture/replenishment/east/qualification';
const driftPrefix = fixturePrefix + '-drift';
const resultPrefix = 'results/sage-t6-qualification/';
const exportName = 'SageT6Data:Bucket';
const snapshots = [
  { snapshotId: 't6-valid-1', snapshotAt: '2026-06-15T01:00:00.000Z', dates: ['2026-06-01', '2026-06-30'] },
  { snapshotId: 't6-missing-end-2', snapshotAt: '2026-06-15T02:00:00.000Z', dates: ['2026-06-01', '\\N'] },
  { snapshotId: 't6-reversed-3', snapshotAt: '2026-06-15T03:00:00.000Z', dates: ['2026-06-01', '2026-05-31'] },
  { snapshotId: 't6-repaired-4', snapshotAt: '2026-06-15T04:00:00.000Z', dates: ['2026-06-02', '2026-07-01'] },
  { snapshotId: 't6-empty-5', snapshotAt: '2026-06-15T05:00:00.000Z', dates: null },
];

export function qualityServiceEnvironment(construct?: Construct, bindings: { snapshotId: string; snapshotAt: string }[] = snapshots): Record<string, string> {
  const qualificationSource = construct && productionDeployment(construct) ? 'supplier-qualification-east' : sourceId;
  const sampleIds = bindings.map(({ snapshotId }) => snapshotId);
  return {
    SAGE_T6_BUCKET: cdk.Fn.importValue(construct ? freshName(construct, exportName) : exportName),
    SAGE_T6_WORKGROUP: construct ? freshName(construct, workgroupName) : workgroupName,
    SAGE_T6_RDF4J_URL: `http://${construct ? freshDns(construct, 'rdf4j.extensions.sage.internal') : 'rdf4j.extensions.sage.internal'}:8080/rdf4j-server/`,
    SAGE_T6_CANDIDATES_JSON: JSON.stringify([{ ...scope, candidateId, sourceId: qualificationSource, sampleIds, defaultSampleId: sampleIds[0] }]),
    SAGE_T6_SAMPLE_BINDINGS_JSON: JSON.stringify(bindings.map(({ snapshotId, snapshotAt }) =>
      ({ ...scope, ...(construct ? freshTable(construct, qualityTable) : qualityTable), snapshotId, snapshotAt }))),
  };
}

export class QualityStack extends cdk.Stack {
  constructor(scopeConstruct: Construct, id: string, props: cdk.StackProps) {
    super(scopeConstruct, id, props);
    const { database: databaseName, table: tableName } = freshTable(this, qualityTable);
    const production = productionDeployment(this);
    const inputPrefix = production ? 'inputs/qualification' : fixturePrefix;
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
    const activeFixture = production ? undefined : (() => {
      const fixtureGeneration = new cdk.CfnParameter(this, 'FixtureGeneration', {
        type: 'String', default: 'baseline', allowedValues: ['baseline', 'drift'],
        description: 'Select the immutable baseline or same-schema drift fixture',
      });
      const useDrift = new cdk.CfnCondition(this, 'UseDrift', {
        expression: cdk.Fn.conditionEquals(fixtureGeneration.valueAsString, 'drift'),
      });
      const seedSnapshot = (id: string, prefix: string, version: string, drift = false) => {
        const fixtureKey = prefix + '/snapshots-' + version + '.csv';
        const rows = snapshots.flatMap(({ snapshotId, dates }) => {
          if (!dates) return [];
          const values = drift && snapshotId === 't6-repaired-4' ? ['2026-06-03', '2026-07-02'] : dates;
          return [['QF-T6-001', scope.plant, snapshotId, ...values].join(',') + '\n'];
        });
        return new cr.AwsCustomResource(this, id, {
          onCreate: {
            service: 'S3', action: 'putObject',
            physicalResourceId: cr.PhysicalResourceId.of('sage-t6-qualification-snapshots-' + version),
            parameters: {
              Bucket: bucket.bucketName, Key: fixtureKey, IfNoneMatch: '*', ContentType: 'text/csv', Body: rows.join(''),
            },
            outputPaths: ['VersionId'],
            logging: cr.Logging.withDataHidden(),
          },
          policy: cr.AwsCustomResourcePolicy.fromStatements([
            new iam.PolicyStatement({ actions: ['s3:PutObject'], resources: [bucket.arnForObjects(fixtureKey)] }),
          ]),
          installLatestAwsSdk: false,
        });
      };
      const seed = seedSnapshot('Fixture', inputPrefix, 'v1');
      const driftSeed = seedSnapshot('DriftFixture', driftPrefix, 'v2', true);
      const baselineKey = inputPrefix + '/snapshots-v1.csv';
      const driftKey = driftPrefix + '/snapshots-v2.csv';
      const copySource = (key: string, fixture: cr.AwsCustomResource) =>
        cdk.Fn.join('', [bucket.bucketName, '/', key, '?versionId=', fixture.getResponseField('VersionId')]);
      // Publish the selected immutable version under the dedicated table's stable
      // key. Lake Formation and the Glue schema stay constant across this test.
      const activeFixture = new cr.AwsCustomResource(this, 'ActiveFixture', {
        onUpdate: {
          service: 'S3', action: 'copyObject',
          physicalResourceId: cr.PhysicalResourceId.of('sage-t6-active-snapshot'),
          parameters: {
            Bucket: bucket.bucketName, Key: baselineKey,
            CopySource: cdk.Fn.conditionIf(useDrift.logicalId, copySource(driftKey, driftSeed), copySource(baselineKey, seed)),
            ContentType: 'text/csv', MetadataDirective: 'REPLACE', Metadata: { generation: fixtureGeneration.valueAsString },
          },
          outputPaths: ['VersionId'],
          logging: cr.Logging.withDataHidden(),
        },
        policy: cr.AwsCustomResourcePolicy.fromStatements([
          new iam.PolicyStatement({
            actions: ['s3:GetObjectVersion'], resources: [bucket.arnForObjects(baselineKey), bucket.arnForObjects(driftKey)],
          }),
          new iam.PolicyStatement({ actions: ['s3:PutObject'], resources: [bucket.arnForObjects(baselineKey)] }),
        ]),
        installLatestAwsSdk: false,
      });
      new cdk.CfnOutput(this, 'FixtureVersion', { value: seed.getResponseField('VersionId') });
      new cdk.CfnOutput(this, 'DriftFixtureVersion', { value: driftSeed.getResponseField('VersionId') });
      new cdk.CfnOutput(this, 'ActiveFixtureGeneration', { value: fixtureGeneration.valueAsString });
      new cdk.CfnOutput(this, 'ActiveFixtureVersion', { value: activeFixture.getResponseField('VersionId') });
      return activeFixture;
    })();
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
    if (activeFixture) location.node.addDependency(activeFixture);
    const database = new glue.CfnDatabase(this, 'Catalog', {
      catalogId: this.account,
      databaseInput: {
        name: databaseName,
        description: production ? 'SAGE supplier qualification catalog' : 'SAGE T6 synthetic qualification snapshots',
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
        description: production ? 'SAGE supplier qualification snapshots' : 'SAGE T6 synthetic EAST qualification snapshots',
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
    if (production) {
      database.applyRemovalPolicy(dataRemoval(this));
      table.applyRemovalPolicy(dataRemoval(this));
      new cdk.CfnOutput(this, 'Database', { value: database.ref });
      new cdk.CfnOutput(this, 'Table', { value: table.ref });
      new cdk.CfnOutput(this, 'InputLocation', { value: bucket.s3UrlForObject(inputPrefix + '/') });
    }
    const workgroup = new athena.CfnWorkGroup(this, 'Extraction', {
      name: freshName(this, workgroupName),
      description: 'SAGE T6 bounded qualification extraction',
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
