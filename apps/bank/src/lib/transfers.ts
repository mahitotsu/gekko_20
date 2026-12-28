/**
 * 振込。用意しただけではお金は動かず、持ち主のパスキーの署名を検証したときだけ動く。
 * 作った振込の中身は書き換えない。直すときは作り直す。承認できるのは、その人が最後に用意した 1 件だけ
 */
import { createHash, randomBytes } from 'node:crypto';
import { GetCommand, PutCommand, QueryCommand, TransactWriteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { LedgerError, customer, nowJst } from '@gekko/core';
import { StateChangedError, accountByNumber, accountOf, balanceOf, linesOf, post, type Account } from './bank.ts';
import { db, env, now } from './db.ts';

export const OWN_BANK = 'ゲッコー銀行';
/** 1 つ目以外は、すべて架空の銀行 */
export const BANKS = [OWN_BANK, 'みかづき銀行', 'こもれび銀行', 'よあけ信用金庫'] as const;
export type Bank = (typeof BANKS)[number];
export const MAX_AMOUNT = 1_000_000;
const TTL = 5 * 60;
/** 質問フォームで入力された相手を、覚えておく時間 */
const ENTERED_TTL = 15 * 60;

export interface Payee { payeeId: string; bank: Bank; number: string; name: string }
/** SUPERSEDED は、新しい振込を用意したために使えなくなったもの */
export type TransferStatus = 'PENDING' | 'DONE' | 'CANCELLED' | 'FAILED' | 'EXPIRED' | 'SUPERSEDED';
export interface Transfer {
  id: string; userId: string; accountId: string; fromLast4: string; fromName: string;
  /** 振込元の口座番号の全桁。2026-12-28 より前に作った振込にはない */
  fromNumber?: string;
  bank: Bank; number: string; name: string; amount: number;
  /** 候補にない、初めての相手 */
  first: boolean;
  nonce: string; expiresAt: number; status: 'PENDING' | 'DONE' | 'CANCELLED' | 'FAILED'; doneAt?: string;
}
/** 利用者にそのまま見せてよい、断りの理由 */
export class TransferError extends Error { constructor(message: string) { super(message); this.name = 'TransferError'; } }

const T = () => env('BANK_TABLE');
const key = (id: string) => ({ pk: `TRANSFER#${id}`, sk: 'META' });
const latestKey = (userId: string) => ({ pk: `USER#${userId}`, sk: 'LATEST_TRANSFER' });
const payeeKey = (userId: string, bank: Bank, number: string) => ({ pk: `USER#${userId}`, sk: `PAYEE#${bank}#${number}` });
const enteredKey = (userId: string, payeeId: string) => ({ pk: `USER#${userId}`, sk: `ENTERED#${payeeId}` });
const hash = (...xs: unknown[]) => createHash('sha256').update(JSON.stringify(xs)).digest();
/** 口座番号の代わりに Claude に渡す目印。利用者ごとに違い、番号は割り出せない */
const payeeIdOf = (userId: string, bank: Bank, number: string) => `payee-${hash(userId, bank, number).toString('hex').slice(0, 16)}`;

const SAMPLES: { bank: Bank; number: string; name: string }[] = [
  { bank: 'みかづき銀行', number: '2051834', name: '星野 太郎' },
  { bank: 'こもれび銀行', number: '7730296', name: '朝日 ゆう' },
  { bank: 'よあけ信用金庫', number: '4186627', name: 'コモレビ不動産' },
];
const FAMILY = ['青葉', '泉', '風間', '桐生', '早瀬', '水城', '雪野', '若葉'];
const GIVEN = ['あおい', 'いつき', 'かなで', 'さくら', 'つばさ', 'なぎ', 'ひなた', 'りつ'];

/** 口座の名義を調べる。ほかの銀行あては模擬で、番号ごとに決まった架空の名前を返す */
async function nameOf(bank: Bank, number: string): Promise<string | undefined> {
  if (bank === OWN_BANK) return (await accountByNumber(number))?.person.name;
  const h = hash(bank, number);
  return SAMPLES.find((s) => s.bank === bank && s.number === number)?.name ?? `${FAMILY[h[0]! % 8]} ${GIVEN[h[1]! % 8]}`;
}

/** 振込先の候補。振り込んだことのある相手を新しい順に出し、その後に見本を並べる */
export async function payeesOf(userId: string): Promise<Payee[]> {
  const r = await db.send(new QueryCommand({
    TableName: T(), KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)', ConsistentRead: true,
    ExpressionAttributeValues: { ':p': `USER#${userId}`, ':s': 'PAYEE#' },
  }));
  const past = (r.Items ?? []).sort((a, b) => (a.lastAt < b.lastAt ? 1 : -1)) as { bank: Bank; number: string; name: string }[];
  const rest = SAMPLES.filter((s) => !past.some((p) => p.bank === s.bank && p.number === s.number));
  return [...past, ...rest].map(({ bank, number, name }) => ({ payeeId: payeeIdOf(userId, bank, number), bank, number, name }));
}

/** 銀行名と番号から相手を調べる。振り込めない相手は、理由を付けて断る */
async function lookUp(a: Account, bank: Bank, number: string): Promise<Payee> {
  if (!BANKS.includes(bank)) throw new TransferError(`振り込める銀行は、${BANKS.join('、')}です。`);
  if (!/^\d{7}$/.test(number)) throw new TransferError('口座番号は、7 桁の数字で指定してください。');
  if (bank === OWN_BANK && number === a.number) throw new TransferError('ご自分の口座には振り込めません。');
  const name = await nameOf(bank, number);
  if (!name) throw new TransferError('その番号の口座は、ゲッコー銀行にありません。番号を確かめてください。');
  return { payeeId: payeeIdOf(a.userId, bank, number), bank, number, name };
}

/** 質問フォームで入力された相手を、しばらく覚える。Claude には目印だけを渡し、口座番号の全桁を渡さずに済ませる */
export async function rememberPayee(userId: string, bank: Bank, number: string): Promise<Payee> {
  const a = await accountOf(userId);
  if (!a) throw new TransferError('口座がまだありません。');
  const p = await lookUp(a, bank, number);
  await db.send(new PutCommand({ TableName: T(), Item: { ...enteredKey(userId, p.payeeId), userId, ...p, ttl: now() + ENTERED_TTL } }));
  return p;
}
async function enteredPayee(userId: string, payeeId: string): Promise<Payee | undefined> {
  const r = await db.send(new GetCommand({ TableName: T(), Key: enteredKey(userId, payeeId), ConsistentRead: true }));
  return r.Item && r.Item.ttl > now() ? { payeeId, bank: r.Item.bank, number: r.Item.number, name: r.Item.name } : undefined;
}

export type Destination = { payeeId: string } | { bank: Bank; number: string };

/** 振込を用意する。前に用意した承認待ちの振込は、この時点で使えなくなる */
export async function prepareTransfer(userId: string, to: Destination, amount: number): Promise<{ transfer: Transfer; balance: number }> {
  const a = await accountOf(userId);
  if (!a) throw new TransferError('口座がまだありません。');
  if (!Number.isSafeInteger(amount) || amount < 1 || amount > MAX_AMOUNT) throw new TransferError('振込の金額は、1 円から 100 万円までです。');
  const known = await payeesOf(userId);
  const payee = 'payeeId' in to ? known.find((p) => p.payeeId === to.payeeId) ?? await enteredPayee(userId, to.payeeId) : await lookUp(a, to.bank, to.number);
  if (!payee) throw new TransferError('その振込先は候補にありません。銀行名と 7 桁の口座番号を指定してください。');
  const balance = await balanceOf(a.accountId);
  if (balance < amount) throw new TransferError(`残高が足りません。今の残高は ${balance.toLocaleString('ja-JP')}円です。`);
  const transfer: Transfer = {
    id: randomBytes(24).toString('base64url'), userId, accountId: a.accountId, fromLast4: a.number.slice(-4), fromNumber: a.number, fromName: a.person.name,
    bank: payee.bank, number: payee.number, name: payee.name, amount,
    first: !known.some((p) => p.payeeId === payee.payeeId),
    nonce: randomBytes(32).toString('base64url'), expiresAt: now() + TTL, status: 'PENDING',
  };
  await db.send(new TransactWriteCommand({ TransactItems: [
    { Put: { TableName: T(), Item: { ...key(transfer.id), ...transfer }, ConditionExpression: 'attribute_not_exists(pk)' } },
    { Put: { TableName: T(), Item: { ...latestKey(userId), userId, transferId: transfer.id } } },
  ] }));
  return { transfer, balance };
}

/** 振込と、今の状態を返す。持ち主かどうかは呼び出し側で確かめる */
export async function getTransfer(id: string): Promise<{ transfer: Transfer; status: TransferStatus } | undefined> {
  const r = await db.send(new GetCommand({ TableName: T(), Key: key(id), ConsistentRead: true }));
  const transfer = r.Item as Transfer | undefined;
  if (!transfer) return undefined;
  if (transfer.status !== 'PENDING') return { transfer, status: transfer.status };
  const latest = await db.send(new GetCommand({ TableName: T(), Key: latestKey(transfer.userId), ConsistentRead: true }));
  const status = latest.Item?.transferId !== id ? 'SUPERSEDED' : transfer.expiresAt <= now() ? 'EXPIRED' : 'PENDING';
  return { transfer, status };
}

/** その人が最後に用意した振込 */
export async function latestTransfer(userId: string) {
  const r = await db.send(new GetCommand({ TableName: T(), Key: latestKey(userId), ConsistentRead: true }));
  return r.Item ? getTransfer(r.Item.transferId) : undefined;
}

const phoneKey = (userId: string) => ({ pk: `USER#${userId}`, sk: 'PHONE' });
/** 「スマホ」の小窓に通知が届くことを残す */
export async function markPhone(userId: string): Promise<void> {
  await db.send(new PutCommand({ TableName: T(), Item: { ...phoneKey(userId), userId, seenAt: now() } }));
}
/** 小窓は 15〜20 秒おきに合図を送ってくる。30 秒途絶えたら、閉じたか、通知を出せないと見なす */
export async function phoneActive(userId: string): Promise<boolean> {
  const r = await db.send(new GetCommand({ TableName: T(), Key: phoneKey(userId), ConsistentRead: true }));
  return (r.Item?.seenAt ?? 0) >= now() - 30;
}

/** 振込が済んだ直後の残高。済んでいなければ undefined */
export async function balanceAfter(t: Transfer): Promise<number | undefined> {
  if (t.status !== 'DONE' || !t.doneAt) return undefined;
  return (await linesOf(t.accountId, t.doneAt, t.doneAt)).find((l) => l.journalId === journalIdOf(t))?.balance;
}

/** 署名の対象。保存済みの内容から毎回計算するので、後から金額や宛先が変わると検証に失敗する */
export const challengeOf = (t: Transfer): string =>
  hash(t.id, t.userId, 'transfer', t.accountId, t.bank, t.number, t.name, t.amount, t.expiresAt, t.nonce).toString('base64url');

const journalIdOf = (t: Transfer) => `transfer-${t.id}`;

async function finish(id: string, status: 'CANCELLED' | 'FAILED'): Promise<void> {
  try {
    await db.send(new UpdateCommand({
      TableName: T(), Key: key(id), UpdateExpression: 'SET #s = :s', ConditionExpression: '#s = :p',
      ExpressionAttributeNames: { '#s': 'status' }, ExpressionAttributeValues: { ':s': status, ':p': 'PENDING' },
    }));
  } catch (e) {
    if ((e as Error).name !== 'ConditionalCheckFailedException') throw e;
  }
}
/** 承認待ちなら取り消す。承認と重なったときは、先に済んだほうが残る */
export const cancelTransfer = (id: string) => finish(id, 'CANCELLED');

/** お金を動かす。必ず、持ち主のパスキーの署名を challengeOf で検証した後に呼ぶ。何度呼んでも動くのは 1 回だけ */
export async function executeTransfer(t: Transfer): Promise<TransferStatus> {
  const to = t.bank === OWN_BANK ? await accountByNumber(t.number) : undefined;
  if (t.bank === OWN_BANK && !to) { await finish(t.id, 'FAILED'); return (await getTransfer(t.id))!.status; }
  const at = nowJst();
  try {
    await post([{
      id: journalIdOf(t), at, description: `振込 ${t.name}`, category: '振込',
      postings: [
        { account: customer(t.accountId), amount: -t.amount },
        to ? { account: customer(to.accountId), amount: t.amount, description: `振込 ${t.fromName}` } : { account: 'ext:transfer', amount: t.amount },
      ],
    }], [
      { Update: {
        TableName: T(), Key: key(t.id), UpdateExpression: 'SET #s = :d, doneAt = :at',
        ConditionExpression: '#s = :p AND expiresAt > :n AND nonce = :nonce AND amount = :amt AND #num = :num',
        ExpressionAttributeNames: { '#s': 'status', '#num': 'number' },
        ExpressionAttributeValues: { ':d': 'DONE', ':at': at, ':p': 'PENDING', ':n': now(), ':nonce': t.nonce, ':amt': t.amount, ':num': t.number },
      } },
      { ConditionCheck: { TableName: T(), Key: latestKey(t.userId), ConditionExpression: 'transferId = :id', ExpressionAttributeValues: { ':id': t.id } } },
      { Put: { TableName: T(), Item: { ...payeeKey(t.userId, t.bank, t.number), userId: t.userId, bank: t.bank, number: t.number, name: t.name, lastAt: at } } },
    ]);
  } catch (e) {
    // 残高不足なら終わりにする。ほかは、同時の承認か取り消しが先に済んだとき。どちらも、残った状態を返す
    if (e instanceof LedgerError && e.code === 'INSUFFICIENT_FUNDS') await finish(t.id, 'FAILED');
    else if (!(e instanceof StateChangedError) && !(e instanceof LedgerError && e.code === 'DUPLICATE_MISMATCH')) throw e;
  }
  return (await getTransfer(t.id))!.status;
}
