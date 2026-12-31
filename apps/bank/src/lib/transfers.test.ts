/** 振込の試験。DynamoDB の公式ローカル版に対して動かす */
import { PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { beforeAll, describe, expect, it } from 'vitest';
import { accountOf, balanceOf, linesOf, openAccount, type Account } from './bank.ts';
import { db } from './db.ts';
import { latestApproval } from './approvals.ts';
import { audit, createTestTable } from './testing.ts';
import { balanceAfter, cancelTransfer, challengeOf, executeTransfer, getTransfer, markPhone, ownBank, payeesOf, phoneActive, prepareTransfer, rememberPayee } from './transfers.ts';

const decl = { purpose: '生計費の決済', occupation: '会社員' };
let n = 0;
async function person(name: string): Promise<Account> {
  const id = `t${++n}`;
  return openAccount(id, { name, kana: '', birthday: '1990-04-01', address: '月見市' }, decl, `transfer-${id}`);
}
const other = { bank: 'みかづき銀行', branch: '301', number: '1234567' } as const;
const all = (a: Account) => linesOf(a.accountId, '2000-01-01', '2099-12-31');
const patch = (id: string, field: string, value: unknown) => db.send(new UpdateCommand({
  TableName: process.env.BANK_TABLE, Key: { pk: `TRANSFER#${id}`, sk: 'META' }, UpdateExpression: 'SET #f = :v',
  ExpressionAttributeNames: { '#f': field }, ExpressionAttributeValues: { ':v': value },
}));

beforeAll(createTestTable);

describe('振込', () => {
  it('行内の振込で、両者の残高と明細が合い、相手の名前がそれぞれの明細に出る', async () => {
    const [a, b] = [await person('月光 花子'), await person('星野 太郎')];
    const [x, y] = [await balanceOf(a.accountId), await balanceOf(b.accountId)];
    const { transfer, balance } = await prepareTransfer(a.userId, { bank: ownBank(), branch: b.branch, number: b.number }, 3000);
    expect([transfer.name, balance]).toEqual(['星野 太郎', x]);
    expect(await balanceOf(a.accountId)).toBe(x); // 用意しただけでは動かない
    expect(await executeTransfer(transfer)).toBe('DONE');
    expect([await balanceOf(a.accountId), await balanceOf(b.accountId)]).toEqual([x - 3000, y + 3000]);
    expect((await all(a))[0]).toMatchObject({ description: '振込 星野 太郎', category: '振込', amount: -3000, balance: x - 3000 });
    expect((await all(b))[0]).toMatchObject({ description: '振込 月光 花子', amount: 3000, balance: y + 3000 });
    expect(await balanceAfter((await getTransfer(transfer.id))!.transfer)).toBe(x - 3000);
    await audit();
  });
  it('質問フォームで入力された相手は、本人だけが、期限まで目印で指定できる。振り込むまでは初めての相手', async () => {
    const [a, b] = [await person('甲'), await person('乙')];
    const p = await rememberPayee(a.userId, other.bank, other.branch, other.number);
    expect((await payeesOf(a.userId)).some((x) => x.payeeId === p.payeeId)).toBe(false);
    const { transfer } = await prepareTransfer(a.userId, { payeeId: p.payeeId }, 100);
    expect(transfer).toMatchObject({ ...other, name: p.name, first: true });
    await expect(prepareTransfer(b.userId, { payeeId: p.payeeId }, 100)).rejects.toThrow('候補にありません');
    await db.send(new UpdateCommand({
      TableName: process.env.BANK_TABLE, Key: { pk: `USER#${a.userId}`, sk: `ENTERED#${p.payeeId}` }, UpdateExpression: 'SET #t = :t',
      ExpressionAttributeNames: { '#t': 'ttl' }, ExpressionAttributeValues: { ':t': 1 },
    }));
    await expect(prepareTransfer(a.userId, { payeeId: p.payeeId }, 100)).rejects.toThrow('候補にありません');
    const again = (await prepareTransfer(a.userId, other, 100)).transfer;
    expect(again.first).toBe(true);
    expect(await executeTransfer(again)).toBe('DONE');
    expect((await prepareTransfer(a.userId, { payeeId: p.payeeId }, 100)).transfer.first).toBe(false);
    // 見本の候補は、番号で指定しても初めてとは見なさない
    expect((await prepareTransfer(a.userId, { bank: 'みかづき銀行', branch: '301', number: '2051834' }, 100)).transfer.first).toBe(false);
    await expect(rememberPayee(a.userId, ownBank(), a.branch, a.number)).rejects.toThrow('ご自分の口座');
    await expect(rememberPayee(a.userId, ownBank(), a.branch, '0000000')).rejects.toThrow('ありません');
    await expect(rememberPayee(a.userId, 'みかづき銀行', '301', '12345')).rejects.toThrow('7 桁');
    await expect(rememberPayee(a.userId, '知らない銀行' as never, '301', '1234567')).rejects.toThrow('振り込める銀行');
  });
  it('同じ振込を同時に 10 回実行しても、動くのは 1 回だけ', async () => {
    const a = await person('甲');
    const before = await balanceOf(a.accountId);
    const { transfer } = await prepareTransfer(a.userId, other, 1000);
    const rs = await Promise.all(Array.from({ length: 10 }, () => executeTransfer(transfer)));
    expect(new Set(rs)).toEqual(new Set(['DONE']));
    expect(await executeTransfer(transfer)).toBe('DONE');
    expect(await balanceOf(a.accountId)).toBe(before - 1000);
    await cancelTransfer(transfer.id);
    expect((await getTransfer(transfer.id))!.status).toBe('DONE'); // 済んだ振込は取り消せない
    await audit();
  });
  it('取り消しと承認が同時に来ても、結果はどちらか一方になる', async () => {
    const a = await person('甲');
    for (let i = 0; i < 12; i++) {
      const before = await balanceOf(a.accountId);
      const { transfer } = await prepareTransfer(a.userId, other, 10);
      const pair = [() => executeTransfer(transfer), () => cancelTransfer(transfer.id)];
      await Promise.all((i % 2 ? pair : pair.reverse()).map((f) => f()));
      const { status } = (await getTransfer(transfer.id))!;
      expect(['DONE', 'CANCELLED']).toContain(status);
      expect(await balanceOf(a.accountId)).toBe(status === 'DONE' ? before - 10 : before);
    }
    await audit();
  });
  it('続けて振り込んでも、明細は記帳した順に並ぶ', async () => {
    const a = await person('甲');
    for (let i = 1; i <= 5; i++) await executeTransfer((await prepareTransfer(a.userId, other, i)).transfer);
    const lines = (await all(a)).slice(0, 5);
    expect(lines.map((l) => l.amount)).toEqual([-5, -4, -3, -2, -1]);
    expect(lines[0]!.balance).toBe(await balanceOf(a.accountId));
  });
  it('作り直す前の振込、期限切れ、実行時の残高不足では動かない', async () => {
    const a = await person('甲');
    const before = await balanceOf(a.accountId);
    const old = (await prepareTransfer(a.userId, other, 3000)).transfer;
    const fresh = (await prepareTransfer(a.userId, other, 5000)).transfer;
    expect(await executeTransfer(old)).toBe('SUPERSEDED');
    await patch(fresh.id, 'expiresAt', 1);
    expect(await executeTransfer(fresh)).toBe('EXPIRED');
    const big = (await prepareTransfer(a.userId, other, Math.min(before, 1_000_000))).transfer;
    await patch(big.id, 'amount', before + 1);
    expect(await executeTransfer({ ...big, amount: before + 1 })).toBe('FAILED');
    expect(await balanceOf(a.accountId)).toBe(before);
    await audit();
  });
  it('小窓に知らせるのは、本人が最後に用意した 1 件だけ。済み、取り消し、期限切れは承認待ちにならない', async () => {
    const [a, b] = [await person('甲'), await person('乙')];
    const latest = async (x: Account) => { const l = await latestApproval(x.userId); return l && [l.id, l.status]; };
    expect(await latest(a)).toBeUndefined();
    await prepareTransfer(a.userId, other, 1);
    const two = (await prepareTransfer(a.userId, other, 2)).transfer;
    expect(await latest(a)).toEqual([two.id, 'PENDING']);
    expect(await latest(b)).toBeUndefined();
    await executeTransfer(two);
    expect(await latest(a)).toEqual([two.id, 'DONE']);
    const three = (await prepareTransfer(a.userId, other, 3)).transfer;
    await cancelTransfer(three.id);
    expect(await latest(a)).toEqual([three.id, 'CANCELLED']);
    const four = (await prepareTransfer(a.userId, other, 4)).transfer;
    await patch(four.id, 'expiresAt', 1);
    expect(await latest(a)).toEqual([four.id, 'EXPIRED']);
  });
  it('小窓は、知らせが 30 秒途絶えると、動いていないと見なす', async () => {
    const [a, b] = [await person('甲'), await person('乙')];
    expect(await phoneActive(a.userId)).toBe(false);
    await markPhone(a.userId);
    expect([await phoneActive(a.userId), await phoneActive(b.userId)]).toEqual([true, false]);
    await db.send(new UpdateCommand({ TableName: process.env.BANK_TABLE, Key: { pk: `USER#${a.userId}`, sk: 'PHONE' }, UpdateExpression: 'SET seenAt = seenAt - :s', ExpressionAttributeValues: { ':s': 32 } }));
    expect(await phoneActive(a.userId)).toBe(false);
  });
  it('保存した内容が変わると、署名の対象が変わり、前の内容での実行も通らない', async () => {
    const a = await person('甲');
    const before = await balanceOf(a.accountId);
    const { transfer } = await prepareTransfer(a.userId, other, 3000);
    const c = challengeOf(transfer);
    for (const over of [{ amount: 30000 }, { branch: '302' }, { number: '7654321' }, { bank: 'こもれび銀行' as const }, { name: '別人' }, { accountId: 'x' }]) expect(challengeOf({ ...transfer, ...over })).not.toBe(c);
    await patch(transfer.id, 'amount', 30000);
    expect(challengeOf((await getTransfer(transfer.id))!.transfer)).not.toBe(c);
    await executeTransfer(transfer);
    expect(await balanceOf(a.accountId)).toBe(before);
  });
  it('自分の口座、存在しない口座、上限超え、残高不足、口座のない人を、用意の時点で断る', async () => {
    const a = await person('甲');
    const balance = await balanceOf(a.accountId);
    const bad: [Parameters<typeof prepareTransfer>[1], number, RegExp][] = [
      [{ bank: ownBank(), branch: a.branch, number: a.number }, 1, /ご自分の口座/], [{ bank: ownBank(), branch: a.branch, number: '0000000' }, 1, /ゲッコー銀行にありません/],
      [other, 1_000_001, /100 万円/], [other, 0, /1 円/], [other, 1.5, /1 円/], [{ bank: 'みかづき銀行', branch: '301', number: '123' }, 1, /7 桁/], [{ ...other, branch: '31' }, 1, /3 桁/], [{ ...other, branch: '999' }, 1, /支店番号 999 の支店は、みかづき銀行にありません。あるのは、301 ほしぞら支店/],
      [{ payeeId: 'payee-x' }, 1, /候補にありません/],
    ];
    if (balance < 1_000_000) bad.push([other, balance + 1, /残高が足りません/]);
    for (const [to, amount, why] of bad) await expect(prepareTransfer(a.userId, to, amount)).rejects.toThrow(why);
    await expect(prepareTransfer('nobody', other, 1)).rejects.toThrow('口座がまだありません');
    expect(await accountOf('nobody')).toBeUndefined();
  });
  it('支店ができる前の口座と振込先は、その銀行の 1 つ目の支店として使える', async () => {
    const [a, b] = [await person('丙'), await person('丁')], TableName = process.env.BANK_TABLE;
    await db.send(new UpdateCommand({ TableName, Key: { pk: `USER#${b.userId}`, sk: 'ACCOUNT' }, UpdateExpression: 'REMOVE branch' }));
    await db.send(new PutCommand({ TableName, Item: { pk: `USER#${a.userId}`, sk: `PAYEE#${ownBank()}#${b.number}`, userId: a.userId, bank: ownBank(), number: b.number, name: '丁', lastAt: '2026-12-01T00:00:00' } }));
    const [old] = await payeesOf(a.userId);
    expect(old).toMatchObject({ name: '丁', branch: '101' });
    const { transfer } = await prepareTransfer(a.userId, { payeeId: old!.payeeId }, 10);
    expect([transfer.first, await executeTransfer(transfer)]).toEqual([false, 'DONE']);
    // 振り込んだ後も、同じ相手は 1 件にまとまる
    expect((await payeesOf(a.userId)).filter((p) => p.name === '丁')).toHaveLength(1);
    await expect(prepareTransfer(a.userId, { bank: ownBank(), branch: '102', number: b.number }, 1)).rejects.toThrow('ありません');
    // 支店のない振込も、読むと 1 つ目の支店になる
    const { transfer: past } = await prepareTransfer(a.userId, other, 5);
    await db.send(new UpdateCommand({ TableName, Key: { pk: `TRANSFER#${past.id}`, sk: 'META' }, UpdateExpression: 'REMOVE branch, fromBranch' }));
    const read = (await getTransfer(past.id))!.transfer;
    expect([read.branch, read.fromBranch, await executeTransfer(read)]).toEqual(['301', '101', 'DONE']);
    await audit();
  });
  it('候補は、振り込んだ相手が先に、見本が後に並ぶ。目印は人ごとに違い、本人だけが使える', async () => {
    const [a, b] = [await person('甲'), await person('乙')];
    expect((await payeesOf(a.userId)).map((p) => p.name)).toEqual(['星野 太郎', '朝日 ゆう', 'コモレビ不動産']);
    await executeTransfer((await prepareTransfer(a.userId, { bank: ownBank(), branch: b.branch, number: b.number }, 1)).transfer);
    const mine = await payeesOf(a.userId);
    expect(mine.map((p) => p.name)).toEqual(['乙', '星野 太郎', '朝日 ゆう', 'コモレビ不動産']);
    expect((await prepareTransfer(a.userId, { payeeId: mine[0]!.payeeId }, 1)).transfer.number).toBe(b.number);
    await expect(prepareTransfer(b.userId, { payeeId: mine[0]!.payeeId }, 1)).rejects.toThrow('候補にありません');
  });
});
