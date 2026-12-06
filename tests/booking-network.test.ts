import assert from 'node:assert/strict';
import test from 'node:test';
import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { BookingNetworkStack } from '../lib/booking-network-stack';

test('provisions a two-AZ VPC with isolated private subnets, zero NAT gateways, and scoped AWS endpoints', () => {
  const app = new App({
    context: {
      pr: '123',
      repo: 'owner/repo',
      sha: 'abc1234',
      run: '42',
    },
  });
  const stack = new BookingNetworkStack(app, 'BookingNetwork-PR123', {
    env: { account: '111111111111', region: 'us-east-1' },
  });
  const template = Template.fromStack(stack);

  // VPC CIDR, DNS, and tags.
  template.resourceCountIs('AWS::EC2::VPC', 1);
  template.hasResourceProperties('AWS::EC2::VPC', {
    CidrBlock: '10.0.0.0/16',
    EnableDnsHostnames: true,
    EnableDnsSupport: true,
    Tags: Match.arrayWith([
      { Key: 'managed-by', Value: 'cdk' },
      { Key: 'Name', Value: 'booking-pr-123' },
      { Key: 'pr', Value: '123' },
      { Key: 'preview', Value: 'true' },
      { Key: 'repo', Value: 'owner/repo' },
      { Key: 'resource', Value: 'booking-vpc' },
      { Key: 'run-id', Value: '42' },
      { Key: 'sha', Value: 'abc1234' },
    ]),
  });

  // Two public + two private isolated /24 subnets across two AZs; no auto-assigned public IPs.
  template.resourceCountIs('AWS::EC2::Subnet', 4);
  const subnetEntries = Object.entries(template.findResources('AWS::EC2::Subnet')) as Array<
    [
      string,
      {
        Properties: {
          AvailabilityZone: string;
          CidrBlock: string;
          MapPublicIpOnLaunch?: boolean;
          Tags?: Array<{ Key: string; Value: string }>;
        };
      },
    ]
  >;
  const publicSubnetIds = new Set<string>();
  const privateSubnetIds = new Set<string>();
  const publicAzs = new Set<string>();
  const privateAzs = new Set<string>();
  for (const [logicalId, subnet] of subnetEntries) {
    assert.ok(
      subnet.Properties.CidrBlock.endsWith('/24'),
      `Expected /24 subnet, got ${subnet.Properties.CidrBlock}`,
    );
    assert.notEqual(subnet.Properties.MapPublicIpOnLaunch, true);
    const typeTag = subnet.Properties.Tags?.find((t) => t.Key === 'aws-cdk:subnet-type')?.Value;
    if (typeTag === 'Public') {
      publicSubnetIds.add(logicalId);
      publicAzs.add(subnet.Properties.AvailabilityZone);
    } else if (typeTag === 'Isolated') {
      privateSubnetIds.add(logicalId);
      privateAzs.add(subnet.Properties.AvailabilityZone);
    }
  }
  assert.equal(publicSubnetIds.size, 2);
  assert.equal(privateSubnetIds.size, 2);
  assert.equal(publicAzs.size, 2);
  assert.equal(privateAzs.size, 2);

  // Map each route table logical ID to whether it belongs to Public or Private subnets.
  const associations = Object.values(
    template.findResources('AWS::EC2::SubnetRouteTableAssociation'),
  ) as Array<{
    Properties: { SubnetId: { Ref: string }; RouteTableId: { Ref: string } };
  }>;
  const publicRouteTableIds = new Set<string>();
  const privateRouteTableIds = new Set<string>();
  for (const assoc of associations) {
    if (publicSubnetIds.has(assoc.Properties.SubnetId.Ref)) {
      publicRouteTableIds.add(assoc.Properties.RouteTableId.Ref);
    }
    if (privateSubnetIds.has(assoc.Properties.SubnetId.Ref)) {
      privateRouteTableIds.add(assoc.Properties.RouteTableId.Ref);
    }
  }
  assert.equal(publicRouteTableIds.size, 2);
  assert.equal(privateRouteTableIds.size, 2);

  // Internet gateway for public subnets; zero NAT gateways and zero Elastic IPs.
  template.resourceCountIs('AWS::EC2::InternetGateway', 1);
  template.resourceCountIs('AWS::EC2::NatGateway', 0);
  template.resourceCountIs('AWS::EC2::EIP', 0);

  // Only the two public route tables have a default internet route.
  template.resourceCountIs('AWS::EC2::Route', 2);
  const routes = Object.values(template.findResources('AWS::EC2::Route')) as Array<{
    Properties: {
      RouteTableId: { Ref: string };
      DestinationCidrBlock?: string;
      GatewayId?: unknown;
      NatGatewayId?: unknown;
    };
  }>;
  for (const route of routes) {
    assert.ok(
      publicRouteTableIds.has(route.Properties.RouteTableId.Ref),
      `Default route attached to non-public route table ${route.Properties.RouteTableId.Ref}`,
    );
    assert.equal(route.Properties.DestinationCidrBlock, '0.0.0.0/0');
    assert.ok(route.Properties.GatewayId, 'Default route must target the Internet Gateway');
    assert.equal(route.Properties.NatGatewayId, undefined);
  }

  // Locate security group logical IDs so endpoint & rule wiring are asserted strictly.
  const securityGroups = Object.entries(template.findResources('AWS::EC2::SecurityGroup')) as Array<
    [
      string,
      {
        Properties: {
          GroupDescription: string;
          SecurityGroupIngress?: unknown[];
          SecurityGroupEgress?: Array<{ CidrIp?: string; IpProtocol?: string; FromPort?: number; ToPort?: number }>;
        };
      },
    ]
  >;
  assert.equal(securityGroups.length, 2);
  const taskSgEntry = securityGroups.find(
    ([, sg]) => sg.Properties.GroupDescription === 'Security group for private booking ECS Fargate tasks',
  );
  const endpointSgEntry = securityGroups.find(
    ([, sg]) => sg.Properties.GroupDescription === 'Security group for booking VPC interface endpoints',
  );
  assert.ok(taskSgEntry, 'Missing TaskSecurityGroup');
  assert.ok(endpointSgEntry, 'Missing EndpointSecurityGroup');
  const [taskSgLogicalId] = taskSgEntry;
  const [endpointSgLogicalId, endpointSgResource] = endpointSgEntry;

  // Endpoint SG has no permissive egress (only CDK's disallow-all placeholder).
  for (const rule of endpointSgResource.Properties.SecurityGroupEgress ?? []) {
    assert.notEqual(rule.CidrIp, '0.0.0.0/0');
  }

  // Five VPC endpoints total: 1 S3 gateway + 4 PrivateLink interface endpoints.
  template.resourceCountIs('AWS::EC2::VPCEndpoint', 5);

  const endpoints = Object.values(template.findResources('AWS::EC2::VPCEndpoint')) as Array<{
    Properties: {
      VpcEndpointType?: string;
      ServiceName: unknown;
      PrivateDnsEnabled?: boolean;
      RouteTableIds?: Array<{ Ref: string }>;
      SubnetIds?: Array<{ Ref: string }>;
      SecurityGroupIds?: Array<{ 'Fn::GetAtt': [string, string] }>;
      PolicyDocument?: {
        Statement: Array<{
          Sid?: string;
          Effect?: string;
          Principal?: unknown;
          Action?: string | string[];
          Resource?: string | string[];
          Condition?: Record<string, Record<string, string>>;
        }>;
      };
    };
  }>;

  // S3 Gateway Endpoint attached strictly to private route tables with AWS's minimum ECR policy.
  const gatewayEndpoints = endpoints.filter((e) => e.Properties.VpcEndpointType === 'Gateway');
  assert.equal(gatewayEndpoints.length, 1);
  const s3Gateway = gatewayEndpoints[0];
  assert.deepEqual(
    new Set((s3Gateway.Properties.RouteTableIds ?? []).map((r) => r.Ref)),
    privateRouteTableIds,
  );
  template.hasResourceProperties('AWS::EC2::VPCEndpoint', {
    VpcEndpointType: 'Gateway',
    ServiceName: {
      'Fn::Join': ['', ['com.amazonaws.', { Ref: 'AWS::Region' }, '.s3']],
    },
    PolicyDocument: {
      Statement: [
        Match.objectLike({
          Sid: 'AllowEcrLayerDownloads',
          Effect: 'Allow',
          Principal: { AWS: '*' },
          Action: 's3:GetObject',
          Resource: 'arn:aws:s3:::prod-us-east-1-starport-layer-bucket/*',
          Condition: Match.absent(),
        }),
      ],
    },
  });

  // Four Interface Endpoints attached strictly to private subnets and EndpointSecurityGroup.
  const expectedInterfaceServices: Record<string, string[]> = {
    'com.amazonaws.us-east-1.ecr.api': [
      'ecr:GetAuthorizationToken',
      'ecr:BatchCheckLayerAvailability',
      'ecr:GetDownloadUrlForLayer',
      'ecr:BatchGetImage',
    ],
    'com.amazonaws.us-east-1.ecr.dkr': [
      'ecr:GetAuthorizationToken',
      'ecr:BatchCheckLayerAvailability',
      'ecr:GetDownloadUrlForLayer',
      'ecr:BatchGetImage',
    ],
    'com.amazonaws.us-east-1.logs': [
      'logs:CreateLogStream',
      'logs:PutLogEvents',
      'logs:DescribeLogStreams',
    ],
    'com.amazonaws.us-east-1.secretsmanager': [
      'secretsmanager:GetSecretValue',
      'secretsmanager:DescribeSecret',
    ],
  };

  const interfaceEndpoints = endpoints.filter((e) => e.Properties.VpcEndpointType === 'Interface');
  assert.equal(interfaceEndpoints.length, 4);

  for (const [serviceName, expectedActions] of Object.entries(expectedInterfaceServices)) {
    const match = interfaceEndpoints.find((e) => e.Properties.ServiceName === serviceName);
    assert.ok(match, `Missing interface endpoint for ${serviceName}`);
    assert.equal(match.Properties.PrivateDnsEnabled, true);
    assert.deepEqual(
      new Set((match.Properties.SubnetIds ?? []).map((s) => s.Ref)),
      privateSubnetIds,
    );
    assert.deepEqual(match.Properties.SecurityGroupIds, [
      { 'Fn::GetAtt': [endpointSgLogicalId, 'GroupId'] },
    ]);
    const statements = match.Properties.PolicyDocument?.Statement ?? [];
    assert.ok(statements.length > 0, `Expected scoped policy on ${serviceName}`);
    const grantedActions = new Set<string>();
    for (const stmt of statements) {
      assert.equal(stmt.Condition?.StringEquals?.['aws:PrincipalAccount'], '111111111111');
      const actions = Array.isArray(stmt.Action) ? stmt.Action : stmt.Action ? [stmt.Action] : [];
      for (const action of actions) grantedActions.add(action);
    }
    assert.deepEqual(grantedActions, new Set(expectedActions));
  }

  // Default SG restriction enabled.
  template.resourceCountIs('Custom::VpcRestrictDefaultSG', 1);

  // Endpoint SG allows TCP 443 only from TaskSecurityGroup (not 0.0.0.0/0 or VPC CIDR).
  template.resourceCountIs('AWS::EC2::SecurityGroupIngress', 1);
  template.hasResourceProperties('AWS::EC2::SecurityGroupIngress', {
    GroupId: { 'Fn::GetAtt': [endpointSgLogicalId, 'GroupId'] },
    IpProtocol: 'tcp',
    FromPort: 443,
    ToPort: 443,
    SourceSecurityGroupId: { 'Fn::GetAtt': [taskSgLogicalId, 'GroupId'] },
  });

  // Task SG has zero inbound rules and explicit TCP 443 outbound rules only.
  template.hasResourceProperties('AWS::EC2::SecurityGroup', {
    GroupDescription: 'Security group for private booking ECS Fargate tasks',
    SecurityGroupIngress: Match.absent(),
    SecurityGroupEgress: [
      Match.objectLike({
        CidrIp: '0.0.0.0/0',
        IpProtocol: 'tcp',
        FromPort: 443,
        ToPort: 443,
      }),
    ],
  });

  // Cross-SG egress from TaskSecurityGroup to EndpointSecurityGroup on TCP 443.
  template.resourceCountIs('AWS::EC2::SecurityGroupEgress', 1);
  template.hasResourceProperties('AWS::EC2::SecurityGroupEgress', {
    GroupId: { 'Fn::GetAtt': [taskSgLogicalId, 'GroupId'] },
    IpProtocol: 'tcp',
    FromPort: 443,
    ToPort: 443,
    DestinationSecurityGroupId: { 'Fn::GetAtt': [endpointSgLogicalId, 'GroupId'] },
  });

  // No Flow Logs in this chapter.
  template.resourceCountIs('AWS::EC2::FlowLog', 0);

  // Stack outputs are present for downstream chapters and CLI verification.
  template.hasOutput('VpcId', {});
  template.hasOutput('PublicSubnetIds', {});
  template.hasOutput('PrivateSubnetIds', {});
  template.hasOutput('TaskSecurityGroupId', {});
  template.hasOutput('EndpointSecurityGroupId', {});
});

test('uses the production VPC name when pr context is production', () => {
  const app = new App({ context: { pr: 'production' } });
  const stack = new BookingNetworkStack(app, 'BookingNetwork', {
    env: { account: '111111111111', region: 'us-east-1' },
  });
  const template = Template.fromStack(stack);

  template.hasResourceProperties('AWS::EC2::VPC', {
    Tags: Match.arrayWith([
      { Key: 'Name', Value: 'booking' },
      { Key: 'pr', Value: 'production' },
      { Key: 'preview', Value: 'false' },
    ]),
  });
});

test('throws if the stack is synthesized without a concrete account and region', () => {
  const app = new App({ context: { pr: '99' } });
  assert.throws(
    () => new BookingNetworkStack(app, 'BookingNetwork-PR99', { env: undefined }),
    /concrete AWS account and Region/,
  );
});
