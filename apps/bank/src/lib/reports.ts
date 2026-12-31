/**
 * 身に覚えのない支払いと、振込の間違い・詐欺の申し出。
 * Claude が聞き取って下書きを用意し、本人が画面のボタンで申し出る。調べて決めるのは人の担当者で、scripts/reports.mjs で演じる。
 * 申し出だけではお金は動かない。担当者が返金を決めたときだけ、仕訳を 1 回記録する
 */
import { randomBytes, randomInt } from 'node:crypto';
import { GetCommand, PutCommand, QueryCommand, TransactWriteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { LedgerError, addDays, customer, nowJst, todayJst, type Category } from '@gekko/core';
import { StateChangedError, accountOf, post, type TransactItems } from './bank.ts';
import { branchName } from './branches.ts';
import { db, env } from './db.ts';
import { detailOf, notReportable, shopOf, transactionsOf, type ReportKind } from './lookup.ts';
import { chargeKey } from './payments.ts';
import { ownBank } from './transfers.ts';

/** 利用者にそのまま見せてよい、断りの理由 */
export class ReportError extends Error { constructor(message: string) { super(message); this.name = 'ReportError'; } }

/** 聞き取った内容。聞いていないことは入れない */
export interface Heard {
  story: string;
  familyChecked?: boolean; contacted?: boolean; police?: boolean;
  intended?: string; contactBy?: string;
}
/** DRAFT は、まだ申し出ていない。CANCELLED は、申し出ずにやめたもの。WITHDRAWN は、申し出た後の取り下げ */
export type ReportStatus = 'DRAFT' | 'CANCELLED' | 'RECEIVED' | 'INVESTIGATING' | 'REFUNDED' | 'CLOSED' | 'WITHDRAWN';
export interface Report {
  id: string; userId: string; accountId: string; kind: ReportKind; heard: Heard;
  /** 対象の取引の写し。amount は、出ていった額 */
  tx: { id: string; journalId: string; at: string; name: string; amount: number;
    /** 振込の相手 */ to?: { bank: string; /** 支店名。支店ができる前の申し出にはない */ branch?: string; last4: string; own: boolean; /** 本当にお金が届いた、ほかの銀行 */ peer?: boolean };
    /** AI 用カードの支払い */ card?: { name: string; shop: string; orderId: string } };
  status: ReportStatus; createdAt: string;
  /** 申し出たときに決まる */
  number?: string;
  /** 受け付けた時刻（ミリ秒）。同じ秒に受け付けたものも、順に並べる */
  receivedMs?: number;
  /** 新しい引き落としを止めた請求元 */
  blocked?: string;
  refund?: number;
  history: { at: string; status: ReportStatus; message?: string }[];
}

const T = () => env('BANK_TABLE');
const key = (id: string) => ({ pk: `REPORT#${id}`, sk: 'META' });
const numberKey = (number: string) => ({ pk: `REPORTNO#${number}`, sk: 'META' });
const listKey = (userId: string, id: string) => ({ pk: `USER#${userId}`, sk: `REPORT#${id}` });
/** 1 つの取引に、申し出を 1 件だけにするための印。取り下げると消える */
const lockKey = (userId: string, journalId: string) => ({ pk: `USER#${userId}`, sk: `REPORTED#${journalId}` });
const blockPrefix = (biller: string) => `BLOCK#${JSON.stringify(biller)}#`;
const blockKey = (userId: string, biller: string, id: string) => ({ pk: `USER#${userId}`, sk: blockPrefix(biller) + id });
const failed = (e: unknown) => ['ConditionalCheckFailedException', 'TransactionCanceledException'].includes((e as Error).name);

const read = async <X>(Key: Record<string, string>) => (await db.send(new GetCommand({ TableName: T(), Key, ConsistentRead: true }))).Item as X | undefined;
async function idsWith(userId: string, prefix: string): Promise<Record<string, any>[]> {
  const out: Record<string, any>[] = [];
  let start: Record<string, any> | undefined;
  do {
    const r = await db.send(new QueryCommand({ TableName: T(), KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)', ExpressionAttributeValues: { ':p': `USER#${userId}`, ':s': prefix }, ConsistentRead: true, ExclusiveStartKey: start }));
    out.push(...(r.Items ?? [])); start = r.LastEvaluatedKey;
  } while (start);
  return out;
}

export const getReport = (id: string) => read<Report>(key(id));
/** 申し出たもの。新しい順。取り下げたものも含む */
export async function reportsOf(userId: string): Promise<Report[]> {
  const rs = await Promise.all((await idsWith(userId, 'REPORT#')).map((i) => getReport(i.id)));
  return rs.filter((r) => r !== undefined).sort((a, b) => b.receivedMs! - a.receivedMs!);
}
export async function reportNumbered(number: string): Promise<Report | undefined> {
  const i = await read<{ id: string }>(numberKey(number.normalize('NFKC').trim().toUpperCase()));
  return i && getReport(i.id);
}
/** その取引の、取り下げていない申し出 */
export async function reportOn(userId: string, journalId: string): Promise<Report | undefined> {
  const i = await read<{ id: string }>(lockKey(userId, journalId));
  return i && getReport(i.id);
}

/** 申し出の下書きを作る。申し出るまで、受付にはならない */
export async function prepareReport(userId: string, transactionId: string, kind: ReportKind, heard: Heard): Promise<Report> {
  const a = await accountOf(userId);
  if (!a) throw new ReportError('口座がまだありません。');
  const all = await transactionsOf(a), line = all.find((l) => l.id === transactionId);
  if (!line) throw new ReportError('その目印の取引はありません。look_up_transaction が返した transactionId を指定してください。');
  const d = await detailOf(line, all), bad = notReportable(d, kind);
  if (bad) throw new ReportError(bad);
  const old = await reportOn(userId, line.journalId);
  if (old) throw new ReportError(`この取引は、受付番号 ${old.number} で、すでに申し出を受け付けています。`);
  const r: Report = {
    id: randomBytes(24).toString('base64url'), userId, accountId: a.accountId, kind, heard,
    tx: {
      id: line.id, journalId: line.journalId, at: line.at, name: d.transfer?.name ?? line.description, amount: -line.amount,
      ...(d.transfer && { to: { bank: d.transfer.bank, branch: branchName(d.transfer.bank, d.transfer.branch), last4: d.transfer.number.slice(-4), own: d.transfer.bank === ownBank(), ...(d.transfer.peer && { peer: true }) } }),
      ...(d.charge && { card: { name: d.card?.name ?? shopOf(d.charge), shop: d.charge.shop, orderId: d.charge.orderId } }),
    },
    status: 'DRAFT', createdAt: nowJst(), history: [],
  };
  await db.send(new PutCommand({ TableName: T(), Item: { ...key(r.id), ...r }, ConditionExpression: 'attribute_not_exists(pk)' }));
  return r;
}

const newNumber = () => `R${String(randomInt(0, 100_000_000)).padStart(8, '0')}`;
/** 引き落としを止める請求元。AI 用カードはカードの停止で止め、現金の引き出しには請求元がない */
const billerOf = (r: Report) => (r.kind === 'unknown_payment' && !r.tx.card && r.tx.name !== 'ATM 引き出し' ? r.tx.name : undefined);

/** 本人が画面で申し出たときに呼ぶ。何度呼んでも、受け付けるのは 1 回だけ */
export async function submitReport(id: string): Promise<Report> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const r = (await getReport(id))!;
    if (r.status !== 'DRAFT') return r;
    const at = nowJst(), number = newNumber(), blocked = billerOf(r), fresh = { TableName: T(), ConditionExpression: 'attribute_not_exists(pk)' };
    const own = { userId: r.userId, id };
    try {
      await db.send(new TransactWriteCommand({ TransactItems: [
        { Update: {
          TableName: T(), Key: key(id), UpdateExpression: `SET #s = :r, #n = :n, history = :h, receivedMs = :ms${blocked ? ', blocked = :b' : ''}`, ConditionExpression: '#s = :d',
          ExpressionAttributeNames: { '#s': 'status', '#n': 'number' }, ExpressionAttributeValues: { ':r': 'RECEIVED', ':d': 'DRAFT', ':n': number, ':ms': Date.now(), ':h': [{ at, status: 'RECEIVED' }], ...(blocked && { ':b': blocked }) },
        } },
        { Put: { ...fresh, Item: { ...lockKey(r.userId, r.tx.journalId), ...own } } },
        { Put: { ...fresh, Item: { ...numberKey(number), ...own } } },
        { Put: { ...fresh, Item: { ...listKey(r.userId, id), ...own } } },
        ...(blocked ? [{ Put: { TableName: T(), Item: { ...blockKey(r.userId, blocked, id), ...own } } }] : []),
      ] }));
    } catch (e) {
      if (!failed(e)) throw e;
      const other = await reportOn(r.userId, r.tx.journalId);
      if (other && other.id !== id) throw new ReportError(`この取引は、受付番号 ${other.number} で、すでに申し出を受け付けています。`);
      await new Promise((w) => setTimeout(w, 30 * (attempt + 1)));
    }
  }
  const r = (await getReport(id))!;
  if (r.status === 'DRAFT') throw new Error('混み合っているため、受け付けられませんでした');
  return r;
}

/** 申し出ずにやめる。申し出た後は何もしない */
export async function cancelReport(id: string): Promise<void> {
  try {
    await db.send(new UpdateCommand({ TableName: T(), Key: key(id), UpdateExpression: 'SET #s = :c', ConditionExpression: '#s = :d', ExpressionAttributeNames: { '#s': 'status' }, ExpressionAttributeValues: { ':c': 'CANCELLED', ':d': 'DRAFT' } }));
  } catch (e) { if (!failed(e)) throw e; }
}

const OPEN = ['RECEIVED', 'INVESTIGATING'];
export const isOpen = (r: Report) => OPEN.includes(r.status);
/** 受け付けて、結果が出ていないときだけ、状態を変える */
const move = (id: string, status: ReportStatus, message?: string, refund?: number) => ({ Update: {
  TableName: T(), Key: key(id), UpdateExpression: `SET #s = :s, history = list_append(history, :h)${refund ? ', refund = :f' : ''}`, ConditionExpression: '#s IN (:a, :b)',
  ExpressionAttributeNames: { '#s': 'status' }, ExpressionAttributeValues: { ':s': status, ':h': [{ at: nowJst(), status, ...(message && { message }) }], ':a': OPEN[0], ':b': OPEN[1], ...(refund && { ':f': refund }) },
} });
const unblock = (r: Report): TransactItems => (r.blocked ? [{ Delete: { TableName: T(), Key: blockKey(r.userId, r.blocked, r.id) } }] : []);

/** 本人が取り下げる。止めていた引き落としも、元に戻す */
export async function withdrawReport(userId: string, number: string): Promise<Report> {
  const r = await reportNumbered(number);
  if (r?.userId !== userId) throw new ReportError('その受付番号の申し出はありません。');
  try {
    await db.send(new TransactWriteCommand({ TransactItems: [move(r.id, 'WITHDRAWN'), { Delete: { TableName: T(), Key: lockKey(userId, r.tx.journalId) } }, ...unblock(r)] }));
  } catch (e) {
    if (!failed(e)) throw e;
    const now = (await getReport(r.id))!;
    if (isOpen(now)) throw new ReportError('取り下げられませんでした。もう一度お試しください。');
    if (now.status !== 'WITHDRAWN') throw new ReportError('すでに結果が出ているので、取り下げられません。');
  }
  return (await getReport(r.id))!;
}

/** 担当者の対応。refund は、本人の普通預金に戻す額 */
export async function answerReport(number: string, to: 'INVESTIGATING' | 'REFUNDED' | 'CLOSED', message: string, refund?: number): Promise<Report> {
  const r = await reportNumbered(number);
  if (!r) throw new ReportError('その受付番号の申し出はありません。');
  if (!isOpen(r)) throw new ReportError('取り下げたか、すでに結果が出ています。');
  if (to !== 'REFUNDED') {
    // 正しい請求だと分かったら、止めていた引き落としを元に戻す
    try { await db.send(new TransactWriteCommand({ TransactItems: [move(r.id, to, message), ...(to === 'CLOSED' ? unblock(r) : [])] })); } catch (e) {
      if (failed(e)) throw new ReportError('ほかの操作と重なりました。今の状態を確かめてください。');
      throw e;
    }
    return (await getReport(r.id))!;
  }
  const amount = refund ?? r.tx.amount, { card, to: payee } = r.tx;
  if (!Number.isSafeInteger(amount) || amount < 1 || amount > r.tx.amount) throw new ReportError('返金できるのは、1 円から、申し出の対象の額までです。');
  if (payee?.own) throw new ReportError(`${ownBank()}の利用者どうしの振込は、相手の承諾を確かめる手段がないので、返金できません。`);
  if (payee?.peer) throw new ReportError(`${payee.bank}の口座に届いた振込は、相手の承諾を確かめる手段がないので、返金できません。`);
  const together: TransactItems = [move(r.id, to, message, amount)];
  if (card) {
    // お店からの返金と合わせて、払った額を超えないようにする
    const c = await read<{ amount: number; refunded: number }>(chargeKey(card.shop, card.orderId));
    if (!c || amount > c.amount - c.refunded) throw new ReportError(`お店からの返金があるので、返金できるのは ${(c ? c.amount - c.refunded : 0).toLocaleString('ja-JP')}円までです。`);
    together.push({ Update: { TableName: T(), Key: chargeKey(card.shop, card.orderId), UpdateExpression: 'SET refunded = :new', ConditionExpression: 'refunded = :old', ExpressionAttributeValues: { ':new': c.refunded + amount, ':old': c.refunded } } });
  }
  try {
    const { duplicate } = await post([{
      id: `report-refund-${r.id}`, at: nowJst(), description: `返金 ${r.tx.name}`, category: payee ? '振込' : 'その他',
      postings: [{ account: customer(r.accountId), amount }, { account: payee ? 'ext:transfer' : card ? `ext:merchant-${card.shop}` : 'ext:shop', amount: -amount }],
    }], together);
    // 同時に来た別の返金が、先に済んでいた。入金は 1 回だけ
    if (duplicate) throw new StateChangedError();
  } catch (e) {
    if (e instanceof StateChangedError || e instanceof LedgerError) throw new ReportError('ほかの操作と重なりました。今の状態を確かめてください。');
    throw e;
  }
  return (await getReport(r.id))!;
}

/** 請求元からの引き落とし。止めている請求元の分は断る。引き落としたかを返す */
export async function debitBy(userId: string, biller: string, amount: number, category: Category): Promise<boolean> {
  const a = await accountOf(userId);
  if (!a) throw new ReportError('口座がまだありません。');
  if ((await idsWith(userId, blockPrefix(biller))).length) return false;
  await post([{ id: `debit-${randomBytes(12).toString('hex')}`, at: nowJst(), description: biller, category, postings: [{ account: customer(a.accountId), amount: -amount }, { account: 'ext:shop', amount }] }]);
  return true;
}

/** 結果が出たことを知らせる日数 */
const NEWS_DAYS = 7;
export async function reportFacts(userId: string): Promise<string[]> {
  const since = addDays(todayJst(), -NEWS_DAYS);
  return (await reportsOf(userId)).filter((r) => (r.status === 'REFUNDED' || r.status === 'CLOSED') && r.history.at(-1)!.at.slice(0, 10) >= since)
    .map((r) => `受付番号 ${r.number}（${r.tx.name} ${r.tx.amount.toLocaleString('ja-JP')}円）の申し出の結果が出ている`);
}
