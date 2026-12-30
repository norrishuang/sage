import {
  CfnResource, Duration, RemovalPolicy,
  aws_cloudwatch as cloudwatch, aws_elasticloadbalancingv2 as elb,
  aws_ec2 as ec2, aws_ecs as ecs,
  aws_iam as iam, aws_logs as logs, aws_servicediscovery as discovery,
} from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { workbenchImage } from './workbench-image.js';

export interface OidcConfiguration {
  issuer: string;
  audience: string;
  jwksUrl: string;
  bindings: string;
  jwksCaPem?: string;
}

interface DomainServiceProps {
  cluster: ecs.ICluster;
  subnets: ec2.SubnetSelection;
  namespace: discovery.IPrivateDnsNamespace;
  oidc: OidcConfiguration;
  connectorSecurityGroupId?: string;
  workbenchSecurity: ec2.ISecurityGroup;
  https: { certificateArn: string; ingressCidr: string };
  // Task role of the Workbench. See deploy/lightweight.ts.
  taskRole: iam.IRole;
  contextMcp: {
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
  // Graph store for approved semantic revisions.
  graphSecurityGroupId?: string;
  // Conversation table and rate limits. See deploy/conversations.ts.
  conversations?: { taskEnvironment: Record<string, string>; policy: iam.CfnPolicy };
  // Daily rule checks and the permission to publish their failures. See deploy/quality-schedule.ts.
  qualitySchedule?: { taskEnvironment: Record<string, string>; policy: iam.CfnPolicy };
  // Glue database of the bundled demo model that the Workbench installs as the first approved revision.
  demo?: { domainId: string; database: string };
}

export class WorkbenchService extends Construct {
  static readonly port = 8080;
  readonly service: ecs.FargateService;
  readonly securityGroup: ec2.SecurityGroup;
  readonly host: string;
  readonly logGroup: logs.LogGroup;
  readonly loadBalancer: elb.ApplicationLoadBalancer;
  readonly targets: elb.ApplicationTargetGroup;
  readonly unhealthyAlarm: cloudwatch.Alarm;

  constructor(scope: Construct, id: string, props: DomainServiceProps) {
    super(scope, id);
    const { cluster, oidc, namespace, connectorSecurityGroupId } = props;
    const { contextMcp } = props;
    const deepSeek = contextMcp.deepSeek;
    const taskRole = props.taskRole;
    // Context SQL runs in the semantic SQL workgroup.
    const contextWorkgroup = props.semantic?.taskEnvironment.SAGE_CONTEXT_SQL_WORKGROUP;
    if (!contextWorkgroup || !taskRole) {
      throw new Error('The Context MCP endpoint requires governed data access.');
    }
    const environment: Record<string, string> = {
      SAGE_PRODUCTION: 'true',
      ...props.ask?.taskEnvironment,
      ...props.semantic?.taskEnvironment,
      ...(props.catalogDomains ? { SAGE_DOMAINS_JSON: props.catalogDomains } : {}),
      ...props.access?.taskEnvironment,
      SAGE_CONTEXT_MCP_ORIGIN: contextMcp.origin,
      SAGE_CONTEXT_ATHENA_WORKGROUP: contextWorkgroup,
      ...(deepSeek ? { SAGE_CONTEXT_DEEPSEEK_MODEL: deepSeek.model, SAGE_CONTEXT_DEEPSEEK_SECRET_ARN: deepSeek.secretArn,
        ...(deepSeek.secretJsonKey ? { SAGE_CONTEXT_DEEPSEEK_SECRET_KEY: deepSeek.secretJsonKey } : {}) } : {}),
      PORT: String(WorkbenchService.port),
      SAGE_OIDC_ISSUER: oidc.issuer,
      SAGE_OIDC_AUDIENCE: oidc.audience,
      SAGE_OIDC_JWKS_URL: oidc.jwksUrl,
      SAGE_OIDC_BINDINGS_JSON: oidc.bindings,
      ...(oidc.jwksCaPem ? { SAGE_OIDC_JWKS_CA_PEM: oidc.jwksCaPem } : {}),
      ...props.conversations?.taskEnvironment,
      ...props.qualitySchedule?.taskEnvironment,
      ...(props.demo ? { SAGE_DEMO_SEMANTIC_JSON: JSON.stringify(props.demo) } : {}),
    };
    this.securityGroup = new ec2.SecurityGroup(this, 'Security', {
      vpc: cluster.vpc, allowAllOutbound: false,
    });
    this.securityGroup.addEgressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(443));
    if (props.graphSecurityGroupId) {
      const graph = ec2.SecurityGroup.fromSecurityGroupId(this, 'GraphStore', props.graphSecurityGroupId, {
        allowAllOutbound: false,
      });
      this.securityGroup.connections.allowTo(graph, ec2.Port.tcp(8080));
    }

    this.logGroup = new logs.LogGroup(this, 'Logs', {
      retention: logs.RetentionDays.ONE_YEAR, removalPolicy: RemovalPolicy.RETAIN,
    });
    const task = new ecs.FargateTaskDefinition(this, 'Task', {
      cpu: 1024, memoryLimitMiB: 2048, taskRole,
    });
    const deepSeekPolicy = deepSeek && new iam.CfnPolicy(this, 'DeepSeekCredentialAccess', {
      roles: [task.taskRole.roleName], policyName: 'sage-deepseek-credential',
      policyDocument: new iam.PolicyDocument({ statements: [new iam.PolicyStatement({
        actions: ['secretsmanager:GetSecretValue'], resources: [deepSeek.secretArn],
      })] }),
    });
    const container = task.addContainer('Domains', {
      image: workbenchImage(),
      environment,
      logging: ecs.LogDrivers.awsLogs({ streamPrefix: 'domains', logGroup: this.logGroup }),
      readonlyRootFilesystem: true,
      healthCheck: {
        command: ['CMD', 'node', '-e', "fetch('http://127.0.0.1:8080/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"],
        startPeriod: Duration.seconds(20),
      },
    });
    container.addPortMappings({ containerPort: WorkbenchService.port });
    const networkSecurity = ec2.SecurityGroup.fromSecurityGroupId(this, 'WorkbenchNetwork',
      props.workbenchSecurity.securityGroupId, { mutable: false });
    this.service = new ecs.FargateService(this, 'Service', {
      cluster, taskDefinition: task, vpcSubnets: props.subnets, securityGroups: [this.securityGroup, networkSecurity],
      assignPublicIp: false, desiredCount: 2, minHealthyPercent: 100, circuitBreaker: { rollback: true },
      cloudMapOptions: { name: 'api', cloudMapNamespace: namespace, dnsTtl: Duration.seconds(10) },
    });
    const lbSecurity = new ec2.SecurityGroup(this, 'HttpsIngress', { vpc: cluster.vpc, allowAllOutbound: false });
    lbSecurity.addIngressRule(ec2.Peer.ipv4(props.https.ingressCidr), ec2.Port.tcp(443));
    if (connectorSecurityGroupId) {
      const connector = ec2.SecurityGroup.fromSecurityGroupId(this, 'HttpsConnector', connectorSecurityGroupId, {
        allowAllOutbound: false,
      });
      lbSecurity.connections.allowFrom(connector, ec2.Port.tcp(443));
    }
    new ec2.CfnSecurityGroupIngress(this, 'AgentCoreMcpIngress', {
      groupId: lbSecurity.securityGroupId, sourceSecurityGroupId: contextMcp.agentSecurityGroupId,
      ipProtocol: 'tcp', fromPort: 443, toPort: 443,
    });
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
    listener.addAction('BlockInternalRoutes', {
      priority: 10, conditions: [elb.ListenerCondition.pathPatterns(['/internal/*'])],
      action: elb.ListenerAction.fixedResponse(404),
    });
    if (deepSeek) {
      new ec2.CfnSecurityGroupIngress(this, 'AgentCoreModelIngress', {
        groupId: lbSecurity.securityGroupId, sourceSecurityGroupId: contextMcp.agentSecurityGroupId,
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
      // Semantic-model turns: metric binding, SQL generation from the approved model and optional answer phrasing.
      // Every relay action of runtime/agent/semantic-agent.mjs needs its path here, or the listener answers 404.
      relay.addAction('SemanticModel', { priority: 20,
        conditions: [elb.ListenerCondition.pathPatterns(['/internal/model/semantic-sql', '/internal/model/semantic-answer',
          '/internal/model/semantic-bind'])],
        action: elb.ListenerAction.forward([targets]),
      });
    }
    this.unhealthyAlarm = new cloudwatch.Alarm(this, 'UnhealthyWorkbench', {
      metric: targets.metrics.healthyHostCount({ period: Duration.minutes(1), statistic: 'Minimum' }),
      evaluationPeriods: 3, threshold: 2,
      comparisonOperator: cloudwatch.ComparisonOperator.LESS_THAN_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.BREACHING,
    });
    if (props.ask) this.service.node.addDependency(props.ask.policy);
    if (props.semantic) this.service.node.addDependency(props.semantic.policy, ...props.semantic.permissions);
    if (props.access) this.service.node.addDependency(props.access.policy);
    if (props.conversations) this.service.node.addDependency(props.conversations.policy);
    if (props.qualitySchedule) this.service.node.addDependency(props.qualitySchedule.policy);
    if (deepSeekPolicy) this.service.node.addDependency(deepSeekPolicy);
    this.host = `api.${namespace.namespaceName}`;
  }
}
