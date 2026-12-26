const cdk = require('aws-cdk-lib');
const { aws_athena: athena, aws_ec2: ec2, aws_ecr: ecr, aws_ecs: ecs, aws_iam: iam,
  aws_logs: logs } = cdk;
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const models = require('./t1-models.cjs');

const { T1_ACCOUNT: account, AWS_REGION: region, T1_VPC_ID: vpcId, T1_SUBNETS: subnetIds,
  T1_CONNECTOR_SG: connectorSg, T1_IMAGE_DIGEST: imageDigest, T1_IMAGE_REPO: repositoryName } = process.env;
if (region !== 'cn-northwest-1' || !/^[0-9]{12}$/.test(account) ||
    !/^sha256:[a-f0-9]{64}$/.test(imageDigest) || !vpcId || !subnetIds || !connectorSg || !repositoryName) {
  throw new Error('Use t1-cloud.sh with the Ningxia deployment and a digest-pinned Cube image.');
}
const app = new cdk.App();
const stack = new cdk.Stack(app, 'SageT1Cube', { env: { account, region } });
const vpc = ec2.Vpc.fromVpcAttributes(stack, 'Vpc', { vpcId, availabilityZones: [region + 'a'] });
const subnets = {
  subnets: subnetIds.split(',').map((id, i) => {
    const subnet = ec2.Subnet.fromSubnetId(stack, 'Subnet' + i, id);
    cdk.Annotations.of(subnet).acknowledgeWarning('@aws-cdk/aws-ec2:noSubnetRouteTableId',
      'ECS uses only the subnet ID.');
    return subnet;
  }),
};
const cluster = new ecs.Cluster(stack, 'Cluster', { vpc });
const sg = new ec2.SecurityGroup(stack, 'GatewayAccess', { vpc, allowAllOutbound: false });
sg.addEgressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(443));
sg.addIngressRule(ec2.Peer.securityGroupId(connectorSg), ec2.Port.tcp(14000));
const connectorEgress = new ec2.CfnSecurityGroupEgress(stack, 'ConnectorToGateway', {
  groupId: connectorSg, destinationSecurityGroupId: sg.securityGroupId,
  ipProtocol: 'tcp', fromPort: 14000, toPort: 14000,
});

const workgroup = new athena.CfnWorkGroup(stack, 'Workgroup', {
  name: 'sage-t1-cube', recursiveDeleteOption: true,
  workGroupConfiguration: {
    enforceWorkGroupConfiguration: true,
    bytesScannedCutoffPerQuery: 10_000_000,
    engineVersion: { selectedEngineVersion: 'Athena engine version 3' },
  },
});
workgroup.addPropertyOverride('WorkGroupConfiguration.ManagedQueryResultsConfiguration', { Enabled: true });
const task = new ecs.FargateTaskDefinition(stack, 'Task', { cpu: 1024, memoryLimitMiB: 4096 });
task.taskRole.addToPrincipalPolicy(new iam.PolicyStatement({
  actions: ['athena:GetWorkGroup', 'athena:StartQueryExecution', 'athena:StopQueryExecution',
    'athena:GetQueryExecution', 'athena:GetQueryResults'],
  resources: [stack.formatArn({ service: 'athena', resource: 'workgroup', resourceName: workgroup.ref })],
}));

const logGroup = new logs.LogGroup(stack, 'Logs', {
  retention: logs.RetentionDays.ONE_DAY, removalPolicy: cdk.RemovalPolicy.DESTROY,
});
const repo = ecr.Repository.fromRepositoryName(stack, 'CubeRepository', repositoryName);
const image = ecs.ContainerImage.fromEcrRepository(repo, imageDigest);

function addContainer(name, file, environment, memoryLimitMiB) {
  return task.addContainer(name, {
    image,
    entryPoint: ['node'],
    command: ['-e', readFileSync(join(__dirname, file), 'utf8')],
    environment,
    memoryLimitMiB,
    ...(name === 'Gateway' ? { healthCheck: {
      command: ['CMD', 'node', '-e',
        "fetch('http://127.0.0.1:14000/ready').then(r=>process.exit(r.status===204?0:1)).catch(()=>process.exit(1))"],
      interval: cdk.Duration.seconds(10), timeout: cdk.Duration.seconds(5),
      retries: 3, startPeriod: cdk.Duration.seconds(30),
    } } : {}),
    logging: ecs.LogDrivers.awsLogs({ logGroup, streamPrefix: 'cube-t1' }),
  });
}

for (const [i, model] of models.entries()) {
  addContainer('Model' + i, 't1-engine.cjs', {
    MODEL_CONTENT: model.content,
    MODEL_REVISION: model.revision,
    MODEL_PORT: String(model.port),
    AWS_REGION: region,
    T1_WORKGROUP: workgroup.ref,
  }, 1600);
}
const gateway = addContainer('Gateway', 't1-gateway.cjs', {
  T1_ROUTES: JSON.stringify(models.map(({ revision, port }) => [revision, port])),
}, 256);
gateway.addPortMappings({ containerPort: 14000 });
const service = new ecs.FargateService(stack, 'Service', {
  cluster, taskDefinition: task, securityGroups: [sg], vpcSubnets: subnets,
  desiredCount: 1, minHealthyPercent: 0, maxHealthyPercent: 100,
  assignPublicIp: false, circuitBreaker: { rollback: true },
});
service.node.addDependency(connectorEgress, task.taskRole);
new cdk.CfnOutput(stack, 'ClusterName', { value: cluster.clusterName });
new cdk.CfnOutput(stack, 'ServiceName', { value: service.serviceName });
new cdk.CfnOutput(stack, 'WorkgroupName', { value: workgroup.ref });
