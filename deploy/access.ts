import * as cdk from 'aws-cdk-lib';
import { aws_athena as athena, aws_iam as iam } from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { freshName } from './fresh-config.js';

export interface AccessGroup {
  id: string;
  idpGroups: string[];
  grants: { role: string; domainId: string; plants: string[] }[];
}

export interface AccessGroupProps {
  groups: AccessGroup[];
  taskRole: iam.IRole;
  bucketName: string;
  databases: string[];
  scanLimitBytes: number;
  groupsClaim: string;
}

const resultPrefix = 'context-sql-results/';

// One IAM role and one Athena workgroup per access group. Lake Formation grants for these roles are
// managed at runtime from approved semantic models (runtime/workbench/authz/lake-formation-sync.mjs).
export function accessGroupConfig(scope: Construct, props: AccessGroupProps) {
  const stack = cdk.Stack.of(scope);
  const { groups, taskRole, bucketName, databases, scanLimitBytes, groupsClaim } = props;
  const bucketArn = stack.formatArn({ service: 's3', region: '', account: '', resource: bucketName });
  const glueArn = (resource: string, name?: string) => stack.formatArn({ service: 'glue', resource, resourceName: name,
    arnFormat: cdk.ArnFormat.SLASH_RESOURCE_NAME });
  const region = { StringEquals: { 'aws:RequestedRegion': stack.region } };

  const entries = groups.map(group => {
    const suffix = group.id.split('-').map(part => part[0].toUpperCase() + part.slice(1)).join('');
    const workgroupName = freshName(scope, 'sage-sql-' + group.id);
    const prefix = resultPrefix + group.id + '/';
    new athena.CfnWorkGroup(scope, 'AccessWorkgroup' + suffix, {
      name: workgroupName, recursiveDeleteOption: true,
      workGroupConfiguration: {
        enforceWorkGroupConfiguration: true, publishCloudWatchMetricsEnabled: true,
        bytesScannedCutoffPerQuery: scanLimitBytes,
        engineVersion: { selectedEngineVersion: 'Athena engine version 3' },
        resultConfiguration: { outputLocation: 's3://' + bucketName + '/' + prefix,
          encryptionConfiguration: { encryptionOption: 'SSE_S3' } },
      },
    });
    const role = new iam.Role(scope, 'AccessRole' + suffix, {
      roleName: freshName(scope, 'sage-data-' + group.id),
      description: 'SAGE data access for access group ' + group.id,
      maxSessionDuration: cdk.Duration.hours(1),
      assumedBy: new iam.ArnPrincipal(taskRole.roleArn).withSessionTags(),
    });
    // The Workbench names the end user as SourceIdentity on every session.
    role.assumeRolePolicy!.addStatements(new iam.PolicyStatement({
      principals: [new iam.ArnPrincipal(taskRole.roleArn)], actions: ['sts:SetSourceIdentity'],
    }));
    role.addToPolicy(new iam.PolicyStatement({
      actions: ['athena:StartQueryExecution', 'athena:GetQueryExecution', 'athena:GetQueryResults',
        'athena:StopQueryExecution', 'athena:GetWorkGroup'],
      resources: [stack.formatArn({ service: 'athena', resource: 'workgroup', resourceName: workgroupName,
        arnFormat: cdk.ArnFormat.SLASH_RESOURCE_NAME })],
    }));
    role.addToPolicy(new iam.PolicyStatement({ actions: ['lakeformation:GetDataAccess'], resources: ['*'], conditions: region }));
    role.addToPolicy(new iam.PolicyStatement({
      // Domains and their databases are managed at runtime; Lake Formation grants decide what each group reads.
      actions: ['glue:GetDatabase', 'glue:GetTable', 'glue:GetTables', 'glue:GetPartitions'],
      resources: [glueArn('catalog'), glueArn('database', '*'), glueArn('table', '*/*')],
    }));
    role.addToPolicy(new iam.PolicyStatement({
      actions: ['s3:GetObject', 's3:PutObject', 's3:AbortMultipartUpload', 's3:ListMultipartUploadParts'],
      resources: [bucketArn + '/' + prefix + '*'],
    }));
    role.addToPolicy(new iam.PolicyStatement({ actions: ['s3:GetBucketLocation'], resources: [bucketArn] }));
    role.addToPolicy(new iam.PolicyStatement({
      actions: ['s3:ListBucket'], resources: [bucketArn], conditions: { StringLike: { 's3:prefix': [prefix + '*'] } },
    }));
    return { ...group, role, workgroupName };
  });

  const policy = new iam.CfnPolicy(scope, 'AccessGroupManagement', {
    roles: [taskRole.roleName], policyName: 'sage-access-groups',
    policyDocument: new iam.PolicyDocument({ statements: [
      new iam.PolicyStatement({
        actions: ['sts:AssumeRole', 'sts:SetSourceIdentity', 'sts:TagSession'],
        resources: entries.map(entry => entry.role.roleArn),
      }),
      new iam.PolicyStatement({
        actions: ['lakeformation:CreateDataCellsFilter', 'lakeformation:UpdateDataCellsFilter',
          'lakeformation:DeleteDataCellsFilter', 'lakeformation:GetDataCellsFilter', 'lakeformation:ListDataCellsFilter',
          'lakeformation:GrantPermissions', 'lakeformation:RevokePermissions', 'lakeformation:BatchGrantPermissions',
          'lakeformation:BatchRevokePermissions', 'lakeformation:ListPermissions'],
        resources: ['*'], conditions: region,
      }),
    ] }),
  });

  return {
    policy,
    roles: entries.map(entry => entry.role),
    taskEnvironment: {
      SAGE_OIDC_GROUPS_CLAIM: groupsClaim,
      SAGE_ACCESS_GROUPS_JSON: stack.toJsonString(entries.map(({ id, idpGroups, grants, role, workgroupName }) =>
        ({ id, idpGroups, grants, roleArn: role.roleArn, workgroup: workgroupName }))),
    } as Record<string, string>,
  };
}
