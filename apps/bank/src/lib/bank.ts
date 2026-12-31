/** 口座と台帳の保存。仕訳、明細、残高は 1 つのトランザクションで書く。仕訳と明細は追記だけで、書き換えない */
import { randomInt, randomUUID } from 'node:crypto';
import { GetCommand, QueryCommand, TransactGetCommand, TransactWriteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import {
  LedgerError, applyTo, customer, customerIdOf, fingerprint, nowJst, sampleJournals, todayJst, validate, type Journal, type Line,
} from '@gekko/core';
import { branchOr, branchesOf } from './branches.ts';
import { brand } from './brand.ts';
import { db, env } from './db.ts';

const T = () => env('BANK_TABLE');

/** 法令で確認する事項の申告（犯罪収益移転防止法 第 4 条） */
export interface Declaration { purpose: string; occupation: string }
/** 模擬の本人確認で読み取る、架空の人物 */
export interface Person { name: string; kana: string; birthday: string; address: string }
export interface Account {
  userId: string; accountId: string; /** 支店番号 */ branch: string; number: string; status: 'OPENING' | 'OPEN'; openedOn: string; openedAt: string;
  person: Person; declaration: Declaration;
  /** 試験する人が決めた名前。この項目ができる前の口座にはない */
  testName?: string;
}
export class NameTakenError extends Error {
  constructor(name: string) {
    super(`「${name}」の口座はすでにあります。ご自分の口座なら、ログインに戻ってパスキーで接続してください。違うなら、別の名前にしてください。`);
    this.name = 'NameTakenError';
  }
}

const accountKey = (userId: string) => ({ pk: `USER#${userId}`, sk: 'ACCOUNT' });
const nameKey = (name: string) => ({ pk: `TESTNAME#${name}`, sk: 'META' });
const balanceKey = (accountId: string) => ({ pk: `ACCT#${accountId}`, sk: 'BALANCE' });
export const journalKey = (id: string) => ({ pk: `JOURNAL#${id}`, sk: 'META' });

async function readAccount(userId: string): Promise<Account | undefined> {
  const r = await db.send(new GetCommand({ TableName: T(), Key: accountKey(userId), ConsistentRead: true }));
  const a = r.Item as Account | undefined;
  return a && { ...a, branch: branchOr(brand().name, a.branch) };
}
/** 開設が終わった口座だけを返す */
export async function accountOf(userId: string): Promise<Account | undefined> {
  const a = await readAccount(userId);
  return a?.status === 'OPEN' ? a : undefined;
}

export const balanceOf = async (accountId: string): Promise<number> => (await balanceRow(accountId)).balance;
async function balanceRow(accountId: string): Promise<{ balance: number; version: number }> {
  const r = await db.send(new GetCommand({ TableName: T(), Key: balanceKey(accountId), ConsistentRead: true }));
  if (!r.Item) throw new LedgerError('NO_ACCOUNT', '口座がありません');
  return { balance: r.Item.balance, version: r.Item.version };
}

export type TransactItems = NonNullable<ConstructorParameters<typeof TransactWriteCommand>[0]['TransactItems']>;
/** 一緒に書くはずだった項目の条件が崩れていた。例: 振込がもう承認待ちではない */
export class StateChangedError extends Error { constructor() { super('状態が変わったため、実行しませんでした'); this.name = 'StateChangedError'; } }

/** 仕訳をまとめて記録する。全部が記録されるか、何も記録されないかのどちらかになる。together は、同じトランザクションで書く項目 */
export async function post(journals: Journal[], together: TransactItems = []): Promise<{ duplicate: boolean }> {
  journals.forEach(validate);
  const accounts = [...new Set(journals.flatMap((j) => j.postings.map((p) => customerIdOf(p.account)).filter((x) => x !== undefined)))];
  for (let attempt = 0; attempt < 12; attempt++) {
    // 残高を読んでから重複を調べる。逆にすると、その間に済んだ同じ依頼を、残高不足と取り違える
    const before = new Map<string, { balance: number; version: number }>();
    for (const id of accounts) before.set(id, await balanceRow(id));
    const posted = await alreadyPosted(journals);
    if (posted) return { duplicate: true };
    if (posted === undefined) { await pause(attempt); continue; }
    const items: TransactItems = [...together, ...journals.map((j) => ({
      Put: { TableName: T(), Item: { ...journalKey(j.id), ...j, fingerprint: fingerprint(j) }, ConditionExpression: 'attribute_not_exists(pk)' },
    }))];
    for (const id of accounts) {
      const { balance: old, version } = before.get(id)!;
      const { lines, balance } = applyTo(id, old, journals.filter((j) => j.postings.some((p) => p.account === customer(id))));
      for (const l of lines) items.push({ Put: { TableName: T(), Item: { pk: `ACCT#${id}`, sk: lineKey(l, version), ...l } } });
      // 読んだ後にほかの取引で残高が変わっていたら、全体をやり直す
      items.push({ Update: {
        TableName: T(), Key: balanceKey(id), UpdateExpression: 'SET balance = :new, version = version + :one',
        ConditionExpression: 'balance = :old AND version = :v', ExpressionAttributeValues: { ':new': balance, ':old': old, ':one': 1, ':v': version },
      } });
    }
    try {
      await db.send(new TransactWriteCommand({ TransactItems: items }));
      return { duplicate: false };
    } catch (e) {
      if ((e as Error).name !== 'TransactionCanceledException') throw e;
      const reasons = ((e as any).CancellationReasons ?? []).map((r: { Code?: string }) => r.Code ?? 'None');
      if (reasons.slice(0, together.length).includes('ConditionalCheckFailed')) throw new StateChangedError();
      if (reasons.some((c: string) => !['None', 'ConditionalCheckFailed', 'TransactionConflict'].includes(c))) throw e;
      await pause(attempt);
    }
  }
  throw new Error('取引が混み合っているため、記録できませんでした');
}

/** 明細の並び順を決める。同じ秒の取引も記帳した順に並ぶよう、残高の版の番号を挟む */
const lineKey = (l: Line, version: number) => `LINE#${l.at}#${String(version).padStart(10, '0')}#${l.journalId}`;

const pause = (attempt: number) => new Promise((r) => setTimeout(r, randomInt(10, 40 * (attempt + 1))));

/** 記録済みかどうか。書き込みの途中が見えないよう、まとめて一度に読む。書き込みと重なって読めないときは undefined */
async function alreadyPosted(journals: Journal[]): Promise<boolean | undefined> {
  const found = new Map<string, string>();
  try {
    const r = await db.send(new TransactGetCommand({ TransactItems: journals.map((j) => ({ Get: { TableName: T(), Key: journalKey(j.id) } })) }));
    for (const { Item: i } of r.Responses ?? []) if (i) found.set(i.id, i.fingerprint);
  } catch (e) {
    if ((e as Error).name === 'TransactionCanceledException') return undefined;
    throw e;
  }
  if (!found.size) return false;
  if (journals.every((j) => found.get(j.id) === fingerprint(j))) return true;
  throw new LedgerError('DUPLICATE_MISMATCH', '同じ ID で中身の違う取引が、すでにあります');
}

/** 支店番号と口座番号から口座を引く。開設が終わった口座だけを返す。番号は、支店が違っても重ならない */
export async function accountByNumber(branch: string, number: string): Promise<Account | undefined> {
  const r = await db.send(new GetCommand({ TableName: T(), Key: { pk: `ACCTNO#${number}`, sk: 'META' }, ConsistentRead: true }));
  const a = r.Item && await accountOf(r.Item.userId);
  return a?.branch === branch ? a : undefined;
}

/** ほかの人が使っている名前なら失敗する */
export async function assertNameFree(name: string, userId: string): Promise<void> {
  const r = await db.send(new GetCommand({ TableName: T(), Key: nameKey(name), ConsistentRead: true }));
  if (r.Item && r.Item.userId !== userId) throw new NameTakenError(name);
}

/** 口座を開き、見本の明細を入れる。途中で止まっても、もう一度呼べば続きから終わらせる */
/** newId は、試験で見本の明細をそろえるためのもの。見本は、口座の ID で決まる */
export async function openAccount(userId: string, person: Person, declaration: Declaration, testName: string, newId: () => string = randomUUID): Promise<Account> {
  let a = await readAccount(userId);
  const branches = branchesOf(brand().name);
  for (let attempt = 0; !a; attempt++) {
    const accountId = newId();
    const number = String(randomInt(1_000_000, 10_000_000));
    const item: Account = { userId, accountId, branch: branches[randomInt(branches.length)]!.code, number, status: 'OPENING', openedOn: todayJst(), openedAt: nowJst(), person, declaration, testName };
    const fresh = { TableName: T(), ConditionExpression: 'attribute_not_exists(pk)' };
    try {
      await db.send(new TransactWriteCommand({ TransactItems: [
        { Put: { ...fresh, Item: { ...accountKey(userId), ...item } } },
        { Put: { ...fresh, Item: { pk: `ACCTNO#${number}`, sk: 'META', userId, accountId } } },
        { Put: { ...fresh, Item: { ...balanceKey(accountId), balance: 0, version: 0 } } },
        { Put: {
          TableName: T(), Item: { ...nameKey(testName), userId, accountId },
          ConditionExpression: 'attribute_not_exists(pk) OR userId = :u', ExpressionAttributeValues: { ':u': userId },
        } },
      ] }));
      a = item;
    } catch (e) {
      // 同時に開設されたか、口座番号か名前が重なった。読み直してからやり直す
      if ((e as Error).name !== 'TransactionCanceledException' || attempt >= 5) throw e;
      a = await readAccount(userId);
      if (!a) await assertNameFree(testName, userId);
    }
  }
  if (a.status === 'OPEN') return a;
  // トランザクションに入るのは 100 件まで。1 仕訳につき 2 件と残高 1 件を使う
  const journals = sampleJournals(a.accountId, a.openedOn);
  for (let i = 0; i < journals.length; i += 45) await post(journals.slice(i, i + 45));
  await db.send(new UpdateCommand({
    TableName: T(), Key: accountKey(userId), UpdateExpression: 'SET #s = :o', ExpressionAttributeNames: { '#s': 'status' },
    ExpressionAttributeValues: { ':o': 'OPEN' }, ConditionExpression: 'attribute_exists(pk)',
  }));
  return { ...a, status: 'OPEN' };
}

/** 期間内の明細を、新しい順にすべて返す（日付は両端を含む） */
export async function linesOf(accountId: string, from: string, to: string, max = Infinity): Promise<Line[]> {
  const out: Line[] = [];
  let start: Record<string, any> | undefined;
  do {
    const r = await db.send(new QueryCommand({
      TableName: T(), KeyConditionExpression: 'pk = :p AND sk BETWEEN :a AND :b', ScanIndexForward: false, ConsistentRead: true,
      ExpressionAttributeValues: { ':p': `ACCT#${accountId}`, ':a': `LINE#${from}`, ':b': `LINE#${to}T99` },
      ExclusiveStartKey: start, Limit: Number.isFinite(max) ? max : undefined,
    }));
    for (const i of r.Items ?? []) {
      out.push({ journalId: i.journalId, at: i.at, description: i.description, category: i.category, amount: i.amount, balance: i.balance });
    }
    start = r.LastEvaluatedKey;
  } while (start && out.length < max);
  return out.slice(0, max);
}
