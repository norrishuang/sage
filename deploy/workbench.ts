import {
  CfnResource, Duration, IgnoreMode,
  aws_cloudwatch as cloudwatch, aws_elasticloadbalancingv2 as elb,
  aws_ec2 as ec2, aws_ecs as ecs, aws_ecr_assets as assets,
  aws_iam as iam, aws_logs as logs, aws_servicediscovery as discovery,
} from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { fileURLToPath } from 'node:url';
import { readdirSync, readFileSync } from 'node:fs';
import { workbenchImage } from './workbench-image.js';
import { dataRemoval, productionDeployment } from './fresh-config.js';
import { cubePort } from './metrics.js';

// Synthetic subjects for test-mode OIDC deployments that use generated signing keys.
const syntheticBindings = () =>
  readFileSync(fileURLToPath(new URL('../fixtures/identity/synthetic-bindings.json', import.meta.url)), 'utf8');

export type OidcConfiguration = {
  issuer: string;
  audience: string;
} & (
  { mode: 'test'; jwks: string } |
  { mode: 'enterprise'; jwksUrl: string; bindings: string; jwksCaPem?: string }
);

interface DomainServiceProps {
  cluster: ecs.ICluster;
  subnets: ec2.SubnetSelection;
  namespace: discovery.IPrivateDnsNamespace;
  oidc: OidcConfiguration;
  connectorSecurityGroupId?: string;
  workbenchSecurity?: ec2.ISecurityGroup;
  https?: { certificateArn: string; ingressCidr: string };
  // Task role of a deployment without the Sources stack.
  taskRole?: iam.IRole;
  sources?: { taskEnvironment: Record<string, string>; taskRole: iam.IRole };
  ontology?: { taskEnvironment: Record<string, string>; policy: iam.CfnPolicy };
  quality?: { taskEnvironment: Record<string, string>; rdf4jSecurityGroupId: string };
  metrics?: { taskEnvironment: Record<string, string>; cubeSecurityGroupId: string };
  release?: { taskEnvironment: Record<string, string>; ontopEnvironment: Record<string, string>; policy: iam.CfnPolicy };
  contextMcp?: {
    origin: string;
    agentSecurityGroupId: string;
    deepSeek?: { model: string; secretArn: string; secretJsonKey?: string };
  };
  ask?: { taskEnvironment: Record<string, string>; policy: iam.CfnPolicy };
  // Semantic model scans of the configured Glue databases. See deploy/semantic.ts.
  semantic?: { taskEnvironment: Record<string, string>; policy: iam.CfnPolicy; permissions: CfnResource[] };
  // Deployment-defined business domains and scope values, as read by extendCatalog in the Workbench.
  catalogDomains?: string;
  // Access groups: per-group data roles and Lake Formation management. See deploy/access.ts.
  access?: { taskEnvironment: Record<string, string>; policy: iam.CfnPolicy };
  // Graph store for approved semantic revisions in a deployment without the Quality stack.
  graphSecurityGroupId?: string;
  // Conversation table and rate limits. See deploy/conversations.ts.
  conversations?: { taskEnvironment: Record<string, string>; policy: iam.CfnPolicy };
  // Glue database of the bundled demo model that the Workbench installs as the first approved revision.
  demo?: { domainId: string; database: string };
}

export class WorkbenchService extends Construct {
  static readonly port = 8080;
  readonly service: ecs.FargateService;
  readonly securityGroup: ec2.SecurityGroup;
  readonly host: string;
  readonly logGroup: logs.LogGroup;
  readonly loadBalancer?: elb.ApplicationLoadBalancer;
  readonly targets?: elb.ApplicationTargetGroup;
  readonly unhealthyAlarm?: cloudwatch.Alarm;

  constructor(scope: Construct, id: string, props: DomainServiceProps) {
    super(scope, id);
    const { cluster, oidc, namespace, connectorSecurityGroupId } = props;
    const production = productionDeployment(this);
    const { contextMcp } = props;
    const deepSeek = contextMcp?.deepSeek;
    const taskRole = props.sources?.taskRole ?? props.taskRole;
    // Context SQL runs in the governed release workgroup, or in the semantic one without the Release stack.
    const contextWorkgroup = props.release?.ontopEnvironment.SAGE_T8_ONTOP_WORKGROUP
      ?? props.semantic?.taskEnvironment.SAGE_CONTEXT_SQL_WORKGROUP;
    if (contextMcp && (!props.https || !contextWorkgroup || !taskRole)) {
      throw new Error('The Context MCP endpoint requires HTTPS and governed data access.');
    }
    const environment: Record<string, string> = {
      ...(production ? { SAGE_PRODUCTION: 'true' } : {}),
      ...props.sources?.taskEnvironment,
      ...props.ontology?.taskEnvironment,
      ...props.quality?.taskEnvironment,
      ...props.metrics?.taskEnvironment,
      ...props.release?.taskEnvironment,
      ...props.ask?.taskEnvironment,
      ...props.semantic?.taskEnvironment,
      ...(props.catalogDomains ? { SAGE_DOMAINS_JSON: props.catalogDomains } : {}),
      ...props.access?.taskEnvironment,
      ...(props.semantic && props.quality?.taskEnvironment.SAGE_T6_RDF4J_URL
        ? { SAGE_SEMANTIC_GRAPH_URL: props.quality.taskEnvironment.SAGE_T6_RDF4J_URL } : {}),
      ...(contextMcp ? { SAGE_CONTEXT_MCP_ORIGIN: contextMcp.origin,
        SAGE_CONTEXT_ATHENA_WORKGROUP: contextWorkgroup! } : {}),
      ...(deepSeek ? { SAGE_CONTEXT_DEEPSEEK_MODEL: deepSeek.model, SAGE_CONTEXT_DEEPSEEK_SECRET_ARN: deepSeek.secretArn,
        ...(deepSeek.secretJsonKey ? { SAGE_CONTEXT_DEEPSEEK_SECRET_KEY: deepSeek.secretJsonKey } : {}) } : {}),
      PORT: String(WorkbenchService.port),
      SAGE_OIDC_ISSUER: oidc.issuer,
      SAGE_OIDC_AUDIENCE: oidc.audience,
      ...(oidc.mode === 'test'
        ? { SAGE_OIDC_JWKS_JSON: oidc.jwks, SAGE_OIDC_BINDINGS_JSON: syntheticBindings() }
        : { SAGE_OIDC_JWKS_URL: oidc.jwksUrl, SAGE_OIDC_BINDINGS_JSON: oidc.bindings,
          ...(oidc.jwksCaPem ? { SAGE_OIDC_JWKS_CA_PEM: oidc.jwksCaPem } : {}),
        }),
      ...props.conversations?.taskEnvironment,
      ...(props.demo ? { SAGE_DEMO_SEMANTIC_JSON: JSON.stringify(props.demo) } : {}),
    };
    this.securityGroup = new ec2.SecurityGroup(this, 'Security', {
      vpc: cluster.vpc, allowAllOutbound: false,
    });
    this.securityGroup.addEgressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(443));
    if (props.release) this.securityGroup.addEgressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(444));
    if (connectorSecurityGroupId && !props.https) {
      const connector = ec2.SecurityGroup.fromSecurityGroupId(this, 'Connector', connectorSecurityGroupId, {
        allowAllOutbound: false,
      });
      this.securityGroup.connections.allowFrom(connector, ec2.Port.tcp(WorkbenchService.port));
    }
    if (props.quality) {
      const rdf4j = ec2.SecurityGroup.fromSecurityGroupId(this, 'T6Rdf4j', props.quality.rdf4jSecurityGroupId, {
        allowAllOutbound: false,
      });
      this.securityGroup.connections.allowTo(rdf4j, ec2.Port.tcp(8080));
    }
    if (props.graphSecurityGroupId) {
      const graph = ec2.SecurityGroup.fromSecurityGroupId(this, 'GraphStore', props.graphSecurityGroupId, {
        allowAllOutbound: false,
      });
      this.securityGroup.connections.allowTo(graph, ec2.Port.tcp(8080));
    }
    if (props.metrics) {
      this.securityGroup.addEgressRule(ec2.Peer.securityGroupId(props.metrics.cubeSecurityGroupId), ec2.Port.tcp(cubePort));
    }

    this.logGroup = new logs.LogGroup(this, 'Logs', {
      retention: production ? logs.RetentionDays.ONE_YEAR : logs.RetentionDays.ONE_MONTH, removalPolicy: dataRemoval(this),
    });
    const task = new ecs.FargateTaskDefinition(this, 'Task', {
      cpu: production || props.release ? 1024 : 256,
      memoryLimitMiB: props.release ? 4096 : production ? 2048 : 512, taskRole,
    });
    const deepSeekPolicy = deepSeek && new iam.CfnPolicy(this, 'DeepSeekCredentialAccess', {
      roles: [task.taskRole.roleName], policyName: 'sage-deepseek-credential',
      policyDocument: new iam.PolicyDocument({ statements: [new iam.PolicyStatement({
        actions: ['secretsmanager:GetSecretValue'], resources: [deepSeek.secretArn],
      })] }),
    });
    const container = task.addContainer('Domains', {
      image: production || props.ontology ? workbenchImage() : ecs.ContainerImage.fromAsset(fileURLToPath(new URL('../runtime/workbench/', import.meta.url)), {
        platform: assets.Platform.LINUX_AMD64, exclude: ['node_modules', '.env*', '**/.env*', '**/*.test.mjs'],
      }),
      environment,
      logging: ecs.LogDrivers.awsLogs({ streamPrefix: 'domains', logGroup: this.logGroup }),
      readonlyRootFilesystem: true,
      healthCheck: {
        command: ['CMD', 'node', '-e', "fetch('http://127.0.0.1:8080/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"],
        startPeriod: Duration.seconds(20),
      },
    });
    container.addPortMappings({ containerPort: WorkbenchService.port });
    if (props.release) {
      const root = fileURLToPath(new URL('../', import.meta.url));
      task.addContainer('Ontop', {
        image: ecs.ContainerImage.fromAsset(root, {
          file: 'runtime/workbench/ontop/Dockerfile',
          platform: assets.Platform.LINUX_AMD64,
          ignoreMode: IgnoreMode.DOCKER,
          exclude: [
            ...readdirSync(root).filter(entry => entry !== 'runtime'),
            'runtime/*', '!runtime/workbench', '!runtime/context',
            'runtime/context/*', '!runtime/context/runtime.mjs',
            'runtime/workbench/*', '!runtime/workbench/package.json', '!runtime/workbench/package-lock.json',
            '!runtime/workbench/ontop', '!runtime/workbench/release',
            '!runtime/workbench/validation', '!runtime/workbench/errors.mjs', 'runtime/workbench/**/*.test.mjs',
          ],
        }),
        environment: props.release.ontopEnvironment,
        memoryLimitMiB: 3072,
        logging: ecs.LogDrivers.awsLogs({ streamPrefix: 't8-ontop', logGroup: this.logGroup }),
        healthCheck: {
          command: ['CMD', 'node', '-e',
            "fetch('http://127.0.0.1:18082/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"],
          startPeriod: Duration.seconds(30),
        },
      });
    }
    const networkSecurity = props.workbenchSecurity && props.https
      ? ec2.SecurityGroup.fromSecurityGroupId(this, 'WorkbenchNetwork', props.workbenchSecurity.securityGroupId, { mutable: false })
      : props.workbenchSecurity;
    this.service = new ecs.FargateService(this, 'Service', {
      cluster, taskDefinition: task, vpcSubnets: props.subnets,
      securityGroups: [this.securityGroup, ...(networkSecurity ? [networkSecurity] : [])],
      assignPublicIp: false, desiredCount: production ? 2 : 1, minHealthyPercent: 100, circuitBreaker: { rollback: true },
      cloudMapOptions: { name: 'api', cloudMapNamespace: namespace, dnsTtl: Duration.seconds(10) },
    });
    if (props.https) {
      const lbSecurity = new ec2.SecurityGroup(this, 'HttpsIngress', { vpc: cluster.vpc, allowAllOutbound: false });
      lbSecurity.addIngressRule(ec2.Peer.ipv4(props.https.ingressCidr), ec2.Port.tcp(443));
      if (connectorSecurityGroupId) {
        const connector = ec2.SecurityGroup.fromSecurityGroupId(this, 'HttpsConnector', connectorSecurityGroupId, {
          allowAllOutbound: false,
        });
        lbSecurity.connections.allowFrom(connector, ec2.Port.tcp(443));
      }
      if (contextMcp) {
        new ec2.CfnSecurityGroupIngress(this, 'AgentCoreMcpIngress', {
          groupId: lbSecurity.securityGroupId, sourceSecurityGroupId: contextMcp.agentSecurityGroupId,
          ipProtocol: 'tcp', fromPort: 443, toPort: 443,
        });
      }
      lbSecurity.connections.allowTo(this.securityGroup, ec2.Port.tcp(WorkbenchService.port));
      const lb = this.loadBalancer = new elb.ApplicationLoadBalancer(this, 'Https', {
        vpc: cluster.vpc, vpcSubnets: props.subnets, securityGroup: lbSecurity, internetFacing: false,
        deletionProtection: true, idleTimeout: Duration.seconds(150),
      });
      const listener = lb.addListener('Listener', {
        port: 443, open: false, sslPolicy: elb.SslPolicy.RECOMMENDED_TLS,
        certificates: [elb.ListenerCertificate.fromArn(props.https.certificateArn)],
      });
      const targets = this.targets = listener.addTargets('Workbench', {
        port: WorkbenchService.port, targets: [this.service], healthCheck: { path: '/health' },
        stickinessCookieDuration: Duration.minutes(20), deregistrationDelay: Duration.seconds(60),
      });
      if (contextMcp) listener.addAction('BlockInternalRoutes', {
        priority: 10, conditions: [elb.ListenerCondition.pathPatterns(['/internal/*'])],
        action: elb.ListenerAction.fixedResponse(404),
      });
      if (deepSeek) {
        new ec2.CfnSecurityGroupIngress(this, 'AgentCoreModelIngress', {
          groupId: lbSecurity.securityGroupId, sourceSecurityGroupId: contextMcp!.agentSecurityGroupId,
          ipProtocol: 'tcp', fromPort: 8443, toPort: 8443,
        });
        const relay = lb.addListener('ModelHttps', {
          port: 8443, open: false, sslPolicy: elb.SslPolicy.RECOMMENDED_TLS,
          certificates: [elb.ListenerCertificate.fromArn(props.https.certificateArn)],
          defaultAction: elb.ListenerAction.fixedResponse(404),
        });
        relay.addAction('GenerateSql', { priority: 10,
          conditions: [elb.ListenerCondition.pathPatterns(['/internal/model/sql'])], action: elb.ListenerAction.forward([targets]),
        });
        // Semantic-model turns: SQL generation from the approved model and optional answer phrasing.
        relay.addAction('SemanticModel', { priority: 20,
          conditions: [elb.ListenerCondition.pathPatterns(['/internal/model/semantic-sql', '/internal/model/semantic-answer'])],
          action: elb.ListenerAction.forward([targets]),
        });
      }
      this.unhealthyAlarm = new cloudwatch.Alarm(this, 'UnhealthyWorkbench', {
        metric: targets.metrics.healthyHostCount({ period: Duration.minutes(1), statistic: 'Minimum' }),
        evaluationPeriods: 3, threshold: 2,
        comparisonOperator: cloudwatch.ComparisonOperator.LESS_THAN_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.BREACHING,
      });
    }
    if (props.ontology) this.service.node.addDependency(props.ontology.policy);
    if (props.release) this.service.node.addDependency(props.release.policy);
    if (props.ask) this.service.node.addDependency(props.ask.policy);
    if (props.semantic) this.service.node.addDependency(props.semantic.policy, ...props.semantic.permissions);
    if (props.access) this.service.node.addDependency(props.access.policy);
    if (props.conversations) this.service.node.addDependency(props.conversations.policy);
    if (deepSeekPolicy) this.service.node.addDependency(deepSeekPolicy);
    this.host = `api.${namespace.namespaceName}`;
  }
}
