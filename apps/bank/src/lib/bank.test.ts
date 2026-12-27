/** 台帳の試験。DynamoDB の公式ローカル版に対して動かす（npm test が Docker で起動する） */
import { CreateTableCommand } from '@aws-sdk/client-dynamodb';
import { ScanCommand } from '@aws-sdk/lib-dynamodb';
import { customer, type Journal } from '@gekko/core';
import { beforeAll, describe, expect, it } from 'vitest';
import { NameTakenError, accountOf, assertNameFree, balanceOf, linesOf, openAccount, post } from './bank.ts';
import { db } from './db.ts';

const person = { name: '月光 花子', kana: 'ゲッコウ ハナコ', birthday: '1990-04-01', address: '月見市' };
const decl = { purpose: '生計費の決済', occupation: '会社員' };
const move = (id: string, from: string, to: string, amount: number): Journal => ({
  id, at: '2026-12-28T10:00:00', description: '試験', category: 'その他',
  postings: [{ account: from, amount: -amount }, { account: to, amount }],
});

beforeAll(async () => {
  if (!process.env.AWS_ENDPOINT_URL_DYNAMODB?.includes('127.0.0.1')) throw new Error('ローカル版の DynamoDB でだけ動かしてください');
  process.env.BANK_TABLE = `test-${Date.now()}`;
  await db.send(new CreateTableCommand({
    TableName: process.env.BANK_TABLE, BillingMode: 'PAY_PER_REQUEST',
    AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }, { AttributeName: 'sk', AttributeType: 'S' }],
    KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }, { AttributeName: 'sk', KeyType: 'RANGE' }],
  }));
});

/** 全仕訳の合計が 0、残高が明細の合計と一致し、負の残高がない */
async function audit() {
  const all: Record<string, any>[] = [];
  let start: Record<string, any> | undefined;
  do {
    const r = await db.send(new ScanCommand({ TableName: process.env.BANK_TABLE, ExclusiveStartKey: start }));
    all.push(...(r.Items ?? [])); start = r.LastEvaluatedKey;
  } while (start);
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

describe('口座と台帳', () => {
  it('同時に 5 回開設しても口座は 1 つで、3 か月分の明細がそろう', async () => {
    const rs = await Promise.all(Array.from({ length: 5 }, () => openAccount('u1', person, decl, 'name-u1')));
    expect(new Set(rs.map((r) => r.accountId)).size).toBe(1);
    const a = (await accountOf('u1'))!;
    const lines = await linesOf(a.accountId, '2000-01-01', '2099-12-31');
    expect(lines.length).toBeGreaterThan(50);
    expect(lines[0]!.balance).toBe(await balanceOf(a.accountId));
    await audit();
  });
  it('同じ依頼を同時に 10 回送っても、記録は 1 回だけ。残高を使い切った後の再送も成功扱いになる', async () => {
    const a = await openAccount('u2', person, decl, 'name-u2');
    const all = await balanceOf(a.accountId);
    const j = move('same', customer(a.accountId), 'ext:x', all);
    const rs = await Promise.all(Array.from({ length: 10 }, () => post([j])));
    expect(rs.filter((r) => !r.duplicate).length).toBe(1);
    expect(await balanceOf(a.accountId)).toBe(0);
    expect(await post([j])).toEqual({ duplicate: true });
    await expect(post([{ ...j, description: '別の中身' }])).rejects.toMatchObject({ code: 'DUPLICATE_MISMATCH' });
    await audit();
  });
  it('同時に出金しても残高は負にならない。口座間の移動で合計は変わらない', async () => {
    const [a, b] = await Promise.all([openAccount('u3', person, decl, 'name-u3'), openAccount('u4', person, decl, 'name-u4')]);
    const before = await balanceOf(a.accountId);
    const total = before + await balanceOf(b.accountId);
    const amount = Math.floor(before / 3) + 1; // 2 回までしか足りない
    const rs = await Promise.allSettled(Array.from({ length: 6 }, (_, i) => post([move(`out${i}`, customer(a.accountId), customer(b.accountId), amount)])));
    expect(rs.filter((r) => r.status === 'fulfilled').length).toBe(2);
    for (const r of rs) if (r.status === 'rejected') expect(r.reason.code).toBe('INSUFFICIENT_FUNDS');
    expect(await balanceOf(a.accountId) + await balanceOf(b.accountId)).toBe(total);
    await audit();
  });
  it('同じ名前で同時に開設しても、口座を持てるのは 1 人だけ。同じ人の再試行は通る', async () => {
    const users = Array.from({ length: 5 }, (_, i) => `same${i}`);
    const rs = await Promise.allSettled(users.map((u) => openAccount(u, person, decl, 'same-name')));
    expect(rs.filter((r) => r.status === 'fulfilled').length).toBe(1);
    for (const r of rs) if (r.status === 'rejected') expect(r.reason).toBeInstanceOf(NameTakenError);
    const winner = users[rs.findIndex((r) => r.status === 'fulfilled')]!;
    expect((await openAccount(winner, person, decl, 'same-name')).testName).toBe('same-name');
    await assertNameFree('same-name', winner);
    await expect(assertNameFree('same-name', 'other')).rejects.toBeInstanceOf(NameTakenError);
    for (const u of users) expect(!!(await accountOf(u))).toBe(u === winner);
    await audit();
  });
  it('期間の両端を含み、件数の上限と新しい順を守る', async () => {
    const a = await openAccount('u5', person, decl, 'name-u5');
    const all = await linesOf(a.accountId, '2000-01-01', '2099-12-31');
    const day = all[10]!.at.slice(0, 10);
    expect(await linesOf(a.accountId, day, day)).toEqual(all.filter((l) => l.at.startsWith(day)));
    expect(await linesOf(a.accountId, '2000-01-01', '2099-12-31', 3)).toEqual(all.slice(0, 3));
    expect(await accountOf('nobody')).toBeUndefined();
  });
});
