import * as cdk from 'aws-cdk-lib';
import { aws_iam as iam, aws_kms as kms, aws_logs as logs, aws_servicediscovery as discovery, custom_resources as cr } from 'aws-cdk-lib';
import { SageData, SageRuntime } from '../deploy/stacks.js';
import { SageExtensions } from '../deploy/extensions.js';
import { WorkbenchService } from '../deploy/workbench.js';
import { freshDns, freshName } from '../deploy/fresh-config.js';
import { SourcesStack, sourcesServiceConfig } from '../deploy/sources.js';
import { VocBenchIdentitiesStack, ontologyServiceConfig } from '../deploy/vocbench-identities.js';
import { VocBenchInitializationStack } from '../deploy/workbench-image.js';
import { VocBenchStack } from '../deploy/vocbench.js';
import { QualityStack, qualityServiceEnvironment } from '../deploy/quality.js';
import { MetricsStack, metricsSecurityExport, metricsServiceEnvironment } from '../deploy/metrics.js';
import { ReleaseStack, releaseServiceConfig } from '../deploy/release.js';
import { SupplyStack, askServiceConfig } from '../deploy/supply.js';

const app = new cdk.App();
const namespace = app.node.tryGetContext('sageFreshNamespace');
if (typeof namespace !== 'string' || !/^sage-[a-z][a-z0-9]{2,9}$/.test(namespace)) {
  throw new Error('Provide a dedicated sage- namespace with a 3 to 10 character lowercase suffix.');
}
if (process.env.AWS_REGION !== 'cn-northwest-1' || !/^\d{12}$/.test(process.env.CDK_DEFAULT_ACCOUNT ?? '')) {
  throw new Error('Use a Ningxia CDK environment.');
}
const env = { account: process.env.CDK_DEFAULT_ACCOUNT!, region: 'cn-northwest-1' };
const stackId = (component: string) => namespace + '-' + component;
const signer = app.node.tryGetContext('seedPrincipalArn');
if (typeof signer !== 'string' || !new RegExp(`^arn:aws-cn:iam::${env.account}:(user|role)/.+$`).test(signer)) {
  throw new Error('Provide the account-local IAM operator principal as seedPrincipalArn.');
}
for (const [key, value] of Object.entries({ sessionAccess: 'true', ontopPortal: 'true',
  agentCoreMode: 'active', lakeFormationQueryGrants: 'database' })) {
  if (app.node.tryGetContext(key) !== value) throw new Error(`Set ${key}=${value}.`);
}

const identity = new cdk.Stack(app, stackId('Identity'), { env });
const key = new kms.Key(identity, 'SigningKey', {
  description: namespace + ' isolated OIDC test issuer',
  keySpec: kms.KeySpec.RSA_2048, keyUsage: kms.KeyUsage.SIGN_VERIFY,
  removalPolicy: cdk.RemovalPolicy.DESTROY,
});
key.addToResourcePolicy(new iam.PolicyStatement({
  actions: ['kms:GetPublicKey', 'kms:Sign'], resources: ['*'],
  principals: [new iam.ArnPrincipal(signer)],
}));
new cdk.CfnOutput(identity, 'SigningKeyArn', { value: key.keyArn });
const data = new SageData(app, stackId('Data'), { env });
const runtime = new SageRuntime(app, stackId('Runtime'), { env }, data);
cdk.Tags.of(app).add('SageFreshNamespace', namespace);
const extensions = new SageExtensions(app, stackId('Rdf4j'), { env }, data, runtime);
const sources = new SourcesStack(app, stackId('Sources'), { env });
const credentials = new VocBenchIdentitiesStack(app, stackId('VocBenchCredentials'), { env });
const quality = new QualityStack(app, stackId('Quality'), { env });
const supply = new SupplyStack(app, stackId('Supply'), { env });
quality.addDependency(sources);
supply.addDependency(sources);

const network = {
  vpcId: runtime.vpc.vpcId, availabilityZones: runtime.vpc.availabilityZones,
  privateSubnetIds: runtime.vpc.privateSubnets.map(subnet => subnet.subnetId),
  clusterName: runtime.cluster.clusterName, domainsSecurityGroupId: runtime.workbenchSecurity!.securityGroupId,
  connectorSecurityGroupId: runtime.sessionSecurity!.securityGroupId,
};
const vocbench = new VocBenchStack(app, stackId('VocBench'), {
  env, vpcId: network.vpcId, clusterName: network.clusterName,
  zones: network.availabilityZones, subnetIds: network.privateSubnetIds,
  domainsSecurityGroup: network.domainsSecurityGroupId,
  connectorSecurityGroup: network.connectorSecurityGroupId,
});
const metrics = new MetricsStack(app, stackId('Metrics'), { env, ...network });
metrics.addDependency(sources);
const release = new ReleaseStack(app, stackId('Release'), {
  env, privateSubnetIds: network.privateSubnetIds, clusterName: network.clusterName,
  cubeTaskDefinitionArn: metrics.taskDefinitionArn, cubeNamespaceId: metrics.namespaceId, candidateCubeEnabled: true,
});
const issuer = `https://${namespace}.sage.invalid`;
const audience = namespace;
const invocationId = process.env.SAGE_FRESH_BOOTSTRAP_INVOCATION;
const bootstrapMode = process.env.SAGE_FRESH_BOOTSTRAP_MODE ?? 'new-instance';
const bootstrapFlag = {
  'new-instance': 'SAGE_T5_ST_BOOTSTRAP_NEW_INSTANCE',
  reconcile: 'SAGE_T5_ST_BOOTSTRAP_RECONCILE',
}[bootstrapMode];
if (!bootstrapFlag) throw new Error('Select new-instance or reconcile for VocBench bootstrap.');
const bootstrap = new VocBenchInitializationStack(app, stackId('VocBenchBootstrap'), {
  env, vpcId: network.vpcId, zones: network.availabilityZones, issuer,
  vocbenchSecurityGroup: vocbench.securityGroup.securityGroupId,
  invocation: invocationId ? { id: invocationId, flag: bootstrapFlag,
    cluster: network.clusterName, subnets: network.privateSubnetIds } : undefined,
});
bootstrap.addDependency(credentials);

// Always include the consumer during synthesis so producer exports exist before
// the standalone Workbench deployment provides the real public signing keys.
const jwks = process.env.SAGE_OIDC_JWKS_JSON ?? '{"keys":[]}';
const stack = new cdk.Stack(app, stackId('Workbench'), { env });
const t4 = sourcesServiceConfig(stack, true, true, true);
const namespaceResource = new discovery.PrivateDnsNamespace(stack, 'Namespace', {
  name: freshDns(stack, 'domains.sage.internal'), vpc: runtime.vpc,
});
const domains = new WorkbenchService(stack, 'Domains', {
  cluster: runtime.cluster, subnets: { subnets: runtime.vpc.privateSubnets }, namespace: namespaceResource,
  connectorSecurityGroupId: network.connectorSecurityGroupId, workbenchSecurity: runtime.workbenchSecurity,
  oidc: { mode: 'test', issuer, audience, jwks }, sources: t4,
  ontology: ontologyServiceConfig(stack, issuer, t4.taskRole),
  quality: { taskEnvironment: qualityServiceEnvironment(stack), rdf4jSecurityGroupId: extensions.securityGroup.securityGroupId },
  metrics: { taskEnvironment: metricsServiceEnvironment(stack),
    cubeSecurityGroupId: cdk.Fn.importValue(freshName(stack, metricsSecurityExport)) },
  release: releaseServiceConfig(stack, t4.taskRole, 'stock'),
  ask: askServiceConfig(stack, t4.taskRole, runtime.contextAgent!.arn, 'WEB', 'active'),
});
for (const dependency of [identity, sources, credentials, quality, supply, metrics, release, bootstrap]) {
  stack.addDependency(dependency);
}
new cdk.CfnOutput(stack, 'ServiceHost', { value: domains.host });
new cdk.CfnOutput(stack, 'ServiceName', { value: domains.service.serviceName });
new cdk.CfnOutput(stack, 'LogGroup', { value: domains.logGroup.logGroupName });

const cleanupTargets = process.env.SAGE_FRESH_LOG_CLEANUP;
if (cleanupTargets) {
  const names: unknown = JSON.parse(cleanupTargets);
  const prefixes = [namespace + '-', '/aws/lambda/' + namespace + '-',
    '/aws/bedrock-agentcore/runtimes/' + namespace.replaceAll('-', '_') + '_'];
  if (!Array.isArray(names) || names.length === 0 || names.length > 100
    || !names.every(name => typeof name === 'string' && /^[a-zA-Z0-9_./-]{1,512}$/.test(name)
      && prefixes.some(prefix => name.startsWith(prefix)))) {
    throw new Error('Cleanup requires an explicit list of log groups belonging to this namespace.');
  }
  const cleanup = new cdk.Stack(app, stackId('PurgeLogs'), { env });
  const cleanupLogs = new logs.LogGroup(cleanup, 'InvocationLogs', {
    retention: logs.RetentionDays.ONE_WEEK, removalPolicy: cdk.RemovalPolicy.DESTROY,
  });
  const cleanupRole = new iam.Role(cleanup, 'CleanupExecution', {
    assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
  });
  // Delayed Lambda log delivery can otherwise recreate the deleted invocation log group.
  cleanupRole.addToPolicy(new iam.PolicyStatement({
    effect: iam.Effect.DENY, actions: ['logs:CreateLogGroup'], resources: ['*'],
  }));
  cleanupLogs.grantWrite(cleanupRole);
  for (const [index, name] of [...new Set<string>(names)].entries()) {
    const logArn = cleanup.formatArn({ service: 'logs', resource: 'log-group',
      resourceName: name, arnFormat: cdk.ArnFormat.COLON_RESOURCE_NAME });
    new cr.AwsCustomResource(cleanup, 'DeleteLogGroup' + index, {
      onCreate: {
        service: 'CloudWatchLogs', action: 'deleteLogGroup', parameters: { logGroupName: name },
        physicalResourceId: cr.PhysicalResourceId.of('purge:' + name),
        ignoreErrorCodesMatching: 'ResourceNotFoundException', logging: cr.Logging.withDataHidden(),
      },
      installLatestAwsSdk: false, logGroup: cleanupLogs, role: cleanupRole,
      policy: cr.AwsCustomResourcePolicy.fromStatements([new iam.PolicyStatement({
        actions: ['logs:DeleteLogGroup'],
        resources: [logArn, logArn + ':*'],
      })]),
    });
  }
}
