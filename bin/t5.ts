import * as cdk from 'aws-cdk-lib';
import { VocBenchStack } from '../deploy/vocbench.js';
import { VocBenchIdentitiesStack } from '../deploy/vocbench-identities.js';
import { VocBenchInitializationStack } from '../deploy/workbench-image.js';

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name}.`);
  return value;
}

const app = new cdk.App();
const account = required('CDK_DEFAULT_ACCOUNT');
const region = required('AWS_REGION');
if (region !== 'cn-northwest-1') throw new Error('Select the Ningxia region.');
const env = { account, region };
if (app.node.tryGetContext('t5Credentials') === 'true') {
  new VocBenchIdentitiesStack(app, 'SageT5Credentials', { env, terminationProtection: true });
} else if (app.node.tryGetContext('t5Bootstrap') === 'true') {
  const invocationId = process.env.SAGE_T5_BOOTSTRAP_INVOCATION;
  const flag = invocationId ? required('SAGE_T5_BOOTSTRAP_FLAG') : undefined;
  if (flag && !['SAGE_T5_ST_BOOTSTRAP_NEW_INSTANCE', 'SAGE_T5_ST_BOOTSTRAP_OPEN_ONLY',
    'SAGE_T5_ST_BOOTSTRAP_RECONCILE'].includes(flag)) throw new Error('Invalid T5 bootstrap mode.');
  new VocBenchInitializationStack(app, 'SageT5Bootstrap', {
    env, vpcId: required('SAGE_T5_VPC_ID'), vocbenchSecurityGroup: required('SAGE_T5_VOCBENCH_SG'),
    issuer: required('SAGE_OIDC_ISSUER'), zones: required('SAGE_T5_AZS').split(','),
    invocation: invocationId && flag ? { id: invocationId, flag, cluster: required('SAGE_T5_CLUSTER'),
      subnets: required('SAGE_T5_SUBNETS').split(',') } : undefined,
  });
} else {
  const image = required('SAGE_T5_VOCBENCH_IMAGE');
  if (!image.startsWith(`${account}.dkr.ecr.${region}.amazonaws.com.cn/`)) {
    throw new Error('Use the existing Ningxia VocBench ECR image.');
  }
  new VocBenchStack(app, 'SageT5VocBench', {
    env, terminationProtection: true,
    vpcId: required('SAGE_T5_VPC_ID'),
    zones: required('SAGE_T5_AZS').split(','),
    subnetIds: required('SAGE_T5_SUBNETS').split(','),
    clusterName: required('SAGE_T5_CLUSTER'),
    image,
    domainsSecurityGroup: required('SAGE_T5_DOMAINS_SG'),
    connectorSecurityGroup: required('SAGE_T5_CONNECTOR_SG'),
  });
}
