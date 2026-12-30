/**
 * AI 用カードでの支払いと返金。
 * 本人が決めた範囲の中で、1 つの店、1 つの金額、1 回だけに使えるカード番号を出す。Claude がお店に渡し、お店が決済会社を通して請求してくる。
 * 判定は 2 回行う。番号を出すときと、請求が来て引き落とすとき。お金が動くのは後のほうだけ。
 * カードで決めた額を超える支払いは、番号を出す前に、1 件ごとに本人の承認を求める。承認の記録は、引き落とすときにもう一度確かめ、同時に使用済みにする
 */
import { createHash, randomInt } from 'node:crypto';
import { GetCommand, PutCommand, TransactWriteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { LedgerError, MERCHANTS, customer, judge, nowJst, todayJst, type Journal, type Line, type Merchant } from '@gekko/core';
import { CARD_NUMBER, REFERENCE, type Answer } from '../../../network/src/papers.ts';
import { StateChangedError, linesOf, post, type TransactItems } from './bank.ts';
import { brand, pointsFor } from './brand.ts';
import { CardError, cardForShop, cardKey, hash, openCardsOf, readCard, remainingOf, signedPart, type Card, type Signed } from './cards.ts';
import { db, env, now } from './db.ts';
import { latestCheck, latestOf, latestPut, pendingStatus, type ApprovalStatus } from './latest.ts';
import { verifyRequest } from './merchants.ts';

/** カード番号を使える時間。承認が要る支払いでは、承認してから番号を受け取れる時間も同じ */
export const NUMBER_TTL = 10 * 60;
const T = () => env('BANK_TABLE');
const idOf = (cardNumber: string) => createHash('sha256').update(cardNumber).digest('hex');
const numberKey = (id: string) => ({ pk: `PAY#${id}`, sk: 'META' });
export const chargeKey = (shop: string, orderId: string) => ({ pk: `CHARGE#${shop}#${orderId}`, sk: 'META' });
export const readCharge = (shop: string, orderId: string) => read<Charge>(chargeKey(shop, orderId));
const checkKey = (id: string) => ({ pk: `CHECK#${id}`, sk: 'META' });
const refundKey = (shop: string, refundId: string) => ({ pk: `REFUND#${shop}#${refundId}`, sk: 'META' });
const pointsKey = (userId: string) => ({ pk: `USER#${userId}`, sk: 'POINTS' });

/** 出した番号の記録。番号そのものは残さず、ハッシュを鍵にする */
interface Issued { userId: string; cardId: string; shop: string; amount: number; status: 'ISSUED' | 'USED' | 'VOID'; expiresAt: number;
  /** 使った注文。引き落としと同時に付く */
  orderId?: string;
  /** 本人の承認が要る支払いで、その承認の手続き */
  approvalId?: string }
export interface Charge { userId: string; cardId: string; shop: string; orderId: string; amount: number; refunded: number; at: string;
  /** 取引番号。番号を付け始める前の引き落としにはない */
  number?: string;
  points?: number;
  approvalId?: string }

/** 1 件の支払いの承認の手続き。APPROVED は、本人が承認し、まだ引き落としていないもの。USED は、引き落としと同時に付く */
export interface PayCheck extends Signed {
  cardId: string; cardName: string; shop: string; shopName: string; amount: number;
  status: 'PENDING' | 'APPROVED' | 'USED' | 'CANCELLED' | 'FAILED'; doneAt?: string;
  /** 承認した後、支払いに使える期限 */
  useBy?: number;
}

/** 取引番号。お店と銀行の記録を突き合わせるときに使う。読み間違えやすい文字（0 と O、1 と I と L）は使わない */
const newNumber = () => Array.from({ length: 12 }, () => '23456789ABCDEFGHJKMNPQRSTUVWXYZ'[randomInt(31)]).join('').replace(/(.{4})(?=.)/g, '$1-');
const newCardNumber = () => brand().issuer + String(randomInt(10 ** 10)).padStart(10, '0');

async function read<X>(Key: Record<string, string>): Promise<X | undefined> {
  return (await db.send(new GetCommand({ TableName: T(), Key, ConsistentRead: true }))).Item as X | undefined;
}
const conditionFailed = (e: unknown) => (e as Error).name === 'ConditionalCheckFailedException';

interface Base { shop: string; amount: number; /** 使うカードの呼び名 */ card?: string; /** 使うカード。画面と Claude には渡さない */ cardId?: string }
export type IssueResult = Base & (
  /** number は Claude がお店に渡すカード番号。id は、画面が今の状態を読むための目印 */
  | { result: 'ISSUED'; id: string; number: string; remaining: number }
  /** 範囲の中だが、本人の承認を待っている */
  | { result: 'NEEDS_APPROVAL'; id: string; approveOver: number; remaining: number }
  | { result: 'DECLINED'; remaining?: number; reason: string });

const NO_CARD = '使える AI 用カードがありません。', NO_SHOP_CARD = 'このお店を使える AI 用カードがありません。';

/** 支払いの承認を用意する。同じ店と金額の承認待ちか、承認済みでまだ使っていないものがあれば、作り直さずに使う */
async function checkFor(userId: string, card: Card & { name: string }, shop: Merchant, amount: number): Promise<PayCheck> {
  const l = await latestOf(userId), old = l?.kind === 'payment' ? await readCheck(l.id) : undefined;
  const live = old && (old.status === 'PENDING' ? old.expiresAt : old.status === 'APPROVED' ? old.useBy! : 0) > now();
  if (live && old.cardId === card.id && old.shop === shop.id && old.amount === amount) return old;
  const x: PayCheck = { ...signedPart(), userId, cardId: card.id, cardName: card.name, shop: shop.id, shopName: shop.name, amount, status: 'PENDING' };
  await db.send(new TransactWriteCommand({ TransactItems: [
    { Put: { TableName: T(), Item: { ...checkKey(x.id), ...x }, ConditionExpression: 'attribute_not_exists(pk)' } },
    latestPut(userId, 'payment', x.id),
  ] }));
  return x;
}
const readCheck = (id: string) => read<PayCheck>(checkKey(id));
/** 承認の手続きと、今の状態。ここでの DONE は、本人の承認が済んだこと。支払いが済んだかは paymentState で見る */
export async function getCheck(id: string): Promise<{ check: PayCheck; status: ApprovalStatus } | undefined> {
  const check = await readCheck(id);
  return check && { check, status: check.status === 'PENDING' ? await pendingStatus(check) : check.status === 'APPROVED' || check.status === 'USED' ? 'DONE' : check.status };
}
/** 署名の対象。カード、店、金額に結び付ける */
export const checkChallenge = (x: PayCheck) => hash(x.id, x.userId, 'card-payment', x.cardId, x.shop, x.amount, x.expiresAt, x.nonce);

/** 承認を待つ手続きだけを終わらせる */
async function endCheck(id: string, status: 'CANCELLED' | 'FAILED'): Promise<void> {
  try {
    await db.send(new UpdateCommand({
      TableName: T(), Key: checkKey(id), UpdateExpression: 'SET #s = :s', ConditionExpression: '#s = :p',
      ExpressionAttributeNames: { '#s': 'status' }, ExpressionAttributeValues: { ':s': status, ':p': 'PENDING' },
    }));
  } catch (e) { if (!conditionFailed(e)) throw e; }
}
export const cancelCheck = (id: string) => endCheck(id, 'CANCELLED');

/** 承認を記録する。お金はまだ動かない。必ず、持ち主のパスキーの署名を checkChallenge で検証した後に呼ぶ */
export async function executeCheck(x: PayCheck): Promise<ApprovalStatus> {
  const card = (await readCard(x.cardId))!;
  const v = judge(card, card.status === 'ACTIVE' || card.status === 'STOPPED' ? card.status : 'CLOSED', await remainingOf(card), x, todayJst());
  if (!v.ok) await endCheck(x.id, 'FAILED');
  else {
    try {
      await db.send(new TransactWriteCommand({ TransactItems: [
        { Update: {
          TableName: T(), Key: checkKey(x.id), UpdateExpression: 'SET #s = :a, doneAt = :at, useBy = :by',
          ConditionExpression: '#s = :p AND expiresAt > :n AND nonce = :nonce AND cardId = :c AND shop = :shop AND amount = :amt',
          ExpressionAttributeNames: { '#s': 'status' },
          ExpressionAttributeValues: { ':a': 'APPROVED', ':at': nowJst(), ':by': now() + NUMBER_TTL, ':p': 'PENDING', ':n': now(), ':nonce': x.nonce, ':c': x.cardId, ':shop': x.shop, ':amt': x.amount },
        } },
        latestCheck(x.userId, x.id),
      ] }));
    } catch (e) { if ((e as Error).name !== 'TransactionCanceledException') throw e; }
  }
  return (await getCheck(x.id))!.status;
}

/** 1 つの店と金額にだけ、1 回使えるカード番号を出す。お金はまだ動かない。どのカードを使うかは、店だけで決まる */
export async function issueNumber(userId: string, shopId: string, amount: number): Promise<IssueResult> {
  const shop = MERCHANTS.find((m) => m.id === shopId);
  if (!shop) throw new CardError('登録されていないお店です。');
  const base: Base = { shop: shop.name, amount };
  const no = (reason: string, remaining?: number): IssueResult => ({ result: 'DECLINED', ...base, remaining, reason });
  const card = await cardForShop(userId, shop.id);
  if (!card) return no((await openCardsOf(userId)).length ? NO_SHOP_CARD : NO_CARD);
  base.card = card.name; base.cardId = card.id;
  const remaining = await remainingOf(card);
  const v = judge(card, card.status, remaining, { shop: shop.id, amount }, todayJst());
  if (!v.ok) return no(v.reason, remaining);
  let approvalId: string | undefined;
  if (v.approval) {
    const x = await checkFor(userId, card, shop, amount);
    if (x.status !== 'APPROVED') return { result: 'NEEDS_APPROVAL', ...base, id: x.id, approveOver: card.approveOver!, remaining };
    approvalId = x.id;
  }
  const x: Issued = { userId, cardId: card.id, shop: shop.id, amount, status: 'ISSUED', expiresAt: now() + NUMBER_TTL, ...(approvalId && { approvalId }) };
  for (;;) {
    const number = newCardNumber(), id = idOf(number);
    try {
      await db.send(new PutCommand({ TableName: T(), Item: { ...numberKey(id), ...x, ttl: now() + 90 * 86400 }, ConditionExpression: 'attribute_not_exists(pk)' }));
      return { result: 'ISSUED', ...base, id, number, remaining };
    } catch (e) { if (!conditionFailed(e)) throw e; } // 前に出した番号と重なった
  }
}

/** 画面に出す、番号か承認の手続きの今の状態。APPROVED は、承認が済み、支払いを待っているもの */
export interface PaymentState {
  id: string; userId: string; shop: string; amount: number; card: string; remaining: number;
  result: 'ISSUED' | 'PAID' | 'VOID' | 'NEEDS_APPROVAL' | 'APPROVED' | Exclude<ApprovalStatus, 'PENDING' | 'DONE'>;
  at?: string; number?: string; orderId?: string; points?: number;
}
export async function paymentState(id: string): Promise<PaymentState | undefined> {
  const got = await getCheck(id), x = got?.check ?? await read<Issued>(numberKey(id));
  if (!x) return undefined;
  const card = (await readCard(x.cardId))!;
  const base = { id, userId: x.userId, shop: MERCHANTS.find((m) => m.id === x.shop)!.name, amount: x.amount, card: card.name!, remaining: await remainingOf(card) };
  if (got) {
    const { check, status } = got;
    return { ...base, result: check.status === 'USED' ? 'PAID' : status === 'PENDING' ? 'NEEDS_APPROVAL' : status === 'DONE' ? (check.useBy! > now() ? 'APPROVED' : 'EXPIRED') : status, at: check.status === 'USED' ? check.doneAt : undefined };
  }
  const n = x as Issued, c = n.status === 'USED' ? await readCharge(n.shop, n.orderId!) : undefined;
  return { ...base, result: c ? 'PAID' : n.status === 'VOID' ? 'VOID' : n.expiresAt > now() ? 'ISSUED' : 'EXPIRED', at: c?.at, number: c?.number, orderId: c?.orderId, points: (brand().points && c?.points) || undefined };
}
export const pointsOf = async (userId: string) => (!brand().points ? 0 : (await read<{ points: number }>(pointsKey(userId)))?.points ?? 0);
const addPoints = (userId: string, n: number) => (n ? [{ Update: { TableName: T(), Key: pointsKey(userId), UpdateExpression: 'ADD points :n', ExpressionAttributeValues: { ':n': n } } }] : []);

const NO: Answer = { approved: false }, YES: Answer = { approved: true };
const paid = (c: Charge): Answer => ({ approved: true, number: c.number });

/** 請求。カード番号が、店と金額に一致し、条件の中のときだけ引き落とす。同じ番号と注文の 2 回目は、引き落とさずに「済み」と答える */
export async function authorize(jws: string): Promise<Answer> {
  const { merchant, claims } = await verifyRequest(jws, 'charge');
  const orderId = claims.sub, { amount, payment } = claims;
  if (!REFERENCE.test(orderId) || typeof payment !== 'string' || !CARD_NUMBER.test(payment) || !Number.isSafeInteger(amount)) return NO;
  const key = numberKey(idOf(payment)), t = await read<Issued>(key);
  if (!t || t.shop !== merchant.id || t.amount !== amount) return NO;
  const settled = async (): Promise<Answer | undefined> => {
    const c = await readCharge(merchant.id, orderId);
    return c && (c.userId === t.userId && !c.refunded ? paid(c) : NO);
  };
  // 引き落としの後で応答が切れていたときは、払わずに「済み」と答える
  const before = await settled();
  if (before) return before;
  const card = await readCard(t.cardId);
  if (card?.status !== 'ACTIVE') return NO;
  const v = judge(card, card.status, await remainingOf(card), { shop: merchant.id, amount: t.amount }, todayJst());
  if (!v.ok || (v.approval && !t.approvalId)) return NO;
  const at = nowJst(), points = pointsFor(merchant.id, t.amount);
  const charge: Charge = { userId: t.userId, cardId: card.id, shop: merchant.id, orderId, amount: t.amount, refunded: 0, at, number: newNumber(), ...(points && { points }), ...(v.approval && { approvalId: t.approvalId }) };
  try {
    await post([{
      id: `card-pay-${merchant.id}-${orderId}`, at, description: merchant.name, category: merchant.category,
      postings: [{ account: customer(card.pocketId), amount: -t.amount }, { account: `ext:merchant-${merchant.id}`, amount: t.amount }],
    }], [
      { Update: {
        TableName: T(), Key: key, UpdateExpression: 'SET #s = :u, orderId = :o', ConditionExpression: '#s = :i AND expiresAt > :n AND amount = :amt',
        ExpressionAttributeNames: { '#s': 'status' }, ExpressionAttributeValues: { ':u': 'USED', ':i': 'ISSUED', ':n': now(), ':o': orderId, ':amt': t.amount },
      } },
      { Update: {
        TableName: T(), Key: cardKey(card.id), UpdateExpression: 'SET rev = rev + :one', ConditionExpression: '#s = :a AND lastDay >= :today AND perPayment >= :amt AND contains(shops, :shop)',
        ExpressionAttributeNames: { '#s': 'status' }, ExpressionAttributeValues: { ':one': 1, ':a': 'ACTIVE', ':today': at.slice(0, 10), ':amt': t.amount, ':shop': merchant.id },
      } },
      { Put: { TableName: T(), Item: { ...chargeKey(merchant.id, orderId), ...charge }, ConditionExpression: 'attribute_not_exists(pk)' } },
      ...addPoints(t.userId, points),
      // 本人の承認を、引き落としと同時に使用済みにする。取り消した承認や、別の支払いの承認では払えない
      ...(v.approval ? [{ Update: {
        TableName: T(), Key: checkKey(t.approvalId!), UpdateExpression: 'SET #s = :d, doneAt = :at',
        ConditionExpression: '#s = :a AND useBy > :n AND userId = :u AND cardId = :c AND shop = :shop AND amount = :amt',
        ExpressionAttributeNames: { '#s': 'status' },
        ExpressionAttributeValues: { ':d': 'USED', ':at': at, ':a': 'APPROVED', ':n': now(), ':u': t.userId, ':c': card.id, ':shop': merchant.id, ':amt': t.amount },
      } }] : []),
    ]);
    return paid(charge);
  } catch (e) {
    if (e instanceof StateChangedError || e instanceof LedgerError) return (await settled()) ?? NO;
    throw e;
  }
}

/** お店が、結果の分からなくなった請求をやめるとき。まだ使われていない番号を無効にする。すでに引き落としていれば approved で答え、お店は支払い済みにする */
export async function voidNumber(jws: string): Promise<Answer> {
  const { merchant, claims } = await verifyRequest(jws, 'void');
  if (typeof claims.payment !== 'string' || !CARD_NUMBER.test(claims.payment)) return NO;
  const key = numberKey(idOf(claims.payment)), t = await read<Issued>(key);
  if (!t || t.shop !== merchant.id) return NO;
  try {
    await db.send(new UpdateCommand({
      TableName: T(), Key: key, UpdateExpression: 'SET #s = :v', ConditionExpression: '#s = :i',
      ExpressionAttributeNames: { '#s': 'status' }, ExpressionAttributeValues: { ':v': 'VOID', ':i': 'ISSUED' },
    }));
    return NO;
  } catch (e) {
    if (!conditionFailed(e)) throw e;
    const c = await readCharge(merchant.id, claims.sub);
    return c && c.userId === t.userId && !c.refunded ? paid(c) : NO;
  }
}

/** 返金。注文番号と取引番号の両方が、記録と一致するときだけ受け付ける。払った額までを、カードに戻す。解約後なら普通預金に戻す。同じ返金は 1 回だけ */
export async function refund(jws: string): Promise<Answer> {
  const { merchant, claims } = await verifyRequest(jws, 'refund');
  const orderId = claims.sub, amount = claims.amount as number, refundId = claims.refundId as string;
  if (!REFERENCE.test(orderId) || typeof refundId !== 'string' || !REFERENCE.test(refundId) || !Number.isSafeInteger(amount) || amount < 1) return NO;
  for (let attempt = 0; attempt < 8; attempt++) {
    const c = await read<Charge>(chargeKey(merchant.id, orderId));
    if (!c || c.number !== claims.number) return NO;
    const prior = await read<{ orderId: string; amount: number }>(refundKey(merchant.id, refundId));
    if (prior) return prior.orderId === orderId && prior.amount === amount ? YES : NO;
    if (amount > c.amount - c.refunded) return NO;
    const card = (await readCard(c.cardId))!;
    const closed = card.status === 'CLOSED';
    const at = nowJst();
    const journal: Journal = {
      id: `card-refund-${merchant.id}-${refundId}`, at, description: `返金 ${merchant.name}`, category: merchant.category,
      postings: [{ account: customer(closed ? card.accountId : card.pocketId), amount }, { account: `ext:merchant-${merchant.id}`, amount: -amount }],
    };
    // 返した割合の分だけ、付いたポイントも取り消す
    const kept = (refunded: number) => Math.floor((c.points ?? 0) * (c.amount - refunded) / c.amount), points = kept(c.refunded + amount) - kept(c.refunded);
    const state = { ExpressionAttributeNames: { '#s': 'status' } };
    const together: TransactItems = [
      ...addPoints(c.userId, points),
      { Update: { TableName: T(), Key: chargeKey(merchant.id, orderId), UpdateExpression: 'SET refunded = :new', ConditionExpression: 'refunded = :old', ExpressionAttributeValues: { ':new': c.refunded + amount, ':old': c.refunded } } },
      { Put: { TableName: T(), Item: { ...refundKey(merchant.id, refundId), userId: c.userId, orderId, amount, at }, ConditionExpression: 'attribute_not_exists(pk)' } },
      // 解約と重なったら、戻し先を選び直す
      closed ? { ConditionCheck: { TableName: T(), Key: cardKey(card.id), ConditionExpression: '#s = :c', ...state, ExpressionAttributeValues: { ':c': 'CLOSED' } } }
        : { Update: { TableName: T(), Key: cardKey(card.id), UpdateExpression: 'SET rev = rev + :one', ConditionExpression: '#s <> :c', ...state, ExpressionAttributeValues: { ':c': 'CLOSED', ':one': 1 } } },
    ];
    try { await post([journal], together); return YES; } catch (e) {
      if (!(e instanceof StateChangedError) && !(e instanceof LedgerError && e.code === 'DUPLICATE_MISMATCH')) throw e;
    }
  }
  throw new Error('取引が混み合っているため、返金できませんでした');
}

/** カードの最近の利用。発行と解約のときの取り分けは除く */
export async function usesOf(card: Card, max = 3): Promise<Line[]> {
  const lines = await linesOf(card.pocketId, '2000-01-01', '2999-12-31', max + 2);
  return lines.filter((l) => l.category !== '振替').slice(0, max);
}
