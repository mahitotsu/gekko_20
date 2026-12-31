/**
 * 振込。用意しただけではお金は動かず、持ち主のパスキーの署名を検証したときだけ動く。
 * 本当に届く相手の銀行あてでは、先に残高を減らして「送っている」と残し、相手の銀行に入金を頼む。はっきり断られたときだけ、お金を戻す。
 * 作った振込の中身は書き換えない。直すときは作り直す。承認できるのは、その人が最後に用意した 1 件だけ（latest.ts）
 */
import { createHash, randomBytes } from 'node:crypto';
import { GetCommand, PutCommand, QueryCommand, TransactWriteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { LedgerError, addDays, customer, nowJst, todayJst } from '@gekko/core';
import { StateChangedError, accountByNumber, accountOf, balanceOf, linesOf, post, type Account } from './bank.ts';
import { branchOf, branchOr, branchesOf } from './branches.ts';
import { db, env, now } from './db.ts';
import { brand, type BankId } from './brand.ts';
import { askCredit, askName, bankName, peerIds, peerNamed, settlement } from './interbank.ts';
import { APPROVAL_TTL, latestCheck, latestPut, pendingStatus, type ApprovalStatus } from './latest.ts';

export const ownBank = () => brand().name;
/** 振り込める銀行。1 つ目は自分の銀行、次は、設定した相手の銀行。残りの 3 つは模擬で、お金はどこにも届かない */
export const banks = (): [string, ...string[]] => [ownBank(), ...peerIds().map(bankName), 'みかづき銀行', 'こもれび銀行', 'よあけ信用金庫'];
export type Bank = string;
export const MAX_AMOUNT = 1_000_000;
/** 質問フォームで入力された相手を、覚えておく時間 */
const ENTERED_TTL = 15 * 60;

export interface Payee { payeeId: string; bank: Bank; branch: string; number: string; name: string }
/** SENDING は、残高を減らし、相手の銀行に届いたかを確かめているもの。RETURNED は、入金を断られて、口座に戻したもの */
export type TransferStatus = ApprovalStatus | 'SENDING' | 'RETURNED';
export interface Transfer {
  id: string; userId: string; accountId: string; fromLast4: string; fromName: string;
  /** 振込元の口座番号の全桁。2026-12-28 より前に作った振込にはない */
  fromNumber?: string; fromBranch: string;
  bank: Bank; branch: string; number: string; name: string; amount: number;
  /** 候補にない、初めての相手 */
  first: boolean;
  nonce: string; expiresAt: number; status: 'PENDING' | 'DONE' | 'CANCELLED' | 'FAILED' | 'SENDING' | 'RETURNED'; doneAt?: string;
  /** 本当にお金が届く、相手の銀行。同じ銀行と模擬の銀行あてにはない */
  peer?: BankId;
  /** 残高を減らした日時。2 つの銀行の間の振込より前に作ったものにはない */
  sentAt?: string;
  /** 相手の銀行に、最後に入金を頼んだ時刻（秒） */
  triedAt?: number;
}
/** 利用者にそのまま見せてよい、断りの理由 */
export class TransferError extends Error { constructor(message: string) { super(message); this.name = 'TransferError'; } }

const T = () => env('BANK_TABLE');
const key = (id: string) => ({ pk: `TRANSFER#${id}`, sk: 'META' });
const payeeKey = (userId: string, bank: Bank, branch: string, number: string) => ({ pk: `USER#${userId}`, sk: `PAYEE#${bank}#${branch}#${number}` });
const enteredKey = (userId: string, payeeId: string) => ({ pk: `USER#${userId}`, sk: `ENTERED#${payeeId}` });
const hash = (...xs: unknown[]) => createHash('sha256').update(JSON.stringify(xs)).digest();
/** 口座番号の代わりに Claude に渡す目印。利用者ごとに違い、番号は割り出せない */
const payeeIdOf = (userId: string, bank: Bank, branch: string, number: string) => `payee-${hash(userId, bank, branch, number).toString('hex').slice(0, 16)}`;

const SAMPLES: { bank: Bank; branch: string; number: string; name: string }[] = [
  { bank: 'みかづき銀行', branch: '301', number: '2051834', name: '星野 太郎' },
  { bank: 'こもれび銀行', branch: '401', number: '7730296', name: '朝日 ゆう' },
  { bank: 'よあけ信用金庫', branch: '501', number: '4186627', name: 'コモレビ不動産' },
];
const FAMILY = ['青葉', '泉', '風間', '桐生', '早瀬', '水城', '雪野', '若葉'];
const GIVEN = ['あおい', 'いつき', 'かなで', 'さくら', 'つばさ', 'なぎ', 'ひなた', 'りつ'];

/** 口座の名義を調べる。本当に届く相手の銀行には聞く。残りの銀行は模擬で、番号ごとに決まった架空の名前を返す */
async function nameOf(bank: Bank, branch: string, number: string): Promise<string | undefined> {
  if (bank === ownBank()) return (await accountByNumber(branch, number))?.person.name;
  const peer = peerNamed(bank);
  if (peer) {
    try { return await askName(peer, branch, number); } catch (e) {
      console.error('account', (e as Error).message);
      throw new TransferError(`${bank}に口座の名義を確かめられませんでした。振込は用意していません。少し待って、もう一度お試しください。`);
    }
  }
  const h = hash(bank, number);
  return SAMPLES.find((s) => s.bank === bank && s.branch === branch && s.number === number)?.name ?? `${FAMILY[h[0]! % 8]} ${GIVEN[h[1]! % 8]}`;
}

const same = (a: Omit<Payee, 'payeeId' | 'name'>, b: Omit<Payee, 'payeeId' | 'name'>) => a.bank === b.bank && a.branch === b.branch && a.number === b.number;
/** 振込先の候補。振り込んだことのある相手を新しい順に出し、その後に見本を並べる */
export async function payeesOf(userId: string): Promise<Payee[]> {
  const r = await db.send(new QueryCommand({
    TableName: T(), KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)', ConsistentRead: true,
    ExpressionAttributeValues: { ':p': `USER#${userId}`, ':s': 'PAYEE#' },
  }));
  // 支店の記録がない相手は、支店ができる前に振り込んだもの。その後にもう一度振り込むと同じ相手が 2 件になるので、新しいほうだけを残す
  const past = ((r.Items ?? []) as { bank: Bank; branch?: string; number: string; name: string; lastAt: string }[]).filter((p) => banks().includes(p.bank)).sort((a, b) => (a.lastAt < b.lastAt ? 1 : -1))
    .map((p) => ({ ...p, branch: branchOr(p.bank, p.branch) })).filter((p, i, all) => all.findIndex((q) => same(p, q)) === i);
  const rest = SAMPLES.filter((s) => !past.some((p) => same(p, s)));
  return [...past, ...rest].map(({ bank, branch, number, name }) => ({ payeeId: payeeIdOf(userId, bank, branch, number), bank, branch, number, name }));
}

/** 銀行、支店、口座番号から相手を調べる。振り込めない相手は、理由を付けて断る */
async function lookUp(a: Account, bank: Bank, branch: string, number: string): Promise<Payee> {
  if (!banks().includes(bank)) throw new TransferError(`振り込める銀行は、${banks().join('、')}です。`);
  if (!/^\d{3}$/.test(branch)) throw new TransferError('支店番号は、3 桁の数字で指定してください。');
  if (!/^\d{7}$/.test(number)) throw new TransferError('口座番号は、7 桁の数字で指定してください。');
  if (!branchOf(bank, branch)) throw new TransferError(`支店番号 ${branch} の支店は、${bank}にありません。あるのは、${branchesOf(bank).map((b) => `${b.code} ${b.name}`).join('、')}です。番号を確かめてください。`);
  if (bank === ownBank() && branch === a.branch && number === a.number) throw new TransferError('ご自分の口座には振り込めません。');
  const name = await nameOf(bank, branch, number);
  if (!name) throw new TransferError(`その支店番号と口座番号の口座は、${bank}にありません。番号を確かめてください。`);
  return { payeeId: payeeIdOf(a.userId, bank, branch, number), bank, branch, number, name };
}

/** 質問フォームで入力された相手を、しばらく覚える。Claude には目印だけを渡し、口座番号の全桁を渡さずに済ませる */
export async function rememberPayee(userId: string, bank: Bank, branch: string, number: string): Promise<Payee> {
  const a = await accountOf(userId);
  if (!a) throw new TransferError('口座がまだありません。');
  const p = await lookUp(a, bank, branch, number);
  await db.send(new PutCommand({ TableName: T(), Item: { ...enteredKey(userId, p.payeeId), userId, ...p, ttl: now() + ENTERED_TTL } }));
  return p;
}
async function enteredPayee(userId: string, payeeId: string): Promise<Payee | undefined> {
  const r = await db.send(new GetCommand({ TableName: T(), Key: enteredKey(userId, payeeId), ConsistentRead: true }));
  return r.Item && r.Item.ttl > now() ? { payeeId, bank: r.Item.bank, branch: branchOr(r.Item.bank, r.Item.branch), number: r.Item.number, name: r.Item.name } : undefined;
}

export type Destination = { payeeId: string } | { bank: Bank; branch: string; number: string };

/** 振込を用意する。前に用意した承認待ちの手続きは、この時点で使えなくなる */
export async function prepareTransfer(userId: string, to: Destination, amount: number): Promise<{ transfer: Transfer; balance: number }> {
  const a = await accountOf(userId);
  if (!a) throw new TransferError('口座がまだありません。');
  if (!Number.isSafeInteger(amount) || amount < 1 || amount > MAX_AMOUNT) throw new TransferError('振込の金額は、1 円から 100 万円までです。');
  const known = await payeesOf(userId);
  const found = 'payeeId' in to ? known.find((p) => p.payeeId === to.payeeId) ?? await enteredPayee(userId, to.payeeId) : await lookUp(a, to.bank, to.branch, to.number);
  // 相手の銀行の名義は、前に振り込んだ相手でも聞き直す。解約や、名義の変更があるため
  const payee = 'payeeId' in to && found && peerNamed(found.bank) ? await lookUp(a, found.bank, found.branch, found.number) : found;
  if (!payee) throw new TransferError('その振込先は候補にありません。銀行名、3 桁の支店番号、7 桁の口座番号を指定してください。');
  const balance = await balanceOf(a.accountId);
  if (balance < amount) throw new TransferError(`残高が足りません。今の残高は ${balance.toLocaleString('ja-JP')}円です。`);
  const transfer: Transfer = {
    id: randomBytes(24).toString('base64url'), userId, accountId: a.accountId, fromLast4: a.number.slice(-4), fromNumber: a.number, fromBranch: a.branch, fromName: a.person.name,
    bank: payee.bank, branch: payee.branch, number: payee.number, name: payee.name, amount, peer: peerNamed(payee.bank),
    first: !known.some((p) => p.payeeId === payee.payeeId),
    nonce: randomBytes(32).toString('base64url'), expiresAt: now() + APPROVAL_TTL, status: 'PENDING',
  };
  await db.send(new TransactWriteCommand({ TransactItems: [
    { Put: { TableName: T(), Item: { ...key(transfer.id), ...transfer }, ConditionExpression: 'attribute_not_exists(pk)' } },
    latestPut(userId, 'transfer', transfer.id),
  ] }));
  return { transfer, balance };
}

/** 振込と、今の状態を返す。持ち主かどうかは呼び出し側で確かめる */
export async function getTransfer(id: string): Promise<{ transfer: Transfer; status: TransferStatus } | undefined> {
  const r = await db.send(new GetCommand({ TableName: T(), Key: key(id), ConsistentRead: true }));
  const item = r.Item as Transfer | undefined;
  if (!item) return undefined;
  const transfer = { ...item, branch: branchOr(item.bank, item.branch), fromBranch: branchOr(ownBank(), item.fromBranch) };
  if (transfer.status !== 'PENDING') return { transfer, status: transfer.status };
  return { transfer, status: await pendingStatus(transfer) };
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

/** 振込で残高が減った直後の残高。お金が動いていないか、戻っていれば undefined */
export async function balanceAfter(t: Transfer): Promise<number | undefined> {
  const at = t.sentAt ?? t.doneAt;
  if ((t.status !== 'DONE' && t.status !== 'SENDING') || !at) return undefined;
  return (await linesOf(t.accountId, at, at)).find((l) => l.journalId === journalIdOf(t))?.balance;
}

/** 署名の対象。保存済みの内容から毎回計算するので、後から金額や宛先が変わると検証に失敗する */
export const challengeOf = (t: Transfer): string =>
  hash(t.id, t.userId, 'transfer', t.accountId, t.bank, t.branch, t.number, t.name, t.amount, t.expiresAt, t.nonce).toString('base64url');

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

const payeePut = (t: Transfer, at: string) => ({ Put: { TableName: T(), Item: { ...payeeKey(t.userId, t.bank, t.branch, t.number), userId: t.userId, bank: t.bank, branch: t.branch, number: t.number, name: t.name, lastAt: at } } });
/** 結果を待っている振込と、最近戻った振込の一覧。届いたら消す */
const outgoingKey = (userId: string, id: string) => ({ pk: `USER#${userId}`, sk: `OUTGOING#${id}` });
const outgoingPut = (t: Transfer, at: string, returned = false) => ({ Put: { TableName: T(), Item: { ...outgoingKey(t.userId, t.id), userId: t.userId, id: t.id, bank: t.bank, name: t.name, amount: t.amount, at, returned, ...(returned && { ttl: now() + (NEWS_DAYS + 1) * 86400 }) } } });
/** 銀行全体の、結果を待っている振込の一覧。定期の頼み直しが読む。終わったら消す */
const sendingKey = (id: string) => ({ pk: 'SENDING', sk: id });
/** 戻ったことを知らせる日数 */
const NEWS_DAYS = 7;
/** 答えがなかったときに、次に頼むまで空ける秒数。1 回の待ち時間より長くする */
const RETRY_AFTER = 10;
interface Outgoing { id: string; bank: string; name: string; amount: number; at: string; returned: boolean }
async function outgoingOf(userId: string): Promise<Outgoing[]> {
  const r = await db.send(new QueryCommand({
    TableName: T(), KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)', ConsistentRead: true,
    ExpressionAttributeValues: { ':p': `USER#${userId}`, ':s': 'OUTGOING#' },
  }));
  return (r.Items ?? []) as Outgoing[];
}

/**
 * 相手の銀行に入金を頼み、答えに合わせて振込を終わらせる。何度呼んでも、届くのも戻すのも 1 回だけ。
 * 答えが読めないときは、入金されたかどうか分からないので、お金を戻さずに「送っている」のまま残す
 */
export async function sendOut(id: string): Promise<void> {
  const t = (await getTransfer(id))?.transfer;
  if (t?.status !== 'SENDING') return;
  const sending = { ConditionExpression: '#s = :sending', ExpressionAttributeNames: { '#s': 'status' } };
  try {
    await db.send(new UpdateCommand({
      TableName: T(), Key: key(id), ...sending, UpdateExpression: 'SET triedAt = :now', ConditionExpression: '#s = :sending AND (attribute_not_exists(triedAt) OR triedAt <= :before)',
      ExpressionAttributeValues: { ':sending': 'SENDING', ':now': now(), ':before': now() - RETRY_AFTER },
    }));
  } catch (e) { if ((e as Error).name === 'ConditionalCheckFailedException') return; throw e; }
  let credited: boolean;
  try { credited = await askCredit(t.peer!, { reference: t.id, branch: t.branch, number: t.number, name: t.name, amount: t.amount, fromName: t.fromName }); } catch (e) {
    console.error('credit', (e as Error).message);
    return;
  }
  const at = nowJst(), unlisted = { Delete: { TableName: T(), Key: sendingKey(id) } }, ended = { Update: { TableName: T(), Key: key(id), ...sending, UpdateExpression: 'SET #s = :to, doneAt = :at', ExpressionAttributeValues: { ':sending': 'SENDING', ':to': credited ? 'DONE' : 'RETURNED', ':at': at } } };
  try {
    if (credited) await db.send(new TransactWriteCommand({ TransactItems: [ended, unlisted, { Delete: { TableName: T(), Key: outgoingKey(t.userId, id) } }, payeePut(t, at)] }));
    else await post([{
      id: `transfer-refund-${id}`, at, description: `振込の返却 ${t.name}`, category: '振込',
      postings: [{ account: customer(t.accountId), amount: t.amount }, { account: settlement(t.peer!), amount: -t.amount }],
    }], [ended, unlisted, outgoingPut(t, at, true)]);
  } catch (e) {
    // 同時に頼んだほうが先に終わらせたか、書き込みが重なった。まだ終わっていなければ、次の機会に頼み直す
    if (!(e instanceof StateChangedError) && !(e instanceof LedgerError && e.code === 'DUPLICATE_MISMATCH') && (e as Error).name !== 'TransactionCanceledException') throw e;
  }
}
/** その人の、結果を待っている振込を頼み直す。残高や明細を読む前に呼ぶ */
export async function settleOutgoing(userId: string): Promise<void> {
  await Promise.all((await outgoingOf(userId)).filter((o) => !o.returned).map((o) => sendOut(o.id)));
}
/** 銀行全体の、結果を待っている振込を頼み直す。1 件の失敗で、ほかを止めない */
export async function settleAll(): Promise<void> {
  const r = await db.send(new QueryCommand({ TableName: T(), KeyConditionExpression: 'pk = :p', ExpressionAttributeValues: { ':p': 'SENDING' }, Limit: 100 }));
  await Promise.all((r.Items ?? []).map((i) => sendOut(i.sk).catch((e) => console.error('retry', (e as Error).message))));
}
/** 結果を待っている振込と、最近戻った振込の事実 */
export async function transferFacts(userId: string): Promise<string[]> {
  const since = addDays(todayJst(), -NEWS_DAYS), what = (o: Outgoing) => `${o.name}（${o.bank}）への ${o.amount.toLocaleString('ja-JP')}円 の振込`;
  return (await outgoingOf(userId)).filter((o) => !o.returned || o.at.slice(0, 10) >= since)
    .map((o) => (o.returned ? `${what(o)}は、${o.bank}で入金できず、${o.at.slice(0, 10)} に普通預金へ戻った` : `${what(o)}は、残高から引いてあり、${o.bank}に届いたかを確かめている`));
}

/** お金を動かす。必ず、持ち主のパスキーの署名を challengeOf で検証した後に呼ぶ。何度呼んでも動くのは 1 回だけ */
export async function executeTransfer(t: Transfer): Promise<TransferStatus> {
  const to = t.bank === ownBank() ? await accountByNumber(t.branch, t.number) : undefined;
  if (t.bank === ownBank() && !to) { await finish(t.id, 'FAILED'); return (await getTransfer(t.id))!.status; }
  const at = nowJst();
  try {
    await post([{
      id: journalIdOf(t), at, description: `振込 ${t.name}`, category: '振込',
      postings: [
        { account: customer(t.accountId), amount: -t.amount },
        to ? { account: customer(to.accountId), amount: t.amount, description: `振込 ${t.fromName}` } : { account: t.peer ? settlement(t.peer) : 'ext:transfer', amount: t.amount },
      ],
    }], [
      { Update: {
        TableName: T(), Key: key(t.id), UpdateExpression: `SET #s = :d, sentAt = :at${t.peer ? '' : ', doneAt = :at'}`,
        ConditionExpression: '#s = :p AND expiresAt > :n AND nonce = :nonce AND amount = :amt AND #num = :num',
        ExpressionAttributeNames: { '#s': 'status', '#num': 'number' },
        ExpressionAttributeValues: { ':d': t.peer ? 'SENDING' : 'DONE', ':at': at, ':p': 'PENDING', ':n': now(), ':nonce': t.nonce, ':amt': t.amount, ':num': t.number },
      } },
      latestCheck(t.userId, t.id),
      ...(t.peer ? [outgoingPut(t, at), { Put: { TableName: T(), Item: { ...sendingKey(t.id), userId: t.userId } } }] : [payeePut(t, at)]),
    ]);
    // 残高はもう減っている。ここでの失敗は、振込の失敗とは伝えず、次の機会に頼み直す
    if (t.peer) await sendOut(t.id).catch((e) => console.error('send', e));
  } catch (e) {
    // 残高不足なら終わりにする。ほかは、同時の承認か取り消しが先に済んだとき。どちらも、残った状態を返す
    if (e instanceof LedgerError && e.code === 'INSUFFICIENT_FUNDS') await finish(t.id, 'FAILED');
    else if (!(e instanceof StateChangedError) && !(e instanceof LedgerError && e.code === 'DUPLICATE_MISMATCH')) throw e;
  }
  return (await getTransfer(t.id))!.status;
}
