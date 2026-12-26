import * as cdk from 'aws-cdk-lib';
import { SageData, SageRuntime } from '../deploy/stacks.js';
import { SageExtensions } from '../deploy/extensions.js';
import { SageContext } from '../deploy/context.js';

const app = new cdk.App();
const region = app.node.tryGetContext('region') ?? 'cn-northwest-1';
if (region !== 'cn-northwest-1' && region !== 'cn-north-1') {
  throw new Error('SAGE targets the AWS China partition. Select cn-northwest-1 or cn-north-1.');
}
const env = { account: process.env.CDK_DEFAULT_ACCOUNT, region };
const data = new SageData(app, 'SageData', { env });
const runtime = new SageRuntime(app, 'SageRuntime', { env }, data);
if (app.node.tryGetContext('productionExtensions') === 'true') {
  new SageExtensions(app, 'SageExtensions', { env }, data, runtime);
}

if (app.node.tryGetContext('contextWorkbench') === 'true') {
  new SageContext(app, 'SageContext', { env }, data, runtime);
}
