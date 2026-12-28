/** 認証用テーブル。認証サーバーの Lambda だけが読み書きする */
import { createHash, generateKeyPair, randomBytes } from 'node:crypto';
import { promisify } from 'node:util';
import { DeleteCommand, GetCommand, PutCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import type { Adapter, AdapterPayload, JWK } from 'oidc-provider';
import type { Declaration } from '../lib/bank.ts';
import { db, env, now } from '../lib/db.ts';

const T = () => env('AUTH_TABLE');

/** oidc-provider の保存先 */
export class DynamoAdapter implements Adapter {
  constructor(private readonly model: string) {}
  private key(id: string) { return { pk: `OIDC#${this.model}#${id}`, sk: 'META' }; }

  async upsert(id: string, payload: AdapterPayload, expiresIn: number) {
    await db.send(new PutCommand({
      TableName: T(),
      Item: {
        ...this.key(id), payload: JSON.stringify(payload),
        gsi1pk: payload.grantId ? `GRANT#${payload.grantId}` : payload.uid ? `UID#${this.model}#${payload.uid}` : undefined,
        ttl: expiresIn ? now() + expiresIn : undefined,
      },
    }));
  }
  private parse(item?: Record<string, any>): AdapterPayload | undefined {
    if (!item || (item.ttl && item.ttl <= now())) return undefined;
    return { ...JSON.parse(item.payload), ...(item.consumed ? { consumed: item.consumed } : {}) };
  }
  async find(id: string) {
    const r = await db.send(new GetCommand({ TableName: T(), Key: this.key(id), ConsistentRead: true }));
    return this.parse(r.Item);
  }
  async findByUid(uid: string) {
    const r = await db.send(new QueryCommand({
      TableName: T(), IndexName: 'gsi1', KeyConditionExpression: 'gsi1pk = :p',
      ExpressionAttributeValues: { ':p': `UID#${this.model}#${uid}` }, Limit: 1,
    }));
    return this.parse(r.Items?.[0]);
  }
  async findByUserCode() { return undefined; }
  async consume(id: string) {
    await db.send(new UpdateCommand({
      TableName: T(), Key: this.key(id), UpdateExpression: 'SET #c = :n',
      ConditionExpression: 'attribute_exists(pk) AND attribute_not_exists(#c)',
      ExpressionAttributeNames: { '#c': 'consumed' }, ExpressionAttributeValues: { ':n': now() },
    }));
  }
  async destroy(id: string) { await db.send(new DeleteCommand({ TableName: T(), Key: this.key(id) })); }
  async revokeByGrantId(grantId: string) {
    let start: Record<string, any> | undefined;
    do {
      const r = await db.send(new QueryCommand({
        TableName: T(), IndexName: 'gsi1', KeyConditionExpression: 'gsi1pk = :p',
        ExpressionAttributeValues: { ':p': `GRANT#${grantId}` }, ExclusiveStartKey: start,
      }));
      for (const i of r.Items ?? []) await db.send(new DeleteCommand({ TableName: T(), Key: { pk: i.pk, sk: i.sk } }));
      start = r.LastEvaluatedKey;
    } while (start);
  }
}

export interface Secrets { jwk: JWK; cookieKey: string }

/** 署名鍵と Cookie の鍵。最初の 1 回だけ作り、以後は同じものを使う */
export async function loadSecrets(): Promise<Secrets> {
  const Key = { pk: 'SECRET', sk: 'v1' };
  const read = async () => {
    const r = await db.send(new GetCommand({ TableName: T(), Key, ConsistentRead: true }));
    return r.Item ? (JSON.parse(r.Item.value) as Secrets) : undefined;
  };
  const existing = await read();
  if (existing) return existing;
  const { privateKey } = await promisify(generateKeyPair)('rsa', { modulusLength: 2048 });
  const jwk = {
    ...privateKey.export({ format: 'jwk' }), use: 'sig', alg: 'RS256', kid: randomBytes(8).toString('hex'),
  } as JWK;
  const value: Secrets = { jwk, cookieKey: randomBytes(32).toString('base64url') };
  try {
    await db.send(new PutCommand({
      TableName: T(), Item: { ...Key, value: JSON.stringify(value) }, ConditionExpression: 'attribute_not_exists(pk)',
    }));
    return value;
  } catch (e) {
    if ((e as Error).name !== 'ConditionalCheckFailedException') throw e;
    return (await read())!;
  }
}

export interface Passkey { credentialId: string; userId: string; publicKey: string; counter: number; transports?: string[] }

export async function savePasskey(p: Passkey) {
  await db.send(new PutCommand({
    TableName: T(), Item: { pk: `PASSKEY#${p.credentialId}`, sk: 'META', gsi1pk: `USER#${p.userId}`, ...p },
    ConditionExpression: 'attribute_not_exists(pk)',
  }));
}
export async function getPasskey(credentialId: string): Promise<Passkey | undefined> {
  const r = await db.send(new GetCommand({ TableName: T(), Key: { pk: `PASSKEY#${credentialId}`, sk: 'META' }, ConsistentRead: true }));
  return r.Item as Passkey | undefined;
}
export async function passkeysOf(userId: string): Promise<Passkey[]> {
  const r = await db.send(new QueryCommand({
    TableName: T(), IndexName: 'gsi1', KeyConditionExpression: 'gsi1pk = :p',
    ExpressionAttributeValues: { ':p': `USER#${userId}` },
  }));
  return (r.Items ?? []) as Passkey[];
}
export async function bumpCounter(credentialId: string, counter: number) {
  await db.send(new UpdateCommand({
    TableName: T(), Key: { pk: `PASSKEY#${credentialId}`, sk: 'META' },
    UpdateExpression: 'SET #c = :c', ExpressionAttributeNames: { '#c': 'counter' }, ExpressionAttributeValues: { ':c': counter },
  }));
}

/** 1 回だけ使えるチャレンジ */
export async function putChallenge(id: string, data: { challenge: string; userId?: string }) {
  await db.send(new PutCommand({ TableName: T(), Item: { pk: `CHALLENGE#${id}`, sk: 'META', ...data, ttl: now() + 300 } }));
}
export async function takeChallenge(id: string): Promise<{ challenge: string; userId?: string } | undefined> {
  const r = await db.send(new DeleteCommand({ TableName: T(), Key: { pk: `CHALLENGE#${id}`, sk: 'META' }, ReturnValues: 'ALL_OLD' }));
  const i = r.Attributes;
  return i && i.ttl > now() ? { challenge: i.challenge, userId: i.userId } : undefined;
}

/** 口座開設の途中の状態。接続の手続き 1 回ごとに持つ */
export interface Opening { userId: string; hasPasskey: boolean; declaration?: Declaration; testName?: string; identified?: boolean }
const openingKey = (uid: string) => ({ pk: `OPENING#${uid}`, sk: 'META' });
export async function putOpening(uid: string, o: Opening) {
  await db.send(new PutCommand({ TableName: T(), Item: { ...openingKey(uid), ...o, ttl: now() + 900 } }));
}
export async function getOpening(uid: string): Promise<Opening | undefined> {
  const r = await db.send(new GetCommand({ TableName: T(), Key: openingKey(uid), ConsistentRead: true }));
  return r.Item && r.Item.ttl > now() ? (r.Item as Opening & { ttl: number }) : undefined;
}

/**
 * 承認用に登録した「スマホ」の小窓。1 口座に 1 台で、期限はない。別の端末を登録すると、記録を上書きするので前の端末は使えなくなる。
 * サーバーには目印のハッシュだけを残す。登録した端末でできるのは、承認待ちの手続きを見ることだけ
 */
const phoneKey = (userId: string) => ({ pk: `USER#${userId}`, sk: 'PHONE' });
const tokenHash = (token: string) => createHash('sha256').update(token).digest('hex');
export async function hasPhone(userId: string): Promise<boolean> {
  return !!(await db.send(new GetCommand({ TableName: T(), Key: phoneKey(userId), ConsistentRead: true }))).Item;
}
/** 登録し、端末に渡す目印を返す */
export async function registerPhone(userId: string): Promise<string> {
  const token = `${userId}.${randomBytes(32).toString('base64url')}`;
  await db.send(new PutCommand({ TableName: T(), Item: { ...phoneKey(userId), tokenHash: tokenHash(token), registeredAt: now() } }));
  return token;
}
export async function phoneUser(token: string): Promise<string | undefined> {
  const userId = token.slice(0, Math.max(token.lastIndexOf('.'), 0));
  if (!userId) return undefined;
  const r = await db.send(new GetCommand({ TableName: T(), Key: phoneKey(userId), ConsistentRead: true }));
  return r.Item?.tokenHash === tokenHash(token) ? userId : undefined;
}
