import * as cdk from 'aws-cdk-lib';
import { aws_iam as iam, aws_servicediscovery as discovery } from 'aws-cdk-lib';
import { WorkbenchService } from '../deploy/workbench.js';
import { SageExtensions } from '../deploy/extensions.js';
import { freshDns, freshName } from '../deploy/fresh-config.js';
import { workbenchAlarms } from '../deploy/alarms.js';
import { conversationConfig } from '../deploy/conversations.js';
import { qualityScheduleConfig } from '../deploy/quality-schedule.js';
import { contextAgentConfig, workbenchFoundation } from '../deploy/lightweight.js';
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
  sageFreshNamespace: config.namespace, sageProductionVpcCidr: config.vpcCidr, sageProductionScanLimit: config.scanLimit,
  sageContextMcpUrl: config.contextMcp.url, sageContextMcpCaBase64: config.contextMcp.caPem ? Buffer.from(config.contextMcp.caPem).toString('base64') : '',
  sageContextDeepSeek: Boolean(config.deepSeek),
  sageLightweightDeployment: config.mode === 'lightweight', sageDemoSeeding: config.demo,
})) app.node.setContext(key, value);

const props = { env: { account: config.account, region: productionRegion }, terminationProtection: true };
const id = (name: string) => config.namespace + '-' + name;
cdk.Tags.of(app).add('SageEnvironment', config.namespace);

const data = new SageData(app, id('Data'), props);
const runtime = new SageRuntime(app, id('Runtime'), props, data);
const rdf4j = new SageExtensions(app, id('Rdf4j'), props, runtime);

const network = {
  vpcId: runtime.vpc.vpcId, availabilityZones: runtime.vpc.availabilityZones,
  privateSubnetIds: runtime.vpc.privateSubnets.map(subnet => subnet.subnetId),
  clusterName: runtime.cluster.clusterName, domainsSecurityGroupId: runtime.workbenchSecurity.securityGroupId,
  connectorSecurityGroupId: runtime.sessionSecurity.securityGroupId,
};
const agentArn = runtime.contextAgent.arn;

type WorkbenchProps = ConstructorParameters<typeof WorkbenchService>[2];
type TopologyProps = Pick<WorkbenchProps, 'sources' | 'taskRole' | 'ontology' | 'quality' | 'metrics' | 'release' | 'ask'
  | 'graphSecurityGroupId'>;
interface Topology { workbench: cdk.Stack; taskRole: iam.IRole; bucketName: string; graphUrl?: string; props: TopologyProps }

// The Workbench with its own state bucket, the Context agent and the RDF4J store of approved semantic revisions.
function lightweightTopology(): Topology {
  const workbench = new cdk.Stack(app, id('Workbench'), props);
  // The Workbench names the demo database and the graph store host without referencing their stacks.
  workbench.addDependency(data);
  workbench.addDependency(rdf4j);
  const { bucket, taskRole } = workbenchFoundation(workbench);
  return {
    workbench, taskRole, bucketName: bucket.bucketName,
    graphUrl: `http://${freshDns(workbench, 'rdf4j.extensions.sage.internal')}:8080/rdf4j-server/`,
    props: { taskRole, ask: contextAgentConfig(workbench, taskRole, agentArn),
      graphSecurityGroupId: rdf4j.securityGroup.securityGroupId },
  };
}

// Adds the governance stacks: VocBench, source and quality checks, Cube metrics, and Ontop-backed releases.
function advancedTopology({ subjects, vocbenchBaseIri, qualification, metrics: snapshots }: NonNullable<typeof config.advanced>): Topology {
  const sources = new SourcesStack(app, id('Sources'), props);
  const credentials = new VocBenchIdentitiesStack(app, id('VocBenchIdentities'), props);
  const quality = new QualityStack(app, id('Quality'), props);
  const supply = new SupplyStack(app, id('Supply'), props);
  quality.addDependency(sources);
  supply.addDependency(sources);

  const vocbench = new VocBenchStack(app, id('VocBench'), {
    ...props, vpcId: network.vpcId, clusterName: network.clusterName,
    zones: network.availabilityZones, subnetIds: network.privateSubnetIds,
    domainsSecurityGroup: network.domainsSecurityGroupId, connectorSecurityGroup: network.connectorSecurityGroupId,
  });
  const workspace = { ...subjects, baseIri: vocbenchBaseIri };
  const initialization = new VocBenchInitializationStack(app, id('VocBenchInitialization'), {
    ...props, vpcId: network.vpcId, zones: network.availabilityZones, issuer: config.oidc.issuer,
    vocbenchSecurityGroup: vocbench.securityGroup.securityGroupId, workspace,
  });
  initialization.addDependency(credentials);

  const metrics = new MetricsStack(app, id('Metrics'), { ...props, ...network });
  metrics.addDependency(sources);
  const release = new ReleaseStack(app, id('Release'), {
    ...props, privateSubnetIds: network.privateSubnetIds, clusterName: network.clusterName,
    // sageCubeTaskDefinitionOverride pins a revision ARN for one transitional deploy that removes the old
    // cross-stack export of the Cube task definition ARN.
    cubeTaskDefinition: app.node.tryGetContext('sageCubeTaskDefinitionOverride') ?? metrics.taskDefinitionFamily, cubeNamespaceId: metrics.namespaceId,
  });
  release.addDependency(metrics);

  const workbench = new cdk.Stack(app, id('Workbench'), props);
  for (const dependency of [sources, credentials, quality, supply, metrics, release, initialization]) {
    workbench.addDependency(dependency);
  }
  const t4 = sourcesServiceConfig(workbench);
  return {
    workbench, taskRole: t4.taskRole, bucketName: t4.taskEnvironment.SAGE_T4_BUCKET,
    props: {
      sources: t4,
      ontology: ontologyServiceConfig(workbench, config.oidc.issuer, t4.taskRole, workspace),
      quality: { taskEnvironment: qualityServiceEnvironment(workbench, qualification),
        rdf4jSecurityGroupId: rdf4j.securityGroup.securityGroupId },
      metrics: { taskEnvironment: metricsServiceEnvironment(workbench, snapshots),
        cubeSecurityGroupId: cdk.Fn.importValue(freshName(workbench, metricsSecurityExport)) },
      release: releaseServiceConfig(workbench, t4.taskRole, 'stock'),
      ask: askServiceConfig(workbench, t4.taskRole, agentArn, 'WEB', 'active'),
    },
  };
}

const topology = config.advanced ? advancedTopology(config.advanced) : lightweightTopology();
const { workbench, taskRole, bucketName } = topology;

const demoDomain = { id: 'replenishment', databases: [data.databaseName],
  scopes: [{ id: 'plant', label: '工厂', column: 'plant_id' }] };
// Without a semantic section the bundled demo tables in the Data stack are scanned.
const semanticDomains = [...config.semantic?.domains ?? [demoDomain]];
const claimed = semanticDomains.some(domain => domain.id === demoDomain.id || domain.databases.includes(data.databaseName));
// The demo stays available beside customer domains unless they take over its domain or database.
if (config.demo && !claimed) semanticDomains.push(demoDomain);
const demoReadable = semanticDomains.some(domain => domain.id === demoDomain.id && domain.databases.includes(data.databaseName));

const semantic = semanticServiceConfig(workbench, {
  taskRole, bucketName, scanLimitBytes: config.scanLimit, graphUrl: topology.graphUrl,
  baseIri: config.semanticBaseIri, dataLocations: config.semantic?.dataLocations, model: config.semantic?.model, answerWithModel: config.semantic?.answerWithModel,
  domains: semanticDomains, grantable: config.accessGroups.length > 0,
});
const access = config.accessGroups.length ? accessGroupConfig(workbench, {
  groups: config.accessGroups, taskRole, bucketName,
  databases: [...new Set(semanticDomains.flatMap(domain => domain.databases))], scanLimitBytes: config.scanLimit,
  groupsClaim: config.groupsClaim,
}) : undefined;
const conversations = conversationConfig(workbench, taskRole, config.rateLimits);
const qualitySchedule = config.qualityChecks && qualityScheduleConfig(workbench, taskRole, config.qualityChecks);
const service = new WorkbenchService(workbench, 'Domains', {
  ...topology.props,
  cluster: runtime.cluster, subnets: { subnets: runtime.vpc.privateSubnets },
  namespace: new discovery.PrivateDnsNamespace(workbench, 'Namespace', {
    name: freshDns(workbench, 'domains.sage.internal'), vpc: runtime.vpc,
  }),
  oidc: config.oidc, https: config.ingress, connectorSecurityGroupId: network.connectorSecurityGroupId,
  workbenchSecurity: runtime.workbenchSecurity,
  contextMcp: { origin: config.contextMcp.origin, agentSecurityGroupId: runtime.contextAgent.security.securityGroupId,
    deepSeek: config.deepSeek },
  semantic, catalogDomains: config.domains, access, conversations, qualitySchedule: qualitySchedule || undefined,
  demo: config.demo && demoReadable ? { domainId: demoDomain.id, database: data.databaseName } : undefined,
});
workbenchAlarms(workbench, {
  workbench: service, conversations: conversations.table,
  sqlWorkgroupName: semantic.taskEnvironment.SAGE_CONTEXT_SQL_WORKGROUP, topicArn: config.alarmTopicArn,
  qualityChecks: Boolean(qualitySchedule),
});
new cdk.CfnOutput(workbench, 'HttpsLoadBalancer', { value: service.loadBalancer.loadBalancerDnsName });
new cdk.CfnOutput(workbench, 'ServiceName', { value: service.service.serviceName });
new cdk.CfnOutput(workbench, 'LogGroup', { value: service.logGroup.logGroupName });

new cdk.CfnOutput(workbench, 'ContextMcpUrl', { value: config.contextMcp.url });
