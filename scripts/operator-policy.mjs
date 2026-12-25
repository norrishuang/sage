import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [account, region = 'cn-northwest-1', destination = '.sage-local/iam'] = process.argv.slice(2);
if (!/^\d{12}$/.test(account ?? '') || !['cn-northwest-1', 'cn-north-1'].includes(region)) {
  throw new Error('Usage: node scripts/operator-policy.mjs ACCOUNT_ID [CHINA_REGION] [OUTPUT_DIR]');
}
const allow = (Action, Resource, Condition) => ({
  Effect: 'Allow', Action, Resource, ...(Condition ? { Condition } : {}),
});
const arn = (service, resource) => `arn:aws-cn:${service}:${region}:${account}:${resource}`;
const bucket = `arn:aws-cn:s3:::sage-data-${account}-${region}`;
const glue = [
  arn('glue', 'catalog'),
  arn('glue', 'database/replenishment_poc'),
  arn('glue', 'table/replenishment_poc/*'),
];
const qualifier = 'hnb659fds';
const bootRole = purpose => `arn:aws-cn:iam::${account}:role/cdk-${qualifier}-${purpose}-role-${account}-${region}`;
const bootRoles = ['deploy', 'file-publishing', 'image-publishing', 'lookup', 'cfn-exec'].map(bootRole);
const bootPolicies = {
  lookup: 'arn:aws-cn:iam::aws:policy/ReadOnlyAccess',
  'cfn-exec': 'arn:aws-cn:iam::aws:policy/AdministratorAccess',
};
const bootRegion = { StringEquals: { 'aws:RequestedRegion': region } };
const bootstrap = [
  allow(['cloudformation:DescribeStacks', 'cloudformation:DescribeStackEvents', 'cloudformation:ListStackResources',
    'cloudformation:GetTemplate', 'cloudformation:CreateChangeSet', 'cloudformation:DescribeChangeSet',
    'cloudformation:ExecuteChangeSet', 'cloudformation:DeleteChangeSet', 'cloudformation:CreateStack',
    'cloudformation:UpdateStack', 'cloudformation:DeleteStack', 'cloudformation:UpdateTerminationProtection'],
    arn('cloudformation', 'stack/CDKToolkit/*')),
  allow(['cloudformation:ValidateTemplate', 'cloudformation:GetTemplateSummary'], '*', bootRegion),
  allow(['s3:CreateBucket', 's3:DeleteBucket', 's3:ListBucket', 's3:ListBucketVersions',
    's3:GetBucketLocation', 's3:GetBucketAcl', 's3:PutBucketAcl', 's3:GetBucketPolicy',
    's3:PutBucketPolicy', 's3:DeleteBucketPolicy', 's3:GetBucketPublicAccessBlock', 's3:PutBucketPublicAccessBlock',
    's3:GetBucketOwnershipControls', 's3:PutBucketOwnershipControls', 's3:GetBucketVersioning',
    's3:PutBucketVersioning', 's3:GetEncryptionConfiguration', 's3:PutEncryptionConfiguration',
    's3:GetLifecycleConfiguration', 's3:PutLifecycleConfiguration', 's3:GetBucketTagging', 's3:PutBucketTagging'],
    `arn:aws-cn:s3:::cdk-${qualifier}-assets-${account}-${region}`),
  allow(['ecr:CreateRepository', 'ecr:DescribeRepositories', 'ecr:DeleteRepository', 'ecr:TagResource',
    'ecr:UntagResource', 'ecr:ListTagsForResource', 'ecr:GetRepositoryPolicy', 'ecr:SetRepositoryPolicy',
    'ecr:DeleteRepositoryPolicy', 'ecr:GetLifecyclePolicy', 'ecr:PutLifecyclePolicy', 'ecr:DeleteLifecyclePolicy',
    'ecr:PutImageTagMutability', 'ecr:PutImageScanningConfiguration'],
    arn('ecr', `repository/cdk-${qualifier}-container-assets-${account}-${region}`)),
  allow(['ssm:GetParameter', 'ssm:GetParameters', 'ssm:PutParameter', 'ssm:DeleteParameter',
    'ssm:AddTagsToResource', 'ssm:RemoveTagsFromResource', 'ssm:ListTagsForResource'],
    arn('ssm', `parameter/cdk-bootstrap/${qualifier}/version`)),
  allow(['iam:CreateRole', 'iam:GetRole', 'iam:DeleteRole', 'iam:UpdateAssumeRolePolicy', 'iam:UpdateRole',
    'iam:UpdateRoleDescription', 'iam:TagRole', 'iam:UntagRole', 'iam:ListRoleTags', 'iam:ListRolePolicies',
    'iam:ListAttachedRolePolicies', 'iam:GetRolePolicy'],
    bootRoles),
  allow(['iam:PutRolePolicy', 'iam:DeleteRolePolicy'], bootRoles.filter(role => role !== bootRole('cfn-exec'))),
  ...Object.entries(bootPolicies).map(([purpose, policy]) =>
    allow(['iam:AttachRolePolicy', 'iam:DetachRolePolicy'], bootRole(purpose),
      { ArnEquals: { 'iam:PolicyARN': policy } })),
];
const output = {
  'bootstrap.json': bootstrap,
  'lf-table-owner-grant.json': [allow('lakeformation:GrantPermissions', '*', bootRegion)],
  'cdk-roles.json': [
    allow('sts:AssumeRole', ['deploy', 'file-publishing', 'image-publishing', 'lookup']
      .map(purpose => `arn:aws-cn:iam::${account}:role/cdk-hnb659fds-${purpose}-role-${account}-${region}`)),
  ],
  'seed-data.json': [
    allow(['cloudformation:DescribeStacks'], ['SageData', 'SageRuntime']
      .map(stack => arn('cloudformation', 'stack/' + stack + '/*'))),
    allow(['athena:StartQueryExecution', 'athena:GetQueryExecution', 'athena:GetQueryResults',
      'athena:StopQueryExecution', 'athena:GetWorkGroup'], arn('athena', 'workgroup/sage-seed')),
    allow(['glue:GetDatabase', 'glue:GetTables', 'glue:GetTable', 'glue:CreateTable', 'glue:GetPartitions',
      'glue:GetPartition', 'glue:BatchGetPartition'], glue),
    allow(['s3:GetBucketLocation', 's3:ListBucketMultipartUploads'], bucket),
    allow('s3:ListBucket', bucket, { StringLike: { 's3:prefix': ['data/*', 'results/sage-seed/*'] } }),
    allow(['s3:GetObject', 's3:PutObject', 's3:AbortMultipartUpload', 's3:ListMultipartUploadParts'],
      [bucket + '/data/*', bucket + '/results/sage-seed/*']),
  ],
  'session-access.json': [
    allow('ssm:StartSession', arn('ec2', 'instance/*'), { StringEquals: { 'ssm:resourceTag/SageSessionConnector': 'true' } }),
    allow('ssm:StartSession', `arn:aws-cn:ssm:${region}::document/AWS-StartPortForwardingSessionToRemoteHost`),
    allow('ssmmessages:OpenDataChannel', arn('ssm', 'session/${aws:username}-*')),
    allow(['ssm:TerminateSession', 'ssm:ResumeSession'], arn('ssm', 'session/${aws:username}-*')),
  ],
};
mkdirSync(destination, { recursive: true, mode: 0o700 });
for (const [file, Statement] of Object.entries(output)) {
  const policy = { Version: '2012-10-17', Statement };
  writeFileSync(join(destination, file), JSON.stringify(policy, null, 2) + '\n', { mode: 0o600 });
  console.log(join(destination, file), JSON.stringify(policy).length, 'characters without formatting');
}
