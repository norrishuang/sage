import * as cdk from 'aws-cdk-lib';
import {
  aws_athena as athena, aws_ec2 as ec2, aws_ecs as ecs, aws_iam as iam,
  aws_s3 as s3, aws_servicediscovery as discovery,
} from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { athenaScanLimit, bucketRemoval, freshDns, freshName, freshNamespace, freshTable, productionDeployment } from './fresh-config.js';
import { qualityTable } from './quality.js';
import { cubePort, metricsSecurityExport, metricsTable } from './metrics.js';

const bucketExport = 'SageT8:ReleaseBucket';
const workgroupName = 'sage-t8-ontop';
const resultPrefix = 'results/ontop/';
const namespaceName = 'metrics.sage.internal';

interface T8Props extends cdk.StackProps {
  privateSubnetIds: string[];
  clusterName: string;
  cubeTaskDefinitionArn: string;
  cubeNamespaceId: string;
  candidateCubeEnabled: boolean;
}

export class ReleaseStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: T8Props) {
    super(scope, id, props);
    const bucket = new s3.Bucket(this, 'ReleaseStore', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      versioned: true,
      ...bucketRemoval(this),
      lifecycleRules: [{
        prefix: resultPrefix, expiration: cdk.Duration.days(7), noncurrentVersionExpiration: cdk.Duration.days(7),
        abortIncompleteMultipartUploadAfter: cdk.Duration.days(1),
      }],
    });
    new athena.CfnWorkGroup(this, 'OntopQueries', {
      name: freshName(this, workgroupName),
      ...(freshNamespace(this) ? { recursiveDeleteOption: true } : {}), description: 'SAGE T8 release reconciliation via Ontop',
      workGroupConfiguration: {
        enforceWorkGroupConfiguration: true, publishCloudWatchMetricsEnabled: true,
        bytesScannedCutoffPerQuery: athenaScanLimit(this, 10_000_000),
        engineVersion: { selectedEngineVersion: 'Athena engine version 3' },
        resultConfiguration: {
          outputLocation: bucket.s3UrlForObject(resultPrefix), encryptionConfiguration: { encryptionOption: 'SSE_S3' },
        },
      },
    });

    const namespace = discovery.PrivateDnsNamespace.fromPrivateDnsNamespaceAttributes(this, 'MetricsNamespace', {
      namespaceName: freshDns(this, namespaceName), namespaceId: props.cubeNamespaceId,
      namespaceArn: this.formatArn({
        service: 'servicediscovery', resource: 'namespace', resourceName: props.cubeNamespaceId,
        arnFormat: cdk.ArnFormat.SLASH_RESOURCE_NAME,
      }),
    });
    const cubeSecurity = ec2.SecurityGroup.fromSecurityGroupId(this, 'CubeSecurity',
      cdk.Fn.importValue(freshName(this, metricsSecurityExport)), { mutable: false });
    const discoveryService = new discovery.Service(this, 'CandidateDns', { namespace,
      name: 'candidate', dnsTtl: cdk.Duration.seconds(10), customHealthCheck: { failureThreshold: 1 },
    });
    const cube = new ecs.CfnService(this, 'CandidateCube', {
      cluster: props.clusterName, taskDefinition: props.cubeTaskDefinitionArn, launchType: 'FARGATE',
      desiredCount: props.candidateCubeEnabled ? 1 : 0,
      deploymentConfiguration: {
        minimumHealthyPercent: 100, maximumPercent: 200,
        deploymentCircuitBreaker: { enable: true, rollback: true },
      },
      networkConfiguration: { awsvpcConfiguration: {
        subnets: props.privateSubnetIds, securityGroups: [cubeSecurity.securityGroupId], assignPublicIp: 'DISABLED',
      } },
      serviceRegistries: [{ registryArn: discoveryService.serviceArn }],
    });
    new cdk.CfnOutput(this, 'ReleaseBucket', { value: bucket.bucketName, exportName: freshName(this, bucketExport) });
    new cdk.CfnOutput(this, 'CandidateCubeService', { value: cube.attrName });
    new cdk.CfnOutput(this, 'OntopWorkgroup', { value: freshName(this, workgroupName) });
  }
}

export function releaseServiceConfig(scope: Construct, role: iam.IRole, t9AvailableBasis?: string) {
  const stack = cdk.Stack.of(scope);
  const production = productionDeployment(scope);
  const bucket = s3.Bucket.fromBucketName(scope, 'T8ReleaseStore', cdk.Fn.importValue(freshName(scope, bucketExport)));
  const arn = (service: string, resource: string, resourceName?: string) => stack.formatArn({
    service, resource, resourceName, arnFormat: cdk.ArnFormat.SLASH_RESOURCE_NAME,
  });
  const glueMetadata = [arn('glue', 'catalog'), ...[qualityTable, metricsTable].map(table => freshTable(scope, table)).flatMap(({ database, table }) => [
    arn('glue', 'database', database), arn('glue', 'table', database + '/' + table),
  ])];
  const policy = new iam.CfnPolicy(scope, 'T8ReleaseAccess', {
    policyName: 'sage-t8-release-and-ontop', roles: [role.roleName],
    policyDocument: new iam.PolicyDocument({ statements: [
      new iam.PolicyStatement({ actions: ['s3:GetObject', 's3:PutObject'], resources: [bucket.arnForObjects('t8/*')] }),
      new iam.PolicyStatement({
        actions: ['athena:GetWorkGroup', 'athena:StartQueryExecution', 'athena:StopQueryExecution',
          'athena:GetQueryExecution', 'athena:GetQueryResults', 'athena:GetQueryResultsStream'],
        resources: [arn('athena', 'workgroup', freshName(scope, workgroupName))],
      }),
      new iam.PolicyStatement({
        actions: ['athena:GetDataCatalog', 'athena:GetDatabase', 'athena:GetTableMetadata', 'athena:ListTableMetadata',
          'athena:ListDatabases'],
        resources: [arn('athena', 'datacatalog', 'AwsDataCatalog')],
      }),
      new iam.PolicyStatement({
        actions: ['athena:ListDataCatalogs'], resources: ['*'],
        conditions: { StringEquals: { 'aws:RequestedRegion': stack.region } },
      }),
      new iam.PolicyStatement({
        actions: ['glue:GetTables', 'glue:GetPartition', 'glue:BatchGetPartition'], resources: glueMetadata,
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
    ] }),
  });
  return {
    policy,
    taskEnvironment: {
      SAGE_T8_BUCKET: bucket.bucketName,
      SAGE_T8_CUBE_URL: `http://candidate.${freshDns(scope, namespaceName)}:${cubePort}`,
      SAGE_T8_BINDINGS_JSON: JSON.stringify([{
        domainId: 'replenishment', plant: 'EAST', candidateId: 'ontology',
        sopId: production ? 'expedited-replenishment' : t9AvailableBasis ? 't9-release-sop' : 't8-release-sop',
        ...(t9AvailableBasis ? { supplySourceId: production ? 'supply-east' : 'supply-t9-east', availableBasis: t9AvailableBasis } : {}),
      }]),
    },
    ontopEnvironment: {
      AWS_REGION: stack.region, SAGE_T8_ONTOP_WORKGROUP: freshName(scope, workgroupName),
      SAGE_OUTPUT: bucket.s3UrlForObject(resultPrefix),
    },
  };
}
