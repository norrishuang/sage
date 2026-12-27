import * as cdk from 'aws-cdk-lib';
import { aws_athena as athena, aws_ec2 as ec2, aws_ecs as ecs, aws_ecr_assets as assets,
  aws_efs as efs, aws_iam as iam, aws_lakeformation as lake, aws_logs as logs } from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { fileURLToPath } from 'node:url';
import { dataRemoval, freshDns, freshNamespace, productionDeployment } from './fresh-config.js';
import { db, SageData, SageRuntime } from './stacks.js';

export class SageExtensions extends cdk.Stack {
  readonly securityGroup: ec2.SecurityGroup;
  constructor(scope: Construct, id: string, props: cdk.StackProps, data: SageData, runtime: SageRuntime) {
    super(scope, id, props);
    const connector = runtime.sessionSecurity;
    if (!connector) throw new Error('productionExtensions requires sessionAccess=true.');

    const vpc = runtime.vpc;
    const subnets = { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS };
    const cluster = new ecs.Cluster(this, 'Cluster', {
      vpc, defaultCloudMapNamespace: { name: freshDns(this, 'extensions.sage.internal') },
    });
    const fileSystem = new efs.FileSystem(this, 'ProjectStorage', {
      vpc, vpcSubnets: subnets, encrypted: true, allowAnonymousAccess: false,
      removalPolicy: dataRemoval(this),
      ...(productionDeployment(this) ? { enableAutomaticBackups: true } : {}),
    });
    const appSecurity = this.securityGroup = new ec2.SecurityGroup(this, 'Applications', { vpc, allowAllOutbound: false });
    appSecurity.addEgressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(443));
    appSecurity.connections.allowTo(fileSystem, ec2.Port.tcp(2049));
    const fresh = Boolean(freshNamespace(this));
    const workgroup = fresh ? undefined : new athena.CfnWorkGroup(this, 'MetricsWorkgroup', {
      name: 'sage-metrics', recursiveDeleteOption: true,
      workGroupConfiguration: {
        enforceWorkGroupConfiguration: true, publishCloudWatchMetricsEnabled: true,
        bytesScannedCutoffPerQuery: 100_000_000,
        engineVersion: { selectedEngineVersion: 'Athena engine version 3' },
        resultConfiguration: {
          outputLocation: data.bucket.s3UrlForObject('results/sage-metrics/'),
          encryptionConfiguration: { encryptionOption: 'SSE_S3' },
        },
      },
    });

    for (const app of [
      { id: 'VocBench', host: 'vocbench', port: 1979, memory: 4096, mount: '/state' },
      { id: 'Rdf4j', host: 'rdf4j', port: 8080, memory: 2048, mount: '/root/.RDF4J' },
      { id: 'Cube', host: 'cube', port: 14000, memory: 4096 },
    ].filter(app => !fresh || app.host === 'rdf4j')) {
      const role = new iam.Role(this, app.id + 'Role', {
        ...(app.host === 'cube' ? { roleName: `sage-cube-query-${this.region}` } : {}),
        assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com'),
      });
      const definition = new ecs.FargateTaskDefinition(this, app.id + 'Task', {
        cpu: 1024, memoryLimitMiB: app.memory, taskRole: role,
      });
      const container = definition.addContainer(app.id, {
        image: ecs.ContainerImage.fromAsset(fileURLToPath(new URL('../extensions/' + app.host, import.meta.url)), {
          platform: assets.Platform.LINUX_AMD64, exclude: ['node_modules', '.cubestore', '.env*'],
        }),
        logging: ecs.LogDrivers.awsLogs({ streamPrefix: app.host, logRetention: logs.RetentionDays.ONE_MONTH }),
        ...(app.host === 'cube' ? { environment: { AWS_REGION: this.region, SAGE_CUBE_WORKGROUP: workgroup!.name } } : {}),
        ...(app.host === 'vocbench' ? { environment: {
          // Semantic Turkey creates this child directory on first startup.
          JAVA_TOOL_OPTIONS: '-Xms256m -Xmx1536m -Dsemanticturkey.data.dir=/state/SemanticTurkeyData',
        } } : {}),
      });
      container.addPortMappings({ containerPort: app.port });

      if (app.mount) {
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
      } else {
        data.grantQuery(role, { table: 'inventory_snapshot', workgroup: workgroup!.name });
        new lake.CfnPrincipalPermissions(this, 'CubeCatalogPermission', {
          principal: { dataLakePrincipalIdentifier: role.roleArn },
          resource: { database: { catalogId: this.account, name: db } },
          permissions: ['DESCRIBE'], permissionsWithGrantOption: [],
        });
        new cdk.CfnOutput(this, 'CubeQueryRoleArn', { value: role.roleArn });
      }

      new ec2.CfnSecurityGroupEgress(this, app.id + 'FromSession', {
        groupId: connector.securityGroupId, destinationSecurityGroupId: appSecurity.securityGroupId,
        ipProtocol: 'tcp', fromPort: app.port, toPort: app.port,
      });
      new ec2.CfnSecurityGroupIngress(this, app.id + 'SessionIngress', {
        groupId: appSecurity.securityGroupId, sourceSecurityGroupId: connector.securityGroupId,
        ipProtocol: 'tcp', fromPort: app.port, toPort: app.port,
      });
      if (runtime.workbenchSecurity) {
        new ec2.CfnSecurityGroupIngress(this, app.id + 'WorkbenchIngress', {
          groupId: appSecurity.securityGroupId, sourceSecurityGroupId: runtime.workbenchSecurity.securityGroupId,
          ipProtocol: 'tcp', fromPort: app.port, toPort: app.port,
        });
      }
      const service = new ecs.FargateService(this, app.id + 'Service', {
        cluster, taskDefinition: definition, securityGroups: [appSecurity],
        assignPublicIp: false, vpcSubnets: subnets, circuitBreaker: { rollback: true },
        minHealthyPercent: app.mount ? 0 : 100, maxHealthyPercent: app.mount ? 100 : 200,
        cloudMapOptions: { name: app.host },
      });
      if (app.mount) service.node.addDependency(fileSystem.mountTargetsAvailable);
      new cdk.CfnOutput(this, app.id + 'Address', { value: `${freshDns(this, app.host + '.extensions.sage.internal')}:${app.port}` });
    }
    if (workgroup) new cdk.CfnOutput(this, 'MetricsWorkgroupName', { value: workgroup!.name });
    if (productionDeployment(this)) new cdk.CfnOutput(this, 'FileSystemId', { value: fileSystem.fileSystemId });
    if (fresh) new cdk.CfnOutput(this, 'Rdf4jSecurityGroup', { value: appSecurity.securityGroupId });
    new cdk.CfnOutput(this, 'RetainedFileSystem', { value: fileSystem.fileSystemId });
  }
}
