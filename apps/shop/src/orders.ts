/** 注文。ログインはなく、推測できない注文 ID を知っている人だけが扱える。金額はお店が商品の一覧から計算する */
import { randomBytes } from 'node:crypto';
import { DeleteCommand, GetCommand, PutCommand, QueryCommand, TransactWriteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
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
/** 支払いが承認されてから、発送するまでの時間 */
const SHIP_AFTER = 2 * 60;
export const MAX_QUANTITY = 10;

export interface Order {
  id: string; shop: string; items: { productId: string; name: string; price: number; quantity: number }[]; amount: number;
  /** ACCEPTED は、支払いが承認され、発送を待つもの。SHIPPING と CANCELLING は、銀行の返事を待つ途中。PAID は、発送と引き落としが済んだもの */
  status: 'UNPAID' | 'ACCEPTED' | 'SHIPPING' | 'PAID' | 'CANCELLING' | 'CANCELLED' | 'REFUNDED'; createdAt: number; payBy: number;
  /** 支払いが承認された時刻。発送の順番を決める */
  acceptedAt?: number;
  /** 利用者ではなく、引き落とせなかったために取り消したもの */
  lapsed?: boolean;
  /** 銀行の取引番号。支払いが承認されたときに記録する */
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
/** 発送を待つ注文の一覧。承認された順に並ぶ */
const queueKey = (o: { id: string; acceptedAt?: number }) => ({ pk: 'TO_SHIP', sk: `${o.acceptedAt}#${o.id}` });
/** 支払いが承認された注文を受け付け、発送を待つ一覧に載せる */
async function accept(o: Order, card: string, number?: string): Promise<void> {
  const acceptedAt = now();
  try {
    await db.send(new TransactWriteCommand({ TransactItems: [
      { Update: {
        TableName: T(), Key: key(o.id), UpdateExpression: 'SET #s = :to, issuer = :i, #n = :n, acceptedAt = :at REMOVE asking', ConditionExpression: '#s = :from',
        ExpressionAttributeNames: { '#s': 'status', '#n': 'number' }, ExpressionAttributeValues: { ':to': 'ACCEPTED', ':from': 'UNPAID', ':i': issuerOf(card), ':n': number, ':at': acceptedAt },
      } },
      { Put: { TableName: T(), Item: { ...queueKey({ id: o.id, acceptedAt }), id: o.id } } },
    ] }));
  } catch (e) {
    if ((e as Error).name !== 'TransactionCanceledException') throw e;
    // 同時に来た同じ支払いが、先に受け付けた。書き込みが重なっただけなら、もう一度払うと続けられる
  }
}
/** 発送を待つ注文を終わらせ、一覧から外す */
async function finish(o: Order, to: 'PAID' | 'CANCELLED', lapsed = false): Promise<void> {
  await update(o.id, `SET #s = :to${lapsed ? ', lapsed = :l' : ''}`, '#s = :from', { ':to': to, ':from': o.status, ...(lapsed && { ':l': true }) }, { '#s': 'status' });
  await db.send(new DeleteCommand({ TableName: T(), Key: queueKey(o) }));
}
const forget = (o: Order, card: string) => update(o.id, 'REMOVE asking', 'asking = :c', { ':c': card });

/** 決済会社に頼む。返事が読めないときは例外にする */
const ask = async (o: Order, paper: Paper, claims: Record<string, unknown>): Promise<Answer> =>
  send(new URL(`/${paper}`, env('NETWORK_ORIGIN')), await sign(o.shop, paper, o.id, { amount: o.amount, ...claims }), 7000);

/** PAID は、支払いが承認され、注文を受け付けたもの。引き落としは発送のとき。UNKNOWN は、承認されたかをまだ確かめられないもの。already は、前に済んでいたもの */
export interface Payment { result: 'PAID' | 'DECLINED' | 'UNKNOWN'; order: Order; already: boolean }
/**
 * カード番号で払う。結果の分からない請求が残っている間は、別の番号では請求しない。
 * 先に前の番号を取り消し、もう承認されていれば、それで注文を受け付ける。別の銀行の番号に替えても、2 重に払わないため
 */
export async function payOrder(id: string, cardNumber: string): Promise<Payment> {
  const card = cardNumber.replace(/[\s-]/g, '');
  if (!CARD_NUMBER.test(card)) throw new ShopError('カード番号は 16 桁の数字です。');
  const o = await getOrder(id);
  if (!o) throw new ShopError('その注文は見つかりません。');
  const answer = async (result: Payment['result'], already = false): Promise<Payment> => ({ result, already, order: (await getOrder(id))! });
  if (o.status === 'REFUNDED') throw new ShopError('この注文は、すでに返品されています。');
  if (o.status === 'CANCELLED' || o.status === 'CANCELLING') throw new ShopError('この注文は、すでに取り消されています。買うには注文を作り直してください。');
  if (o.status !== 'UNPAID') return answer('PAID', true);
  if (o.asking && o.asking !== card) {
    try {
      const old = await ask(o, 'void', { payment: o.asking });
      if (old.approved) { await accept(o, o.asking, old.number); return answer('PAID', true); }
    } catch (e) { console.error('void', e); return answer('UNKNOWN'); }
    await forget(o, o.asking);
  }
  if (!o.asking && statusOf(o) === 'EXPIRED') throw new ShopError('支払いの期限が過ぎています。注文を作り直してください。');
  if (!await update(id, 'SET asking = :c', '#s = :u AND (attribute_not_exists(asking) OR asking = :c)', { ':c': card, ':u': 'UNPAID' }, { '#s': 'status' })) {
    return (await getOrder(id))!.status === 'UNPAID' ? answer('UNKNOWN') : answer('PAID', true); // 同時に、別の番号の請求が進んでいる
  }
  let r: Answer;
  try { r = await ask(o, 'charge', { payment: card }); } catch (e) { console.error('charge', e); return answer('UNKNOWN'); }
  if (!r.approved) { await forget(o, card); return answer((await getOrder(id))!.status === 'UNPAID' ? 'DECLINED' : 'PAID'); }
  await accept(o, card, r.number);
  return answer((await getOrder(id))!.status === 'UNPAID' ? 'UNKNOWN' : 'PAID');
}
/** 承認の後の文書に付けるもの。金額と注文番号は ask が付ける */
const authorized = (o: Order) => ({ number: o.number, issuer: o.issuer });

/** 発送を待つ注文を 1 件、発送する。同時に、銀行へ確定を頼む。返事が読めなければ、そのまま残し、次の回に同じ内容で頼み直す */
export async function shipOrder(id: string): Promise<void> {
  await update(id, 'SET #s = :to', '#s = :from', { ':to': 'SHIPPING', ':from': 'ACCEPTED' }, { '#s': 'status' });
  const o = await getOrder(id);
  if (o?.status === 'CANCELLING') return cancel(o); // 取り消しの返事が切れていた
  if (o?.status !== 'SHIPPING') return;
  const { approved } = await ask(o, 'capture', authorized(o));
  // 期限が過ぎるなどして引き落とせなければ、発送せずに取り消す
  await finish(o, approved ? 'PAID' : 'CANCELLED', !approved);
}
/** 承認から delay 秒以上たった注文を、発送する。1 件の失敗で、ほかを止めない。実際には何も届かない */
export async function shipAll(delay = SHIP_AFTER): Promise<void> {
  const r = await db.send(new QueryCommand({ TableName: T(), KeyConditionExpression: 'pk = :p AND sk < :n', ExpressionAttributeValues: { ':p': 'TO_SHIP', ':n': String(now() - delay + 1) }, Limit: 100 }));
  await Promise.all((r.Items ?? []).map((i) => shipOrder(i.id).catch((e) => console.error('ship', (e as Error).message))));
}
/** 銀行が押さえた額を戻してもらい、注文を取り消す */
async function cancel(o: Order): Promise<void> {
  await ask(o, 'release', authorized(o));
  await finish(o, 'CANCELLED');
}

const NO_REPLY = 'カード会社の返事を確かめられませんでした。少し待って、もう一度お試しください。';
/** 注文をまるごと取り消すか、返品する。発送の前なら代金は引き落とされず、発送の後なら返金する。返金の番号は注文 ID と同じにし、途中で切れてやり直しても 2 重に返さない */
export async function returnOrder(id: string): Promise<Order> {
  await update(id, 'SET #s = :to', '#s = :from', { ':to': 'CANCELLING', ':from': 'ACCEPTED' }, { '#s': 'status' });
  const o = await getOrder(id);
  if (!o) throw new ShopError('その注文は見つかりません。');
  if (o.status === 'REFUNDED' || o.status === 'CANCELLED') return o;
  if (o.status === 'CANCELLING') {
    await cancel(o).catch((e) => { console.error('release', e); throw new ShopError(NO_REPLY); });
    return { ...o, status: 'CANCELLED' };
  }
  if (o.status === 'SHIPPING') throw new ShopError('今、発送の手続きをしています。数分待って、もう一度お試しください。');
  if (o.status !== 'PAID') throw new ShopError('まだ支払われていない注文なので、返品はありません。');
  const { approved } = await ask(o, 'refund', { refundId: o.id, number: o.number, issuer: o.issuer ?? FIRST_ISSUER }).catch((e) => {
    console.error('refund', e);
    throw new ShopError('カード会社に返金を頼めませんでした。注文は発送済みのままです。少し待って、もう一度お試しください。');
  });
  if (!approved) throw new ShopError('カード会社が返金を受け付けませんでした。注文は発送済みのままです。');
  await update(id, 'SET #s = :to', '#s = :from', { ':to': 'REFUNDED', ':from': 'PAID' }, { '#s': 'status' });
  return { ...o, status: 'REFUNDED' };
}
