import {
  Duration, aws_cloudwatch as cloudwatch, aws_cloudwatch_actions as actions, aws_dynamodb as dynamodb,
  aws_elasticloadbalancingv2 as elb, aws_sns as sns,
} from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { freshName } from './fresh-config.js';
import type { WorkbenchService } from './workbench.js';
import { qualityFailureMetric } from './quality-schedule.js';

interface WorkbenchAlarmProps {
  workbench: WorkbenchService;
  conversations: dynamodb.ITable;
  sqlWorkgroupName: string;
  topicArn?: string;
  // The Workbench runs daily rule checks and publishes their failures.
  qualityChecks?: boolean;
}

export function workbenchAlarms(scope: Construct, props: WorkbenchAlarmProps) {
  const { workbench: { service, targets, unhealthyAlarm }, conversations, sqlWorkgroupName, topicArn, qualityChecks } = props;
  const period = Duration.minutes(5);
  const operations = [dynamodb.Operation.GET_ITEM, dynamodb.Operation.PUT_ITEM, dynamodb.Operation.UPDATE_ITEM,
    dynamodb.Operation.DELETE_ITEM, dynamodb.Operation.TRANSACT_WRITE_ITEMS];
  const atLeast = cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD;
  const above = cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD;

  const alarms = [unhealthyAlarm, ...([
    { id: 'TargetErrors', name: 'workbench-target-5xx', threshold: 5, comparisonOperator: atLeast, evaluationPeriods: 1,
      metric: targets.metrics.httpCodeTarget(elb.HttpCodeTarget.TARGET_5XX_COUNT, { period }) },
    // Response time is in seconds.
    { id: 'SlowResponses', name: 'workbench-response-time-p95', threshold: 20, comparisonOperator: above, evaluationPeriods: 2,
      metric: targets.metrics.targetResponseTime({ period, statistic: 'p95' }) },
    { id: 'HighCpu', name: 'workbench-cpu', threshold: 80, comparisonOperator: above, evaluationPeriods: 2,
      metric: service.metricCpuUtilization({ period }) },
    { id: 'HighMemory', name: 'workbench-memory', threshold: 85, comparisonOperator: above, evaluationPeriods: 2,
      metric: service.metricMemoryUtilization({ period }) },
    // SUM(METRICS()) ignores operations without data. Adding them up would return no data until all have throttled.
    { id: 'ConversationThrottles', name: 'conversation-table-throttles', threshold: 0, comparisonOperator: above, evaluationPeriods: 1,
      metric: new cloudwatch.MathExpression({ expression: 'SUM(METRICS())', label: 'Throttled requests', period,
        usingMetrics: Object.fromEntries(operations.map(operation => [operation[0].toLowerCase() + operation.slice(1),
          conversations.metric('ThrottledRequests', { statistic: 'Sum', period,
            dimensionsMap: { TableName: conversations.tableName, Operation: operation } })])) }) },
    // Athena has no failure counter. Each finished query publishes one TotalExecutionTime sample with its state.
    { id: 'FailedContextSql', name: 'context-sql-failed-queries', threshold: 5, comparisonOperator: atLeast, evaluationPeriods: 1,
      metric: new cloudwatch.Metric({ namespace: 'AWS/Athena', metricName: 'TotalExecutionTime', statistic: 'SampleCount', period,
        dimensionsMap: { WorkGroup: sqlWorkgroupName, QueryState: 'FAILED', QueryType: 'DML' } }) },
    // An error rule of an approved revision failed its daily check. The log line names the Context and the rules.
    ...(qualityChecks ? [{ id: 'QualityRuleFailures', name: 'quality-rule-failures', threshold: 0, comparisonOperator: above,
      evaluationPeriods: 1, metric: qualityFailureMetric() }] : []),
  ]).map(({ id, name, ...options }) => new cloudwatch.Alarm(scope, id, {
    ...options, alarmName: freshName(scope, name), treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
  }))];
  if (topicArn) {
    const action = new actions.SnsAction(sns.Topic.fromTopicArn(scope, 'AlarmTopic', topicArn));
    for (const alarm of alarms) {
      alarm.addAlarmAction(action);
      alarm.addOkAction(action);
    }
  }
}
