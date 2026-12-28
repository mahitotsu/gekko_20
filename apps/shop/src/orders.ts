/** 注文。ログインはなく、推測できない注文 ID を知っている人だけが扱える。金額はお店が商品の一覧から計算する */
import { randomBytes } from 'node:crypto';
import { GetCommand, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { db, env, now } from '../../bank/src/lib/db.ts';
import { PRODUCTS } from './catalog.ts';
import { sign } from './keys.ts';

const T = () => env('SHOP_TABLE');
const key = (id: string) => ({ pk: `ORDER#${id}`, sk: 'META' });
/** 注文してから支払えるまでの時間 */
const PAY_WITHIN = 30 * 60;
export const MAX_QUANTITY = 10;

export interface Order {
  id: string; shop: string; items: { productId: string; name: string; price: number; quantity: number }[]; amount: number;
  status: 'UNPAID' | 'PAID' | 'REFUNDED'; createdAt: number; payBy: number;
  /** 銀行の取引番号。支払い済みになったときに記録する */
  number?: string;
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
/** 銀行に見せる注文。金額と店は、この署名で確かめてもらう */
export const signedOrder = (o: Order) => sign(o.shop, 'order', o.id, { amount: o.amount, status: statusOf(o) });

async function move(id: string, from: Order['status'], to: Order['status'], number?: string) {
  try {
    await db.send(new UpdateCommand({
      TableName: T(), Key: key(id), UpdateExpression: number ? 'SET #s = :to, #n = :n' : 'SET #s = :to', ConditionExpression: '#s = :from',
      ExpressionAttributeNames: { '#s': 'status', ...(number && { '#n': 'number' }) }, ExpressionAttributeValues: { ':to': to, ':from': from, ...(number && { ':n': number }) },
    }));
  } catch (e) { if ((e as Error).name !== 'ConditionalCheckFailedException') throw e; }
}
/** 銀行に頼む。返事が読めないときは例外にし、注文の状態は変えない */
async function askBank(path: string, body: string): Promise<{ approved: boolean; number?: string }> {
  const res = await fetch(new URL(path, env('BANK_ORIGIN')), { method: 'POST', headers: { 'content-type': 'application/jose' }, body, redirect: 'error', signal: AbortSignal.timeout(6000) });
  if (!res.ok) throw new Error(`銀行の応答 ${res.status}`);
  const { approved, number } = (await res.json()) as { approved?: unknown; number?: unknown };
  return { approved: approved === true, number: typeof number === 'string' ? number : undefined };
}

/** 銀行から受け取った支払いトークンで請求し、認められたら支払い済みにする。期限を過ぎた注文でも、すでに引き落とされていれば銀行が認める */
export async function payOrder(o: Order, payment: string): Promise<Order['status']> {
  if (o.status !== 'UNPAID') return o.status;
  const { approved, number } = await askBank('/card/authorize', await sign(o.shop, 'charge', o.id, { amount: o.amount, payment }));
  if (!approved) return 'UNPAID';
  await move(o.id, 'UNPAID', 'PAID', number);
  return 'PAID';
}
/** 注文をまるごと返品する。返金の番号は注文 ID と同じにし、途中で切れてやり直しても 2 重に返さない */
export async function returnOrder(id: string): Promise<Order> {
  const o = await getOrder(id);
  if (!o) throw new ShopError('その注文は見つかりません。');
  if (o.status === 'REFUNDED') return o;
  if (o.status !== 'PAID') throw new ShopError('まだ支払われていない注文なので、返品はありません。');
  const { approved } = await askBank('/card/refund', await sign(o.shop, 'refund', o.id, { amount: o.amount, refundId: o.id, number: o.number })).catch((e) => {
    console.error('refund', e);
    throw new ShopError('銀行に返金を頼めませんでした。注文は支払い済みのままです。少し待って、もう一度お試しください。');
  });
  if (!approved) throw new ShopError('銀行が返金を受け付けませんでした。注文は支払い済みのままです。');
  await move(id, 'PAID', 'REFUNDED');
  return { ...o, status: 'REFUNDED' };
}
