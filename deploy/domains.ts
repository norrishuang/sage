import {
  Duration, RemovalPolicy,
  aws_ec2 as ec2, aws_ecs as ecs, aws_ecr_assets as assets,
  aws_iam as iam, aws_logs as logs, aws_servicediscovery as discovery,
} from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { fileURLToPath } from 'node:url';
import { t5RuntimeImage } from './t5-runtime.js';
import { t7Port } from './t7-data.js';

export type OidcConfiguration = {
  issuer: string;
  audience: string;
} & (
  { mode: 'test'; jwks: string } |
  { mode: 'enterprise'; jwksUrl: string; bindings: string }
);

interface DomainServiceProps {
  cluster: ecs.ICluster;
  subnets: ec2.SubnetSelection;
  namespace: discovery.IPrivateDnsNamespace;
  oidc: OidcConfiguration;
  connectorSecurityGroupId?: string;
  t4?: { taskEnvironment: Record<string, string>; taskRole: iam.IRole };
  t5?: { taskEnvironment: Record<string, string>; policy: iam.CfnPolicy };
  t6?: { taskEnvironment: Record<string, string>; rdf4jSecurityGroupId: string };
  t7?: { taskEnvironment: Record<string, string>; cubeSecurityGroupId: string };
}

export class DomainService extends Construct {
  static readonly port = 8080;
  readonly service: ecs.FargateService;
  readonly securityGroup: ec2.SecurityGroup;
  readonly host: string;
  readonly logGroup: logs.LogGroup;

  constructor(scope: Construct, id: string, props: DomainServiceProps) {
    super(scope, id);
    const { cluster, oidc, namespace, connectorSecurityGroupId } = props;
    const environment: Record<string, string> = {
      ...props.t4?.taskEnvironment,
      ...props.t5?.taskEnvironment,
      ...props.t6?.taskEnvironment,
      ...props.t7?.taskEnvironment,
      PORT: String(DomainService.port),
      SAGE_OIDC_ISSUER: oidc.issuer,
      SAGE_OIDC_AUDIENCE: oidc.audience,
      ...(oidc.mode === 'test'
        ? { SAGE_OIDC_JWKS_JSON: oidc.jwks }
        : { SAGE_OIDC_JWKS_URL: oidc.jwksUrl, SAGE_OIDC_BINDINGS_JSON: oidc.bindings }),
    };
    this.securityGroup = new ec2.SecurityGroup(this, 'Security', {
      vpc: cluster.vpc, allowAllOutbound: false,
    });
    this.securityGroup.addEgressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(443));
    if (connectorSecurityGroupId) {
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
      retention: logs.RetentionDays.ONE_MONTH, removalPolicy: RemovalPolicy.RETAIN,
    });
    const task = new ecs.FargateTaskDefinition(this, 'Task', {
      cpu: 256, memoryLimitMiB: 512, taskRole: props.t4?.taskRole,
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
    this.service = new ecs.FargateService(this, 'Service', {
      cluster, taskDefinition: task, vpcSubnets: props.subnets, securityGroups: [this.securityGroup],
      assignPublicIp: false, desiredCount: 1, minHealthyPercent: 100, circuitBreaker: { rollback: true },
      cloudMapOptions: { name: 'api', cloudMapNamespace: namespace, dnsTtl: Duration.seconds(10) },
    });
    if (props.t5) this.service.node.addDependency(props.t5.policy);
    this.host = `api.${namespace.namespaceName}`;
  }
}
