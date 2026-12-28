import * as cdk from 'aws-cdk-lib';
import { MetricsStack } from '../deploy/metrics.js';

function required(name: string) {
  const value = process.env[name];
  if (!value) throw new Error('Set ' + name);
  return value;
}

const region = required('AWS_REGION');
const imageDigest = required('SAGE_T7_IMAGE_DIGEST');
if (region !== 'cn-northwest-1' || !/^sha256:[a-f0-9]{64}$/.test(imageDigest)) {
  throw new Error('Use the Ningxia environment and a digest-pinned Cube 1.8.47 image');
}
const app = new cdk.App();
new MetricsStack(app, 'SageT7Metrics', {
  env: { account: required('SAGE_T7_ACCOUNT'), region },
  terminationProtection: true,
  vpcId: required('SAGE_T7_VPC'),
  availabilityZones: required('SAGE_T7_AZS').split(','),
  privateSubnetIds: required('SAGE_T7_SUBNETS').split(','),
  clusterName: required('SAGE_T7_CLUSTER'),
  domainsSecurityGroupId: required('SAGE_T7_DOMAINS_SG'),
  imageRepository: required('SAGE_T7_IMAGE_REPOSITORY'),
  imageDigest,
});
