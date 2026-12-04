import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as apigw from 'aws-cdk-lib/aws-apigateway';
import * as waf from 'aws-cdk-lib/aws-wafv2';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as lambdaNodejs from 'aws-cdk-lib/aws-lambda-nodejs';
import * as eventsources from 'aws-cdk-lib/aws-lambda-event-sources';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as s3deploy from 'aws-cdk-lib/aws-s3-deployment';
import * as s3n from 'aws-cdk-lib/aws-s3-notifications';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as subscriptions from 'aws-cdk-lib/aws-sns-subscriptions';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as sfn from 'aws-cdk-lib/aws-stepfunctions';
import * as tasks from 'aws-cdk-lib/aws-stepfunctions-tasks';
import { join } from 'node:path';
import { authExports } from './auth-stack';
import { AssetMonitoring } from './asset-monitoring';
import { EdgeProtectionStack, WebProtection } from './web-protection';

export class Stack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, { ...props, crossRegionReferences: true });
    if (cdk.Token.isUnresolved(this.account) || cdk.Token.isUnresolved(this.region)) {
      throw new Error('The application requires a concrete AWS account and Region');
    }

    const pr = String(this.node.tryGetContext('pr') ?? 'local');
    const repo = this.node.tryGetContext('repo');
    const sha = this.node.tryGetContext('sha');
    const run = this.node.tryGetContext('run');
    const acct = this.node.tryGetContext('acct');
    const reg = this.node.tryGetContext('reg');
    const isPreview = pr !== 'production';
    const edge = new EdgeProtectionStack(scope, `${id}-Edge`, {
      env: { account: this.account, region: 'us-east-1' },
      crossRegionReferences: true, isPreview,
    });
    const cleanupPolicy = isPreview ? cdk.RemovalPolicy.DESTROY : cdk.RemovalPolicy.RETAIN;
    const lambdaEntry = (name: string) => join(process.cwd(), 'lambda', name, 'index.ts');

    const siteBucket = new s3.Bucket(this, 'SiteBucket', {
      autoDeleteObjects: isPreview,
      removalPolicy: cleanupPolicy,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      encryption: s3.BucketEncryption.S3_MANAGED,
      ...(acct && reg
        ? {
            bucketName: `pr-${pr}-${String(acct)}-${String(reg)}`
              .toLowerCase()
              .replace(/[^a-z0-9.-]/g, '')
              .slice(0, 63)
              .replace(/[.-]+$/g, ''),
          }
        : {}),
    });

    const assetBucket = new s3.Bucket(this, 'AssetBucket', {
      autoDeleteObjects: isPreview,
      removalPolicy: cleanupPolicy,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      encryption: s3.BucketEncryption.S3_MANAGED,
      versioned: true,
      lifecycleRules: [{
        abortIncompleteMultipartUploadAfter: cdk.Duration.days(1),
        noncurrentVersionExpiration: cdk.Duration.days(30),
      }],
    });

    const distribution = new cloudfront.Distribution(this, 'SiteDistribution', {
      defaultRootObject: 'index.html',
      webAclId: edge.protection.acl.attrArn,
      defaultBehavior: {
        origin: origins.S3BucketOrigin.withOriginAccessControl(siteBucket),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
      },
      errorResponses: [
        { httpStatus: 404, responseHttpStatus: 200, responsePagePath: '/index.html' },
      ],
    });
    const previewOrigin = `https://${distribution.domainName}`;
    assetBucket.addCorsRule({
      allowedOrigins: [previewOrigin],
      allowedMethods: [s3.HttpMethods.POST],
      allowedHeaders: ['content-type'],
      exposedHeaders: ['etag'],
      maxAge: 300,
    });

    new s3deploy.BucketDeployment(this, 'DeploySite', {
      destinationBucket: siteBucket,
      sources: [s3deploy.Source.asset('site')],
      distribution,
      distributionPaths: ['/*'],
    });

    const assets = new dynamodb.Table(this, 'AssetsTable', {
      partitionKey: { name: 'assetId', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      timeToLiveAttribute: 'expiresAt',
      pointInTimeRecoverySpecification: {
        pointInTimeRecoveryEnabled: !isPreview,
      },
      removalPolicy: cleanupPolicy,
    });

    const users = cognito.UserPool.fromUserPoolId(
      this,
      'SharedUsers',
      cdk.Fn.importValue(authExports.userPoolId),
    );
    const hostedUiUrl = cdk.Fn.importValue(authExports.hostedUiUrl);

    const webClient = users.addClient('WebClient', {
      oAuth: {
        flows: { authorizationCodeGrant: true },
        scopes: [cognito.OAuthScope.OPENID, cognito.OAuthScope.EMAIL],
        callbackUrls: [`https://${distribution.domainName}/`],
        logoutUrls: [`https://${distribution.domainName}/`],
        defaultRedirectUri: `https://${distribution.domainName}/`,
      },
      preventUserExistenceErrors: true,
    });

    const deadLetterQueue = new sqs.Queue(this, 'AssetsDeadLetterQueue', {
      encryption: sqs.QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      retentionPeriod: cdk.Duration.days(14),
    });

    const assetsQueue = new sqs.Queue(this, 'AssetsQueue', {
      encryption: sqs.QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      visibilityTimeout: cdk.Duration.seconds(60),
      deadLetterQueue: {
        queue: deadLetterQueue,
        maxReceiveCount: 3,
      },
    });

    const lifecycleDeliveryDeadLetterQueue = new sqs.Queue(
      this,
      'LifecycleDeliveryDeadLetterQueue',
      {
        encryption: sqs.QueueEncryption.SQS_MANAGED,
        enforceSSL: true,
        retentionPeriod: cdk.Duration.days(14),
      },
    );

    const lifecycleBus = new events.EventBus(this, 'AssetLifecycleBus', {
      description: 'Application events emitted by the asset processing workflow',
    });
    const lifecycleLogGroup = new logs.LogGroup(this, 'AssetLifecycleEvents', {
      retention: isPreview ? logs.RetentionDays.ONE_WEEK : logs.RetentionDays.ONE_MONTH,
      removalPolicy: cleanupPolicy,
    });
    const lifecycleAuditRule = new events.Rule(this, 'AssetLifecycleAuditRule', {
      eventBus: lifecycleBus,
      description: 'Retain asset lifecycle events for operator inspection',
      eventPattern: {
        source: ['com.example.assets'],
        detailType: ['Asset State Changed'],
      },
    });
    lifecycleDeliveryDeadLetterQueue.addToResourcePolicy(new iam.PolicyStatement({
      principals: [new iam.ServicePrincipal('events.amazonaws.com')],
      actions: ['sqs:SendMessage'],
      resources: [lifecycleDeliveryDeadLetterQueue.queueArn],
      conditions: {
        ArnEquals: { 'aws:SourceArn': lifecycleAuditRule.ruleArn },
      },
    }));
    lifecycleAuditRule.addTarget(new targets.CloudWatchLogGroup(lifecycleLogGroup, {
      deadLetterQueue: lifecycleDeliveryDeadLetterQueue,
      maxEventAge: cdk.Duration.hours(24),
      retryAttempts: 185,
      installLatestAwsSdk: false,
    }));

    const notificationKey = new kms.Key(this, 'AssetNotificationKey', {
      enableKeyRotation: true,
      pendingWindow: cdk.Duration.days(7),
      removalPolicy: cleanupPolicy,
    });
    notificationKey.addToResourcePolicy(new iam.PolicyStatement({
      principals: [new iam.ServicePrincipal('events.amazonaws.com')],
      actions: ['kms:Decrypt', 'kms:GenerateDataKey'],
      resources: ['*'],
    }));

    const notificationTopic = new sns.Topic(this, 'AssetNotificationTopic', {
      displayName: 'Asset lifecycle notifications',
      masterKey: notificationKey,
      enforceSSL: true,
    });
    const notificationRule = new events.Rule(this, 'AssetNotificationRule', {
      eventBus: lifecycleBus,
      description: 'Fan out terminal asset events to notification subscribers',
      eventPattern: {
        source: ['com.example.assets'],
        detailType: ['Asset State Changed'],
        detail: { status: ['ready', 'rejected', 'failed'] },
      },
    });
    const notificationRuleDeliveryDeadLetterQueue = new sqs.Queue(
      this,
      'NotificationRuleDeliveryDeadLetterQueue',
      {
        encryption: sqs.QueueEncryption.SQS_MANAGED,
        enforceSSL: true,
        retentionPeriod: cdk.Duration.days(14),
      },
    );
    notificationRule.addTarget(new targets.SnsTopic(notificationTopic, {
      deadLetterQueue: notificationRuleDeliveryDeadLetterQueue,
      maxEventAge: cdk.Duration.hours(24),
      retryAttempts: 185,
    }));

    const integrationQueue = new sqs.Queue(this, 'AssetNotificationIntegrationQueue', {
      encryption: sqs.QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      retentionPeriod: cdk.Duration.days(4),
    });
    const integrationDeliveryDeadLetterQueue = new sqs.Queue(
      this,
      'IntegrationSubscriptionDeadLetterQueue',
      {
        encryption: sqs.QueueEncryption.SQS_MANAGED,
        enforceSSL: true,
        retentionPeriod: cdk.Duration.days(14),
      },
    );
    notificationTopic.addSubscription(new subscriptions.SqsSubscription(
      integrationQueue,
      {
        rawMessageDelivery: true,
        deadLetterQueue: integrationDeliveryDeadLetterQueue,
      },
    ));

    const notificationEmail = this.node.tryGetContext('notificationEmail');
    let emailDeliveryDeadLetterQueue: sqs.Queue | undefined;
    if (notificationEmail) {
      emailDeliveryDeadLetterQueue = new sqs.Queue(
        this,
        'EmailSubscriptionDeadLetterQueue',
        {
          encryption: sqs.QueueEncryption.SQS_MANAGED,
          enforceSSL: true,
          retentionPeriod: cdk.Duration.days(14),
        },
      );
      notificationTopic.addSubscription(new subscriptions.EmailSubscription(
        String(notificationEmail),
        {
          json: true,
          deadLetterQueue: emailDeliveryDeadLetterQueue,
          filterPolicyWithMessageBody: {
            detail: sns.FilterOrPolicy.policy({
              status: sns.FilterOrPolicy.filter(
                sns.SubscriptionFilter.stringFilter({
                  allowlist: ['rejected', 'failed'],
                }),
              ),
            }),
          },
        },
      ));
    }

    const hello = new lambda.Function(this, 'HelloFunction', {
      runtime: lambda.Runtime.NODEJS_24_X,
      handler: 'index.handler',
      code: lambda.Code.fromAsset('lambda/hello'),
      timeout: cdk.Duration.seconds(5),
      memorySize: 256,
    });

    const createUpload = new lambdaNodejs.NodejsFunction(this, 'CreateUploadFunction', {
      runtime: lambda.Runtime.NODEJS_24_X,
      entry: lambdaEntry('create-upload'),
      handler: 'handler',
      timeout: cdk.Duration.seconds(5),
      memorySize: 256,
      environment: {
        ASSET_BUCKET_NAME: assetBucket.bucketName,
        ASSETS_TABLE_NAME: assets.tableName,
      },
    });

    const getAsset = new lambdaNodejs.NodejsFunction(this, 'GetAssetFunction', {
      runtime: lambda.Runtime.NODEJS_24_X,
      entry: lambdaEntry('get-asset'),
      handler: 'handler',
      timeout: cdk.Duration.seconds(5),
      memorySize: 256,
      environment: {
        ASSETS_TABLE_NAME: assets.tableName,
      },
    });

    const createDelivery = new lambdaNodejs.NodejsFunction(this, 'CreateDeliveryFunction', {
      runtime: lambda.Runtime.NODEJS_24_X,
      entry: lambdaEntry('create-delivery'),
      handler: 'handler',
      timeout: cdk.Duration.seconds(5),
      memorySize: 256,
      environment: {
        ASSETS_TABLE_NAME: assets.tableName,
        ASSET_BUCKET_NAME: assetBucket.bucketName,
      },
    });

    const validateAsset = new lambdaNodejs.NodejsFunction(this, 'ValidateAssetFunction', {
      runtime: lambda.Runtime.NODEJS_24_X,
      entry: lambdaEntry('validate-asset'),
      handler: 'handler',
      timeout: cdk.Duration.seconds(15),
      memorySize: 512,
      environment: {
        ASSET_BUCKET_NAME: assetBucket.bucketName,
        ASSETS_TABLE_NAME: assets.tableName,
      },
    });

    const transformAsset = new lambdaNodejs.NodejsFunction(this, 'TransformAssetFunction', {
      runtime: lambda.Runtime.NODEJS_24_X,
      entry: lambdaEntry('transform-asset'),
      handler: 'handler',
      timeout: cdk.Duration.seconds(15),
      memorySize: 256,
      environment: { ASSET_BUCKET_NAME: assetBucket.bucketName },
    });

    const completeAsset = new lambdaNodejs.NodejsFunction(this, 'CompleteAssetFunction', {
      runtime: lambda.Runtime.NODEJS_24_X,
      entry: lambdaEntry('complete-asset'),
      handler: 'handler',
      timeout: cdk.Duration.seconds(5),
      memorySize: 256,
      environment: { ASSETS_TABLE_NAME: assets.tableName },
    });

    const rejectAsset = new lambdaNodejs.NodejsFunction(this, 'RejectAssetFunction', {
      runtime: lambda.Runtime.NODEJS_24_X,
      entry: lambdaEntry('reject-asset'),
      handler: 'handler',
      timeout: cdk.Duration.seconds(10),
      memorySize: 256,
      environment: {
        ASSET_BUCKET_NAME: assetBucket.bucketName,
        ASSETS_TABLE_NAME: assets.tableName,
      },
    });

    const recordFailure = new lambdaNodejs.NodejsFunction(this, 'RecordFailureFunction', {
      runtime: lambda.Runtime.NODEJS_24_X,
      entry: lambdaEntry('record-failure'),
      handler: 'handler',
      timeout: cdk.Duration.seconds(5),
      memorySize: 256,
      environment: { ASSETS_TABLE_NAME: assets.tableName },
    });

    createUpload.addToRolePolicy(new iam.PolicyStatement({
      actions: ['s3:PutObject'],
      resources: [assetBucket.arnForObjects('uploads/originals/*')],
    }));
    createUpload.addToRolePolicy(new iam.PolicyStatement({
      actions: ['dynamodb:PutItem'],
      resources: [assets.tableArn],
    }));
    assets.grantReadData(getAsset);
    assets.grantReadData(createDelivery);
    createDelivery.addToRolePolicy(new iam.PolicyStatement({
      actions: ['s3:GetObject'],
      resources: [assetBucket.arnForObjects('processed/assets/*')],
    }));
    assetBucket.addToResourcePolicy(new iam.PolicyStatement({
      sid: 'DenyStaleProcessedAssetSignatures',
      effect: iam.Effect.DENY,
      principals: [new iam.AnyPrincipal()],
      actions: ['s3:GetObject'],
      resources: [assetBucket.arnForObjects('processed/assets/*')],
      conditions: {
        NumericGreaterThan: {
          's3:signatureAge': 6 * 60 * 1_000,
        },
      },
    }));
    validateAsset.addToRolePolicy(new iam.PolicyStatement({
      actions: ['dynamodb:GetItem', 'dynamodb:UpdateItem'],
      resources: [assets.tableArn],
    }));
    validateAsset.addToRolePolicy(new iam.PolicyStatement({
      actions: ['s3:GetObject'],
      resources: [assetBucket.arnForObjects('uploads/originals/*')],
    }));
    transformAsset.addToRolePolicy(new iam.PolicyStatement({
      actions: ['s3:GetObject'],
      resources: [assetBucket.arnForObjects('uploads/originals/*')],
    }));
    transformAsset.addToRolePolicy(new iam.PolicyStatement({
      actions: ['s3:PutObject'],
      resources: [assetBucket.arnForObjects('processed/assets/*')],
    }));
    completeAsset.addToRolePolicy(new iam.PolicyStatement({
      actions: ['dynamodb:UpdateItem'],
      resources: [assets.tableArn],
    }));
    rejectAsset.addToRolePolicy(new iam.PolicyStatement({
      actions: ['dynamodb:UpdateItem'],
      resources: [assets.tableArn],
    }));
    rejectAsset.addToRolePolicy(new iam.PolicyStatement({
      actions: ['s3:DeleteObject'],
      resources: [
        assetBucket.arnForObjects('uploads/originals/*'),
        assetBucket.arnForObjects('processed/assets/*'),
      ],
    }));
    recordFailure.addToRolePolicy(new iam.PolicyStatement({
      actions: ['dynamodb:UpdateItem'],
      resources: [assets.tableArn],
    }));

    const lambdaTask = (id: string, handler: lambda.IFunction) => new tasks.LambdaInvoke(this, id, {
      lambdaFunction: handler,
      payloadResponseOnly: true,
    });
    const invokeValidate = lambdaTask('Validate upload', validateAsset);
    const invokeTransform = lambdaTask('Transform asset', transformAsset);
    const analyzeImage = new tasks.CallAwsService(this, 'Analyze image labels', {
      service: 'rekognition',
      action: 'detectLabels',
      parameters: {
        Image: { S3Object: {
          Bucket: assetBucket.bucketName,
          Name: sfn.JsonPath.stringAt('$.outputKey'),
          Version: sfn.JsonPath.stringAt('$.outputVersion'),
        } },
        Features: ['GENERAL_LABELS'],
        MaxLabels: 10,
        MinConfidence: 80,
      },
      iamAction: 'rekognition:DetectLabels',
      iamResources: ['*'], // DetectLabels does not support resource-level permissions.
      resultSelector: {
        'labels.$': '$.Labels',
        'modelVersion.$': '$.LabelModelVersion',
      },
      resultPath: '$.analysis',
      taskTimeout: sfn.Timeout.duration(cdk.Duration.seconds(30)),
    });
    analyzeImage.addRetry({
      errors: [
        'Rekognition.ThrottlingException',
        'Rekognition.ProvisionedThroughputExceededException',
        'Rekognition.InternalServerErrorException',
      ],
      interval: cdk.Duration.seconds(2),
      backoffRate: 2,
      maxAttempts: 3,
      jitterStrategy: sfn.JitterType.FULL,
    });
    const invalidImage = new sfn.Pass(this, 'Explain unsupported image', {
      result: sfn.Result.fromString('Image cannot be decoded or exceeds image analysis limits'),
      resultPath: '$.reason',
    });
    analyzeImage.addCatch(invalidImage, {
      errors: ['Rekognition.InvalidImageFormatException', 'Rekognition.ImageTooLargeException'],
      resultPath: '$.failure',
    });
    const invokeComplete = lambdaTask('Mark asset ready', completeAsset);
    const invokeReject = lambdaTask('Reject invalid asset', rejectAsset);
    const invokeRecordFailure = lambdaTask('Record processing failure', recordFailure);
    analyzeImage.addCatch(invokeRecordFailure, { resultPath: '$.failure' });
    invalidImage.next(invokeReject);
    const publishLifecycleEvent = (
      id: string,
      detail: Record<string, unknown>,
    ) => new tasks.EventBridgePutEvents(this, id, {
      entries: [{
        eventBus: lifecycleBus,
        source: 'com.example.assets',
        detailType: 'Asset State Changed',
        detail: sfn.TaskInput.fromObject(detail),
      }],
      resultPath: sfn.JsonPath.DISCARD,
    });
    const publishReady = publishLifecycleEvent('Publish asset ready', {
      schemaVersion: '1',
      assetId: sfn.JsonPath.stringAt('$.assetId'),
      status: 'ready',
      contentType: sfn.JsonPath.stringAt('$.contentType'),
      outputKey: sfn.JsonPath.stringAt('$.outputKey'),
    });
    const publishRejected = publishLifecycleEvent('Publish asset rejected', {
      schemaVersion: '1',
      assetId: sfn.JsonPath.stringAt('$.assetId'),
      status: 'rejected',
      contentType: sfn.JsonPath.stringAt('$.contentType'),
      reason: sfn.JsonPath.stringAt('$.reason'),
    });
    const publishFailed = publishLifecycleEvent('Publish asset failed', {
      schemaVersion: '1',
      assetId: sfn.JsonPath.stringAt('$.assetId'),
      status: 'failed',
      reason: 'Processing failed; inspect the Step Functions execution history',
    });
    const ready = new sfn.Succeed(this, 'Asset ready');
    const rejected = new sfn.Succeed(this, 'Asset rejected');
    const failed = new sfn.Fail(this, 'Asset processing failed', {
      cause: 'Asset processing exhausted its retries',
    });
    invokeRecordFailure.addRetry({
      errors: ['States.TaskFailed'],
      interval: cdk.Duration.seconds(2),
      maxAttempts: 3,
      backoffRate: 2,
    });
    for (const task of [publishReady, publishRejected, publishFailed]) {
      task.addRetry({
        errors: ['States.TaskFailed'],
        interval: cdk.Duration.seconds(2),
        maxAttempts: 3,
        backoffRate: 2,
      });
    }
    invokeRecordFailure.next(publishFailed).next(failed);

    for (const task of [invokeValidate, invokeTransform, invokeComplete, invokeReject]) {
      task.addRetry({
        errors: ['States.TaskFailed'],
        interval: cdk.Duration.seconds(2),
        maxAttempts: 3,
        backoffRate: 2,
      });
      task.addCatch(invokeRecordFailure, { resultPath: '$.failure' });
    }

    const definition = invokeValidate.next(
      new sfn.Choice(this, 'Bytes match declared image type?')
        .when(
          sfn.Condition.booleanEquals('$.valid', true),
          invokeTransform.next(analyzeImage).next(invokeComplete).next(publishReady).next(ready),
        )
        .otherwise(invokeReject.next(publishRejected).next(rejected)),
    );

    const workflowLogGroup = new logs.LogGroup(this, 'AssetWorkflowLogs', {
      retention: isPreview ? logs.RetentionDays.ONE_WEEK : logs.RetentionDays.ONE_MONTH,
      removalPolicy: cleanupPolicy,
    });
    const assetWorkflow = new sfn.StateMachine(this, 'AssetWorkflow', {
      definitionBody: sfn.DefinitionBody.fromChainable(definition),
      stateMachineType: sfn.StateMachineType.STANDARD,
      timeout: cdk.Duration.minutes(5),
      logs: {
        destination: workflowLogGroup,
        level: sfn.LogLevel.ERROR,
        includeExecutionData: true,
      },
    });

    assetWorkflow.addToRolePolicy(new iam.PolicyStatement({
      actions: ['s3:GetObjectVersion'],
      resources: [assetBucket.arnForObjects('processed/assets/*')],
    }));

    const workflowStarter = new lambdaNodejs.NodejsFunction(this, 'WorkflowStarterFunction', {
      runtime: lambda.Runtime.NODEJS_24_X,
      entry: lambdaEntry('workflow-starter'),
      handler: 'handler',
      timeout: cdk.Duration.seconds(10),
      memorySize: 256,
      environment: { STATE_MACHINE_ARN: assetWorkflow.stateMachineArn },
    });
    assetWorkflow.grantStartExecution(workflowStarter);
    workflowStarter.addEventSource(new eventsources.SqsEventSource(assetsQueue, {
      batchSize: 5,
      reportBatchItemFailures: true,
    }));
    assetBucket.addEventNotification(
      s3.EventType.OBJECT_CREATED,
      new s3n.SqsDestination(assetsQueue),
      { prefix: 'uploads/originals/' },
    );

    const api = new apigw.RestApi(this, 'PreviewRestApi', {
      endpointTypes: [apigw.EndpointType.REGIONAL],
      defaultCorsPreflightOptions: {
        allowHeaders: ['Authorization', 'Content-Type'],
        allowMethods: ['GET', 'POST', 'OPTIONS'],
        allowOrigins: [previewOrigin],
      },
      deployOptions: {
        stageName: 'preview', metricsEnabled: true,
        throttlingRateLimit: 50, throttlingBurstLimit: 100,
        dataTraceEnabled: false,
      },
    });
    const userAuthorizer = new apigw.CognitoUserPoolsAuthorizer(this, 'UserAuthorizer', {
      cognitoUserPools: [users],
    });
    // Without this aud check, the shared pool would admit another preview's ID token.
    (userAuthorizer.node.defaultChild as apigw.CfnAuthorizer).identityValidationExpression =
      cdk.Fn.join('', ['^', webClient.userPoolClientId, '$']);
    const authenticated = {
      authorizer: userAuthorizer,
      authorizationType: apigw.AuthorizationType.COGNITO,
    };
    api.root.addResource('hello').addMethod('GET', new apigw.LambdaIntegration(hello));
    const assetRoutes = api.root.addResource('assets');
    assetRoutes.addMethod('POST', new apigw.LambdaIntegration(createUpload), authenticated);
    const assetRoute = assetRoutes.addResource('{assetId}');
    assetRoute.addMethod('GET', new apigw.LambdaIntegration(getAsset), authenticated);
    assetRoute.addResource('delivery').addMethod('POST', new apigw.LambdaIntegration(createDelivery), authenticated);
    for (const handler of [hello, createUpload, getAsset, createDelivery]) {
      handler.addEnvironment('ALLOWED_ORIGIN', previewOrigin);
    }
    for (const [name, type] of [
      ['ClientErrors', apigw.ResponseType.DEFAULT_4XX],
      ['ServerErrors', apigw.ResponseType.DEFAULT_5XX],
    ] as const) {
      api.addGatewayResponse(name, { type, responseHeaders: {
        'Access-Control-Allow-Origin': `'${previewOrigin}'`,
        'Access-Control-Allow-Headers': "'Authorization,Content-Type'",
        'Access-Control-Allow-Methods': "'GET,POST,OPTIONS'",
      } });
    }
    const apiProtection = new WebProtection(this, 'ApiProtection', { scope: 'REGIONAL', isPreview });
    const association = new waf.CfnWebACLAssociation(this, 'ApiWebAclAssociation', {
      resourceArn: api.deploymentStage.stageArn,
      webAclArn: apiProtection.acl.attrArn,
    });
    association.node.addDependency(api.deploymentStage);
    new cdk.CfnOutput(this, 'ApiWebAclArn', { value: apiProtection.acl.attrArn });
    new cdk.CfnOutput(this, 'ApiWafLogGroupName', { value: apiProtection.logGroup.logGroupName });
    new cdk.CfnOutput(this, 'ApiStageArn', { value: api.deploymentStage.stageArn });

    new AssetMonitoring(this, 'Monitoring', {
      workflow: assetWorkflow,
      starter: workflowStarter,
      admissionQueue: assetsQueue,
      integrationQueue,
      deadLetterQueues: {
        Admission: deadLetterQueue,
        LifecycleAudit: lifecycleDeliveryDeadLetterQueue,
        NotificationRule: notificationRuleDeliveryDeadLetterQueue,
        IntegrationSubscription: integrationDeliveryDeadLetterQueue,
        ...(emailDeliveryDeadLetterQueue ? { EmailSubscription: emailDeliveryDeadLetterQueue } : {}),
      },
      notificationTopic,
      notificationKey,
      lifecycleLogs: lifecycleLogGroup,
      notificationEmail: notificationEmail ? String(notificationEmail) : undefined,
    });

    for (const target of [this, edge]) {
      cdk.Tags.of(target).add('managed-by', 'cdk');
      cdk.Tags.of(target).add('preview', String(isPreview));
      cdk.Tags.of(target).add('pr', pr);
      if (repo) cdk.Tags.of(target).add('repo', String(repo));
      if (sha) cdk.Tags.of(target).add('sha', String(sha));
      if (run) cdk.Tags.of(target).add('run-id', String(run));
    }
    cdk.Tags.of(siteBucket).add('resource', 'preview-site-bucket');
    cdk.Tags.of(assetBucket).add('resource', 'asset-bucket');
    cdk.Tags.of(assets).add('resource', 'asset-metadata');
    cdk.Tags.of(assetsQueue).add('resource', 'asset-events-queue');
    cdk.Tags.of(deadLetterQueue).add('resource', 'asset-events-dlq');
    cdk.Tags.of(lifecycleBus).add('resource', 'asset-lifecycle-bus');
    cdk.Tags.of(lifecycleLogGroup).add('resource', 'asset-lifecycle-audit');
    cdk.Tags.of(lifecycleDeliveryDeadLetterQueue).add(
      'resource',
      'asset-lifecycle-delivery-dlq',
    );
    cdk.Tags.of(notificationKey).add('resource', 'asset-notification-key');
    cdk.Tags.of(notificationTopic).add('resource', 'asset-notification-topic');
    cdk.Tags.of(notificationRule).add('resource', 'asset-notification-rule');
    cdk.Tags.of(notificationRuleDeliveryDeadLetterQueue).add(
      'resource',
      'asset-notification-rule-delivery-dlq',
    );
    cdk.Tags.of(integrationQueue).add('resource', 'asset-notification-integration-queue');
    cdk.Tags.of(integrationDeliveryDeadLetterQueue).add(
      'resource',
      'asset-notification-integration-delivery-dlq',
    );
    if (emailDeliveryDeadLetterQueue) {
      cdk.Tags.of(emailDeliveryDeadLetterQueue).add(
        'resource',
        'asset-notification-email-delivery-dlq',
      );
    }
    cdk.Tags.of(createUpload).add('resource', 'asset-upload-api');
    cdk.Tags.of(getAsset).add('resource', 'asset-status-api');
    cdk.Tags.of(createDelivery).add('resource', 'asset-delivery-api');
    cdk.Tags.of(assetWorkflow).add('resource', 'asset-workflow');
    cdk.Tags.of(workflowStarter).add('resource', 'workflow-starter');
    cdk.Tags.of(validateAsset).add('resource', 'asset-validation');
    cdk.Tags.of(transformAsset).add('resource', 'asset-transformation');

    new cdk.CfnOutput(this, 'BucketName', { value: siteBucket.bucketName });
    new cdk.CfnOutput(this, 'AssetBucketName', { value: assetBucket.bucketName });
    new cdk.CfnOutput(this, 'PreviewUrl', {
      value: `https://${distribution.domainName}/?pr=${encodeURIComponent(pr)}`,
    });
    new cdk.CfnOutput(this, 'DistributionId', { value: distribution.distributionId });
    new cdk.CfnOutput(this, 'ApiUrl', { value: api.urlForPath('/hello') });
    new cdk.CfnOutput(this, 'AssetApiBaseUrl', { value: api.url.replace(/\/$/, '') });
    new cdk.CfnOutput(this, 'AssetsTableName', { value: assets.tableName });
    new cdk.CfnOutput(this, 'AssetsQueueName', { value: assetsQueue.queueName });
    new cdk.CfnOutput(this, 'AssetsDeadLetterQueueName', { value: deadLetterQueue.queueName });
    new cdk.CfnOutput(this, 'AssetWorkflowArn', { value: assetWorkflow.stateMachineArn });
    new cdk.CfnOutput(this, 'AssetLifecycleEventBusName', {
      value: lifecycleBus.eventBusName,
    });
    new cdk.CfnOutput(this, 'AssetLifecycleLogGroupName', {
      value: lifecycleLogGroup.logGroupName,
    });
    new cdk.CfnOutput(this, 'AssetLifecycleDeliveryDeadLetterQueueName', {
      value: lifecycleDeliveryDeadLetterQueue.queueName,
    });
    new cdk.CfnOutput(this, 'AssetNotificationTopicArn', {
      value: notificationTopic.topicArn,
    });
    new cdk.CfnOutput(this, 'AssetNotificationIntegrationQueueName', {
      value: integrationQueue.queueName,
    });
    new cdk.CfnOutput(this, 'AssetNotificationRuleDeadLetterQueueName', {
      value: notificationRuleDeliveryDeadLetterQueue.queueName,
    });
    new cdk.CfnOutput(this, 'AssetNotificationSqsDeadLetterQueueName', {
      value: integrationDeliveryDeadLetterQueue.queueName,
    });
    if (emailDeliveryDeadLetterQueue) {
      new cdk.CfnOutput(this, 'AssetNotificationEmailDeadLetterQueueName', {
        value: emailDeliveryDeadLetterQueue.queueName,
      });
    }
    new cdk.CfnOutput(this, 'UserPoolId', { value: users.userPoolId });
    new cdk.CfnOutput(this, 'UserPoolClientId', { value: webClient.userPoolClientId });
    new cdk.CfnOutput(this, 'UserPoolHostedUiUrl', { value: hostedUiUrl });
    new cdk.CfnOutput(this, 'UserPoolIssuer', {
      value: `https://cognito-idp.${this.region}.amazonaws.com/${users.userPoolId}`,
    });
  }
}
