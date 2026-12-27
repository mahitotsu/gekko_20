/** 承認待ちの取引。パスキーの署名を、取引の内容そのものに結び付ける */
import { createHash, randomBytes } from 'node:crypto';
import { GetCommand, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { db, env, now } from './db.ts';

export type ApprovalStatus = 'PENDING' | 'APPROVED' | 'EXPIRED';
export interface Approval {
  id: string;
  owner: string;
  kind: 'transfer';
  payee: string;
  amount: number;
  nonce: string;
  expiresAt: number;
  status: 'PENDING' | 'APPROVED';
}
const TTL = 5 * 60;
const key = (id: string) => ({ pk: `APPROVAL#${id}`, sk: 'META' });

export async function createApproval(owner: string, payee: string, amount: number): Promise<Approval> {
  const a: Approval = {
    id: randomBytes(24).toString('base64url'), owner, kind: 'transfer', payee, amount,
    nonce: randomBytes(32).toString('base64url'), expiresAt: now() + TTL, status: 'PENDING',
  };
  await db.send(new PutCommand({
    TableName: env('BANK_TABLE'), Item: { ...key(a.id), ...a, ttl: a.expiresAt + 86400 },
    ConditionExpression: 'attribute_not_exists(pk)',
  }));
  return a;
}

export async function getApproval(id: string): Promise<Approval | undefined> {
  const r = await db.send(new GetCommand({ TableName: env('BANK_TABLE'), Key: key(id), ConsistentRead: true }));
  return r.Item as Approval | undefined;
}

export const statusOf = (a: Approval): ApprovalStatus =>
  a.status === 'PENDING' && a.expiresAt <= now() ? 'EXPIRED' : a.status;

/** 署名の対象。保存済みの内容から毎回計算するので、後から金額や宛先が変わると検証に失敗する */
export const challengeOf = (a: Approval): string =>
  createHash('sha256')
    .update(JSON.stringify([a.id, a.owner, a.kind, a.payee, a.amount, a.expiresAt, a.nonce]))
    .digest('base64url');

/** 未承認かつ期限内のときだけ、1 回に限って承認済みにする */
export async function markApproved(a: Approval): Promise<boolean> {
  try {
    await db.send(new UpdateCommand({
      TableName: env('BANK_TABLE'), Key: key(a.id),
      UpdateExpression: 'SET #s = :a, approvedAt = :n',
      ConditionExpression: '#s = :p AND expiresAt > :n AND nonce = :nonce AND amount = :amt AND payee = :payee',
      ExpressionAttributeNames: { '#s': 'status' },
      ExpressionAttributeValues: {
        ':a': 'APPROVED', ':p': 'PENDING', ':n': now(), ':nonce': a.nonce, ':amt': a.amount, ':payee': a.payee,
      },
    }));
    return true;
  } catch (e) {
    if ((e as Error).name === 'ConditionalCheckFailedException') return false;
    throw e;
  }
}
