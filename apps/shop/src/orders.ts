/** 注文。ログインはなく、推測できない注文 ID を知っている人だけが扱える。金額はお店が商品の一覧から計算する */
import { randomBytes } from 'node:crypto';
import { GetCommand, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { db, env, now } from '../../bank/src/lib/db.ts';
import { PRODUCTS } from './catalog.ts';
import { CARD_NUMBER, issuerOf, send, type Answer, type Paper } from '../../network/src/papers.ts';
import { sign } from './keys.ts';

const T = () => env('SHOP_TABLE');
const key = (id: string) => ({ pk: `ORDER#${id}`, sk: 'META' });
/** 注文してから支払えるまでの時間 */
const PAY_WITHIN = 30 * 60;
/** カード番号で払う前の流れでは、番号を残していない。払えたカードの発行元は 1 つだけだったので、その先頭 6 桁と見なす */
const FIRST_ISSUER = '990001';
export const MAX_QUANTITY = 10;

export interface Order {
  id: string; shop: string; items: { productId: string; name: string; price: number; quantity: number }[]; amount: number;
  status: 'UNPAID' | 'PAID' | 'REFUNDED'; createdAt: number; payBy: number;
  /** 銀行の取引番号。支払い済みになったときに記録する */
  number?: string;
  /** 払ったカード番号の先頭 6 桁。返金のときに、決済会社が銀行を見分けるために残す */
  issuer?: string;
  /** 請求したが、結果がまだ分からないカード番号。結果が分かったら消す */
  asking?: string;
}
export class ShopError extends Error { constructor(message: string) { super(message); this.name = 'ShopError'; } }

export async function createOrder(items: { productId: string; quantity: number }[]): Promise<Order> {
  if (!items.length) throw new ShopError('商品を 1 つ以上指定してください。');
  if (new Set(items.map((i) => i.productId)).size !== items.length) throw new ShopError('同じ商品は、1 行にまとめて個数で指定してください。');
  const rows = items.map(({ productId, quantity }) => {
    const p = PRODUCTS.find((x) => x.id === productId);
    if (!p) throw new ShopError(`商品 ${productId} はありません。search_products で調べ直してください。`);
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_QUANTITY) throw new ShopError(`個数は、1 から ${MAX_QUANTITY} までです。`);
    return { productId, name: p.name, price: p.price, quantity, shop: p.shop };
  });
  const shop = rows[0]!.shop;
  if (rows.some((r) => r.shop !== shop)) throw new ShopError('1 件の注文に入れられるのは、同じお店の商品だけです。お店ごとに注文を分けてください。');
  const order: Order = {
    id: `order-${randomBytes(18).toString('base64url')}`, shop, items: rows.map(({ shop: _, ...r }) => r),
    amount: rows.reduce((s, r) => s + r.price * r.quantity, 0), status: 'UNPAID', createdAt: now(), payBy: now() + PAY_WITHIN,
  };
  await db.send(new PutCommand({ TableName: T(), Item: { ...key(order.id), ...order, ttl: now() + 90 * 86400 }, ConditionExpression: 'attribute_not_exists(pk)' }));
  return order;
}
export async function getOrder(id: string): Promise<Order | undefined> {
  return (await db.send(new GetCommand({ TableName: T(), Key: key(id), ConsistentRead: true }))).Item as Order | undefined;
}
/** 支払いの期限が過ぎた注文は、EXPIRED として見せる */
export const statusOf = (o: Order) => (o.status === 'UNPAID' && o.payBy <= now() ? 'EXPIRED' : o.status);

const failed = (e: unknown) => (e as Error).name === 'ConditionalCheckFailedException';
/** 注文の状態を、条件に合うときだけ変える。変えたかを返す */
async function update(id: string, UpdateExpression: string, ConditionExpression: string, values: Record<string, unknown>, names: Record<string, string> = {}): Promise<boolean> {
  try {
    await db.send(new UpdateCommand({ TableName: T(), Key: key(id), UpdateExpression, ConditionExpression, ...(Object.keys(names).length && { ExpressionAttributeNames: names }), ExpressionAttributeValues: values }));
    return true;
  } catch (e) { if (failed(e)) return false; throw e; }
}
const settle = (o: Order, card: string, number?: string) => update(o.id, `SET #s = :to, issuer = :i${number ? ', #n = :n' : ''} REMOVE asking`, '#s = :from',
  { ':to': 'PAID', ':from': 'UNPAID', ':i': issuerOf(card), ...(number && { ':n': number }) }, { '#s': 'status', ...(number && { '#n': 'number' }) });
const forget = (o: Order, card: string) => update(o.id, 'REMOVE asking', 'asking = :c', { ':c': card });

/** 決済会社に頼む。返事が読めないときは例外にする */
const ask = async (o: Order, paper: Paper, claims: Record<string, unknown>): Promise<Answer> =>
  send(new URL(`/${paper}`, env('NETWORK_ORIGIN')), await sign(o.shop, paper, o.id, { amount: o.amount, ...claims }), 7000);

/** UNKNOWN は、引き落とされたかをまだ確かめられないもの。already は、前に済んでいたもの */
export interface Payment { result: 'PAID' | 'DECLINED' | 'UNKNOWN'; order: Order; already: boolean }
/**
 * カード番号で払う。結果の分からない請求が残っている間は、別の番号では請求しない。
 * 先に前の番号を取り消し、もう引き落とされていれば、それで支払い済みにする。別の銀行の番号に替えても、2 重に引き落とさないため
 */
export async function payOrder(id: string, cardNumber: string): Promise<Payment> {
  const card = cardNumber.replace(/[\s-]/g, '');
  if (!CARD_NUMBER.test(card)) throw new ShopError('カード番号は 16 桁の数字です。');
  const o = await getOrder(id);
  if (!o) throw new ShopError('その注文は見つかりません。');
  const answer = async (result: Payment['result'], already = false): Promise<Payment> => ({ result, already, order: (await getOrder(id))! });
  if (o.status === 'REFUNDED') throw new ShopError('この注文は、すでに返品されています。');
  if (o.status === 'PAID') return answer('PAID', true);
  if (o.asking && o.asking !== card) {
    try {
      const old = await ask(o, 'void', { payment: o.asking });
      if (old.approved) { await settle(o, o.asking, old.number); return answer('PAID', true); }
    } catch (e) { console.error('void', e); return answer('UNKNOWN'); }
    await forget(o, o.asking);
  }
  if (!o.asking && statusOf(o) === 'EXPIRED') throw new ShopError('支払いの期限が過ぎています。注文を作り直してください。');
  if (!await update(id, 'SET asking = :c', '#s = :u AND (attribute_not_exists(asking) OR asking = :c)', { ':c': card, ':u': 'UNPAID' }, { '#s': 'status' })) {
    return (await getOrder(id))!.status === 'PAID' ? answer('PAID', true) : answer('UNKNOWN'); // 同時に、別の番号の請求が進んでいる
  }
  let r: Answer;
  try { r = await ask(o, 'charge', { payment: card }); } catch (e) { console.error('charge', e); return answer('UNKNOWN'); }
  if (!r.approved) { await forget(o, card); return answer((await getOrder(id))!.status === 'PAID' ? 'PAID' : 'DECLINED'); }
  await settle(o, card, r.number);
  return answer('PAID');
}
/** 注文をまるごと返品する。返金の番号は注文 ID と同じにし、途中で切れてやり直しても 2 重に返さない */
export async function returnOrder(id: string): Promise<Order> {
  const o = await getOrder(id);
  if (!o) throw new ShopError('その注文は見つかりません。');
  if (o.status === 'REFUNDED') return o;
  if (o.status !== 'PAID') throw new ShopError('まだ支払われていない注文なので、返品はありません。');
  const { approved } = await ask(o, 'refund', { refundId: o.id, number: o.number, issuer: o.issuer ?? FIRST_ISSUER }).catch((e) => {
    console.error('refund', e);
    throw new ShopError('カード会社に返金を頼めませんでした。注文は支払い済みのままです。少し待って、もう一度お試しください。');
  });
  if (!approved) throw new ShopError('カード会社が返金を受け付けませんでした。注文は支払い済みのままです。');
  await update(id, 'SET #s = :to', '#s = :from', { ':to': 'REFUNDED', ':from': 'PAID' }, { '#s': 'status' });
  return { ...o, status: 'REFUNDED' };
}
