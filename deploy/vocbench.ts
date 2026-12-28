import * as cdk from 'aws-cdk-lib';
import {
  aws_ec2 as ec2, aws_ecr_assets as assets, aws_ecr as ecr, aws_ecs as ecs, aws_efs as efs, aws_iam as iam,
  aws_logs as logs, aws_servicediscovery as discovery,
} from 'aws-cdk-lib';
import { fileURLToPath } from 'node:url';
import { Construct } from 'constructs';
import { dataRemoval, freshDns, freshNamespace, productionDeployment } from './fresh-config.js';

export const vocbenchHost = 'vocbench.t5.sage.internal';
export const vocbenchPort = 1979;

interface T5VocBenchProps extends cdk.StackProps {
  vpcId: string;
  zones: string[];
  subnetIds: string[];
  clusterName: string;
  image?: string;
  domainsSecurityGroup: string;
  connectorSecurityGroup: string;
}

export class VocBenchStack extends cdk.Stack {
  readonly securityGroup: ec2.SecurityGroup;
  constructor(scope: Construct, id: string, props: T5VocBenchProps) {
    super(scope, id, props);
    const vpc = ec2.Vpc.fromVpcAttributes(this, 'Vpc', {
      vpcId: props.vpcId, availabilityZones: props.zones, privateSubnetIds: props.subnetIds,
    });
    if (freshNamespace(this)) {
      for (const subnet of vpc.privateSubnets) cdk.Annotations.of(subnet).acknowledgeWarning(
        '@aws-cdk/aws-ec2:noSubnetRouteTableId', 'The service uses imported subnet IDs without modifying their routes.');
    }
    const cluster = ecs.Cluster.fromClusterAttributes(this, 'ExistingCluster', {
      clusterName: props.clusterName, vpc, securityGroups: [],
    });
    const subnets = { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS };
    const security = this.securityGroup = new ec2.SecurityGroup(this, 'VocBenchSecurity', { vpc, allowAllOutbound: false });
    security.addEgressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(443));
    for (const [name, id] of [
      ['Domains', props.domainsSecurityGroup], ['Connector', props.connectorSecurityGroup],
    ]) {
      const client = ec2.SecurityGroup.fromSecurityGroupId(this, name, id, { allowAllOutbound: false });
      client.connections.allowTo(security, ec2.Port.tcp(vocbenchPort));
    }

    const storageSecurity = new ec2.SecurityGroup(this, 'StorageSecurity', { vpc, allowAllOutbound: false });
    const storage = new efs.FileSystem(this, 'Data', {
      vpc, vpcSubnets: subnets, encrypted: true, allowAnonymousAccess: false,
      enableAutomaticBackups: productionDeployment(this) || !freshNamespace(this), removalPolicy: dataRemoval(this),
      securityGroup: storageSecurity,
    });
    const storageResource = storage.node.defaultChild as efs.CfnFileSystem;
    storageResource.fileSystemPolicy = new iam.PolicyDocument({ statements: [
      new iam.PolicyStatement({
        effect: iam.Effect.DENY,
        actions: ['elasticfilesystem:ClientMount', 'elasticfilesystem:ClientWrite', 'elasticfilesystem:ClientRootAccess'],
        principals: [new iam.AnyPrincipal()], resources: ['*'],
        conditions: { Bool: { 'aws:SecureTransport': 'false' } },
      }),
    ] }).toJSON();
    security.connections.allowTo(storage, ec2.Port.tcp(2049));
    const access = storage.addAccessPoint('SemanticTurkey', {
      path: '/vocbench', posixUser: { uid: '1000', gid: '1000' },
      createAcl: { ownerUid: '1000', ownerGid: '1000', permissions: '0750' },
    });
    const task = new ecs.FargateTaskDefinition(this, 'Task', { cpu: 1024, memoryLimitMiB: 4096 });
    task.addToTaskRolePolicy(new iam.PolicyStatement({
      actions: ['elasticfilesystem:ClientMount', 'elasticfilesystem:ClientWrite'],
      resources: [storage.fileSystemArn],
      conditions: { StringEquals: { 'elasticfilesystem:AccessPointArn': access.accessPointArn } },
    }));
    task.addVolume({
      name: 'ProjectData',
      efsVolumeConfiguration: {
        fileSystemId: storage.fileSystemId, transitEncryption: 'ENABLED',
        authorizationConfig: { accessPointId: access.accessPointId, iam: 'ENABLED' },
      },
    });
    const logGroup = new logs.LogGroup(this, 'Logs', {
      retention: logs.RetentionDays.ONE_MONTH, removalPolicy: dataRemoval(this),
    });
    const image = (() => {
      if (!props.image && freshNamespace(this)) {
        return ecs.ContainerImage.fromAsset(fileURLToPath(new URL('../extensions/vocbench/', import.meta.url)), {
          platform: assets.Platform.LINUX_AMD64,
        });
      }
      const pinned = /^.+?\/(.+?)@((?:sha256:)[a-f\d]{64})$/.exec(props.image ?? '');
      if (!pinned) throw new Error('Pin the VocBench image by ECR digest.');
      const repository = ecr.Repository.fromRepositoryName(this, 'ImageRepository', pinned[1]);
      return ecs.ContainerImage.fromEcrRepository(repository, pinned[2]);
    })();
    const container = task.addContainer('VocBench', {
      image,
      environment: {
        JAVA_TOOL_OPTIONS: '-Xms256m -Xmx1536m -Dsemanticturkey.data.dir=/state/SemanticTurkeyData',
      },
      logging: ecs.LogDrivers.awsLogs({ streamPrefix: 'vocbench', logGroup }),
    });
    container.addPortMappings({ containerPort: vocbenchPort });
    container.addMountPoints({ sourceVolume: 'ProjectData', containerPath: '/state', readOnly: false });

    const namespace = new discovery.PrivateDnsNamespace(this, 'Namespace', { name: freshDns(this, 't5.sage.internal'), vpc });
    const service = new ecs.FargateService(this, 'Service', {
      cluster, taskDefinition: task, securityGroups: [security], vpcSubnets: subnets,
      assignPublicIp: false, desiredCount: 1, minHealthyPercent: 0, maxHealthyPercent: 100,
      circuitBreaker: { rollback: true },
      cloudMapOptions: { name: 'vocbench', cloudMapNamespace: namespace, dnsTtl: cdk.Duration.seconds(10) },
    });
    service.node.addDependency(storage.mountTargetsAvailable);
    new cdk.CfnOutput(this, 'VocBenchHost', { value: freshDns(this, vocbenchHost) });
    new cdk.CfnOutput(this, 'VocBenchService', { value: service.serviceName });
    new cdk.CfnOutput(this, 'Cluster', { value: cluster.clusterName });
    new cdk.CfnOutput(this, 'ProjectStorage', { value: storage.fileSystemId });
    new cdk.CfnOutput(this, 'VocBenchSecurityGroup', { value: security.securityGroupId });
  }
}
