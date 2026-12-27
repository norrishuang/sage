import * as cdk from 'aws-cdk-lib';
import { T10Restore, sources } from '../deploy/t10-restore.js';

const app = new cdk.App();
const account = process.env.CDK_DEFAULT_ACCOUNT;
const region = 'cn-northwest-1';
if (!account || process.env.CDK_DEFAULT_REGION !== region) throw new Error('Use the Ningxia CDK environment.');
const buckets = Object.fromEntries(Object.keys(sources).map(name => {
  const bucket: unknown = app.node.tryGetContext(name);
  if (typeof bucket !== 'string' || !/^sage[a-z0-9-]{3,59}$/.test(bucket)
    || /^sage-?t10/.test(bucket)) throw new Error('Expected an existing source bucket for ' + name);
  return [name, bucket];
}));
const operatorArn: unknown = app.node.tryGetContext('operatorArn');
if (typeof operatorArn !== 'string' || !new RegExp('^arn:aws-cn:iam::' + account + ':(user|role)/[a-zA-Z0-9_+=,.@/-]+$').test(operatorArn)) {
  throw new Error('Expected the Ningxia operator IAM ARN.');
}
new T10Restore(app, 'SageT10Restore', { env: { account, region }, buckets, operatorArn });
