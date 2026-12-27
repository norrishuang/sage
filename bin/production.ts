import * as cdk from 'aws-cdk-lib';
import { aws_servicediscovery as discovery } from 'aws-cdk-lib';
import { DomainService } from '../deploy/domains.js';
import { SageExtensions } from '../deploy/extensions.js';
import { freshDns, freshName } from '../deploy/fresh-config.js';
import { productionRegion, readProductionConfig } from '../deploy/production-config.js';
import { SageData, SageRuntime } from '../deploy/stacks.js';
import { T4Data, t4ServiceConfig } from '../deploy/t4-data.js';
import { T5Credentials, t5ServiceConfig } from '../deploy/t5-config.js';
import { T5Bootstrap } from '../deploy/t5-runtime.js';
import { T5VocBench } from '../deploy/t5-vocbench.js';
import { T6Data, t6ServiceEnvironment } from '../deploy/t6-data.js';
import { T7Metrics, t7SecurityExport, t7ServiceEnvironment } from '../deploy/t7-data.js';
import { T8Release, t8ServiceConfig } from '../deploy/t8-release.js';
import { T9Data, t9ServiceConfig } from '../deploy/t9-data.js';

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
const sources = new T4Data(app, id('Sources'), props);
const credentials = new T5Credentials(app, id('VocBenchIdentities'), props);
const quality = new T6Data(app, id('Quality'), props);
const supply = new T9Data(app, id('Supply'), props);
quality.addDependency(sources);
supply.addDependency(sources);

const network = {
  vpcId: runtime.vpc.vpcId, availabilityZones: runtime.vpc.availabilityZones,
  privateSubnetIds: runtime.vpc.privateSubnets.map(subnet => subnet.subnetId),
  clusterName: runtime.cluster.clusterName, domainsSecurityGroupId: runtime.workbenchSecurity!.securityGroupId,
  connectorSecurityGroupId: runtime.sessionSecurity!.securityGroupId,
};
const vocbench = new T5VocBench(app, id('VocBench'), {
  ...props, vpcId: network.vpcId, clusterName: network.clusterName,
  zones: network.availabilityZones, subnetIds: network.privateSubnetIds,
  domainsSecurityGroup: network.domainsSecurityGroupId, connectorSecurityGroup: network.connectorSecurityGroupId,
});
const workspace = { ...config.subjects, baseIri: config.vocbenchBaseIri };
const initialization = new T5Bootstrap(app, id('VocBenchInitialization'), {
  ...props, vpcId: network.vpcId, zones: network.availabilityZones, issuer: config.oidc.issuer,
  vocbenchSecurityGroup: vocbench.securityGroup.securityGroupId, workspace,
});
initialization.addDependency(credentials);

const metrics = new T7Metrics(app, id('Metrics'), { ...props, ...network });
metrics.addDependency(sources);
const release = new T8Release(app, id('Release'), {
  ...props, privateSubnetIds: network.privateSubnetIds, clusterName: network.clusterName,
  cubeTaskDefinitionArn: metrics.taskDefinitionArn, cubeNamespaceId: metrics.namespaceId, candidateCubeEnabled: true,
});
release.addDependency(metrics);

const workbench = new cdk.Stack(app, id('Workbench'), props);
for (const dependency of [sources, credentials, quality, supply, metrics, release, initialization]) {
  workbench.addDependency(dependency);
}
const t4 = t4ServiceConfig(workbench, true, true, true);
const service = new DomainService(workbench, 'Domains', {
  cluster: runtime.cluster, subnets: { subnets: runtime.vpc.privateSubnets },
  namespace: new discovery.PrivateDnsNamespace(workbench, 'Namespace', {
    name: freshDns(workbench, 'domains.sage.internal'), vpc: runtime.vpc,
  }),
  oidc: config.oidc, https: config.ingress, connectorSecurityGroupId: network.connectorSecurityGroupId,
  workbenchSecurity: runtime.workbenchSecurity, t4,
  contextMcp: { origin: config.contextMcp.origin, agentSecurityGroupId: runtime.contextAgent!.security.securityGroupId,
    deepSeek: config.deepSeek },
  t5: t5ServiceConfig(workbench, config.oidc.issuer, t4.taskRole, workspace),
  t6: { taskEnvironment: t6ServiceEnvironment(workbench, config.qualification),
    rdf4jSecurityGroupId: rdf4j.securityGroup.securityGroupId },
  t7: { taskEnvironment: t7ServiceEnvironment(workbench, config.metrics),
    cubeSecurityGroupId: cdk.Fn.importValue(freshName(workbench, t7SecurityExport)) },
  t8: t8ServiceConfig(workbench, t4.taskRole, 'stock'),
  t9: t9ServiceConfig(workbench, t4.taskRole, runtime.contextAgent!.arn, 'WEB', 'active'),
});
new cdk.CfnOutput(workbench, 'HttpsLoadBalancer', { value: service.loadBalancer!.loadBalancerDnsName });
new cdk.CfnOutput(workbench, 'ServiceName', { value: service.service.serviceName });
new cdk.CfnOutput(workbench, 'LogGroup', { value: service.logGroup.logGroupName });

new cdk.CfnOutput(workbench, 'ContextMcpUrl', { value: config.contextMcp.url });
