import * as cdk from 'aws-cdk-lib';
import { aws_servicediscovery as discovery } from 'aws-cdk-lib';
import { WorkbenchService } from '../deploy/workbench.js';
import { SageExtensions } from '../deploy/extensions.js';
import { freshDns, freshName } from '../deploy/fresh-config.js';
import { productionRegion, readProductionConfig } from '../deploy/production-config.js';
import { accessGroupConfig } from '../deploy/access.js';
import { semanticServiceConfig } from '../deploy/semantic.js';
import { SageData, SageRuntime } from '../deploy/stacks.js';
import { SourcesStack, sourcesServiceConfig } from '../deploy/sources.js';
import { VocBenchIdentitiesStack, ontologyServiceConfig } from '../deploy/vocbench-identities.js';
import { VocBenchInitializationStack } from '../deploy/workbench-image.js';
import { VocBenchStack } from '../deploy/vocbench.js';
import { QualityStack, qualityServiceEnvironment } from '../deploy/quality.js';
import { MetricsStack, metricsSecurityExport, metricsServiceEnvironment } from '../deploy/metrics.js';
import { ReleaseStack, releaseServiceConfig } from '../deploy/release.js';
import { SupplyStack, askServiceConfig } from '../deploy/supply.js';

const config = readProductionConfig(process.env.SAGE_DEPLOY_CONFIG);
const app = new cdk.App();
for (const [key, value] of Object.entries({
  sageFreshNamespace: config.namespace, sageProductionDeployment: true, sageProductionVpcCidr: config.vpcCidr,
  sageProductionScanLimit: config.scanLimit,
  sessionAccess: 'true', ontopPortal: 'false', agentCoreMode: 'active',
  contextWorkbench: 'false', externalModel: 'disabled',
  sageContextMcpUrl: config.contextMcp.url, sageContextMcpCaBase64: config.contextMcp.caPem ? Buffer.from(config.contextMcp.caPem).toString('base64') : '',
  sageContextDeepSeek: Boolean(config.deepSeek),
})) app.node.setContext(key, value);

const props = { env: { account: config.account, region: productionRegion }, terminationProtection: true };
const id = (name: string) => config.namespace + '-' + name;
cdk.Tags.of(app).add('SageEnvironment', config.namespace);

const data = new SageData(app, id('Data'), props);
const runtime = new SageRuntime(app, id('Runtime'), props, data);
const rdf4j = new SageExtensions(app, id('Rdf4j'), props, data, runtime);
const sources = new SourcesStack(app, id('Sources'), props);
const credentials = new VocBenchIdentitiesStack(app, id('VocBenchIdentities'), props);
const quality = new QualityStack(app, id('Quality'), props);
const supply = new SupplyStack(app, id('Supply'), props);
quality.addDependency(sources);
supply.addDependency(sources);

const network = {
  vpcId: runtime.vpc.vpcId, availabilityZones: runtime.vpc.availabilityZones,
  privateSubnetIds: runtime.vpc.privateSubnets.map(subnet => subnet.subnetId),
  clusterName: runtime.cluster.clusterName, domainsSecurityGroupId: runtime.workbenchSecurity!.securityGroupId,
  connectorSecurityGroupId: runtime.sessionSecurity!.securityGroupId,
};
const vocbench = new VocBenchStack(app, id('VocBench'), {
  ...props, vpcId: network.vpcId, clusterName: network.clusterName,
  zones: network.availabilityZones, subnetIds: network.privateSubnetIds,
  domainsSecurityGroup: network.domainsSecurityGroupId, connectorSecurityGroup: network.connectorSecurityGroupId,
});
const workspace = { ...config.subjects, baseIri: config.vocbenchBaseIri };
const initialization = new VocBenchInitializationStack(app, id('VocBenchInitialization'), {
  ...props, vpcId: network.vpcId, zones: network.availabilityZones, issuer: config.oidc.issuer,
  vocbenchSecurityGroup: vocbench.securityGroup.securityGroupId, workspace,
});
initialization.addDependency(credentials);

const metrics = new MetricsStack(app, id('Metrics'), { ...props, ...network });
metrics.addDependency(sources);
const release = new ReleaseStack(app, id('Release'), {
  ...props, privateSubnetIds: network.privateSubnetIds, clusterName: network.clusterName,
  cubeTaskDefinitionArn: metrics.taskDefinitionArn, cubeNamespaceId: metrics.namespaceId, candidateCubeEnabled: true,
});
release.addDependency(metrics);

const workbench = new cdk.Stack(app, id('Workbench'), props);
for (const dependency of [sources, credentials, quality, supply, metrics, release, initialization]) {
  workbench.addDependency(dependency);
}
const t4 = sourcesServiceConfig(workbench, true, true, true);
// Without a semantic section the bundled demo tables in the Data stack are scanned.
const semanticDomains = config.semantic?.domains ?? [{ id: 'replenishment', databases: [data.databaseName],
  scopes: [{ id: 'plant', label: '工厂', column: 'plant_id' }] }];
const semantic = semanticServiceConfig(workbench, {
  taskRole: t4.taskRole, bucketName: t4.taskEnvironment.SAGE_T4_BUCKET, scanLimitBytes: config.scanLimit,
  baseIri: config.vocbenchBaseIri, dataLocations: config.semantic?.dataLocations, model: config.semantic?.model, answerWithModel: config.semantic?.answerWithModel,
  domains: semanticDomains, grantable: config.accessGroups.length > 0,
});
const access = config.accessGroups.length ? accessGroupConfig(workbench, {
  groups: config.accessGroups, taskRole: t4.taskRole, bucketName: t4.taskEnvironment.SAGE_T4_BUCKET,
  databases: [...new Set(semanticDomains.flatMap(domain => domain.databases))], scanLimitBytes: config.scanLimit,
  groupsClaim: config.groupsClaim,
}) : undefined;
const service = new WorkbenchService(workbench, 'Domains', {
  cluster: runtime.cluster, subnets: { subnets: runtime.vpc.privateSubnets },
  namespace: new discovery.PrivateDnsNamespace(workbench, 'Namespace', {
    name: freshDns(workbench, 'domains.sage.internal'), vpc: runtime.vpc,
  }),
  oidc: config.oidc, https: config.ingress, connectorSecurityGroupId: network.connectorSecurityGroupId,
  workbenchSecurity: runtime.workbenchSecurity, sources: t4,
  contextMcp: { origin: config.contextMcp.origin, agentSecurityGroupId: runtime.contextAgent!.security.securityGroupId,
    deepSeek: config.deepSeek },
  ontology: ontologyServiceConfig(workbench, config.oidc.issuer, t4.taskRole, workspace),
  quality: { taskEnvironment: qualityServiceEnvironment(workbench, config.qualification),
    rdf4jSecurityGroupId: rdf4j.securityGroup.securityGroupId },
  metrics: { taskEnvironment: metricsServiceEnvironment(workbench, config.metrics),
    cubeSecurityGroupId: cdk.Fn.importValue(freshName(workbench, metricsSecurityExport)) },
  release: releaseServiceConfig(workbench, t4.taskRole, 'stock'),
  ask: askServiceConfig(workbench, t4.taskRole, runtime.contextAgent!.arn, 'WEB', 'active'),
  semantic, catalogDomains: config.domains, access,
});
new cdk.CfnOutput(workbench, 'HttpsLoadBalancer', { value: service.loadBalancer!.loadBalancerDnsName });
new cdk.CfnOutput(workbench, 'ServiceName', { value: service.service.serviceName });
new cdk.CfnOutput(workbench, 'LogGroup', { value: service.logGroup.logGroupName });

new cdk.CfnOutput(workbench, 'ContextMcpUrl', { value: config.contextMcp.url });
