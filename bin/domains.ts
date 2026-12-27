import * as cdk from 'aws-cdk-lib';
import { aws_ec2 as ec2, aws_ecs as ecs, aws_iam as iam, aws_kms as kms, aws_servicediscovery as discovery } from 'aws-cdk-lib';
import { T4Data, t4ServiceConfig } from '../deploy/t4-data.js';
import { DomainService, type OidcConfiguration } from '../deploy/domains.js';
import { t5ServiceConfig } from '../deploy/t5-config.js';
import { T6Data, t6ServiceEnvironment } from '../deploy/t6-data.js';
import { t7SecurityExport, t7ServiceEnvironment } from '../deploy/t7-data.js';
import { T8Release, t8ServiceConfig } from '../deploy/t8-release.js';
import { T9Data, t9ServiceConfig } from '../deploy/t9-data.js';

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name}.`);
  return value;
}

const app = new cdk.App();
const account = required('CDK_DEFAULT_ACCOUNT');
const region = process.env.AWS_REGION ?? 'cn-northwest-1';
if (!['cn-northwest-1', 'cn-north-1'].includes(region)) throw new Error('Select an AWS China region.');
const env = { account, region };
const t4Mode = app.node.tryGetContext('domainsT4');
const t6Mode = app.node.tryGetContext('domainsT6');
const enableT7 = app.node.tryGetContext('domainsT7') === 'true';
const t9Mode = app.node.tryGetContext('domainsT9');

if (app.node.tryGetContext('domainsSigningKey') === 'true') {
  const signer = required('SAGE_T2_SIGNER_ARN');
  if (!signer.startsWith(`arn:aws-cn:iam::${account}:user/`)
    && !signer.startsWith(`arn:aws-cn:iam::${account}:role/`)) {
    throw new Error('The test signer must be an IAM user or role in the deployment account.');
  }
  const signing = new cdk.Stack(app, 'SageDomainsTestIdentity', { env, terminationProtection: true });
  const key = new kms.Key(signing, 'SigningKey', {
    description: 'SAGE T2 isolated OIDC test issuer signing',
    keySpec: kms.KeySpec.RSA_2048,
    keyUsage: kms.KeyUsage.SIGN_VERIFY,
    removalPolicy: cdk.RemovalPolicy.RETAIN,
  });
  key.addToResourcePolicy(new iam.PolicyStatement({
    actions: ['kms:GetPublicKey', 'kms:Sign'], resources: ['*'],
    principals: [new iam.ArnPrincipal(signer)],
  }));
  new cdk.CfnOutput(signing, 'SigningKeyArn', { value: key.keyArn });
} else if (t4Mode === 'fixture') {
  new T4Data(app, 'SageT4Data', { env });
} else if (t6Mode === 'fixture') {
  if (region !== 'cn-northwest-1') throw new Error('The T6 fixture requires Ningxia.');
  new T6Data(app, 'SageT6Data', { env, terminationProtection: true });
} else if (t9Mode === 'fixture') {
  if (region !== 'cn-northwest-1') throw new Error('The T9 fixture requires Ningxia.');
  new T9Data(app, 'SageT9Data', { env, terminationProtection: true });
} else if (app.node.tryGetContext('domainsT8') === 'infra') {
  if (region !== 'cn-northwest-1') throw new Error('The T8 fixture requires Ningxia.');
  new T8Release(app, 'SageT8', {
    env, terminationProtection: true,
    privateSubnetIds: required('SAGE_T2_SUBNETS').split(','), clusterName: required('SAGE_T2_CLUSTER'),
    cubeTaskDefinitionArn: required('SAGE_T8_CUBE_TASK'),
    cubeNamespaceId: required('SAGE_T8_CUBE_NAMESPACE'),
    candidateCubeEnabled: app.node.tryGetContext('t8CandidateCube') !== 'off',
  });
} else {
  const stack = new cdk.Stack(app, 'SageDomains', { env });
  if (t9Mode && t9Mode !== 'candidate' && t9Mode !== 'active') {
    throw new Error('domainsT9 must be fixture, candidate or active.');
  }
  const t4 = t4Mode === 'true' ? t4ServiceConfig(stack, t6Mode === 'true', enableT7, Boolean(t9Mode)) : undefined;
  const vpc = ec2.Vpc.fromVpcAttributes(stack, 'Vpc', {
    vpcId: required('SAGE_T2_VPC_ID'),
    availabilityZones: required('SAGE_T2_AZS').split(','),
  });
  const subnets = required('SAGE_T2_SUBNETS').split(',').map((subnetId, index) => {
    const subnet = ec2.Subnet.fromSubnetId(stack, 'DomainPrivateSubnet' + index, subnetId);
    cdk.Annotations.of(subnet).acknowledgeWarning('@aws-cdk/aws-ec2:noSubnetRouteTableId',
      'ECS uses only the private subnet IDs.');
    return subnet;
  });
  const cluster = ecs.Cluster.fromClusterAttributes(stack, 'Cluster', {
    clusterName: required('SAGE_T2_CLUSTER'), vpc, securityGroups: [],
  });
  const namespace = new discovery.PrivateDnsNamespace(stack, 'Namespace', { name: 'domains.sage.internal', vpc });
  const issuer = required('SAGE_OIDC_ISSUER');
  const audience = required('SAGE_OIDC_AUDIENCE');
  const mode = required('SAGE_T2_OIDC_MODE');
  if (mode !== 'test' && mode !== 'enterprise') throw new Error('Select test or enterprise OIDC.');
  const oidc: OidcConfiguration = mode === 'test'
    ? { mode, issuer, audience, jwks: required('SAGE_OIDC_JWKS_JSON') }
    : { mode, issuer, audience, jwksUrl: required('SAGE_OIDC_JWKS_URL'), bindings: required('SAGE_OIDC_BINDINGS_JSON') };
  const enableT5 = app.node.tryGetContext('domainsT5') === 'true';
  if (enableT5 && (!t4 || mode !== 'test' || region !== 'cn-northwest-1')) {
    throw new Error('The T5 Ningxia fixture requires T4 and isolated OIDC test mode.');
  }
  const t5 = enableT5 && t4 ? t5ServiceConfig(stack, issuer, t4.taskRole) : undefined;
  if (t6Mode === 'true' && !t5) throw new Error('The T6 Ningxia fixture requires T4 and T5.');
  const t6 = t6Mode === 'true' ? {
    taskEnvironment: t6ServiceEnvironment(),
    rdf4jSecurityGroupId: required('SAGE_T6_RDF4J_SG'),
  } : undefined;
  if (enableT7 && (!t6 || region !== 'cn-northwest-1')) {
    throw new Error('The T7 Ningxia fixture requires the T4 through T6 service configuration.');
  }
  const t7 = enableT7 ? {
    taskEnvironment: t7ServiceEnvironment(),
    cubeSecurityGroupId: cdk.Fn.importValue(t7SecurityExport),
  } : undefined;
  const enableT8 = app.node.tryGetContext('domainsT8') === 'true';
  if (enableT8 && (!t4 || !t7)) throw new Error('T8 requires the T4 through T7 Ningxia service configuration.');
  const t9Basis = app.node.tryGetContext('t9AvailableBasis') ?? 'stock';
  if (t9Mode && !['stock', 'stock-and-scheduled-receipts'].includes(t9Basis)) {
    throw new Error('t9AvailableBasis must be stock or stock-and-scheduled-receipts.');
  }
  const t8 = enableT8 && t4 ? t8ServiceConfig(stack, t4.taskRole, t9Mode ? t9Basis : undefined) : undefined;
  if (t9Mode && (!t8 || !t4 || region !== 'cn-northwest-1')) {
    throw new Error('T9 requires the T4 through T8 Ningxia service configuration.');
  }
  const t9 = t9Mode && t4 ? t9ServiceConfig(stack, t4.taskRole,
    required('SAGE_AGENTCORE_ARN'), required('SAGE_AGENTCORE_QUALIFIER'), t9Mode) : undefined;
  const domains = new DomainService(stack, 'Domains', {
    cluster, namespace, oidc, t4, t5, t6, t7, t8, t9,
    subnets: { subnets },
    connectorSecurityGroupId: required('SAGE_T2_CONNECTOR_SG'),
  });
  new cdk.CfnOutput(stack, 'ServiceHost', { value: domains.host });
  new cdk.CfnOutput(stack, 'ServiceName', { value: domains.service.serviceName });
  new cdk.CfnOutput(stack, 'LogGroup', { value: domains.logGroup.logGroupName });
}
