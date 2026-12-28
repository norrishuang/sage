import * as cdk from 'aws-cdk-lib';
import { aws_ec2 as ec2, aws_ecs as ecs, aws_ecr_assets as assets,
  aws_efs as efs, aws_iam as iam, aws_logs as logs } from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { fileURLToPath } from 'node:url';
import { freshDns } from './fresh-config.js';
import type { SageRuntime } from './stacks.js';

// The RDF4J graph store of approved semantic revisions and SHACL validation.
export class SageExtensions extends cdk.Stack {
  readonly securityGroup: ec2.SecurityGroup;
  constructor(scope: Construct, id: string, props: cdk.StackProps, runtime: SageRuntime) {
    super(scope, id, props);
    const connector = runtime.sessionSecurity;
    const vpc = runtime.vpc;
    const subnets = { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS };
    const cluster = new ecs.Cluster(this, 'Cluster', {
      vpc, defaultCloudMapNamespace: { name: freshDns(this, 'extensions.sage.internal') },
    });
    const fileSystem = new efs.FileSystem(this, 'ProjectStorage', {
      vpc, vpcSubnets: subnets, encrypted: true, allowAnonymousAccess: false,
      removalPolicy: cdk.RemovalPolicy.RETAIN, enableAutomaticBackups: true,
    });
    const appSecurity = this.securityGroup = new ec2.SecurityGroup(this, 'Applications', { vpc, allowAllOutbound: false });
    appSecurity.addEgressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(443));
    appSecurity.connections.allowTo(fileSystem, ec2.Port.tcp(2049));

    const app = { id: 'Rdf4j', host: 'rdf4j', port: 8080, memory: 2048, mount: '/root/.RDF4J' };
    const role = new iam.Role(this, app.id + 'Role', { assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com') });
    const definition = new ecs.FargateTaskDefinition(this, app.id + 'Task', {
      cpu: 1024, memoryLimitMiB: app.memory, taskRole: role,
    });
    const container = definition.addContainer(app.id, {
      image: ecs.ContainerImage.fromAsset(fileURLToPath(new URL('../extensions/' + app.host, import.meta.url)), {
        platform: assets.Platform.LINUX_AMD64, exclude: ['node_modules', '.env*'],
      }),
      logging: ecs.LogDrivers.awsLogs({ streamPrefix: app.host, logRetention: logs.RetentionDays.ONE_MONTH }),
    });
    container.addPortMappings({ containerPort: app.port });

    const accessPoint = fileSystem.addAccessPoint(app.id + 'Data', {
      path: '/' + app.host, posixUser: { uid: '1000', gid: '1000' },
      createAcl: { ownerUid: '1000', ownerGid: '1000', permissions: '0750' },
    });
    role.addToPrincipalPolicy(new iam.PolicyStatement({
      actions: ['elasticfilesystem:ClientMount', 'elasticfilesystem:ClientWrite'],
      resources: [fileSystem.fileSystemArn],
      conditions: { StringEquals: { 'elasticfilesystem:AccessPointArn': accessPoint.accessPointArn } },
    }));
    definition.addVolume({ name: 'ProjectData', efsVolumeConfiguration: {
      fileSystemId: fileSystem.fileSystemId, transitEncryption: 'ENABLED',
      authorizationConfig: { accessPointId: accessPoint.accessPointId, iam: 'ENABLED' },
    } });
    container.addMountPoints({ sourceVolume: 'ProjectData', containerPath: app.mount, readOnly: false });

    new ec2.CfnSecurityGroupEgress(this, app.id + 'FromSession', {
      groupId: connector.securityGroupId, destinationSecurityGroupId: appSecurity.securityGroupId,
      ipProtocol: 'tcp', fromPort: app.port, toPort: app.port,
    });
    new ec2.CfnSecurityGroupIngress(this, app.id + 'SessionIngress', {
      groupId: appSecurity.securityGroupId, sourceSecurityGroupId: connector.securityGroupId,
      ipProtocol: 'tcp', fromPort: app.port, toPort: app.port,
    });
    new ec2.CfnSecurityGroupIngress(this, app.id + 'WorkbenchIngress', {
      groupId: appSecurity.securityGroupId, sourceSecurityGroupId: runtime.workbenchSecurity.securityGroupId,
      ipProtocol: 'tcp', fromPort: app.port, toPort: app.port,
    });
    const service = new ecs.FargateService(this, app.id + 'Service', {
      cluster, taskDefinition: definition, securityGroups: [appSecurity],
      assignPublicIp: false, vpcSubnets: subnets, circuitBreaker: { rollback: true },
      minHealthyPercent: 0, maxHealthyPercent: 100, cloudMapOptions: { name: app.host },
    });
    service.node.addDependency(fileSystem.mountTargetsAvailable);
    new cdk.CfnOutput(this, app.id + 'Address', { value: `${freshDns(this, app.host + '.extensions.sage.internal')}:${app.port}` });
    new cdk.CfnOutput(this, 'FileSystemId', { value: fileSystem.fileSystemId });
    new cdk.CfnOutput(this, 'Rdf4jSecurityGroup', { value: appSecurity.securityGroupId });
    new cdk.CfnOutput(this, 'RetainedFileSystem', { value: fileSystem.fileSystemId });
  }
}
