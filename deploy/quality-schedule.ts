import { Duration, aws_cloudwatch as cloudwatch, aws_iam as iam } from 'aws-cdk-lib';
import { Construct } from 'constructs';

// Must match runtime/workbench/semantic/quality-schedule.mjs.
export const qualityMetricNamespace = 'SAGE';
export const qualityFailureMetricName = 'QualityRuleFailures';

export interface QualitySchedule { timeUtc: string }

// Daily rule checks of approved revisions inside the Workbench. The lease object lives under semantic/ in the state
// bucket, which the task can already read and write. The task may publish metrics in the SAGE namespace only.
export function qualityScheduleConfig(scope: Construct, taskRole: iam.IRole, schedule: QualitySchedule) {
  const policy = new iam.CfnPolicy(scope, 'QualityMetrics', {
    roles: [taskRole.roleName], policyName: 'sage-quality-metrics',
    policyDocument: new iam.PolicyDocument({ statements: [new iam.PolicyStatement({
      // PutMetricData has no resource-level permissions; the namespace condition limits it.
      actions: ['cloudwatch:PutMetricData'], resources: ['*'],
      conditions: { StringEquals: { 'cloudwatch:namespace': qualityMetricNamespace } },
    })] }),
  });
  return { policy, taskEnvironment: { SAGE_QUALITY_SCHEDULE_UTC: schedule.timeUtc } as Record<string, string> };
}

// Failing error rules of all Contexts in one day of checks. Each Context also has its own series with a ContextId.
export const qualityFailureMetric = () => new cloudwatch.Metric({
  namespace: qualityMetricNamespace, metricName: qualityFailureMetricName, statistic: 'Sum', period: Duration.days(1),
});
