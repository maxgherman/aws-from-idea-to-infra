import assert from 'node:assert/strict';
import test from 'node:test';
import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { BookingEcrStack } from '../lib/booking-ecr-stack';
import { BookingNetworkStack } from '../lib/booking-network-stack';
import { BookingServiceStack } from '../lib/booking-service-stack';

function synthServiceStack(context: Record<string, string>, stackSuffix = '-PR123') {
  const app = new App({ context });
  const env = { account: '111111111111', region: 'us-east-1' };
  const ecrStack = new BookingEcrStack(app, `BookingEcr${stackSuffix}`, { env });
  const networkStack = new BookingNetworkStack(app, `BookingNetwork${stackSuffix}`, { env });
  const serviceStack = new BookingServiceStack(app, `BookingService${stackSuffix}`, {
    env,
    repository: ecrStack.repository,
    vpc: networkStack.vpc,
    taskSecurityGroup: networkStack.taskSecurityGroup,
  });
  return {
    ecrStack,
    networkStack,
    serviceStack,
    template: Template.fromStack(serviceStack),
  };
}

test('provisions a private two-task Fargate service with separated roles, non-blocking logs, health check, and baseline alarms', () => {
  const { template } = synthServiceStack({
    pr: '123',
    repo: 'owner/repo',
    sha: 'abc1234',
    imageTag: 'abc1234',
    run: '42',
  });

  // ECS cluster with Fargate capacity providers and Container Insights disabled.
  template.resourceCountIs('AWS::ECS::Cluster', 1);
  template.hasResourceProperties('AWS::ECS::Cluster', {
    ClusterName: 'booking-pr-123',
    ClusterSettings: [{ Name: 'containerInsights', Value: 'disabled' }],
    Tags: Match.arrayWith([
      { Key: 'managed-by', Value: 'cdk' },
      { Key: 'pr', Value: '123' },
      { Key: 'preview', Value: 'true' },
      { Key: 'repo', Value: 'owner/repo' },
      { Key: 'resource', Value: 'booking-ecs-cluster' },
      { Key: 'run-id', Value: '42' },
      { Key: 'sha', Value: 'abc1234' },
    ]),
  });

  template.hasResourceProperties('AWS::ECS::ClusterCapacityProviderAssociations', {
    CapacityProviders: ['FARGATE', 'FARGATE_SPOT'],
  });

  // CloudWatch log group: 7-day retention and DESTROY in preview.
  template.resourceCountIs('AWS::Logs::LogGroup', 1);
  template.hasResource('AWS::Logs::LogGroup', {
    Properties: {
      LogGroupName: '/ecs/booking-pr-123',
      RetentionInDays: 7,
    },
    DeletionPolicy: 'Delete',
    UpdateReplacePolicy: 'Delete',
  });

  // Distinct execution role and task role, both assumed by ecs-tasks.amazonaws.com.
  const roles = Object.entries(template.findResources('AWS::IAM::Role')) as Array<
    [
      string,
      {
        Properties: {
          Description?: string;
          ManagedPolicyArns?: unknown[];
          AssumeRolePolicyDocument: {
            Statement: Array<{ Principal: { Service?: string } }>;
          };
        };
      },
    ]
  >;
  assert.equal(roles.length, 2);

  const executionRoleEntry = roles.find(([, r]) =>
    r.Properties.Description?.includes('execution role'),
  );
  const taskRoleEntry = roles.find(([, r]) => r.Properties.Description?.includes('task role'));
  assert.ok(executionRoleEntry, 'Missing TaskExecutionRole');
  assert.ok(taskRoleEntry, 'Missing TaskRole');

  const [executionRoleId, executionRoleResource] = executionRoleEntry;
  const [taskRoleId, taskRoleResource] = taskRoleEntry;
  assert.notEqual(executionRoleId, taskRoleId);
  assert.equal(executionRoleResource.Properties.ManagedPolicyArns, undefined);
  assert.equal(taskRoleResource.Properties.ManagedPolicyArns, undefined);

  // Only the execution role has an inline IAM policy; the task role has zero policies attached.
  const policies = Object.values(template.findResources('AWS::IAM::Policy')) as Array<{
    Properties: {
      Roles?: Array<{ Ref: string }>;
      PolicyDocument: {
        Statement: Array<{ Action: string | string[]; Resource: unknown }>;
      };
    };
  }>;
  assert.equal(policies.length, 1);
  assert.deepEqual(policies[0].Properties.Roles, [{ Ref: executionRoleId }]);

  const grantedActions = new Set<string>();
  for (const stmt of policies[0].Properties.PolicyDocument.Statement) {
    const actions = Array.isArray(stmt.Action) ? stmt.Action : [stmt.Action];
    for (const action of actions) grantedActions.add(action);
  }
  assert.ok(grantedActions.has('ecr:GetAuthorizationToken'));
  assert.ok(grantedActions.has('ecr:BatchCheckLayerAvailability'));
  assert.ok(grantedActions.has('ecr:GetDownloadUrlForLayer'));
  assert.ok(grantedActions.has('ecr:BatchGetImage'));
  assert.ok(grantedActions.has('logs:CreateLogStream'));
  assert.ok(grantedActions.has('logs:PutLogEvents'));

  // Fargate task definition: 0.25 vCPU, 512 MiB, X86_64/LINUX, default 20 GiB ephemeral storage.
  template.resourceCountIs('AWS::ECS::TaskDefinition', 1);
  template.hasResourceProperties('AWS::ECS::TaskDefinition', {
    Family: 'booking-pr-123',
    Cpu: '256',
    Memory: '512',
    NetworkMode: 'awsvpc',
    RequiresCompatibilities: ['FARGATE'],
    EphemeralStorage: Match.absent(),
    RuntimePlatform: {
      CpuArchitecture: 'X86_64',
      OperatingSystemFamily: 'LINUX',
    },
    ExecutionRoleArn: { 'Fn::GetAtt': [executionRoleId, 'Arn'] },
    TaskRoleArn: { 'Fn::GetAtt': [taskRoleId, 'Arn'] },
    ContainerDefinitions: [
      Match.objectLike({
        Name: 'booking',
        Essential: true,
        ReadonlyRootFilesystem: true,
        StopTimeout: 30,
        PortMappings: [
          Match.objectLike({
            Name: 'http',
            ContainerPort: 3000,
            Protocol: 'tcp',
          }),
        ],
        Environment: Match.arrayWith([
          { Name: 'NODE_ENV', Value: 'production' },
          { Name: 'PORT', Value: '3000' },
        ]),
        LogConfiguration: {
          LogDriver: 'awslogs',
          Options: Match.objectLike({
            'awslogs-stream-prefix': 'booking',
            mode: 'non-blocking',
            'max-buffer-size': '26214400b',
          }),
        },
        HealthCheck: Match.objectLike({
          Command: [
            'CMD-SHELL',
            Match.stringLikeRegexp('http://127\\.0\\.0\\.1:3000/health'),
          ],
          Interval: 30,
          Timeout: 5,
          Retries: 3,
          StartPeriod: 15,
        }),
      }),
    ],
  });

  // Fargate service: 2 private tasks, no public IP, platform 1.4.0, circuit breaker with rollback.
  template.resourceCountIs('AWS::ECS::Service', 1);
  template.hasResourceProperties('AWS::ECS::Service', {
    ServiceName: 'booking-pr-123',
    DesiredCount: 2,
    LaunchType: 'FARGATE',
    PlatformVersion: '1.4.0',
    EnableExecuteCommand: false,
    PropagateTags: 'SERVICE',
    DeploymentConfiguration: {
      MinimumHealthyPercent: 100,
      MaximumPercent: 200,
      DeploymentCircuitBreaker: {
        Enable: true,
        Rollback: true,
      },
    },
    NetworkConfiguration: {
      AwsvpcConfiguration: {
        AssignPublicIp: 'DISABLED',
        SecurityGroups: [Match.anyValue()],
        Subnets: [Match.anyValue(), Match.anyValue()],
      },
    },
  });

  // Baseline CloudWatch alarms.
  template.resourceCountIs('AWS::CloudWatch::Alarm', 2);
  template.hasResourceProperties('AWS::CloudWatch::Alarm', {
    AlarmName: 'booking-pr-123-ecs-unavailable',
    Namespace: 'AWS/ECS',
    MetricName: 'CPUUtilization',
    Statistic: 'SampleCount',
    Threshold: 1,
    ComparisonOperator: 'LessThanThreshold',
    EvaluationPeriods: 2,
    TreatMissingData: 'breaching',
  });
  template.hasResourceProperties('AWS::CloudWatch::Alarm', {
    AlarmName: 'booking-pr-123-ecs-high-memory',
    Namespace: 'AWS/ECS',
    MetricName: 'MemoryUtilization',
    Statistic: 'Average',
    Threshold: 80,
    ComparisonOperator: 'GreaterThanOrEqualToThreshold',
    EvaluationPeriods: 3,
    TreatMissingData: 'notBreaching',
  });

  // Stack outputs.
  template.hasOutput('ClusterName', {});
  template.hasOutput('ServiceName', {});
  template.hasOutput('TaskDefinitionArn', {});
  template.hasOutput('ExecutionRoleArn', {});
  template.hasOutput('TaskRoleArn', {});
  template.hasOutput('LogGroupName', {});
});

test('uses production naming and 30-day retained logs when pr context is production', () => {
  const { template } = synthServiceStack({ pr: 'production', sha: 'deadbeef' }, '');

  template.hasResourceProperties('AWS::ECS::Cluster', {
    ClusterName: 'booking',
  });
  template.hasResourceProperties('AWS::ECS::Service', {
    ServiceName: 'booking',
  });
  template.hasResource('AWS::Logs::LogGroup', {
    Properties: {
      LogGroupName: '/ecs/booking',
      RetentionInDays: 30,
    },
    DeletionPolicy: 'Retain',
    UpdateReplacePolicy: 'Retain',
  });
});

test('throws when synthesized without an image tag or commit sha', () => {
  assert.throws(
    () => synthServiceStack({ pr: '99' }, '-PR99'),
    /requires an immutable image tag/,
  );
});

test('throws when synthesized without a concrete account and region', () => {
  const app = new App({ context: { pr: '99', imageTag: 'abc1234' } });
  const env = { account: '111111111111', region: 'us-east-1' };
  const ecrStack = new BookingEcrStack(app, 'BookingEcr-PR99', { env });
  const networkStack = new BookingNetworkStack(app, 'BookingNetwork-PR99', { env });

  assert.throws(
    () =>
      new BookingServiceStack(app, 'BookingService-PR99', {
        env: undefined,
        repository: ecrStack.repository,
        vpc: networkStack.vpc,
        taskSecurityGroup: networkStack.taskSecurityGroup,
      }),
    /concrete AWS account and Region/,
  );
});
