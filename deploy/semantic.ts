import * as cdk from 'aws-cdk-lib';
import { aws_athena as athena, aws_iam as iam, aws_lakeformation as lake } from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { freshName } from './fresh-config.js';

export interface SemanticScope { id: string; label: string; column: string }
export interface SemanticDomain { id: string; databases: string[]; scopes?: SemanticScope[] }

export interface SemanticServiceProps {
  taskRole: iam.IRole;
  bucketName: string;
  domains: SemanticDomain[];
  scanLimitBytes: number;
  baseIri: string;
  graphUrl?: string;
  // S3 locations of tables that are not registered with Lake Formation, as bucket ARNs with optional prefixes.
  dataLocations?: string[];
  model?: { model: string; baseUrl?: string };
  // Allows the Playground to send query result rows to the model to phrase answers.
  answerWithModel?: boolean;
  // With access groups, the Workbench grants group roles row and column access, so it needs grant options.
  grantable?: boolean;
}

const statePrefix = 'semantic/';
const managedPrefixes = [statePrefix, 'admin/', 'documents/'];
const resultPrefix = 'semantic-results/';
const sqlResultPrefix = 'context-sql-results/';

// Grants the Workbench task read access to the configured Glue databases for scanning and profiling.
export function semanticServiceConfig(scope: Construct, props: SemanticServiceProps) {
  const stack = cdk.Stack.of(scope);
  const { taskRole, bucketName, domains, scanLimitBytes, baseIri, graphUrl, dataLocations = [], model, answerWithModel, grantable } = props;
  const databases = [...new Set(domains.flatMap(domain => domain.databases))];
  const bucketArn = stack.formatArn({ service: 's3', region: '', account: '', resource: bucketName });
  const workgroupName = freshName(scope, 'sage-semantic');
  // Agent SQL from MCP execute_sql runs in its own workgroup so its cost and audit stay separate from scans.
  const sqlWorkgroupName = freshName(scope, 'sage-context-sql');
  const defineWorkgroup = (id: string, name: string, prefix: string) => new athena.CfnWorkGroup(scope, id, {
    name, recursiveDeleteOption: true,
    workGroupConfiguration: {
      enforceWorkGroupConfiguration: true,
      publishCloudWatchMetricsEnabled: true,
      bytesScannedCutoffPerQuery: scanLimitBytes,
      engineVersion: { selectedEngineVersion: 'Athena engine version 3' },
      resultConfiguration: {
        outputLocation: 's3://' + bucketName + '/' + prefix,
        encryptionConfiguration: { encryptionOption: 'SSE_S3' },
      },
    },
  });
  const workgroup = defineWorkgroup('SemanticWorkgroup', workgroupName, resultPrefix);
  const sqlWorkgroup = defineWorkgroup('ContextSqlWorkgroup', sqlWorkgroupName, sqlResultPrefix);
  const glueArn = (resource: string, name?: string) => stack.formatArn({ service: 'glue', resource, resourceName: name,
    arnFormat: cdk.ArnFormat.SLASH_RESOURCE_NAME });
  const statements = [
    // Administrators attach any Glue database in the account from the Workbench; Lake Formation decides
    // which metadata and data the role can actually read.
    new iam.PolicyStatement({
      actions: ['glue:GetDatabase', 'glue:GetDatabases', 'glue:GetTable', 'glue:GetTables', 'glue:GetPartitions'],
      resources: [glueArn('catalog'), glueArn('database', '*'), glueArn('table', '*/*')],
    }),
    new iam.PolicyStatement({
      actions: ['lakeformation:GetDataLakeSettings', 'lakeformation:ListPermissions', 'lakeformation:GrantPermissions',
        'lakeformation:RevokePermissions', 'lakeformation:BatchGrantPermissions', 'lakeformation:BatchRevokePermissions',
        'lakeformation:DescribeResource', 'lakeformation:ListResources'],
      resources: ['*'], conditions: { StringEquals: { 'aws:RequestedRegion': stack.region } },
    }),
    new iam.PolicyStatement({
      actions: ['athena:StartQueryExecution', 'athena:GetQueryExecution', 'athena:GetQueryResults',
        'athena:StopQueryExecution', 'athena:GetWorkGroup'],
      resources: [workgroupName, sqlWorkgroupName].map(name => stack.formatArn({ service: 'athena',
        resource: 'workgroup', resourceName: name, arnFormat: cdk.ArnFormat.SLASH_RESOURCE_NAME })),
    }),
    new iam.PolicyStatement({
      actions: ['lakeformation:GetDataAccess'], resources: ['*'],
      conditions: { StringEquals: { 'aws:RequestedRegion': stack.region } },
    }),
    new iam.PolicyStatement({
      actions: ['s3:GetObject', 's3:PutObject'],
      // semantic/: model lifecycle; admin/: managed domains, sources and grants; documents/: SOP and glossary revisions.
      resources: managedPrefixes.map(prefix => bucketArn + '/' + prefix + '*'),
    }),
    new iam.PolicyStatement({
      actions: ['s3:GetObject', 's3:PutObject', 's3:AbortMultipartUpload', 's3:ListMultipartUploadParts'],
      resources: [bucketArn + '/' + resultPrefix + '*', bucketArn + '/' + sqlResultPrefix + '*'],
    }),
    new iam.PolicyStatement({ actions: ['s3:GetBucketLocation'], resources: [bucketArn] }),
    new iam.PolicyStatement({
      actions: ['s3:ListBucket'], resources: [bucketArn],
      conditions: { StringLike: { 's3:prefix': [...managedPrefixes, resultPrefix, sqlResultPrefix].map(prefix => prefix + '*') } },
    }),
  ];
  for (const location of dataLocations) {
    const [bucket, ...prefix] = location.replace(/^arn:aws-cn:s3:::/, '').split('/');
    const path = prefix.join('/');
    statements.push(new iam.PolicyStatement({ actions: ['s3:GetObject'],
      resources: ['arn:aws-cn:s3:::' + bucket + '/' + (path ? path.replace(/\/?$/, '/') : '') + '*'] }));
    statements.push(new iam.PolicyStatement({ actions: ['s3:GetBucketLocation'], resources: ['arn:aws-cn:s3:::' + bucket] }));
    statements.push(new iam.PolicyStatement({ actions: ['s3:ListBucket'],
      resources: ['arn:aws-cn:s3:::' + bucket],
      ...(path ? { conditions: { StringLike: { 's3:prefix': [path.replace(/\/?$/, '/') + '*'] } } } : {}) }));
  }
  const policy = new iam.CfnPolicy(scope, 'SemanticCatalogAccess', {
    roles: [taskRole.roleName], policyName: 'sage-semantic-catalog',
    policyDocument: new iam.PolicyDocument({ statements }),
  });

  // The CloudFormation execution role must be a Lake Formation administrator to grant these.
  const principal = { dataLakePrincipalIdentifier: taskRole.roleArn };
  const permissions = databases.flatMap((name, index) => [
    new lake.CfnPrincipalPermissions(scope, 'SemanticDatabaseDescribe' + index, {
      principal, resource: { database: { catalogId: stack.account, name } },
      permissions: ['DESCRIBE'], permissionsWithGrantOption: grantable ? ['DESCRIBE'] : [],
    }),
    new lake.CfnPrincipalPermissions(scope, 'SemanticTableRead' + index, {
      principal, resource: { table: { catalogId: stack.account, databaseName: name, tableWildcard: {} } },
      permissions: ['DESCRIBE', 'SELECT'], permissionsWithGrantOption: grantable ? ['DESCRIBE', 'SELECT'] : [],
    }),
  ]);

  return {
    policy, permissions, workgroup, sqlWorkgroup,
    taskEnvironment: {
      SAGE_SEMANTIC_BUCKET: bucketName,
      SAGE_WORKBENCH_ROLE_ARN: taskRole.roleArn,
      SAGE_AWS_ACCOUNT_ID: stack.account,
      SAGE_DEPLOYMENT_MODE: stack.node.tryGetContext('sageLightweightDeployment') === true ? 'lightweight' : 'advanced',
      SAGE_SEMANTIC_WORKGROUP: workgroupName,
      SAGE_CONTEXT_SQL_WORKGROUP: sqlWorkgroupName,
      SAGE_SEMANTIC_BASE_IRI: baseIri.replace(/\/?$/, '/'),
      SAGE_SEMANTIC_DOMAINS_JSON: JSON.stringify(Object.fromEntries(domains.map(({ id, databases: names, scopes = [] }) =>
        [id, { databases: names, scopes }]))),
      ...(graphUrl ? { SAGE_SEMANTIC_GRAPH_URL: graphUrl } : {}),
      ...(answerWithModel ? { SAGE_SEMANTIC_ANSWER_WITH_MODEL: 'true' } : {}),
      ...(model ? { SAGE_SEMANTIC_MODEL: model.model, ...(model.baseUrl ? { SAGE_SEMANTIC_MODEL_BASE_URL: model.baseUrl } : {}) } : {}),
    } as Record<string, string>,
  };
}
