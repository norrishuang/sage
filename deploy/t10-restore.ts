import * as cdk from 'aws-cdk-lib';
import { aws_iam as iam, aws_lambda as lambda, aws_logs as logs, aws_s3 as s3 } from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { fileURLToPath } from 'node:url';

export const sources: Record<string, string[]> = {
  context: ['workspace/'],
  store: ['data/'],
  t4: ['t4/replenishment/EAST/', 'fixture/replenishment/east/inventory/'],
  t5: ['t5/replenishment/EAST/'],
  t6: ['t6/replenishment/EAST/', 'fixture/replenishment/east/qualification/'],
  t7: ['fixture/replenishment/inventory/t7-v1/'],
  t8: ['t8/replenishment/domain/'],
  t9: ['fixture/replenishment/east/supply/v1/'],
};

interface RestoreProps extends cdk.StackProps {
  buckets: Record<string, string>;
  operatorArn: string;
}

export class T10Restore extends cdk.Stack {
  constructor(scope: Construct, id: string, props: RestoreProps) {
    super(scope, id, props);
    const ownedBucket = (name: string) => new s3.Bucket(this, name, {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL, enforceSSL: true, versioned: true,
      encryption: s3.BucketEncryption.S3_MANAGED,
      removalPolicy: cdk.RemovalPolicy.DESTROY, autoDeleteObjects: true,
      lifecycleRules: [{ expiration: cdk.Duration.days(7), noncurrentVersionExpiration: cdk.Duration.days(7),
        expiredObjectDeleteMarker: false }],
    });
    const staging = ownedBucket('Backup');
    const recovery = ownedBucket('Recovery');
    const worker = new lambda.Function(this, 'CopyVerify', {
      runtime: lambda.Runtime.PYTHON_3_12, handler: 'recovery.handler', memorySize: 1024,
      timeout: cdk.Duration.minutes(15), reservedConcurrentExecutions: 1,
      code: lambda.Code.fromAsset(fileURLToPath(new URL('./t10-restore', import.meta.url)),
        { exclude: ['__pycache__'] }),
      logGroup: new logs.LogGroup(this, 'VerificationLogs', {
        retention: logs.RetentionDays.ONE_WEEK, removalPolicy: cdk.RemovalPolicy.DESTROY,
      }),
      environment: { BACKUP: staging.bucketName, RECOVERY: recovery.bucketName, ACCOUNT: this.account,
        SOURCES: JSON.stringify(props.buckets), PREFIXES: JSON.stringify(sources) },
    });
    for (const [alias, prefixes] of Object.entries(sources)) {
      const arn = `arn:${this.partition}:s3:::${props.buckets[alias]}`;
      worker.addToRolePolicy(new iam.PolicyStatement({
        actions: ['s3:ListBucketVersions'], resources: [arn],
        conditions: { StringEquals: { 's3:prefix': prefixes } },
      }));
      worker.addToRolePolicy(new iam.PolicyStatement({
        actions: ['s3:GetObjectVersion'], resources: prefixes.map(prefix => arn + '/' + prefix + '*'),
      }));
    }
    worker.addPermission('OperatorInvoke', { principal: new iam.ArnPrincipal(props.operatorArn) });
    for (const bucket of [staging, recovery]) {
      worker.addToRolePolicy(new iam.PolicyStatement({
        actions: ['s3:GetObject', 's3:GetObjectVersion', 's3:PutObject'], resources: [bucket.arnForObjects('*')],
      }));
    }
    new cdk.CfnOutput(this, 'CopyFunction', { value: worker.functionName });
    new cdk.CfnOutput(this, 'BackupBucket', { value: staging.bucketName });
    new cdk.CfnOutput(this, 'RecoveryBucket', { value: recovery.bucketName });
  }
}
