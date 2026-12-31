/**
 * AI 用カードでの支払いと返金。
 * 本人が決めた範囲の中で、1 つの店、1 つの金額、1 回だけに使えるカード番号を出す。Claude がお店に渡し、お店が決済会社を通して請求してくる。
 * 判定は 2 回行う。番号を出すときと、請求が来て承認するとき。承認では、カードの残りから額を押さえるだけで、お金は動かない。
 * お金が動くのは、お店が発送して確定を頼んできたとき。確定の前に取り消されるか、期限が過ぎれば、押さえた額を戻す。
 * カードで決めた額を超える支払いは、番号を出す前に、1 件ごとに本人の承認を求める。承認の記録は、請求が来たときにもう一度確かめ、同時に使用済みにする
 */
import { createHash, randomInt } from 'node:crypto';
import { GetCommand, PutCommand, QueryCommand, TransactWriteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { LedgerError, MERCHANTS, customer, judge, nowJst, todayJst, type Journal, type Line, type Merchant } from '@gekko/core';
import { CARD_NUMBER, REFERENCE, type Answer } from '../../../network/src/papers.ts';
import { StateChangedError, linesOf, post, type TransactItems } from './bank.ts';
import { brand, pointsFor } from './brand.ts';
import { CardError, cardForShop, cardKey, hash, openCardsOf, pause, pocketOf, readCard, remainingOf, signedPart, type Card, type Hold, type Signed } from './cards.ts';
import { db, env, now } from './db.ts';
import { latestCheck, latestOf, latestPut, pendingStatus, type ApprovalStatus } from './latest.ts';
import { verifyRequest } from './merchants.ts';

/** カード番号を使える時間。承認が要る支払いでは、承認してから番号を受け取れる時間も同じ */
export const NUMBER_TTL = 10 * 60;
/** 承認してから、お店が確定できる時間。過ぎたら、押さえた額を戻す */
export const HOLD_DAYS = 7;
const HOLD_TTL = HOLD_DAYS * 86400;
const T = () => env('BANK_TABLE');
const idOf = (cardNumber: string) => createHash('sha256').update(cardNumber).digest('hex');
const numberKey = (id: string) => ({ pk: `PAY#${id}`, sk: 'META' });
export const chargeKey = (shop: string, orderId: string) => ({ pk: `CHARGE#${shop}#${orderId}`, sk: 'META' });
export const readCharge = (shop: string, orderId: string) => read<Charge>(chargeKey(shop, orderId));
/** 押さえている支払いの一覧。期限の順に並び、過ぎたものを探すために使う */
const heldKey = (c: Charge) => ({ pk: 'HELD', sk: `${c.until}#${c.shop}#${c.orderId}` });
const checkKey = (id: string) => ({ pk: `CHECK#${id}`, sk: 'META' });
const refundKey = (shop: string, refundId: string) => ({ pk: `REFUND#${shop}#${refundId}`, sk: 'META' });
const pointsKey = (userId: string) => ({ pk: `USER#${userId}`, sk: 'POINTS' });

/** 出した番号の記録。番号そのものは残さず、ハッシュを鍵にする */
interface Issued { userId: string; cardId: string; shop: string; amount: number; status: 'ISSUED' | 'USED' | 'VOID'; expiresAt: number;
  /** 使った注文。支払いの承認と同時に付く */
  orderId?: string;
  /** 本人の承認が要る支払いで、その承認の手続き */
  approvalId?: string }
export interface Charge { userId: string; cardId: string; shop: string; orderId: string; amount: number; refunded: number; at: string;
  /** 取引番号。番号を付け始める前の引き落としにはない */
  number?: string;
  /** HELD は、額を押さえているもの。DONE は引き落としたもの、RELEASED は取り消したもの。2 段階に分ける前の引き落としにはなく、DONE と同じに扱う */
  status?: 'HELD' | 'DONE' | 'RELEASED';
  /** 確定できる期限 */
  until?: number; doneAt?: string;
  /** 引き落としたときに付くポイント */
  points?: number;
  approvalId?: string }

/** 1 件の支払いの承認の手続き。APPROVED は、本人が承認し、まだ支払いに使っていないもの。USED は、お店の請求を承認したときに付く */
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

/** 画面に出す、番号か承認の手続きの今の状態。APPROVED は、本人の承認が済み、支払いを待っているもの。USED は、その承認を支払いに使ったもの */
export interface PaymentState {
  id: string; userId: string; shop: string; amount: number; card: string; remaining: number;
  result: 'ISSUED' | 'HELD' | 'PAID' | 'RELEASED' | 'VOID' | 'NEEDS_APPROVAL' | 'APPROVED' | 'USED' | Exclude<ApprovalStatus, 'PENDING' | 'DONE'>;
  at?: string; number?: string; orderId?: string; points?: number;
}
export async function paymentState(id: string): Promise<PaymentState | undefined> {
  const got = await getCheck(id), x = got?.check ?? await read<Issued>(numberKey(id));
  if (!x) return undefined;
  const card = (await readCard(x.cardId))!;
  const base = { id, userId: x.userId, shop: MERCHANTS.find((m) => m.id === x.shop)!.name, amount: x.amount, card: card.name!, remaining: await remainingOf(card) };
  if (got) {
    const { check, status } = got;
    return { ...base, result: check.status === 'USED' ? 'USED' : status === 'PENDING' ? 'NEEDS_APPROVAL' : status === 'DONE' ? (check.useBy! > now() ? 'APPROVED' : 'EXPIRED') : status, at: check.status === 'USED' ? check.doneAt : undefined };
  }
  const n = x as Issued, c = n.status === 'USED' ? await readCharge(n.shop, n.orderId!) : undefined;
  return { ...base, result: c ? (c.status === 'HELD' || c.status === 'RELEASED' ? c.status : 'PAID') : n.status === 'VOID' ? 'VOID' : n.expiresAt > now() ? 'ISSUED' : 'EXPIRED', at: c?.at, number: c?.number, orderId: c?.orderId, points: (brand().points && c?.status !== 'HELD' && c?.status !== 'RELEASED' && c?.points) || undefined };
}
export const pointsOf = async (userId: string) => (!brand().points ? 0 : (await read<{ points: number }>(pointsKey(userId)))?.points ?? 0);
const addPoints = (userId: string, n: number) => (n ? [{ Update: { TableName: T(), Key: pointsKey(userId), UpdateExpression: 'ADD points :n', ExpressionAttributeValues: { ':n': n } } }] : []);

const NO: Answer = { approved: false }, YES: Answer = { approved: true };
const paid = (c: Charge): Answer => ({ approved: true, number: c.number });

/** 承認か引き落としが、今も効いているもの。取り消したものと、返金したものは除く */
const alive = (c: Charge) => !c.refunded && c.status !== 'RELEASED';
const cancelled = (e: unknown) => (e as Error).name === 'TransactionCanceledException';
const codesOf = (e: unknown): (string | undefined)[] => ((e as any).CancellationReasons ?? []).map((r: { Code?: string }) => r.Code);

/**
 * 請求の承認。カード番号が、店と金額に一致し、条件の中のときだけ、カードの残りから額を押さえる。お金はまだ動かない。
 * 同じ番号と注文の 2 回目は、押さえずに「済み」と答える
 */
export async function authorize(jws: string): Promise<Answer> {
  const { merchant, claims } = await verifyRequest(jws, 'charge');
  const orderId = claims.sub, { amount, payment } = claims;
  if (!REFERENCE.test(orderId) || typeof payment !== 'string' || !CARD_NUMBER.test(payment) || !Number.isSafeInteger(amount)) return NO;
  const key = numberKey(idOf(payment));
  for (let attempt = 0; attempt < 12; attempt++) {
    const t = await read<Issued>(key);
    if (!t || t.shop !== merchant.id || t.amount !== amount) return NO;
    const settled = async (): Promise<Answer | undefined> => {
      const c = await readCharge(merchant.id, orderId);
      return c && (c.userId === t.userId && alive(c) ? paid(c) : NO);
    };
    // 承認の後で応答が切れていたときは、もう一度押さえずに「済み」と答える
    const before = await settled();
    if (before) return before;
    const { card, remaining } = await pocketOf(t.cardId);
    if (card.status !== 'ACTIVE') return NO;
    const v = judge(card, card.status, remaining, { shop: merchant.id, amount: t.amount }, todayJst());
    if (!v.ok || (v.approval && !t.approvalId)) return NO;
    const at = nowJst(), points = pointsFor(merchant.id, t.amount), until = now() + HOLD_TTL;
    const charge: Charge = { userId: t.userId, cardId: card.id, shop: merchant.id, orderId, amount: t.amount, refunded: 0, at, number: newNumber(), status: 'HELD', until, ...(points && { points }), ...(v.approval && { approvalId: t.approvalId }) };
    try {
      await db.send(new TransactWriteCommand({ TransactItems: [
        // 残りを読んだ後に、ほかの支払い、停止、解約があれば、やり直す
        holdsUpdate(card, [...(card.holds ?? []), { shop: merchant.id, orderId, amount: t.amount, at }]),
        { Update: {
          TableName: T(), Key: key, UpdateExpression: 'SET #s = :u, orderId = :o', ConditionExpression: '#s = :i AND expiresAt > :n AND amount = :amt',
          ExpressionAttributeNames: { '#s': 'status' }, ExpressionAttributeValues: { ':u': 'USED', ':i': 'ISSUED', ':n': now(), ':o': orderId, ':amt': t.amount },
        } },
        { Put: { TableName: T(), Item: { ...chargeKey(merchant.id, orderId), ...charge }, ConditionExpression: 'attribute_not_exists(pk)' } },
        { Put: { TableName: T(), Item: { ...heldKey(charge), userId: t.userId, shop: merchant.id, orderId } } },
        // 本人の承認を、額を押さえるのと同時に使用済みにする。取り消した承認や、別の支払いの承認では払えない
        ...(v.approval ? [{ Update: {
          TableName: T(), Key: checkKey(t.approvalId!), UpdateExpression: 'SET #s = :d, doneAt = :at',
          ConditionExpression: '#s = :a AND useBy > :n AND userId = :u AND cardId = :c AND shop = :shop AND amount = :amt',
          ExpressionAttributeNames: { '#s': 'status' },
          ExpressionAttributeValues: { ':d': 'USED', ':at': at, ':a': 'APPROVED', ':n': now(), ':u': t.userId, ':c': card.id, ':shop': merchant.id, ':amt': t.amount },
        } }] : []),
      ] }));
      return paid(charge);
    } catch (e) {
      if (!cancelled(e)) throw e;
      if (codesOf(e).slice(1).includes('ConditionalCheckFailed')) return (await settled()) ?? NO;
      await pause(attempt);
    }
  }
  throw new Error('取引が混み合っているため、承認できませんでした');
}

/** カードの押さえている支払いを書き換える。読んだ後に変化があれば、書かない */
const holdsUpdate = (card: Card, holds: Hold[]) => ({ Update: {
  TableName: T(), Key: cardKey(card.id), UpdateExpression: 'SET holds = :h, rev = rev + :one', ConditionExpression: 'rev = :r', ExpressionAttributeValues: { ':h': holds, ':one': 1, ':r': card.rev },
} });
/** 押さえている支払いを終わらせる書き込み。確定と取り消しのどちらか、先に来た 1 つだけが効く */
const endHold = (card: Card, c: Charge, to: 'DONE' | 'RELEASED', at: string): TransactItems => [
  holdsUpdate(card, (card.holds ?? []).filter((h) => h.shop !== c.shop || h.orderId !== c.orderId)),
  { Update: {
    TableName: T(), Key: chargeKey(c.shop, c.orderId), UpdateExpression: 'SET #s = :to, doneAt = :at', ConditionExpression: '#s = :held',
    ExpressionAttributeNames: { '#s': 'status' }, ExpressionAttributeValues: { ':to': to, ':at': at, ':held': 'HELD' },
  } },
  { Delete: { TableName: T(), Key: heldKey(c) } },
];
/** 押さえている支払いに、f を 1 回だけ行う。ほかの操作と重なったら、読み直してやり直す。終わった後の状態を返す */
async function finishHold(shop: string, orderId: string, f: (card: Card, c: Charge) => Promise<unknown>): Promise<Charge> {
  for (let attempt = 0; attempt < 12; attempt++) {
    const c = (await readCharge(shop, orderId))!;
    if (c.status !== 'HELD') return c;
    try { await f((await readCard(c.cardId))!, c); } catch (e) {
      if (!cancelled(e) && !(e instanceof StateChangedError) && !(e instanceof LedgerError && e.code === 'DUPLICATE_MISMATCH')) throw e;
      await pause(attempt);
    }
  }
  throw new Error('取引が混み合っているため、終えられませんでした');
}
/** お店が書いた確定と取り消しの相手。注文番号、取引番号、金額がすべて合うものだけ */
async function heldFor(jws: string, paper: 'capture' | 'release'): Promise<{ merchant: Merchant; c: Charge } | undefined> {
  const { merchant, claims } = await verifyRequest(jws, paper);
  const c = REFERENCE.test(claims.sub) ? await readCharge(merchant.id, claims.sub) : undefined;
  return c?.status && c.number === claims.number && c.amount === claims.amount ? { merchant, c } : undefined;
}

/** 確定。お店が発送したときに届き、押さえていた額を引き落とす。停止や解約の後でも、承認済みのものは引き落とす。2 回目は、引き落とさずに「済み」と答える */
export async function capture(jws: string): Promise<Answer> {
  const x = await heldFor(jws, 'capture');
  if (!x || (x.c.status === 'HELD' && x.c.until! <= now())) return NO;
  const { merchant } = x, at = nowJst();
  const done = await finishHold(merchant.id, x.c.orderId, (card, c) => post([{
    id: `card-pay-${merchant.id}-${c.orderId}`, at, description: merchant.name, category: merchant.category,
    postings: [{ account: customer(card.pocketId), amount: -c.amount }, { account: `ext:merchant-${merchant.id}`, amount: c.amount }],
  }], [...endHold(card, c, 'DONE', at), ...addPoints(c.userId, c.points ?? 0)]));
  return done.status === 'DONE' ? paid(done) : NO;
}

/** 押さえた額を、カードの残りに戻す。解約した後なら、普通預金に戻す */
const letGo = (shop: string, orderId: string) => finishHold(shop, orderId, (card, c) => {
  const at = nowJst(), together = endHold(card, c, 'RELEASED', at);
  if (card.status !== 'CLOSED') return db.send(new TransactWriteCommand({ TransactItems: together }));
  return post([{
    id: `card-release-${shop}-${orderId}`, at, description: 'AI 用カードから戻し', category: '振替',
    postings: [{ account: customer(card.pocketId), amount: -c.amount, description: '取り消された支払いを普通預金へ' }, { account: customer(card.accountId), amount: c.amount }],
  }], together);
});
/** 承認の取り消し。発送の前に、お店が注文を取り消したときに届く。引き落とした後は、返金で戻す */
export async function release(jws: string): Promise<Answer> {
  const x = await heldFor(jws, 'release');
  return x && (await letGo(x.merchant.id, x.c.orderId)).status === 'RELEASED' ? YES : NO;
}
/** 期限までに確定されなかった支払いを取り消す。1 件の失敗で、ほかを止めない */
export async function expireHolds(): Promise<void> {
  const r = await db.send(new QueryCommand({ TableName: T(), KeyConditionExpression: 'pk = :p AND sk < :n', ExpressionAttributeValues: { ':p': 'HELD', ':n': String(now()) }, Limit: 100 }));
  await Promise.all((r.Items ?? []).map((i) => letGo(i.shop, i.orderId).catch((e) => console.error('expire', (e as Error).message))));
}

/** お店が、結果の分からなくなった請求をやめるとき。まだ使われていない番号を無効にする。すでに承認していれば approved で答え、お店は注文を受け付ける */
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
    return c && c.userId === t.userId && alive(c) ? paid(c) : NO;
  }
}

/** 返金。注文番号と取引番号の両方が、記録と一致するときだけ受け付ける。払った額までを、カードに戻す。解約後なら普通預金に戻す。同じ返金は 1 回だけ */
export async function refund(jws: string): Promise<Answer> {
  const { merchant, claims } = await verifyRequest(jws, 'refund');
  const orderId = claims.sub, amount = claims.amount as number, refundId = claims.refundId as string;
  if (!REFERENCE.test(orderId) || typeof refundId !== 'string' || !REFERENCE.test(refundId) || !Number.isSafeInteger(amount) || amount < 1) return NO;
  for (let attempt = 0; attempt < 8; attempt++) {
    const c = await read<Charge>(chargeKey(merchant.id, orderId));
    if (!c || c.number !== claims.number || c.status === 'HELD' || c.status === 'RELEASED') return NO;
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

/** カードの利用。held は、承認したが、まだ引き落としていないもの */
export interface Use { at: string; description: string; category: string; amount: number; held: boolean; orderId?: string }
/** カードの、押さえている支払い */
const holdsOf = (card: Card) => (card.holds ?? []).map((h): Use => { const m = MERCHANTS.find((x) => x.id === h.shop)!; return { at: h.at, description: m.name, category: m.category, amount: -h.amount, held: true, orderId: h.orderId }; });
const newest = (x: { at: string }, y: { at: string }) => (x.at < y.at ? 1 : x.at > y.at ? -1 : 0);
/** カードの最近の利用。新しい順。発行と解約のときの取り分けは除く */
export async function usesOf(card: Card, max = 3): Promise<Use[]> {
  const lines = (await linesOf(card.pocketId, '2000-01-01', '2999-12-31', max + 2)).filter((l) => l.category !== '振替');
  return [...holdsOf(card), ...lines.map(({ at, description, category, amount }): Use => ({ at, description, category, amount, held: false }))].sort(newest).slice(0, max);
}
/** 未確定の支払いが、どういう状態か */
export const HELD_TEXT = '承認済みで、カードの残りからは引いてあるが、お店の発送を待っているので、まだ引き落としていない';
/** その人の、押さえている支払い。新しい順 */
export const heldOf = async (userId: string): Promise<Use[]> => (await openCardsOf(userId)).flatMap(holdsOf).sort(newest);
