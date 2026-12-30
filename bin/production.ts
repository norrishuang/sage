import * as cdk from 'aws-cdk-lib';
import { aws_servicediscovery as discovery } from 'aws-cdk-lib';
import { WorkbenchService } from '../deploy/workbench.js';
import { SageExtensions } from '../deploy/extensions.js';
import { freshDns } from '../deploy/fresh-config.js';
import { workbenchAlarms } from '../deploy/alarms.js';
import { conversationConfig } from '../deploy/conversations.js';
import { qualityScheduleConfig } from '../deploy/quality-schedule.js';
import { contextAgentConfig, workbenchFoundation } from '../deploy/lightweight.js';
import { productionRegion, readProductionConfig } from '../deploy/production-config.js';
import { accessGroupConfig } from '../deploy/access.js';
import { semanticServiceConfig } from '../deploy/semantic.js';
import { SageData, SageRuntime } from '../deploy/stacks.js';

const config = readProductionConfig(process.env.SAGE_DEPLOY_CONFIG);
const app = new cdk.App();
for (const [key, value] of Object.entries({
  sageFreshNamespace: config.namespace, sageProductionVpcCidr: config.vpcCidr, sageProductionScanLimit: config.scanLimit,
  sageContextMcpUrl: config.contextMcp.url, sageContextMcpCaBase64: config.contextMcp.caPem ? Buffer.from(config.contextMcp.caPem).toString('base64') : '',
  sageContextDeepSeek: Boolean(config.deepSeek),
  sageDemoSeeding: config.demo,
})) app.node.setContext(key, value);

const props = { env: { account: config.account, region: productionRegion }, terminationProtection: true };
const id = (name: string) => config.namespace + '-' + name;
cdk.Tags.of(app).add('SageEnvironment', config.namespace);

const data = new SageData(app, id('Data'), props);
const runtime = new SageRuntime(app, id('Runtime'), props);
const rdf4j = new SageExtensions(app, id('Rdf4j'), props, runtime);

// The Workbench with its own state bucket, the Context agent and the RDF4J store of approved semantic revisions.
const workbench = new cdk.Stack(app, id('Workbench'), props);
// The Workbench names the demo database and the graph store host without referencing their stacks.
workbench.addDependency(data);
workbench.addDependency(rdf4j);
const { bucket, taskRole } = workbenchFoundation(workbench);
const bucketName = bucket.bucketName;
const graphUrl = `http://${freshDns(workbench, 'rdf4j.extensions.sage.internal')}:8080/rdf4j-server/`;
const ask = contextAgentConfig(workbench, taskRole, runtime.contextAgent.arn);

const demoDomain = { id: 'replenishment', databases: [data.databaseName],
  scopes: [{ id: 'plant', label: '工厂', column: 'plant_id' }] };
// Without a semantic section the bundled demo tables in the Data stack are scanned.
const semanticDomains = [...config.semantic?.domains ?? [demoDomain]];
const claimed = semanticDomains.some(domain => domain.id === demoDomain.id || domain.databases.includes(data.databaseName));
// The demo stays available beside customer domains unless they take over its domain or database.
if (config.demo && !claimed) semanticDomains.push(demoDomain);
const demoReadable = semanticDomains.some(domain => domain.id === demoDomain.id && domain.databases.includes(data.databaseName));

const semantic = semanticServiceConfig(workbench, {
  taskRole, bucketName, scanLimitBytes: config.scanLimit, graphUrl,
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
  taskRole, ask, graphSecurityGroupId: rdf4j.securityGroup.securityGroupId,
  cluster: runtime.cluster, subnets: { subnets: runtime.vpc.privateSubnets },
  namespace: new discovery.PrivateDnsNamespace(workbench, 'Namespace', {
    name: freshDns(workbench, 'domains.sage.internal'), vpc: runtime.vpc,
  }),
  oidc: config.oidc, https: config.ingress, connectorSecurityGroupId: runtime.sessionSecurity.securityGroupId,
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
