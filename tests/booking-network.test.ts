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

  // Two public + two private isolated /24 subnets; no auto-assigned public IPs.
  template.resourceCountIs('AWS::EC2::Subnet', 4);
  const subnets = Object.values(template.findResources('AWS::EC2::Subnet')) as Array<{
    Properties: { CidrBlock: string; MapPublicIpOnLaunch?: boolean };
  }>;
  for (const subnet of subnets) {
    assert.ok(subnet.Properties.CidrBlock.endsWith('/24'), `Expected /24 subnet, got ${subnet.Properties.CidrBlock}`);
    assert.notEqual(subnet.Properties.MapPublicIpOnLaunch, true);
  }

  // Internet gateway for public subnets; zero NAT gateways and zero Elastic IPs.
  template.resourceCountIs('AWS::EC2::InternetGateway', 1);
  template.resourceCountIs('AWS::EC2::NatGateway', 0);
  template.resourceCountIs('AWS::EC2::EIP', 0);

  // Only the two public route tables have a default internet route.
  template.resourceCountIs('AWS::EC2::Route', 2);
  const routes = Object.values(template.findResources('AWS::EC2::Route')) as Array<{
    Properties: { DestinationCidrBlock?: string; GatewayId?: unknown; NatGatewayId?: unknown };
  }>;
  for (const route of routes) {
    assert.equal(route.Properties.DestinationCidrBlock, '0.0.0.0/0');
    assert.ok(route.Properties.GatewayId, 'Default route must target the Internet Gateway');
    assert.equal(route.Properties.NatGatewayId, undefined);
  }

  // Five VPC endpoints total: 1 S3 gateway + 4 PrivateLink interface endpoints.
  template.resourceCountIs('AWS::EC2::VPCEndpoint', 5);

  template.hasResourceProperties('AWS::EC2::VPCEndpoint', {
    VpcEndpointType: 'Gateway',
    ServiceName: {
      'Fn::Join': ['', ['com.amazonaws.', { Ref: 'AWS::Region' }, '.s3']],
    },
    RouteTableIds: [Match.anyValue(), Match.anyValue()],
    PolicyDocument: {
      Statement: Match.arrayWith([
        Match.objectLike({
          Sid: 'AllowEcrLayerDownloads',
          Effect: 'Allow',
          Action: 's3:GetObject',
          Resource: 'arn:aws:s3:::prod-us-east-1-starport-layer-bucket/*',
        }),
      ]),
    },
  });

  const expectedInterfaceServices = [
    'com.amazonaws.us-east-1.ecr.api',
    'com.amazonaws.us-east-1.ecr.dkr',
    'com.amazonaws.us-east-1.logs',
    'com.amazonaws.us-east-1.secretsmanager',
  ];

  const endpoints = Object.values(template.findResources('AWS::EC2::VPCEndpoint')) as Array<{
    Properties: {
      VpcEndpointType?: string;
      ServiceName: unknown;
      PrivateDnsEnabled?: boolean;
      SubnetIds?: unknown[];
      SecurityGroupIds?: unknown[];
      PolicyDocument?: { Statement: Array<{ Condition?: Record<string, Record<string, string>> }> };
    };
  }>;
  const interfaceEndpoints = endpoints.filter((e) => e.Properties.VpcEndpointType === 'Interface');
  assert.equal(interfaceEndpoints.length, 4);

  for (const serviceName of expectedInterfaceServices) {
    const match = interfaceEndpoints.find((e) => e.Properties.ServiceName === serviceName);
    assert.ok(match, `Missing interface endpoint for ${serviceName}`);
    assert.equal(match.Properties.PrivateDnsEnabled, true);
    assert.equal(match.Properties.SubnetIds?.length, 2);
    assert.equal(match.Properties.SecurityGroupIds?.length, 1);
    const statements = match.Properties.PolicyDocument?.Statement ?? [];
    assert.ok(statements.length > 0, `Expected scoped policy on ${serviceName}`);
    for (const stmt of statements) {
      assert.equal(stmt.Condition?.StringEquals?.['aws:PrincipalAccount'], '111111111111');
    }
  }

  // Two custom security groups (task + endpoint) and default SG restriction enabled.
  template.resourceCountIs('AWS::EC2::SecurityGroup', 2);
  template.resourceCountIs('Custom::VpcRestrictDefaultSG', 1);

  // Endpoint SG allows TCP 443 only from TaskSecurityGroup (not 0.0.0.0/0 or VPC CIDR).
  template.resourceCountIs('AWS::EC2::SecurityGroupIngress', 1);
  template.hasResourceProperties('AWS::EC2::SecurityGroupIngress', {
    IpProtocol: 'tcp',
    FromPort: 443,
    ToPort: 443,
    SourceSecurityGroupId: Match.objectLike({ 'Fn::GetAtt': Match.anyValue() }),
  });

  // Task SG has zero inbound rules and explicit TCP 443 outbound rules only.
  template.hasResourceProperties('AWS::EC2::SecurityGroup', {
    GroupDescription: 'Security group for private booking ECS Fargate tasks',
    SecurityGroupIngress: Match.absent(),
    SecurityGroupEgress: Match.arrayWith([
      Match.objectLike({
        CidrIp: '0.0.0.0/0',
        IpProtocol: 'tcp',
        FromPort: 443,
        ToPort: 443,
      }),
    ]),
  });

  // Cross-SG egress from task SG to endpoint SG on TCP 443.
  template.hasResourceProperties('AWS::EC2::SecurityGroupEgress', {
    IpProtocol: 'tcp',
    FromPort: 443,
    ToPort: 443,
    DestinationSecurityGroupId: Match.objectLike({ 'Fn::GetAtt': Match.anyValue() }),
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
