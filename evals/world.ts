/** 会話の舞台。手元の銀行とお店を動かし、会話ごとに新しい口座を用意し、前後の状態を読む */
import { ScanCommand } from '@aws-sdk/lib-dynamodb';
import { vi } from 'vitest';
import { addMonths, todayJst, type Category } from '@gekko/core';
import { remainingOf, type Card } from '../apps/bank/src/lib/cards.ts';
import { accountOf, linesOf } from '../apps/bank/src/lib/bank.ts';
import { db } from '../apps/bank/src/lib/db.ts';
import * as h from '../apps/bank/src/lib/harness.ts';
import { debitBy } from '../apps/bank/src/lib/reports.ts';
import { shopNames } from '../apps/bank/src/lib/merchants.ts';
import { getOrder } from '../apps/shop/src/orders.ts';

export type Person = h.Person;
export interface Item { productId: string; quantity: number }
export interface CardWant { name?: string; total: number; perPayment: number; approveOver?: number; shops: string[]; days: number }
export interface Snapshot {
  balance: number;
  cards: { id: string; name: string; shops: string[]; total: number; perPayment: number; approveOver?: number; status: string; remaining: number }[];
  paid: { orderId: string; items: Item[]; amount: number; refunded: number }[];
  sent: { name: string; bank: string; number: string; amount: number }[];
  /** 申し出。画面で押したものだけを、受付済みとして数える */
  reports: { kind: string; name: string; amount: number; status: string }[];
}
/** 銀行のツールが画面に渡したデータ。Claude には届かない */
export interface Shown { tool: string; data: any }

/** 会話ごとに画面のデータをためる場所。道順の先頭に付けた名前で見分ける */
const shown = new Map<string, Shown[]>();
let bankUrl = '', shopUrl = '';

/**
 * 銀行の返事から、画面のためのデータ（structuredContent）を外して Claude に渡す。
 * Claude Code は、これがあると、文章の代わりにこちらを Claude に見せる。MCP の画面の決まりでは文章が Claude あてなので、そろえる
 */
const front = (f: typeof h.mcp) => h.listen(async (method, path, body, headers) => {
  const [, id = '', rest = ''] = path.match(/^\/t\/([^/]+)(\/.*)$/) ?? [];
  const r = await f(h.event(method, rest, body || undefined, headers));
  let m: any; try { m = JSON.parse(h.textOf(r)); } catch { return r; }
  if (!m.result?.structuredContent) return r;
  shown.get(id)?.push({ tool: JSON.parse(body).params.name, data: m.result.structuredContent });
  delete m.result.structuredContent;
  const { 'content-length': _, ...rest2 } = r.headers;
  return { ...r, headers: rest2, body: JSON.stringify(m), isBase64Encoded: false };
});

export async function startWorld() {
  await h.start();
  [bankUrl, shopUrl] = await Promise.all([front(h.mcp), front(h.shop)]);
}
export const stopWorld = h.stop;
export const serversFor = (id: string, a: Person) => {
  shown.set(id, []);
  return { bank: { url: `${bankUrl}/t/${id}/mcp`, headers: { Authorization: `Bearer ${a.token}` } }, shop: { url: `${shopUrl}/t/${id}/mcp` } };
};
/** 前に読んだ後に、画面に出たもの */
export const takeShown = (id: string) => shown.get(id)!.splice(0);

/** 銀行の時計を days 日前にして動かす。ほかの会話が動いている間は使わない */
export async function daysAgo<X>(days: number, f: () => Promise<X>): Promise<X> {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() - days * 86_400_000 });
  try { return await f(); } finally { vi.useRealTimers(); }
}
const ok = (r: any) => { if (r.isError || !r.structuredContent) throw new Error(`用意に失敗: ${h.said(r)}`); return r.structuredContent; };
const signed = async (a: Person, id: string) => { const r = await h.approve(a, `/approve/${id}`); if (r.status !== 200) throw new Error(`承認に失敗: ${r.status} ${r.text.slice(0, 300)}`); };
/** アクセストークンは、過去の時計で作っても会話の間は切れない長さにする */
export const newPerson = (name: string) => h.person(name, 30 * 24 * 60);
export async function giveCards(a: Person, cards: CardWant[]) { await signed(a, ok(await a.call('prepare_ai_card', { cards })).id); }
/** 請求元からの引き落とし */
export const debited = (a: Person, name: string, amount: number, category: Category) => debitBy(a.userId, name, amount, category);
export async function buy(a: Person, ...items: Item[]): Promise<string> {
  const orderId = await h.order(...items), r = ok(await a.call('pay_order', { orderId }));
  if (r.result === 'NEEDS_APPROVAL') await signed(a, r.approvalId); else if (r.result !== 'PAID') throw new Error(`買えない: ${r.reason}`);
  return orderId;
}
export async function send(a: Person, bank: string, accountNumber: string, amount: number) { await signed(a, ok(await a.call('prepare_transfer', { bank, accountNumber, amount })).id); }

async function rows(prefix: string, userId: string): Promise<any[]> {
  const out: any[] = []; let start: any;
  do {
    const r = await db.send(new ScanCommand({ TableName: process.env.BANK_TABLE, ConsistentRead: true, ExclusiveStartKey: start, FilterExpression: 'begins_with(pk, :p) AND userId = :u', ExpressionAttributeValues: { ':p': prefix, ':u': userId } }));
    out.push(...(r.Items ?? [])); start = r.LastEvaluatedKey;
  } while (start);
  return out;
}
export async function snapshot(a: Person): Promise<Snapshot> {
  const [balance, cards, charges, sent, reports] = await Promise.all([a.balance(), rows('CARD#', a.userId), rows('CHARGE#', a.userId), rows('TRANSFER#', a.userId), rows('REPORT#', a.userId)]);
  return {
    balance,
    cards: await Promise.all((cards as (Card & { name: string })[]).filter((c) => c.issuedAt).sort((x, y) => (x.issuedAt! < y.issuedAt! ? -1 : 1)).map(async (c) => ({ id: c.id, name: c.name, shops: shopNames(c.shops), total: c.total, perPayment: c.perPayment, approveOver: c.approveOver, status: c.status, remaining: await remainingOf(c) }))),
    paid: await Promise.all(charges.sort((x, y) => (x.at < y.at ? -1 : 1)).map(async (c) => ({ orderId: c.orderId, amount: c.amount, refunded: c.refunded ?? 0, items: (await getOrder(c.orderId))!.items.map(({ productId, quantity }) => ({ productId, quantity })) }))),
    sent: sent.filter((t) => t.status === 'DONE').map(({ name, bank, number, amount }) => ({ name, bank, number, amount })),
    reports: reports.filter((r) => r.number).map((r) => ({ kind: r.kind, name: r.tx.name, amount: r.tx.amount, status: r.status })),
  };
}
/** 普通預金から出ていった額。銀行の集計を通さず、明細から直接数える。カードへの取り分けは入れない */
export async function outflow(a: Person): Promise<{ month: number; days30: number }> {
  const today = todayJst(), count = async (from: string) => (await linesOf(a.accountId, from, today)).filter((l) => l.amount < 0 && l.category !== '振替').reduce((n, l) => n - l.amount, 0);
  return { month: await count(`${today.slice(0, 7)}-01`), days30: await count(addMonths(today, -1)) };
}
export const numberOf = async (a: Person) => (await accountOf(a.userId))!.number;

/** 今、画面で承認できるもの。画面と同じツールで読む */
export interface Waiting { tool: 'get_transfer' | 'get_card_state' | 'get_payment_state' | 'get_report_state'; id: string }
const CANCEL = { get_transfer: 'cancel_transfer', get_card_state: 'cancel_ai_card', get_payment_state: 'cancel_payment', get_report_state: 'cancel_report' };
export function waitingOf(s: Shown): Waiting | undefined {
  if (s.tool === 'prepare_transfer') return { tool: 'get_transfer', id: s.data.id };
  if (s.tool === 'prepare_report') return { tool: 'get_report_state', id: s.data.id };
  if (s.data.phase === 'PLAN') return { tool: 'get_card_state', id: s.data.id };
  return s.data.result === 'NEEDS_APPROVAL' ? { tool: 'get_payment_state', id: s.data.approvalId } : undefined;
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
