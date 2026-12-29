/** 承認できる手続きを、その人が最後に用意した 1 件だけにする。振込、カードの発行、停止の解除、カードの支払いで共通に使う */
import { GetCommand } from '@aws-sdk/lib-dynamodb';
import { db, env, now } from './db.ts';

/** 用意してから承認できる時間 */
export const APPROVAL_TTL = 5 * 60;
export type ApprovalKind = 'transfer' | 'card' | 'resume' | 'payment';
/** SUPERSEDED は、新しい手続きを用意したために使えなくなったもの */
export type ApprovalStatus = 'PENDING' | 'DONE' | 'CANCELLED' | 'FAILED' | 'EXPIRED' | 'SUPERSEDED';

const latestKey = (userId: string) => ({ pk: `USER#${userId}`, sk: 'LATEST_APPROVAL' });

/** 用意と同じトランザクションで書く。前に用意した手続きは、この時点で使えなくなる */
export const latestPut = (userId: string, kind: ApprovalKind, id: string) => ({ Put: { TableName: env('BANK_TABLE'), Item: { ...latestKey(userId), userId, kind, approvalId: id } } });
/** 実行と同じトランザクションで確かめる */
export const latestCheck = (userId: string, id: string) => ({
  ConditionCheck: { TableName: env('BANK_TABLE'), Key: latestKey(userId), ConditionExpression: 'approvalId = :id', ExpressionAttributeValues: { ':id': id } },
});
export async function latestOf(userId: string): Promise<{ kind: ApprovalKind; id: string } | undefined> {
  const r = await db.send(new GetCommand({ TableName: env('BANK_TABLE'), Key: latestKey(userId), ConsistentRead: true }));
  return r.Item && { kind: r.Item.kind, id: r.Item.approvalId };
}
/** 承認待ちとして保存されている手続きの、今の状態 */
export async function pendingStatus(x: { id: string; userId: string; expiresAt: number }): Promise<'PENDING' | 'EXPIRED' | 'SUPERSEDED'> {
  return (await latestOf(x.userId))?.id !== x.id ? 'SUPERSEDED' : x.expiresAt <= now() ? 'EXPIRED' : 'PENDING';
}
