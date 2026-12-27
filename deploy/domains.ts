import {
  Duration, IgnoreMode,
  aws_cloudwatch as cloudwatch, aws_elasticloadbalancingv2 as elb,
  aws_ec2 as ec2, aws_ecs as ecs, aws_ecr_assets as assets,
  aws_iam as iam, aws_logs as logs, aws_servicediscovery as discovery,
} from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { fileURLToPath } from 'node:url';
import { readdirSync } from 'node:fs';
import { t5RuntimeImage } from './t5-runtime.js';
import { dataRemoval, productionDeployment } from './fresh-config.js';
import { t7Port } from './t7-data.js';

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
  t4?: { taskEnvironment: Record<string, string>; taskRole: iam.IRole };
  t5?: { taskEnvironment: Record<string, string>; policy: iam.CfnPolicy };
  t6?: { taskEnvironment: Record<string, string>; rdf4jSecurityGroupId: string };
  t7?: { taskEnvironment: Record<string, string>; cubeSecurityGroupId: string };
  t8?: { taskEnvironment: Record<string, string>; ontopEnvironment: Record<string, string>; policy: iam.CfnPolicy };
  contextMcp?: {
    origin: string;
    agentSecurityGroupId: string;
    deepSeek?: { model: string; secretArn: string; secretJsonKey?: string };
  };
  t9?: { taskEnvironment: Record<string, string>; policy: iam.CfnPolicy };
}

export class DomainService extends Construct {
  static readonly port = 8080;
  readonly service: ecs.FargateService;
  readonly securityGroup: ec2.SecurityGroup;
  readonly host: string;
  readonly logGroup: logs.LogGroup;
  readonly loadBalancer?: elb.ApplicationLoadBalancer;

  constructor(scope: Construct, id: string, props: DomainServiceProps) {
    super(scope, id);
    const { cluster, oidc, namespace, connectorSecurityGroupId } = props;
    const production = productionDeployment(this);
    const { contextMcp } = props;
    const deepSeek = contextMcp?.deepSeek;
    if (contextMcp && (!props.https || !props.t8 || !props.t4)) {
      throw new Error('The Context MCP endpoint requires HTTPS and governed data access.');
    }
    const environment: Record<string, string> = {
      ...(production ? { SAGE_PRODUCTION: 'true' } : {}),
      ...props.t4?.taskEnvironment,
      ...props.t5?.taskEnvironment,
      ...props.t6?.taskEnvironment,
      ...props.t7?.taskEnvironment,
      ...props.t8?.taskEnvironment,
      ...props.t9?.taskEnvironment,
      ...(contextMcp ? { SAGE_CONTEXT_MCP_ORIGIN: contextMcp.origin,
        SAGE_CONTEXT_ATHENA_WORKGROUP: props.t8!.ontopEnvironment.SAGE_T8_ONTOP_WORKGROUP } : {}),
      ...(deepSeek ? { SAGE_CONTEXT_DEEPSEEK_MODEL: deepSeek.model, SAGE_CONTEXT_DEEPSEEK_SECRET_ARN: deepSeek.secretArn,
        ...(deepSeek.secretJsonKey ? { SAGE_CONTEXT_DEEPSEEK_SECRET_KEY: deepSeek.secretJsonKey } : {}) } : {}),
      PORT: String(DomainService.port),
      SAGE_OIDC_ISSUER: oidc.issuer,
      SAGE_OIDC_AUDIENCE: oidc.audience,
      ...(oidc.mode === 'test'
        ? { SAGE_OIDC_JWKS_JSON: oidc.jwks }
        : { SAGE_OIDC_JWKS_URL: oidc.jwksUrl, SAGE_OIDC_BINDINGS_JSON: oidc.bindings,
          ...(oidc.jwksCaPem ? { SAGE_OIDC_JWKS_CA_PEM: oidc.jwksCaPem } : {}),
        }),
    };
    this.securityGroup = new ec2.SecurityGroup(this, 'Security', {
      vpc: cluster.vpc, allowAllOutbound: false,
    });
    this.securityGroup.addEgressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(443));
    if (props.t8) this.securityGroup.addEgressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(444));
    if (connectorSecurityGroupId && !props.https) {
      const connector = ec2.SecurityGroup.fromSecurityGroupId(this, 'Connector', connectorSecurityGroupId, {
        allowAllOutbound: false,
      });
      this.securityGroup.connections.allowFrom(connector, ec2.Port.tcp(DomainService.port));
    }
    if (props.t6) {
      const rdf4j = ec2.SecurityGroup.fromSecurityGroupId(this, 'T6Rdf4j', props.t6.rdf4jSecurityGroupId, {
        allowAllOutbound: false,
      });
      this.securityGroup.connections.allowTo(rdf4j, ec2.Port.tcp(8080));
    }
    if (props.t7) {
      this.securityGroup.addEgressRule(ec2.Peer.securityGroupId(props.t7.cubeSecurityGroupId), ec2.Port.tcp(t7Port));
    }

    this.logGroup = new logs.LogGroup(this, 'Logs', {
      retention: production ? logs.RetentionDays.ONE_YEAR : logs.RetentionDays.ONE_MONTH, removalPolicy: dataRemoval(this),
    });
    const task = new ecs.FargateTaskDefinition(this, 'Task', {
      cpu: props.t8 ? 1024 : 256, memoryLimitMiB: props.t8 ? 4096 : 512, taskRole: props.t4?.taskRole,
    });
    const deepSeekPolicy = deepSeek && new iam.CfnPolicy(this, 'DeepSeekCredentialAccess', {
      roles: [task.taskRole.roleName], policyName: 'sage-deepseek-credential',
      policyDocument: new iam.PolicyDocument({ statements: [new iam.PolicyStatement({
        actions: ['secretsmanager:GetSecretValue'], resources: [deepSeek.secretArn],
      })] }),
    });
    const container = task.addContainer('Domains', {
      image: props.t5 ? t5RuntimeImage() : ecs.ContainerImage.fromAsset(fileURLToPath(new URL('../runtime/domains/', import.meta.url)), {
        platform: assets.Platform.LINUX_AMD64, exclude: ['node_modules', '.env*', '**/.env*'],
      }),
      environment,
      logging: ecs.LogDrivers.awsLogs({ streamPrefix: 'domains', logGroup: this.logGroup }),
      readonlyRootFilesystem: true,
      healthCheck: {
        command: ['CMD', 'node', '-e', "fetch('http://127.0.0.1:8080/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"],
        startPeriod: Duration.seconds(20),
      },
    });
    container.addPortMappings({ containerPort: DomainService.port });
    if (props.t8) {
      const root = fileURLToPath(new URL('../', import.meta.url));
      task.addContainer('Ontop', {
        image: ecs.ContainerImage.fromAsset(root, {
          file: 'runtime/domains/t8-ontop.Dockerfile',
          platform: assets.Platform.LINUX_AMD64,
          ignoreMode: IgnoreMode.DOCKER,
          exclude: [
            ...readdirSync(root).filter(entry => entry !== 'runtime'),
            'runtime/*', '!runtime/domains', '!runtime/context',
            'runtime/context/*', '!runtime/context/runtime.mjs',
            'runtime/domains/*', '!runtime/domains/t8-ontop.Dockerfile',
            '!runtime/domains/package.json', '!runtime/domains/package-lock.json',
            '!runtime/domains/t4-aws.mjs', '!runtime/domains/t6-sample.mjs',
            '!runtime/domains/t8-ontop-server.mjs', '!runtime/domains/t8-prepare-inventory.mjs',
            '!runtime/domains/t8-prepare-ontop.mjs',
            '!runtime/domains/t9-supply.mjs',
          ],
        }),
        environment: props.t8.ontopEnvironment,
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
      lbSecurity.connections.allowTo(this.securityGroup, ec2.Port.tcp(DomainService.port));
      const lb = this.loadBalancer = new elb.ApplicationLoadBalancer(this, 'Https', {
        vpc: cluster.vpc, vpcSubnets: props.subnets, securityGroup: lbSecurity, internetFacing: false,
        deletionProtection: true, idleTimeout: Duration.seconds(150),
      });
      const listener = lb.addListener('Listener', {
        port: 443, open: false, sslPolicy: elb.SslPolicy.RECOMMENDED_TLS,
        certificates: [elb.ListenerCertificate.fromArn(props.https.certificateArn)],
      });
      const targets = listener.addTargets('Workbench', {
        port: DomainService.port, targets: [this.service], healthCheck: { path: '/health' },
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
      }
      new cloudwatch.Alarm(this, 'UnhealthyWorkbench', {
        metric: targets.metrics.healthyHostCount({ period: Duration.minutes(1), statistic: 'Minimum' }),
        evaluationPeriods: 3, threshold: 2,
        comparisonOperator: cloudwatch.ComparisonOperator.LESS_THAN_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.BREACHING,
      });
    }
    if (props.t5) this.service.node.addDependency(props.t5.policy);
    if (props.t8) this.service.node.addDependency(props.t8.policy);
    if (props.t9) this.service.node.addDependency(props.t9.policy);
    if (deepSeekPolicy) this.service.node.addDependency(deepSeekPolicy);
    this.host = `api.${namespace.namespaceName}`;
  }
}
