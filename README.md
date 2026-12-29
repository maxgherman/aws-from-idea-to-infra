# AWS from idea to infra

Cumulative TypeScript CDK reference repository for the **AWS from idea to infra** series. It currently contains two independently deployable applications sharing the same account guardrails, GitHub OIDC trust, and CDK bootstrap:

1. **Private Assets** (complete through Day Twelve — AWS WAF): private asset uploads, owner-authorized downloads, Step Functions image analysis, EventBridge events, SNS fan-out, CloudWatch monitoring, and AWS WAF protection on CloudFront and a regional REST API.
2. **Booking service — Containers** (in progress, through Day Sixteen — Amazon ECS and AWS Fargate): a containerized Node.js/TypeScript booking service under `booking/`, a private ECR repository (`lib/booking-ecr-stack.ts`), a two-AZ VPC with isolated private subnets and scoped AWS service endpoints (`lib/booking-network-stack.ts`), and a private Fargate service with separated execution/task roles, non-blocking CloudWatch Logs, container health checks, and baseline alarms (`lib/booking-service-stack.ts`), deployed together via `bin/booking.ts` (with `bin/booking-ecr.ts` preserved for Day Fourteen standalone runs).

Run CDK and test commands from this repository's root; run booking-service local commands from `booking/`. The CI/CD workflows run from this repository's root.

## Local verification

Use Node.js 24 and install the locked dependencies:

```bash
npm ci
npm test
```

Tests synthesize CDK templates (including both Private Assets regional layouts, `BookingEcrStack`, `BookingNetworkStack`, and `BookingServiceStack`) and mock metadata operations. They do not deploy infrastructure, push container images, call Rekognition, or send notifications.

To build and run the booking service locally without Docker:

```bash
cd booking
npm ci
npm run build
node dist/index.js
```

## Architecture

### Private Assets

The browser loads the site through CloudFront, then calls the regional REST API directly. Separate WAF web ACLs inspect both surfaces. The REST API uses Cognito ID tokens restricted to the current preview app client; Lambdas read REST proxy claims and enforce asset ownership.

The API issues a five-minute signed form for one S3 key and a maximum five-MiB upload. File bytes go directly to S3. S3 events enter SQS, the starter creates a Standard Workflow, task Lambdas validate and copy, and a direct Rekognition task analyzes the processed object version. Completion saves labels and ready state together. Owners read status and request a five-minute private download URL. S3 uploads and downloads do not pass through WAF.

Terminal facts go through EventBridge to the audit log and the lifecycle SNS topic. Machine subscribers receive an SQS copy; optional confirmed operator email receives rejected/failed outcomes. A separate SNS topic carries operational alarms. Existing retry and DLQ boundaries remain distinct.

### Booking service (Containers)

`booking/` is a standalone Node.js 24 / TypeScript HTTP service (`GET /health`, `GET /slots`) packaged with a multi-stage `booking/Dockerfile` running as a non-root user.

- `lib/booking-ecr-stack.ts` provisions a private Amazon ECR repository (`booking-pr-<N>` for previews, `booking` for production) with immutable image tags, scan on push, and a 10-image lifecycle rule. Preview repositories set `emptyOnDelete: true` and `RemovalPolicy.DESTROY`; production retains the repository.
- `lib/booking-network-stack.ts` provisions a two-AZ `10.0.0.0/16` VPC (`booking-pr-<N>` / `booking`) with two `/24` public subnets (`mapPublicIpOnLaunch: false`, Internet Gateway for future ALB), two `/24` private isolated subnets (zero NAT gateways, no `0.0.0.0/0` route), an S3 Gateway Endpoint scoped to `s3:GetObject` on the regional ECR Starport layer bucket, four PrivateLink Interface Endpoints (`ecr.api`, `ecr.dkr`, `logs`, `secretsmanager`) with Private DNS and account-scoped endpoint policies, a locked-down default security group, `TaskSecurityGroup`, and `EndpointSecurityGroup` (TCP 443 inbound only from `TaskSecurityGroup`).
- `lib/booking-service-stack.ts` provisions an ECS cluster (`booking-pr-<N>` / `booking`), a CloudWatch log group (`/ecs/booking-pr-<N>` / `/ecs/booking`), separated `TaskExecutionRole` (scoped ECR pull + log group write) and empty `TaskRole`, a 0.25 vCPU / 512 MiB Linux `X86_64` Fargate task definition with `readonlyRootFilesystem: true`, `stopTimeout: 30s`, non-blocking `awslogs`, and a loopback `/health` container health check, a two-task private `FargateService` (`assignPublicIp: false`, `PRIVATE_ISOLATED`, `TaskSecurityGroup`, `VERSION1_4`, deployment circuit breaker with rollback, `enableExecuteCommand: false`), and baseline CloudWatch alarms (`ecs-unavailable`, `ecs-high-memory`).

## Existing CI/CD

Opening, reopening, or updating a PR starts two independent preview workflows:

| Workflow | Job | Approval environment |
| --- | --- | --- |
| `infra-preview.yml` — PR Preview Private Assets | `private-assets` | `aws-preview` |
| `booking-preview.yml` — PR Preview Booking | `booking` | `aws-preview` |

Both runs wait for the existing `aws-preview` required-reviewer approval. Open **Review deployments** in the workflow you want and approve it; the other run stays pending. Approve both to deploy both applications. No labels or manual workflow inputs are required.

GitHub reviews environment deployments within a workflow run. Keeping the applications in separate runs lets each use the existing protected environment and OIDC trust while receiving an independent approval. Keep required reviewers enabled on `aws-preview`; the workflow files reference that protection but do not configure it. Separate concurrency groups (`cancel-in-progress: false` so CloudFormation mutations finish cleanly) and PR comments prevent either application's pending approval, failure, or deployment from blocking the other. After approval, each job checks that the PR is still open.

PR close triggers independent teardown for both applications (`destroy` and `booking-destroy` in `infra-destroy.yml`), including when only one preview was approved. The reference workflows retain OIDC and per-PR identity.

- **`private-assets` (`bin/preview.ts`)** operates on both stacks in dependency order:
  - `Stack-PR<number>-Edge`: CloudFront web ACL and WAF logs in `us-east-1`.
  - `Stack-PR<number>`: application, REST API stage, regional web ACL, and regional WAF logs in `AWS_REGION`.
- **`booking` (`bin/booking.ts`)** deploys `BookingEcr-PR<number>` and `BookingNetwork-PR<number>` in `AWS_REGION`, builds `./booking`, pushes `$REPO_URI:$GITHUB_SHA` to ECR, then deploys `BookingService-PR<number>` referencing that immutable `$GITHUB_SHA` tag and posts the ECR URI, image tag, VPC ID, ECS cluster/service names, and log group to the PR preview comment.

CDK's cross-region references connect the edge ARN to the distribution through CloudFormation custom resources and establish deployment/deletion order. CDK marks this feature experimental; keep locked versions and test both regional layouts when upgrading. The Private Assets application stack must be removed before its edge stack. Keep the preview entrypoint unchanged when the teardown workflow synthesizes the assembly.

Prerequisites remain the earlier chapters' GitHub OIDC role/environments and long-lived `AssetSeriesAuth` stack in the application Region (for Private Assets). The target account must be CDK-bootstrapped in **both the application Region and `us-east-1`** (once if they are the same). The deployment identity must be able to assume both Regions' bootstrap roles. CloudFormation needs WAF association/log delivery permissions, permission for CDK's cross-region reference helpers, and ECR/VPC permissions for the booking workflow. No AWS credentials belong in either application or the browser.

Repository variables: `AWS_REGION`, `AWS_ROLE_ARN`, and `AWS_ACTOR`. Optional `NOTIFICATION_EMAIL` is a secret in the `aws-preview` environment. Its two SNS subscriptions still require confirmation. Outputs generate `site/config.js`; the REST stage `/preview` is part of `AssetApiBaseUrl`.

## WAF policy and operations

Each ACL applies a per-IP limit of 2,000 requests over five minutes, the AWS Common Rule Set, and Known Bad Inputs. The default is allow; terminating managed matches and the rate rule block. These are starting policies, not exact quotas or per-user limits. Shared NAT clients share an IP counter. Managed rules use their current default version; evaluate changes and false positives with normal application traffic before promotion.

WAF writes BLOCK and COUNT records to a dedicated `aws-waf-logs-*` group for each scope. Sampling is disabled. Web ACL data protection substitutes sensitive headers, the complete query string, and bodies, excluding their rule match details; logging redaction provides an additional layer. IPs and URI paths remain operational data. Restrict log access. Preview logs retain seven days, production logs one month.

After CI/CD succeeds, verify both web ACL associations, normal `/hello`, CORS preflight, sign-in, upload, labels, and private download. A single request with an empty `User-Agent` to `/hello` or the CloudFront URL should be blocked by the Common Rule Set's `NoUserAgent_HEADER` rule; correlate it with WAF logs. Do not generate a rate-limit burst. Authentication errors and WAF blocks can both appear as HTTP errors; inspect WAF logs before changing application authorization.

## Migration and retention

The Day Twelve version replaced the HTTP API with a regional REST API and changed handlers to `requestContext.authorizer.claims`. Existing saved assets, user pool, workflow, buckets, tables, and event contracts remain. The generated API base URL includes the `/preview` stage; hard-coded old URLs must be discarded.

Closing a PR triggers CI/CD to remove both Private Assets preview stacks in dependency order and destroy `BookingService-PR<number>`, `BookingNetwork-PR<number>`, and `BookingEcr-PR<number>` in reverse dependency order. Production keeps asset data, WAF logs, `/ecs/booking` logs, and the `booking` ECR repository according to their retention policies. Neither teardown nor lifecycle policies reverse charges already incurred.
