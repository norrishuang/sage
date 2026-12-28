import * as cdk from 'aws-cdk-lib';
import { aws_s3 as s3, aws_secretsmanager as sm, aws_iam as iam } from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { bucketRemoval, dataRemoval, freshDns, freshName } from './fresh-config.js';
import { vocbenchHost, vocbenchPort } from './vocbench.js';

export const vocbenchFixture = {
  domainId: 'replenishment', plant: 'EAST', candidateId: 'ontology', project: 'sage-t5-replenishment-east',
  baseIri: 'https://example.invalid/sage/t5/replenishment/east',
};
export const vocbenchUsers = {
  editor: { email: 'sage-t5-editor@example.invalid', passwordEnv: 'SAGE_T5_ST_EDITOR_PASSWORD' },
  reviewer: { email: 'sage-t5-reviewer@example.invalid', passwordEnv: 'SAGE_T5_ST_REVIEWER_PASSWORD' },
  sealer: { email: 'sage-t5-sealer@example.invalid', passwordEnv: 'SAGE_T5_ST_SEALER_PASSWORD' },
  bootstrap: { email: 'sage-t5-bootstrap@example.invalid', passwordEnv: 'SAGE_T5_ST_BOOTSTRAP_PASSWORD' },
};
type T5User = keyof typeof vocbenchUsers;
const t5ApplicationUsers = ['editor', 'reviewer', 'sealer'] as const;
const exportName = (name: string, scope?: Construct) => scope ? freshName(scope, 'SageT5Credentials:' + name) : 'SageT5Credentials:' + name;
export const vocbenchSecretArn = (role: T5User, scope?: Construct) => cdk.Fn.importValue(exportName(role, scope));

export class VocBenchIdentitiesStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: cdk.StackProps) {
    super(scope, id, props);
    for (const role of Object.keys(vocbenchUsers) as T5User[]) {
      const secret = new sm.Secret(this, role, {
        secretName: freshName(this, 'sage/t5/vocbench/' + role),
        description: 'Independent SAGE T5 VocBench ' + role + ' identity',
        generateSecretString: {
          secretStringTemplate: '{}', generateStringKey: 'password', passwordLength: 48, excludePunctuation: true,
        },
        removalPolicy: dataRemoval(this),
      });
      new cdk.CfnOutput(this, role + 'Arn', { value: secret.secretArn, exportName: exportName(role, this) });
    }

    const bucket = new s3.Bucket(this, 'Artifacts', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true, versioned: true, encryption: s3.BucketEncryption.S3_MANAGED,
      ...bucketRemoval(this),
    });
    new cdk.CfnOutput(this, 'ArtifactBucket', { value: bucket.bucketName, exportName: exportName('Bucket', this) });
  }
}

export interface VocBenchWorkspace {
  editor: string;
  reviewer: string;
  baseIri: string;
}

export function vocbenchUpstreamEnvironment(issuer: string, bootstrap = false, construct?: Construct,
  workspace: VocBenchWorkspace = { editor: 'editor-east', reviewer: 'reviewer-east', baseIri: vocbenchFixture.baseIri }) {
  const roles = bootstrap ? [...t5ApplicationUsers, 'bootstrap'] as const : t5ApplicationUsers;
  const { baseIri, ...scope } = vocbenchFixture;
  return {
    SAGE_T5_ST_URL: `http://${construct ? freshDns(construct, vocbenchHost) : vocbenchHost}:${vocbenchPort}`,
    SAGE_T5_ST_PROJECTS_JSON: JSON.stringify([{ ...vocbenchFixture, baseIri: workspace.baseIri }]),
    SAGE_T5_ST_IDENTITIES_JSON: JSON.stringify([
      { issuer, subject: workspace.editor, role: 'editor', ...vocbenchUsers.editor },
      { issuer, subject: workspace.reviewer, role: 'reviewer', ...vocbenchUsers.reviewer },
    ]),
    SAGE_T5_ST_SEALER_JSON: JSON.stringify(vocbenchUsers.sealer),
    SAGE_T5_WORKSPACES_JSON: JSON.stringify([scope]),
    ...(bootstrap ? { SAGE_T5_ST_BOOTSTRAP_JSON: JSON.stringify(vocbenchUsers.bootstrap) } : {}),
    ...Object.fromEntries(roles.map(role => [
      `T5_SECRET_ARN_${vocbenchUsers[role].passwordEnv}`, vocbenchSecretArn(role, construct),
    ])),
  };
}

export function ontologyServiceConfig(stack: cdk.Stack, issuer: string, taskRole: iam.IRole, workspace?: VocBenchWorkspace) {
  const bucketName = cdk.Fn.importValue(exportName('Bucket', stack));
  const bucket = s3.Bucket.fromBucketName(stack, 'T5ArtifactBucket', bucketName);
  // The T4 task role is imported as immutable. Manage only this separate policy in SageDomains.
  const policy = new iam.CfnPolicy(stack, 'T5DomainRuntimePolicy', {
    policyName: 'sage-t5-domain-runtime',
    roles: [taskRole.roleName],
    policyDocument: new iam.PolicyDocument({
      statements: [
        new iam.PolicyStatement({
          actions: ['secretsmanager:GetSecretValue', 'secretsmanager:DescribeSecret'],
          resources: t5ApplicationUsers.map(role => vocbenchSecretArn(role, stack)),
        }),
        new iam.PolicyStatement({
          actions: ['s3:GetObject', 's3:PutObject'], resources: [bucket.arnForObjects('t5/*')],
        }),
      ],
    }),
  });
  return { policy, taskEnvironment: { ...vocbenchUpstreamEnvironment(issuer, false, stack, workspace), SAGE_T5_BUCKET: bucketName } };
}
