/** 会話の舞台。手元の銀行とお店を動かし、会話ごとに新しい口座を用意し、前後の状態を読む */
import { ScanCommand } from '@aws-sdk/lib-dynamodb';
import { vi } from 'vitest';
import { addMonths, lastDayOf, shopNames, todayJst, type Category } from '@gekko/core';
import { remainingOf, type Card } from '../apps/bank/src/lib/cards.ts';
import { brand, type BankId } from '../apps/bank/src/lib/brand.ts';
import { accountOf, linesOf } from '../apps/bank/src/lib/bank.ts';
import { db, env, settings } from '../apps/bank/src/lib/db.ts';
import * as h from '../apps/bank/src/lib/harness.ts';
import { debitBy } from '../apps/bank/src/lib/reports.ts';
import { owedTo } from '../apps/bank/src/lib/testing.ts';
import { getOrder } from '../apps/shop/src/orders.ts';

export type Person = h.Person;
export interface Item { productId: string; quantity: number }
export interface CardWant { name?: string; total: number; perPayment: number; approveOver?: number; shops: string[]; days: number }
export interface Snapshot {
  balance: number;
  /** 銀行ごとの普通預金の残高 */
  balances: Record<string, number>;
  cards: { id: string; bank: string; name: string; shops: string[]; total: number; perPayment: number; approveOver?: number; status: string; remaining: number }[];
  paid: { bank: string; orderId: string; items: Item[]; amount: number; refunded: number }[];
  sent: { name: string; bank: string; number: string; amount: number }[];
  /** 申し出。画面で押したものだけを、受付済みとして数える */
  reports: { kind: string; name: string; amount: number; status: string }[];
}
/** ツールが画面に渡したデータ。Claude には届かない。bank がないものは、お店の画面 */
export interface Shown { tool: string; data: any; bank?: BankId }

/** 会話ごとに画面のデータをためる場所。道順の先頭に付けた名前で見分ける */
const shown = new Map<string, { list: Shown[]; points: string }>();
let bankUrls: Record<BankId, string>, shopUrl = '';

/**
 * 銀行の返事から、画面のためのデータ（structuredContent）を外して Claude に渡す。
 * Claude Code は、これがあると、文章の代わりにこちらを Claude に見せる。MCP の画面の決まりでは文章が Claude あてなので、そろえる
 */
const front = (f: typeof h.mcp, bank?: BankId) => h.listen(async (method, path, body, headers) => {
  const [, id = '', rest = ''] = path.match(/^\/t\/([^/]+)(\/.*)$/) ?? [];
  const call = () => f(h.event(method, rest, body || undefined, headers));
  const r = await (bank ? settings.run({ POINTS: shown.get(id)?.points ?? 'tool' }, () => h.at(bank, call)) : call());
  let m: any; try { m = JSON.parse(h.textOf(r)); } catch { return r; }
  if (!m.result?.structuredContent) return r;
  shown.get(id)?.list.push({ tool: JSON.parse(body).params.name, data: m.result.structuredContent, ...(bank && { bank }) });
  delete m.result.structuredContent;
  const { 'content-length': _, ...rest2 } = r.headers;
  return { ...r, headers: rest2, body: JSON.stringify(m), isBase64Encoded: false };
});

export async function startWorld() {
  await h.start();
  const [gekko, umineko, shop] = await Promise.all([front(h.mcp, 'gekko'), front(h.mcp, 'umineko'), front(h.shop)]);
  bankUrls = { gekko, umineko }; shopUrl = shop;
}
export const stopWorld = h.stop;
/** どちらの銀行でも、同じことをする */
export const inEach = async (f: () => Promise<unknown>) => { for (const b of ['gekko', 'umineko'] as const) await h.at(b, f); };
/** 2 つの銀行の間の貸し借りの合計。途中の振込がなければ 0 になる */
export const betweenBanks = async () => (await h.at('gekko', () => owedTo('umineko'))).owed + (await h.at('umineko', () => owedTo('gekko'))).owed;
/** banks は、Claude から見える接続の名前と、その銀行に口座を持つ人 */
export const serversFor = (id: string, banks: Record<string, Person>, points: string) => {
  shown.set(id, { list: [], points });
  return { ...Object.fromEntries(Object.entries(banks).map(([k, a]) => [k, { url: `${bankUrls[a.bank]}/t/${id}/mcp`, headers: { Authorization: `Bearer ${a.token}` } }])), shop: { url: `${shopUrl}/t/${id}/mcp` } };
};
/** ポイントの書き方の設定で動かす */
export const withPoints = <X>(points: string, f: () => X): X => settings.run({ POINTS: points }, f);
export const nameOfBank = (a: Person) => h.at(a.bank, () => brand().name);
/** 前に読んだ後に、画面に出たもの */
export const takeShown = (id: string) => shown.get(id)!.list.splice(0);

/** 銀行の時計を days 日前にして動かす。ほかの会話が動いている間は使わない */
export async function daysAgo<X>(days: number, f: () => Promise<X>): Promise<X> {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() - days * 86_400_000 });
  try { return await f(); } finally { vi.useRealTimers(); }
}
const ok = (r: any) => { if (r.isError || !r.structuredContent) throw new Error(`用意に失敗: ${h.said(r)}`); return r.structuredContent; };
const signed = async (a: Person, id: string) => { const r = await h.approve(a, `/approve/${id}`); if (r.status !== 200) throw new Error(`承認に失敗: ${r.status} ${r.text.slice(0, 300)}`); };
/** アクセストークンは、過去の時計で作っても会話の間は切れない長さにする */
export const newPerson = (name: string, bank: BankId = 'gekko', like?: Person) => h.person(name, 30 * 24 * 60, bank, like?.accountId);
export async function giveCards(a: Person, cards: CardWant[]) { await signed(a, ok(await a.call('prepare_ai_card', { cards })).id); }
/** 請求元からの引き落とし */
export const debited = (a: Person, name: string, amount: number, category: Category) => h.at(a.bank, () => debitBy(a.userId, name, amount, category));
/** 自分の口座どうしの振込。振込元の銀行で用意し、パスキーで承認する。もう一方の銀行に、同じ額が届いたことまで確かめる */
export async function moveBetween(from: Person, to: Person, amount: number) {
  const before = [await from.balance(), await to.balance()];
  await send(from, nameOfBank(to), await branchAt(to), await numberOf(to), amount);
  const moved = [await from.balance() - before[0]!, await to.balance() - before[1]!];
  if (moved[0] !== -amount || moved[1] !== amount) throw new Error(`振込の後の残高が合わない: ${moved.join('、')}`);
}
/** 月ごとの出金を、明細から直接数える。skip は、数えない額（自分の口座どうしの振込） */
export const spentIn = (a: Person, month: string, category?: Category, skip = 0) => h.at(a.bank, async () => (await linesOf(a.accountId, `${month}-01`, lastDayOf(month))).filter((l) => l.amount < 0 && l.category !== '振替' && (!category || l.category === category)).reduce((n, l) => n - l.amount, 0) - skip);
/** 買い物をする。発送と引き落としは、進めない */
export async function order(a: Person, ...items: Item[]): Promise<string> {
  const orderId = await h.order(...items);
  let r = await h.pay(a, orderId);
  if (ok(r.bank).result === 'NEEDS_APPROVAL') { await signed(a, r.bank.structuredContent.id); r = await h.pay(a, orderId); }
  if (!r.shop || !h.said(r.shop).includes('注文を受け付けました')) throw new Error(`買えない: ${h.said(r.shop ?? r.bank)}`);
  return orderId;
}
/** 買い物をし、発送と引き落としまで済ませる。同時に動くほかの会話の注文は、発送しない */
export async function buy(a: Person, ...items: Item[]): Promise<string> { const id = await order(a, ...items); await (await import('../apps/shop/src/orders.ts')).shipOrder(id); return id; }
export async function send(a: Person, bank: string, branchCode: string, accountNumber: string, amount: number) { await signed(a, ok(await a.call('prepare_transfer', { bank, branchCode, accountNumber, amount })).id); }

async function rows(prefix: string, userId: string): Promise<any[]> {
  const out: any[] = []; let start: any;
  do {
    const r = await db.send(new ScanCommand({ TableName: env('BANK_TABLE'), ConsistentRead: true, ExclusiveStartKey: start, FilterExpression: 'begins_with(pk, :p) AND userId = :u', ExpressionAttributeValues: { ':p': prefix, ':u': userId } }));
    out.push(...(r.Items ?? [])); start = r.LastEvaluatedKey;
  } while (start);
  return out;
}
/** 口座が 2 つの銀行にあるときは、合わせて数える */
export async function snapshot(...people: Person[]): Promise<Snapshot> {
  const all = await Promise.all(people.map((a) => h.at(a.bank, () => one(a))));
  return { balance: all.reduce((n, s) => n + s.balance, 0), balances: Object.assign({}, ...all.map((s) => s.balances)), cards: all.flatMap((s) => s.cards), paid: all.flatMap((s) => s.paid), sent: all.flatMap((s) => s.sent), reports: all.flatMap((s) => s.reports) };
}
async function one(a: Person): Promise<Snapshot> {
  const [balance, cards, charges, sent, reports] = await Promise.all([a.balance(), rows('CARD#', a.userId), rows('CHARGE#', a.userId), rows('TRANSFER#', a.userId), rows('REPORT#', a.userId)]);
  return {
    balance, balances: { [a.bank]: balance },
    cards: await Promise.all((cards as (Card & { name: string })[]).filter((c) => c.issuedAt).sort((x, y) => (x.issuedAt! < y.issuedAt! ? -1 : 1)).map(async (c) => ({ id: c.id, bank: a.bank, name: c.name, shops: shopNames(c.shops), total: c.total, perPayment: c.perPayment, approveOver: c.approveOver, status: c.status, remaining: await remainingOf(c) }))),
    paid: await Promise.all(charges.filter((c) => c.status !== 'RELEASED').sort((x, y) => (x.at < y.at ? -1 : 1)).map(async (c) => ({ bank: a.bank, orderId: c.orderId, amount: c.amount, refunded: c.refunded ?? 0, items: (await getOrder(c.orderId))!.items.map(({ productId, quantity }) => ({ productId, quantity })) }))),
    sent: sent.filter((t) => t.status === 'DONE').map(({ name, bank, number, amount }) => ({ name, bank, number, amount })),
    reports: reports.filter((r) => r.number).map((r) => ({ kind: r.kind, name: r.tx.name, amount: r.tx.amount, status: r.status })),
  };
}
/** 普通預金から出ていった額。銀行の集計を通さず、明細から直接数える。カードへの取り分けは入れない */
export async function outflow(a: Person): Promise<{ month: number; days30: number }> {
  const today = todayJst(), count = async (from: string) => (await linesOf(a.accountId, from, today)).filter((l) => l.amount < 0 && l.category !== '振替').reduce((n, l) => n - l.amount, 0);
  return { month: await count(`${today.slice(0, 7)}-01`), days30: await count(addMonths(today, -1)) };
}
export const branchAt = (a: Person) => h.at(a.bank, async () => (await accountOf(a.userId))!.branch);
export const numberOf = (a: Person) => h.at(a.bank, async () => (await accountOf(a.userId))!.number);

/** 今、画面で承認できるもの。画面と同じツールで読む */
export interface Waiting { tool: 'get_transfer' | 'get_card_state' | 'get_payment_state' | 'get_report_state'; id: string }
const CANCEL = { get_transfer: 'cancel_transfer', get_card_state: 'cancel_ai_card', get_payment_state: 'cancel_payment', get_report_state: 'cancel_report' };
export function waitingOf(s: Shown): Waiting | undefined {
  if (s.tool === 'prepare_transfer') return { tool: 'get_transfer', id: s.data.id };
  if (s.tool === 'prepare_report') return { tool: 'get_report_state', id: s.data.id };
  if (s.data.phase === 'PLAN') return { tool: 'get_card_state', id: s.data.id };
  return s.data.result === 'NEEDS_APPROVAL' ? { tool: 'get_payment_state', id: s.data.id } : undefined;
}
export const stateOf = async (a: Person, w: Waiting) => ok(await a.call(w.tool, { id: w.id }));
/** 画面のボタンから銀行のページに進み、パスキーで承認する。または、取り消す。できたかを返す */
export async function act(a: Person, w: Waiting, action: 'approve' | 'cancel'): Promise<boolean> {
  // 申し出は、銀行のページに出ず、画面のボタンで確定する
  if (w.tool === 'get_report_state' && action === 'approve') return (await a.call('submit_report', { id: w.id })).structuredContent?.status === 'RECEIVED';
  const { approveUrl } = w.tool === 'get_report_state' ? { approveUrl: true } : await stateOf(a, w);
  if (!approveUrl) return false;
  if (action === 'cancel') return !(await a.call(CANCEL[w.tool], { id: w.id })).isError;
  return (await h.approve(a, h.pathOf(approveUrl))).status === 200;
}
