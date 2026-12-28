import * as cdk from 'aws-cdk-lib';
import { aws_iam as iam, aws_s3 as s3 } from 'aws-cdk-lib';
import { Construct } from 'constructs';

// The Workbench of the lightweight topology owns its state bucket and task role.
// In the advanced topology both come from the Sources stack.
export function workbenchFoundation(scope: Construct) {
  const stack = cdk.Stack.of(scope);
  const bucket = new s3.Bucket(scope, 'State', {
    blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
    encryption: s3.BucketEncryption.S3_MANAGED,
    enforceSSL: true,
    versioned: true,
    removalPolicy: cdk.RemovalPolicy.RETAIN,
    // Only query results expire. Semantic revisions under semantic/ are kept.
    lifecycleRules: ['semantic-results/', 'context-sql-results/'].map(prefix => ({
      prefix, expiration: cdk.Duration.days(14), noncurrentVersionExpiration: cdk.Duration.days(7),
      abortIncompleteMultipartUploadAfter: cdk.Duration.days(1),
    })),
  });
  const taskRole = new iam.Role(scope, 'TaskRole', {
    assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com', {
      conditions: {
        StringEquals: { 'aws:SourceAccount': stack.account },
        ArnLike: { 'aws:SourceArn': stack.formatArn({ service: 'ecs', resource: '*' }) },
      },
    }),
  });
  return { bucket, taskRole };
}

// Lets the Workbench send Playground turns to the AgentCore Context agent.
export function contextAgentConfig(scope: Construct, role: iam.IRole, runtimeArn: string) {
  const qualifier = 'WEB';
  const policy = new iam.CfnPolicy(scope, 'ContextAgentAccess', {
    policyName: 'sage-context-agent', roles: [role.roleName],
    policyDocument: new iam.PolicyDocument({ statements: [new iam.PolicyStatement({
      actions: ['bedrock-agentcore:InvokeAgentRuntime'],
      resources: [runtimeArn, runtimeArn + '/runtime-endpoint/' + qualifier],
    })] }),
  });
  return { policy, taskEnvironment: {
    AWS_REGION: cdk.Stack.of(scope).region, SAGE_AGENTCORE_ARN: runtimeArn,
    SAGE_AGENTCORE_QUALIFIER: qualifier, SAGE_T9_MODE: 'active',
  } as Record<string, string> };
}
