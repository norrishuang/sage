import * as cdk from 'aws-cdk-lib';
import { aws_backup as backup, aws_iam as iam, aws_lambda as lambda, aws_logs as logs } from 'aws-cdk-lib';
import { fileURLToPath } from 'node:url';

const app = new cdk.App();
const account = process.env.CDK_DEFAULT_ACCOUNT;
const region = 'cn-northwest-1';
if (!account || process.env.CDK_DEFAULT_REGION !== region) throw new Error('Use the Ningxia CDK environment.');
const filesystems = Object.fromEntries(['extensions', 'vocbench'].map(name => {
  const id: unknown = app.node.tryGetContext(name);
  if (typeof id !== 'string' || !/^fs-[a-f0-9]+$/.test(id)) throw new Error('Missing file system for ' + name);
  return [name, id];
}));
if (filesystems.extensions === filesystems.vocbench) throw new Error('Expected distinct source file systems.');
const stack = new cdk.Stack(app, 'SageT10RestoreEfs', { env: { account, region } });
const operatorArn: unknown = app.node.tryGetContext('operatorArn');
if (typeof operatorArn !== 'string' || !new RegExp('^arn:aws-cn:iam::' + account + ':(user|role)/[a-zA-Z0-9_+=,.@/-]+$').test(operatorArn)) {
  throw new Error('Expected the Ningxia operator IAM ARN.');
}
const vault = new backup.CfnBackupVault(stack, 'Vault', { backupVaultName: 'sage-t10-restore' });
const serviceRole = new iam.Role(stack, 'BackupServiceRole', {
  assumedBy: new iam.ServicePrincipal('backup.amazonaws.com'),
});
for (const suffix of ['Backup', 'Restores']) {
  serviceRole.addManagedPolicy(iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSBackupServiceRolePolicyFor' + suffix));
}
const worker = new lambda.Function(stack, 'Jobs', {
  runtime: lambda.Runtime.PYTHON_3_12, handler: 'efs_jobs.handler', memorySize: 256,
  timeout: cdk.Duration.seconds(35), reservedConcurrentExecutions: 1,
  code: lambda.Code.fromAsset(fileURLToPath(new URL('../deploy/t10-restore', import.meta.url)), { exclude: ['__pycache__'] }),
  logGroup: new logs.LogGroup(stack, 'Logs', { retention: logs.RetentionDays.ONE_WEEK, removalPolicy: cdk.RemovalPolicy.DESTROY }),
  environment: { VAULT: vault.ref, SERVICE_ROLE: serviceRole.roleArn,
    SOURCE_FILE_SYSTEMS: JSON.stringify(filesystems) },
});
const fs = (id: string) => stack.formatArn({
  service: 'elasticfilesystem', resource: 'file-system', resourceName: id, arnFormat: cdk.ArnFormat.SLASH_RESOURCE_NAME,
});
worker.addPermission('OperatorInvoke', { principal: new iam.ArnPrincipal(operatorArn) });
worker.addToRolePolicy(new iam.PolicyStatement({
  actions: ['iam:PassRole'], resources: [serviceRole.roleArn],
  conditions: { StringEquals: { 'iam:PassedToService': 'backup.amazonaws.com' } },
}));
worker.addToRolePolicy(new iam.PolicyStatement({
  actions: ['backup:StartBackupJob', 'backup:GetRecoveryPointRestoreMetadata', 'backup:DeleteRecoveryPoint'],
  resources: [vault.attrBackupVaultArn, ...Object.values(filesystems).map(fs),
    stack.formatArn({ service: 'backup', resource: 'recovery-point', resourceName: '*',
      arnFormat: cdk.ArnFormat.COLON_RESOURCE_NAME })],
}));
worker.addToRolePolicy(new iam.PolicyStatement({
  actions: ['backup:GetSupportedResourceTypes', 'backup:DescribeBackupJob', 'backup:DescribeRestoreJob',
    'backup:StartRestoreJob'], resources: ['*'], conditions: { StringEquals: { 'aws:RequestedRegion': region } },
}));
worker.addToRolePolicy(new iam.PolicyStatement({
  actions: ['elasticfilesystem:DescribeFileSystems', 'elasticfilesystem:DeleteFileSystem'],
  resources: [fs('*')], conditions: { StringEquals: { 'aws:RequestedRegion': region } },
}));
worker.addToRolePolicy(new iam.PolicyStatement({
  effect: iam.Effect.DENY, actions: ['elasticfilesystem:DeleteFileSystem'],
  resources: Object.values(filesystems).map(fs),
}));
serviceRole.addToPolicy(new iam.PolicyStatement({
  effect: iam.Effect.DENY,
  actions: ['elasticfilesystem:DeleteFileSystem', 'elasticfilesystem:UpdateFileSystem',
    'elasticfilesystem:PutFileSystemPolicy', 'elasticfilesystem:DeleteFileSystemPolicy',
    'elasticfilesystem:ClientWrite', 'elasticfilesystem:TagResource', 'elasticfilesystem:UntagResource'],
  resources: Object.values(filesystems).map(fs),
}));
new cdk.CfnOutput(stack, 'CopyFunction', { value: worker.functionName });
new cdk.CfnOutput(stack, 'VaultName', { value: vault.ref });
