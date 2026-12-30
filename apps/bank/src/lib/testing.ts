/** 試験で共通に使う、ローカル版 DynamoDB のテーブルと、台帳全体の検算 */
import { CreateTableCommand } from '@aws-sdk/client-dynamodb';
import { ScanCommand } from '@aws-sdk/lib-dynamodb';
import { customer } from '@gekko/core';
import { expect } from 'vitest';
import { db, env } from './db.ts';

const create = async (TableName: string) => {
  await db.send(new CreateTableCommand({
    TableName, BillingMode: 'PAY_PER_REQUEST',
    AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }, { AttributeName: 'sk', AttributeType: 'S' }],
    KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }, { AttributeName: 'sk', KeyType: 'RANGE' }],
  }));
  return TableName;
};
export async function createTestTable() {
  if (!process.env.AWS_ENDPOINT_URL_DYNAMODB?.includes('127.0.0.1')) throw new Error('ローカル版の DynamoDB でだけ動かしてください');
  process.env.BANK_TABLE = await create(`test-${Date.now()}-${process.pid}`);
}
/** お店や決済会社などの、別のテーブル */
export const newTable = (name: string) => create(`${process.env.BANK_TABLE}-${name}`);

async function everything() {
  const all: Record<string, any>[] = [];
  let start: Record<string, any> | undefined;
  do {
    const r = await db.send(new ScanCommand({ TableName: env('BANK_TABLE'), ExclusiveStartKey: start }));
    all.push(...(r.Items ?? [])); start = r.LastEvaluatedKey;
  } while (start);
  return all;
}
/** この銀行から見た、相手の銀行との貸し借り。結果を待っている振込がなければ、2 つの銀行の合計は 0 になる */
export async function owedTo(bank: string) {
  const all = await everything();
  return {
    owed: all.filter((i) => i.pk.startsWith('JOURNAL#')).flatMap((j) => j.postings).filter((p) => p.account === `ext:bank-${bank}`).reduce((s, p) => s + p.amount, 0) as number,
    sending: all.filter((i) => i.pk.startsWith('TRANSFER#') && i.status === 'SENDING').length,
  };
}
/** 全仕訳の合計が 0、残高が明細の合計と一致し、負の残高がない */
export async function audit() {
  const all = await everything();
  const byAccount = new Map<string, number>();
  for (const j of all.filter((i) => i.pk.startsWith('JOURNAL#'))) {
    expect(j.postings.reduce((s: number, p: any) => s + p.amount, 0)).toBe(0);
    for (const p of j.postings) byAccount.set(p.account, (byAccount.get(p.account) ?? 0) + p.amount);
  }
  for (const b of all.filter((i) => i.sk === 'BALANCE')) {
    const id = b.pk.slice(5);
    const lines = all.filter((i) => i.pk === b.pk && i.sk.startsWith('LINE#'));
    expect(b.balance).toBeGreaterThanOrEqual(0);
    expect(b.balance).toBe(byAccount.get(customer(id)) ?? 0);
    expect(lines.reduce((s, l) => s + l.amount, 0)).toBe(b.balance);
  }
}
