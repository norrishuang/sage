import { RemovalPolicy, aws_dynamodb as dynamodb, aws_iam as iam } from 'aws-cdk-lib';
import { Construct } from 'constructs';

export interface RateLimits { askPerMinute: number; sqlPerMinute: number }

// Conversation state and per-user limits, shared by the Workbench tasks.
export function conversationConfig(scope: Construct, taskRole: iam.IRole, rateLimits: RateLimits) {
  const table = new dynamodb.Table(scope, 'Conversations', {
    partitionKey: { name: 'id', type: dynamodb.AttributeType.STRING },
    timeToLiveAttribute: 'expiresAt',
    billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
    // No point-in-time recovery: items hold user questions and expire after 15 minutes.
    pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: false },
    encryption: dynamodb.TableEncryption.AWS_MANAGED,
    removalPolicy: RemovalPolicy.RETAIN,
  });
  // The access is a separate policy with its own logical ID, so it can change without touching the task role.
  const policy = new iam.CfnPolicy(scope, 'ConversationAccess', {
    roles: [taskRole.roleName], policyName: 'sage-conversations',
    policyDocument: new iam.PolicyDocument({ statements: [new iam.PolicyStatement({
      actions: ['dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:UpdateItem', 'dynamodb:DeleteItem',
        'dynamodb:ConditionCheckItem'],
      resources: [table.tableArn],
    })] }),
  });
  return { table, policy, taskEnvironment: {
    SAGE_CONVERSATION_TABLE: table.tableName, SAGE_RATE_LIMIT_JSON: JSON.stringify(rateLimits),
  } as Record<string, string> };
}
