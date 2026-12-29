import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as logs from 'aws-cdk-lib/aws-logs';

export interface BookingServiceStackProps extends cdk.StackProps {
  repository: ecr.IRepository;
  vpc: ec2.IVpc;
  taskSecurityGroup: ec2.ISecurityGroup;
}

export class BookingServiceStack extends cdk.Stack {
  public readonly cluster: ecs.Cluster;
  public readonly taskDefinition: ecs.FargateTaskDefinition;
  public readonly service: ecs.FargateService;
  public readonly executionRole: iam.Role;
  public readonly taskRole: iam.Role;
  public readonly logGroup: logs.LogGroup;

  constructor(scope: Construct, id: string, props: BookingServiceStackProps) {
    super(scope, id, props);
    if (cdk.Token.isUnresolved(this.account) || cdk.Token.isUnresolved(this.region)) {
      throw new Error('BookingServiceStack requires a concrete AWS account and Region');
    }

    const pr = String(this.node.tryGetContext('pr') ?? 'local');
    const repo = this.node.tryGetContext('repo');
    const sha = this.node.tryGetContext('sha');
    const run = this.node.tryGetContext('run');
    const imageTag = String(this.node.tryGetContext('imageTag') ?? sha ?? '').trim();
    if (!imageTag) {
      throw new Error(
        'BookingServiceStack requires an immutable image tag via -c imageTag=<tag> or -c sha=<commit-sha>',
      );
    }

    const isPreview = pr !== 'production';
    const sanitizedPr =
      pr.toLowerCase().replace(/[^a-z0-9._-]/g, '-').replace(/^-+|-+$/g, '') || 'local';
    const resourceBaseName = isPreview ? `booking-pr-${sanitizedPr}` : 'booking';

    this.cluster = new ecs.Cluster(this, 'BookingCluster', {
      clusterName: resourceBaseName,
      vpc: props.vpc,
      enableFargateCapacityProviders: true,
      containerInsightsV2: ecs.ContainerInsights.DISABLED,
    });

    this.logGroup = new logs.LogGroup(this, 'BookingLogGroup', {
      logGroupName: `/ecs/${resourceBaseName}`,
      retention: isPreview ? logs.RetentionDays.ONE_WEEK : logs.RetentionDays.ONE_MONTH,
      removalPolicy: isPreview ? cdk.RemovalPolicy.DESTROY : cdk.RemovalPolicy.RETAIN,
    });

    this.executionRole = new iam.Role(this, 'TaskExecutionRole', {
      assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com'),
      description: 'ECS task execution role for pulling the booking image and writing logs',
    });
    props.repository.grantPull(this.executionRole);
    this.logGroup.grantWrite(this.executionRole);

    // Explicitly separate runtime permissions from infrastructure execution permissions.
    // The booking container makes no AWS API calls yet, so this role has zero policies attached.
    this.taskRole = new iam.Role(this, 'TaskRole', {
      assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com'),
      description: 'ECS task role for booking application runtime permissions (none required yet)',
    });

    this.taskDefinition = new ecs.FargateTaskDefinition(this, 'BookingTaskDefinition', {
      family: resourceBaseName,
      cpu: 256,
      memoryLimitMiB: 512,
      runtimePlatform: {
        cpuArchitecture: ecs.CpuArchitecture.X86_64,
        operatingSystemFamily: ecs.OperatingSystemFamily.LINUX,
      },
      executionRole: this.executionRole,
      taskRole: this.taskRole,
    });

    this.taskDefinition.addContainer('booking', {
      image: ecs.ContainerImage.fromEcrRepository(props.repository, imageTag),
      essential: true,
      portMappings: [
        {
          name: 'http',
          containerPort: 3000,
          protocol: ecs.Protocol.TCP,
        },
      ],
      environment: {
        NODE_ENV: 'production',
        PORT: '3000',
      },
      readonlyRootFilesystem: true,
      stopTimeout: cdk.Duration.seconds(30),
      logging: ecs.LogDrivers.awsLogs({
        streamPrefix: 'booking',
        logGroup: this.logGroup,
        mode: ecs.AwsLogDriverMode.NON_BLOCKING,
        maxBufferSize: cdk.Size.mebibytes(25),
      }),
      healthCheck: {
        command: [
          'CMD-SHELL',
          'node -e "fetch(\'http://127.0.0.1:3000/health\').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"',
        ],
        interval: cdk.Duration.seconds(30),
        timeout: cdk.Duration.seconds(5),
        retries: 3,
        startPeriod: cdk.Duration.seconds(15),
      },
    });

    this.service = new ecs.FargateService(this, 'BookingService', {
      serviceName: resourceBaseName,
      cluster: this.cluster,
      taskDefinition: this.taskDefinition,
      desiredCount: 2,
      assignPublicIp: false,
      vpcSubnets: {
        subnetType: ec2.SubnetType.PRIVATE_ISOLATED,
      },
      securityGroups: [props.taskSecurityGroup],
      platformVersion: ecs.FargatePlatformVersion.VERSION1_4,
      minHealthyPercent: 100,
      maxHealthyPercent: 200,
      circuitBreaker: {
        enable: true,
        rollback: true,
      },
      enableExecuteCommand: false,
      propagateTags: ecs.PropagatedTagSource.SERVICE,
    });

    // Baseline operational alarms on standard AWS/ECS service metrics.
    new cloudwatch.Alarm(this, 'ServiceUnavailableAlarm', {
      alarmName: `${resourceBaseName}-ecs-unavailable`,
      alarmDescription: 'Triggers when the booking ECS service stops reporting task CPU samples (zero running tasks)',
      metric: this.service.metricCpuUtilization({
        statistic: 'SampleCount',
        period: cdk.Duration.minutes(1),
      }),
      threshold: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.LESS_THAN_THRESHOLD,
      evaluationPeriods: 2,
      treatMissingData: cloudwatch.TreatMissingData.BREACHING,
    });

    new cloudwatch.Alarm(this, 'ServiceHighMemoryAlarm', {
      alarmName: `${resourceBaseName}-ecs-high-memory`,
      alarmDescription: 'Triggers when average memory utilization approaches the 512 MiB Fargate task limit',
      metric: this.service.metricMemoryUtilization({
        statistic: 'Average',
        period: cdk.Duration.minutes(1),
      }),
      threshold: 80,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      evaluationPeriods: 3,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });

    cdk.Tags.of(this).add('managed-by', 'cdk');
    cdk.Tags.of(this).add('preview', String(isPreview));
    cdk.Tags.of(this).add('pr', pr);
    if (repo) cdk.Tags.of(this).add('repo', String(repo));
    if (sha) cdk.Tags.of(this).add('sha', String(sha));
    if (run) cdk.Tags.of(this).add('run-id', String(run));
    cdk.Tags.of(this.cluster).add('resource', 'booking-ecs-cluster');
    cdk.Tags.of(this.service).add('resource', 'booking-ecs-service');

    new cdk.CfnOutput(this, 'ClusterName', { value: this.cluster.clusterName });
    new cdk.CfnOutput(this, 'ServiceName', { value: this.service.serviceName });
    new cdk.CfnOutput(this, 'TaskDefinitionArn', {
      value: this.taskDefinition.taskDefinitionArn,
    });
    new cdk.CfnOutput(this, 'ExecutionRoleArn', { value: this.executionRole.roleArn });
    new cdk.CfnOutput(this, 'TaskRoleArn', { value: this.taskRole.roleArn });
    new cdk.CfnOutput(this, 'LogGroupName', { value: this.logGroup.logGroupName });
  }
}
