import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';

export class BookingNetworkStack extends cdk.Stack {
  public readonly vpc: ec2.Vpc;
  public readonly taskSecurityGroup: ec2.SecurityGroup;
  public readonly endpointSecurityGroup: ec2.SecurityGroup;

  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    if (cdk.Token.isUnresolved(this.account) || cdk.Token.isUnresolved(this.region)) {
      throw new Error('BookingNetworkStack requires a concrete AWS account and Region');
    }

    const pr = String(this.node.tryGetContext('pr') ?? 'local');
    const repo = this.node.tryGetContext('repo');
    const sha = this.node.tryGetContext('sha');
    const run = this.node.tryGetContext('run');
    const isPreview = pr !== 'production';
    const sanitizedPr =
      pr.toLowerCase().replace(/[^a-z0-9._-]/g, '-').replace(/^-+|-+$/g, '') || 'local';
    const vpcName = isPreview ? `booking-pr-${sanitizedPr}` : 'booking';

    this.vpc = new ec2.Vpc(this, 'BookingVpc', {
      vpcName,
      ipAddresses: ec2.IpAddresses.cidr('10.0.0.0/16'),
      maxAzs: 2,
      natGateways: 0,
      enableDnsHostnames: true,
      enableDnsSupport: true,
      restrictDefaultSecurityGroup: true,
      subnetConfiguration: [
        {
          name: 'Public',
          subnetType: ec2.SubnetType.PUBLIC,
          cidrMask: 24,
          mapPublicIpOnLaunch: false,
        },
        {
          name: 'Private',
          subnetType: ec2.SubnetType.PRIVATE_ISOLATED,
          cidrMask: 24,
        },
      ],
    });

    this.taskSecurityGroup = new ec2.SecurityGroup(this, 'TaskSecurityGroup', {
      vpc: this.vpc,
      description: 'Security group for private booking ECS Fargate tasks',
      allowAllOutbound: false,
    });

    this.endpointSecurityGroup = new ec2.SecurityGroup(this, 'EndpointSecurityGroup', {
      vpc: this.vpc,
      description: 'Security group for booking VPC interface endpoints',
      allowAllOutbound: false,
    });

    this.endpointSecurityGroup.addIngressRule(
      this.taskSecurityGroup,
      ec2.Port.tcp(443),
      'Allow HTTPS from booking tasks to VPC interface endpoints',
    );

    this.taskSecurityGroup.addEgressRule(
      this.endpointSecurityGroup,
      ec2.Port.tcp(443),
      'Allow HTTPS from booking tasks to VPC interface endpoints',
    );

    this.taskSecurityGroup.addEgressRule(
      ec2.Peer.anyIpv4(),
      ec2.Port.tcp(443),
      'Allow HTTPS to S3 gateway endpoint prefix list (private route table has no internet route)',
    );

    const privateSubnets: ec2.SubnetSelection = {
      subnetType: ec2.SubnetType.PRIVATE_ISOLATED,
    };

    const s3Endpoint = this.vpc.addGatewayEndpoint('S3GatewayEndpoint', {
      service: ec2.GatewayVpcEndpointAwsService.S3,
      subnets: [privateSubnets],
    });
    s3Endpoint.addToPolicy(
      new iam.PolicyStatement({
        sid: 'AllowEcrLayerDownloads',
        effect: iam.Effect.ALLOW,
        principals: [new iam.AnyPrincipal()],
        actions: ['s3:GetObject'],
        resources: [`arn:aws:s3:::prod-${this.region}-starport-layer-bucket/*`],
      }),
    );

    const accountCondition = {
      StringEquals: {
        'aws:PrincipalAccount': this.account,
      },
    };

    const ecrEndpointStatements = [
      new iam.PolicyStatement({
        sid: 'AllowAccountEcrAuthToken',
        effect: iam.Effect.ALLOW,
        principals: [new iam.AnyPrincipal()],
        actions: ['ecr:GetAuthorizationToken'],
        resources: ['*'],
        conditions: accountCondition,
      }),
      new iam.PolicyStatement({
        sid: 'AllowAccountEcrImagePull',
        effect: iam.Effect.ALLOW,
        principals: [new iam.AnyPrincipal()],
        actions: [
          'ecr:BatchCheckLayerAvailability',
          'ecr:GetDownloadUrlForLayer',
          'ecr:BatchGetImage',
        ],
        resources: [`arn:aws:ecr:${this.region}:${this.account}:repository/*`],
        conditions: accountCondition,
      }),
    ];

    const ecrApiEndpoint = this.vpc.addInterfaceEndpoint('EcrApiEndpoint', {
      service: ec2.InterfaceVpcEndpointAwsService.ECR,
      subnets: privateSubnets,
      privateDnsEnabled: true,
      open: false,
      securityGroups: [this.endpointSecurityGroup],
    });
    for (const statement of ecrEndpointStatements) {
      ecrApiEndpoint.addToPolicy(statement);
    }

    const ecrDkrEndpoint = this.vpc.addInterfaceEndpoint('EcrDkrEndpoint', {
      service: ec2.InterfaceVpcEndpointAwsService.ECR_DOCKER,
      subnets: privateSubnets,
      privateDnsEnabled: true,
      open: false,
      securityGroups: [this.endpointSecurityGroup],
    });
    for (const statement of ecrEndpointStatements) {
      ecrDkrEndpoint.addToPolicy(statement);
    }

    const logsEndpoint = this.vpc.addInterfaceEndpoint('CloudWatchLogsEndpoint', {
      service: ec2.InterfaceVpcEndpointAwsService.CLOUDWATCH_LOGS,
      subnets: privateSubnets,
      privateDnsEnabled: true,
      open: false,
      securityGroups: [this.endpointSecurityGroup],
    });
    logsEndpoint.addToPolicy(
      new iam.PolicyStatement({
        sid: 'AllowAccountLogDelivery',
        effect: iam.Effect.ALLOW,
        principals: [new iam.AnyPrincipal()],
        actions: [
          'logs:CreateLogStream',
          'logs:PutLogEvents',
          'logs:DescribeLogStreams',
        ],
        resources: [`arn:aws:logs:${this.region}:${this.account}:log-group:*`],
        conditions: accountCondition,
      }),
    );

    const secretsEndpoint = this.vpc.addInterfaceEndpoint('SecretsManagerEndpoint', {
      service: ec2.InterfaceVpcEndpointAwsService.SECRETS_MANAGER,
      subnets: privateSubnets,
      privateDnsEnabled: true,
      open: false,
      securityGroups: [this.endpointSecurityGroup],
    });
    secretsEndpoint.addToPolicy(
      new iam.PolicyStatement({
        sid: 'AllowAccountSecretReads',
        effect: iam.Effect.ALLOW,
        principals: [new iam.AnyPrincipal()],
        actions: ['secretsmanager:GetSecretValue', 'secretsmanager:DescribeSecret'],
        resources: [`arn:aws:secretsmanager:${this.region}:${this.account}:secret:*`],
        conditions: accountCondition,
      }),
    );

    cdk.Tags.of(this).add('managed-by', 'cdk');
    cdk.Tags.of(this).add('preview', String(isPreview));
    cdk.Tags.of(this).add('pr', pr);
    if (repo) cdk.Tags.of(this).add('repo', String(repo));
    if (sha) cdk.Tags.of(this).add('sha', String(sha));
    if (run) cdk.Tags.of(this).add('run-id', String(run));
    cdk.Tags.of(this.vpc).add('resource', 'booking-vpc');

    new cdk.CfnOutput(this, 'VpcId', { value: this.vpc.vpcId });
    new cdk.CfnOutput(this, 'PublicSubnetIds', {
      value: this.vpc.publicSubnets.map((subnet) => subnet.subnetId).join(','),
    });
    new cdk.CfnOutput(this, 'PrivateSubnetIds', {
      value: this.vpc.isolatedSubnets.map((subnet) => subnet.subnetId).join(','),
    });
    new cdk.CfnOutput(this, 'TaskSecurityGroupId', {
      value: this.taskSecurityGroup.securityGroupId,
    });
    new cdk.CfnOutput(this, 'EndpointSecurityGroupId', {
      value: this.endpointSecurityGroup.securityGroupId,
    });
  }
}
