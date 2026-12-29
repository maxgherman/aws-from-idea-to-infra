#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { BookingEcrStack } from '../lib/booking-ecr-stack';
import { BookingNetworkStack } from '../lib/booking-network-stack';
import { BookingServiceStack } from '../lib/booking-service-stack';

const app = new cdk.App();
const pr = app.node.tryGetContext('pr');
const suffix = pr && pr !== 'production' ? `-PR${pr}` : '';

const account = process.env.CDK_DEFAULT_ACCOUNT;
const region = process.env.CDK_DEFAULT_REGION;
const env = account && region ? { account, region } : undefined;

const ecrStack = new BookingEcrStack(app, `BookingEcr${suffix}`, { env });
const networkStack = new BookingNetworkStack(app, `BookingNetwork${suffix}`, { env });
new BookingServiceStack(app, `BookingService${suffix}`, {
  env,
  repository: ecrStack.repository,
  vpc: networkStack.vpc,
  taskSecurityGroup: networkStack.taskSecurityGroup,
});
