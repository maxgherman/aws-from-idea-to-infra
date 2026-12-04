import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';

const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));

export const handler = async (event: any) => {
  const assetId = event?.pathParameters?.assetId;
  const ownerId = event?.requestContext?.authorizer?.claims?.sub;
  if (!ownerId) return reply(401, { error: 'Authentication is required' });
  if (!assetId) return reply(400, { error: 'assetId is required' });

  const { Item: asset } = await db.send(new GetCommand({
    TableName: requiredEnv('ASSETS_TABLE_NAME'),
    Key: { assetId },
    ConsistentRead: true,
  }));
  if (!asset || asset.ownerId !== ownerId) return reply(404, { error: 'Asset not found' });

  const result: Record<string, unknown> = {
    assetId: asset.assetId,
    status: asset.status,
    contentType: asset.contentType,
    createdAt: asset.createdAt,
  };
  if (asset.status === 'ready' && asset.analysis) result.analysis = asset.analysis;
  if (asset.status === 'rejected' || asset.status === 'failed') result.error = asset.error;

  return reply(200, { asset: result });
};

const reply = (statusCode: number, body: unknown) => ({
  statusCode,
  headers: {
    'content-type': 'application/json',
    'access-control-allow-origin': requiredEnv('ALLOWED_ORIGIN'),
  },
  body: JSON.stringify(body),
});

const requiredEnv = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not configured`);
  return value;
};
