import * as cdk from 'aws-cdk-lib';
import { aws_ec2 as ec2, aws_ecs as ecs, aws_iam as iam, aws_kms as kms, aws_servicediscovery as discovery } from 'aws-cdk-lib';
import { T4Data, t4ServiceConfig } from '../deploy/t4-data.js';
import { DomainService, type OidcConfiguration } from '../deploy/domains.js';
import { t5ServiceConfig } from '../deploy/t5-config.js';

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
} else {
  const stack = new cdk.Stack(app, 'SageDomains', { env });
  const t4 = t4Mode === 'true' ? t4ServiceConfig(stack) : undefined;
  const vpc = ec2.Vpc.fromVpcAttributes(stack, 'Vpc', {
    vpcId: required('SAGE_T2_VPC_ID'),
    availabilityZones: required('SAGE_T2_AZS').split(','),
    privateSubnetIds: required('SAGE_T2_SUBNETS').split(','),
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
  const domains = new DomainService(stack, 'Domains', {
    cluster, namespace, oidc, t4, t5,
    subnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
    connectorSecurityGroupId: required('SAGE_T2_CONNECTOR_SG'),
  });
  new cdk.CfnOutput(stack, 'ServiceHost', { value: domains.host });
  new cdk.CfnOutput(stack, 'ServiceName', { value: domains.service.serviceName });
  new cdk.CfnOutput(stack, 'LogGroup', { value: domains.logGroup.logGroupName });
}
