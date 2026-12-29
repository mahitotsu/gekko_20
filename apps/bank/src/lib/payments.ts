/**
 * AI 用カードでの支払いと返金。
 * Claude から受け取るのは注文 ID だけ。金額と店は、お店の署名が付いた注文を銀行が直接読む。
 * 判定は 2 回行う。注文を読んだときと、お店が請求してきて引き落とすとき。お金が動くのは後のほうだけ。
 * カードで決めた額を超える支払いは、1 件ごとに本人の承認を求める。承認の記録は、引き落とすときにもう一度確かめ、同時に使用済みにする
 */
import { createHash, randomBytes, randomInt } from 'node:crypto';
import { GetCommand, PutCommand, TransactWriteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { LedgerError, customer, judge, nowJst, todayJst, type Journal, type Line } from '@gekko/core';
import { StateChangedError, linesOf, post, type TransactItems } from './bank.ts';
import { CardError, cardForShop, cardKey, hash, openCardsOf, readCard, remainingOf, signedPart, type Card, type Signed } from './cards.ts';
import { db, env, now } from './db.ts';
import { latestCheck, latestOf, latestPut, pendingStatus, type ApprovalStatus } from './latest.ts';
import { ORDER_ID, merchantUrl, verifyMerchant, type Merchant } from './merchants.ts';

/** 支払いトークンを使える時間 */
const TOKEN_TTL = 120;
const T = () => env('BANK_TABLE');
const tokenKey = (token: string) => ({ pk: `PAY#${createHash('sha256').update(token).digest('hex')}`, sk: 'META' });
export const chargeKey = (shop: string, orderId: string) => ({ pk: `CHARGE#${shop}#${orderId}`, sk: 'META' });
export const readCharge = (shop: string, orderId: string) => read<Charge>(chargeKey(shop, orderId));
const checkKey = (id: string) => ({ pk: `CHECK#${id}`, sk: 'META' });
const refundKey = (shop: string, refundId: string) => ({ pk: `REFUND#${shop}#${refundId}`, sk: 'META' });

interface Token { userId: string; cardId: string; shop: string; orderId: string; amount: number; status: 'ISSUED' | 'USED' | 'REVOKED'; expiresAt: number;
  /** 本人の承認が要る支払いで、その承認の手続き */
  approvalId?: string }
export interface Charge { userId: string; cardId: string; shop: string; orderId: string; amount: number; refunded: number; at: string;
  /** 取引番号。番号を付け始める前の引き落としにはない */
  number?: string;
  approvalId?: string }

/** 1 件の支払いの承認の手続き。APPROVED は、本人が承認し、まだ引き落としていないもの。DONE は、引き落としと同時に付く */
export interface PayCheck extends Signed {
  cardId: string; cardName: string; shop: string; shopName: string; orderId: string; amount: number;
  status: 'PENDING' | 'APPROVED' | 'DONE' | 'CANCELLED' | 'FAILED'; doneAt?: string;
  /** 引き落としは済んだが、お店が受け取ったかを確かめられなかった */
  unconfirmed?: boolean;
}

/** 取引番号。お店と銀行の記録を突き合わせるときに使う。読み間違えやすい文字（0 と O、1 と I と L）は使わない */
const newNumber = () => Array.from({ length: 12 }, () => '23456789ABCDEFGHJKMNPQRSTUVWXYZ'[randomInt(31)]).join('').replace(/(.{4})(?=.)/g, '$1-');

async function read<X>(Key: Record<string, string>): Promise<X | undefined> {
  return (await db.send(new GetCommand({ TableName: T(), Key, ConsistentRead: true }))).Item as X | undefined;
}

interface Base { orderId: string; shop: string; amount: number; /** 使ったカードの呼び名 */ card?: string; /** 使ったカード。画面と Claude には渡さない */ cardId?: string }
export type PayResult = Base & (
  | { result: 'PAID'; number?: string; at: string; remaining: number; already: boolean }
  /** 引き落としは済んだが、お店が受け取ったかを確かめられない。もう一度呼べば、2 重に払わずに続きから終わる */
  | { result: 'UNCONFIRMED'; number?: string; at: string; remaining: number }
  /** 範囲の中だが、本人の承認を待っている。お金は動いていない */
  | { result: 'NEEDS_APPROVAL'; approvalId: string; approveOver: number; remaining: number }
  /** retry は、範囲の中なのに途中で切れたもの */
  | { result: 'DECLINED'; remaining?: number; reason: string; retry?: boolean });

const PAID_BY_OTHER = 'この注文は、すでに支払われています。';
const RETURNED = 'この注文は、すでに返品されています。';
const NO_CARD = '使える AI 用カードがありません。', NO_SHOP_CARD = 'このお店を使える AI 用カードがありません。';
const NOT_PAYABLE = 'この注文は、お店で支払いを受け付けられない状態です。注文を作り直してください。';

interface Order { shop: Merchant; orderId: string; amount: number; status: string }
async function fetchOrder(orderId: string): Promise<Order> {
  if (!ORDER_ID.test(orderId)) throw new CardError('注文 ID の形が正しくありません。お店が返した注文 ID を、そのまま指定してください。');
  const lost = () => new CardError('お店に注文を確かめられませんでした。お金は動いていません。少し待って、もう一度お試しください。');
  const res = await fetch(merchantUrl(`/orders/${orderId}`), { redirect: 'error', signal: AbortSignal.timeout(6000) }).catch((e) => { console.error('order', e); throw lost(); });
  if (res.status === 404) throw new CardError('その注文は、お店にありません。注文 ID を確かめてください。');
  try {
    if (!res.ok) throw new Error(`status ${res.status}`);
    const { merchant, claims } = await verifyMerchant(((await res.json()) as { order: string }).order, 'order');
    if (claims.sub !== orderId || !Number.isSafeInteger(claims.amount)) throw new Error('注文の中身が正しくありません');
    return { shop: merchant, orderId, amount: claims.amount as number, status: String(claims.status) };
  } catch (e) { console.error('order', e); throw lost(); }
}

/** 支払いの承認を用意する。同じ注文の承認待ちがあれば、作り直さずに使う */
async function checkFor(userId: string, card: Card & { name: string }, o: Order): Promise<PayCheck> {
  const l = await latestOf(userId), old = l?.kind === 'payment' ? await readCheck(l.id) : undefined;
  if (old && (old.status === 'PENDING' || old.status === 'APPROVED') && old.expiresAt > now() && old.cardId === card.id && old.shop === o.shop.id && old.orderId === o.orderId && old.amount === o.amount) return old;
  const x: PayCheck = { ...signedPart(), userId, cardId: card.id, cardName: card.name, shop: o.shop.id, shopName: o.shop.name, orderId: o.orderId, amount: o.amount, status: 'PENDING' };
  await db.send(new TransactWriteCommand({ TransactItems: [
    { Put: { TableName: T(), Item: { ...checkKey(x.id), ...x }, ConditionExpression: 'attribute_not_exists(pk)' } },
    latestPut(userId, 'payment', x.id),
  ] }));
  return x;
}
const readCheck = (id: string) => read<PayCheck>(checkKey(id));
/** 承認の手続きと、今の状態。承認の後で切れて、まだ引き落としていないものは、期限までは承認待ちと同じに扱う */
export async function getCheck(id: string): Promise<{ check: PayCheck; status: ApprovalStatus } | undefined> {
  const check = await readCheck(id);
  return check && { check, status: check.status === 'PENDING' || check.status === 'APPROVED' ? await pendingStatus(check) : check.status };
}
/** 署名の対象。カード、店、注文、金額に結び付ける */
export const checkChallenge = (x: PayCheck) => hash(x.id, x.userId, 'card-payment', x.cardId, x.shop, x.orderId, x.amount, x.expiresAt, x.nonce);

/** 状態を変える。引き落としが済んでいれば、変えない */
async function endCheck(id: string, status: 'CANCELLED' | 'FAILED'): Promise<void> {
  try {
    await db.send(new UpdateCommand({
      TableName: T(), Key: checkKey(id), UpdateExpression: 'SET #s = :s', ConditionExpression: '#s IN (:p, :a)',
      ExpressionAttributeNames: { '#s': 'status' }, ExpressionAttributeValues: { ':s': status, ':p': 'PENDING', ':a': 'APPROVED' },
    }));
  } catch (e) { if ((e as Error).name !== 'ConditionalCheckFailedException') throw e; }
}
export const cancelCheck = (id: string) => endCheck(id, 'CANCELLED');

/** 承認を記録し、そのまま支払いまで進める。必ず、持ち主のパスキーの署名を checkChallenge で検証した後に呼ぶ。何度呼んでも、引き落とすのは 1 回だけ */
export async function executeCheck(x: PayCheck): Promise<ApprovalStatus> {
  try {
    await db.send(new TransactWriteCommand({ TransactItems: [
      { Update: {
        TableName: T(), Key: checkKey(x.id), UpdateExpression: 'SET #s = :a',
        ConditionExpression: '#s IN (:p, :a) AND expiresAt > :n AND nonce = :nonce AND cardId = :c AND shop = :shop AND orderId = :o AND amount = :amt',
        ExpressionAttributeNames: { '#s': 'status' },
        ExpressionAttributeValues: { ':a': 'APPROVED', ':p': 'PENDING', ':n': now(), ':nonce': x.nonce, ':c': x.cardId, ':shop': x.shop, ':o': x.orderId, ':amt': x.amount },
      } },
      latestCheck(x.userId, x.id),
    ] }));
  } catch (e) {
    if ((e as Error).name !== 'TransactionCanceledException') throw e;
    return (await getCheck(x.id))!.status;
  }
  try { await payOrder(x.userId, x.orderId, x.id); } catch (e) {
    // お店に注文を確かめられなかった。承認は期限まで残るので、もう一度進められる
    if (!(e instanceof CardError)) throw e;
  }
  return (await getCheck(x.id))!.status;
}

/** 注文を払う。何度呼んでも、同じ注文から引き落とすのは 1 回だけ。approvalId は、本人が承認した直後に、その手続きを渡す */
export async function payOrder(userId: string, orderId: string, approvalId?: string): Promise<PayResult> {
  const o = await fetchOrder(orderId);
  const base: Base = { orderId, shop: o.shop.name, amount: o.amount };
  const no = (reason: string, remaining?: number): PayResult => ({ result: 'DECLINED', ...base, remaining, reason });
  /** 承認した内容では、もう払えない */
  const fail = async (r: PayResult) => { if (approvalId) await endCheck(approvalId, 'FAILED'); return r; };
  const charge = await read<Charge>(chargeKey(o.shop.id, orderId));
  if (charge && charge.userId !== userId) return fail(no(PAID_BY_OTHER));
  if (charge?.refunded) return fail(no(RETURNED));

  let cardId = base.cardId = charge?.cardId;
  if (charge) {
    const card = (await readCard(charge.cardId))!;
    base.card = card.name;
    if (o.status === 'PAID') return { result: 'PAID', ...base, number: charge.number, at: charge.at, remaining: await remainingOf(card), already: true };
  } else {
    // どのカードで払うかは、注文の店だけで決まる
    const card = await cardForShop(userId, o.shop.id);
    if (!card) return fail(no((await openCardsOf(userId)).length ? NO_SHOP_CARD : NO_CARD));
    base.card = card.name; base.cardId = card.id;
    const remaining = await remainingOf(card);
    const v = judge(card, card.status, remaining, { shop: o.shop.id, amount: o.amount }, todayJst());
    if (!v.ok) return fail(no(v.reason, remaining));
    if (o.status !== 'UNPAID') return fail(no(NOT_PAYABLE, remaining));
    if (v.approval) {
      const x = approvalId ? await readCheck(approvalId) : await checkFor(userId, card, o);
      if (x?.status === 'PENDING') return { result: 'NEEDS_APPROVAL', ...base, approvalId: x.id, approveOver: card.approveOver!, remaining };
      if (x?.status !== 'APPROVED' || x.cardId !== card.id || x.amount !== o.amount) return fail(no('承認した内容と、カードか注文が変わりました。もう一度支払いを依頼してください。', remaining));
      approvalId = x.id;
    } else approvalId = undefined;
    cardId = card.id;
  }

  const token = randomBytes(32).toString('base64url');
  const t: Token = { userId, cardId: cardId!, shop: o.shop.id, orderId, amount: o.amount, status: 'ISSUED', expiresAt: now() + TOKEN_TTL, ...(approvalId && { approvalId }) };
  await db.send(new PutCommand({ TableName: T(), Item: { ...tokenKey(token), ...t, ttl: now() + 86400 } }));
  let accepted = false;
  try {
    const res = await fetch(merchantUrl(`/orders/${orderId}/pay`), {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ payment: token }), redirect: 'error', signal: AbortSignal.timeout(9000),
    });
    accepted = res.ok && ((await res.json()) as { status?: string }).status === 'PAID';
  } catch (e) { console.error('pay', e); }
  // 結果はお店の返事ではなく、自分の記録で決める。払われていなければ、後から使われないように番号を無効にする
  await revoke(token);
  const card = (await readCard(cardId!))!;
  const [done, remaining] = await Promise.all([read<Charge>(chargeKey(o.shop.id, orderId)), remainingOf(card)]);
  if (done && done.userId === userId) {
    const by = approvalId ?? done.approvalId;
    if (by) await db.send(new UpdateCommand({ TableName: T(), Key: checkKey(by), UpdateExpression: 'SET unconfirmed = :u', ExpressionAttributeValues: { ':u': !accepted } }));
    return { result: accepted ? 'PAID' : 'UNCONFIRMED', ...base, number: done.number, at: done.at, remaining, already: !!charge };
  }
  const v = judge(card, card.status === 'ACTIVE' || card.status === 'STOPPED' ? card.status : 'CLOSED', remaining, { shop: o.shop.id, amount: o.amount }, todayJst());
  if (!v.ok) return fail(no(v.reason, remaining));
  return { ...no('お店とのやり取りが途中で止まりました。もう一度お試しください。', remaining), retry: true } as PayResult;
}

/** 承認の画面に出す、今の支払いの状態。お店には問い合わせない */
export async function checkResult(id: string): Promise<{ check: PayCheck; status: ApprovalStatus; charge?: { at: string; number?: string }; remaining: number } | undefined> {
  const r = await getCheck(id);
  if (!r) return undefined;
  const [charge, remaining] = await Promise.all([r.status === 'DONE' ? read<Charge>(chargeKey(r.check.shop, r.check.orderId)) : undefined, remainingOf((await readCard(r.check.cardId))!)]);
  return { ...r, charge, remaining };
}
async function revoke(token: string): Promise<void> {
  try {
    await db.send(new UpdateCommand({
      TableName: T(), Key: tokenKey(token), UpdateExpression: 'SET #s = :r', ConditionExpression: '#s = :i',
      ExpressionAttributeNames: { '#s': 'status' }, ExpressionAttributeValues: { ':r': 'REVOKED', ':i': 'ISSUED' },
    }));
  } catch (e) { if ((e as Error).name !== 'ConditionalCheckFailedException') throw e; }
}

/** お店への返事。断る理由は、お店には渡さない。残りや上限を推測されないため */
export interface Answer { approved: boolean; number?: string }
const NO: Answer = { approved: false }, YES: Answer = { approved: true };
const paid = (c: Charge): Answer => ({ approved: true, number: c.number });

/** お店からの請求。署名を確かめ、支払いトークンと注文が一致し、条件の中のときだけ引き落とす */
export async function authorize(jws: string): Promise<Answer> {
  const { merchant, claims } = await verifyMerchant(jws, 'charge');
  const orderId = claims.sub!, { amount, payment } = claims;
  if (!ORDER_ID.test(orderId) || typeof payment !== 'string' || !Number.isSafeInteger(amount)) return NO;
  const t = await read<Token>(tokenKey(payment));
  if (!t || t.shop !== merchant.id || t.orderId !== orderId || t.amount !== amount) return NO;
  const settled = async (): Promise<Answer | undefined> => {
    const c = await read<Charge>(chargeKey(merchant.id, orderId));
    return c && (c.userId === t.userId && !c.refunded ? paid(c) : NO);
  };
  // 引き落としの後で応答が切れていたときは、払わずに「済み」と答える
  const before = await settled();
  if (before) return before;
  const card = await readCard(t.cardId);
  if (card?.status !== 'ACTIVE') return NO;
  const v = judge(card, card.status, await remainingOf(card), { shop: merchant.id, amount: t.amount }, todayJst());
  if (!v.ok || (v.approval && !t.approvalId)) return NO;
  const at = nowJst();
  const charge: Charge = { userId: t.userId, cardId: card.id, shop: merchant.id, orderId, amount: t.amount, refunded: 0, at, number: newNumber(), ...(v.approval && { approvalId: t.approvalId }) };
  try {
    await post([{
      id: `card-pay-${merchant.id}-${orderId}`, at, description: merchant.name, category: merchant.category,
      postings: [{ account: customer(card.pocketId), amount: -t.amount }, { account: `ext:merchant-${merchant.id}`, amount: t.amount }],
    }], [
      { Update: {
        TableName: T(), Key: tokenKey(payment), UpdateExpression: 'SET #s = :u', ConditionExpression: '#s = :i AND expiresAt > :n AND orderId = :o AND amount = :amt',
        ExpressionAttributeNames: { '#s': 'status' }, ExpressionAttributeValues: { ':u': 'USED', ':i': 'ISSUED', ':n': now(), ':o': orderId, ':amt': t.amount },
      } },
      { Update: {
        TableName: T(), Key: cardKey(card.id), UpdateExpression: 'SET rev = rev + :one', ConditionExpression: '#s = :a AND lastDay >= :today AND perPayment >= :amt AND contains(shops, :shop)',
        ExpressionAttributeNames: { '#s': 'status' }, ExpressionAttributeValues: { ':one': 1, ':a': 'ACTIVE', ':today': at.slice(0, 10), ':amt': t.amount, ':shop': merchant.id },
      } },
      { Put: { TableName: T(), Item: { ...chargeKey(merchant.id, orderId), ...charge }, ConditionExpression: 'attribute_not_exists(pk)' } },
      // 本人の承認を、引き落としと同時に使用済みにする。取り消した承認や、別の支払いの承認では払えない
      ...(v.approval ? [{ Update: {
        TableName: T(), Key: checkKey(t.approvalId!), UpdateExpression: 'SET #s = :d, doneAt = :at',
        ConditionExpression: '#s = :a AND expiresAt > :n AND userId = :u AND cardId = :c AND shop = :shop AND orderId = :o AND amount = :amt',
        ExpressionAttributeNames: { '#s': 'status' },
        ExpressionAttributeValues: { ':d': 'DONE', ':at': at, ':a': 'APPROVED', ':n': now(), ':u': t.userId, ':c': card.id, ':shop': merchant.id, ':o': orderId, ':amt': t.amount },
      } }] : []),
    ]);
    return paid(charge);
  } catch (e) {
    if (e instanceof StateChangedError || e instanceof LedgerError) return (await settled()) ?? NO;
    throw e;
  }
}

/** お店からの返金。注文番号と取引番号の両方が、記録と一致するときだけ受け付ける。払った額までを、カードに戻す。解約後なら普通預金に戻す。同じ返金は 1 回だけ */
export async function refund(jws: string): Promise<Answer> {
  const { merchant, claims } = await verifyMerchant(jws, 'refund');
  const orderId = claims.sub!, amount = claims.amount as number, refundId = claims.refundId as string;
  if (!ORDER_ID.test(orderId) || typeof refundId !== 'string' || !ORDER_ID.test(refundId) || !Number.isSafeInteger(amount) || amount < 1) return NO;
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
    const state = { ExpressionAttributeNames: { '#s': 'status' } };
    const together: TransactItems = [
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
