/**
 * 期間の中で、入ったお金と使ったお金を数える。残高、明細、文字の 3 つのツールで同じ数字にするため、ここだけで計算する。
 * AI 用カードへの取り分けは、自分のお金の置き場所が変わるだけなので、出金に入れない。代わりに、カードでの買い物を入れる
 */
import { GetCommand } from '@aws-sdk/lib-dynamodb';
import { CARD_LIMITS, addDays, customerIdOf, todayJst, type Journal, type Line } from '@gekko/core';
import { journalKey, linesOf, type Account } from './bank.ts';
import type { OpenCard } from './cards.ts';
import { db, env } from './db.ts';
import { HOLD_DAYS } from './payments.ts';

export interface Sum { category: string; amount: number }
/** 画面と文字に出す合計 */
export interface Totals {
  /** 入金。カードからの戻しと、買い物の返金は入れない */
  in: number;
  /** 出金。カードへの取り分けは入れず、カードでの買い物は入れる */
  out: number;
  /** out のうち、AI 用カードでの買い物 */
  cardSpent: number;
  /** 買い物の返品と、申し出による返金と、届かずに戻った振込。戻し先が、カードか普通預金かを問わない */
  refunded: number;
  /** AI 用カードへ取り分けた額と、解約で普通預金に戻した額 */
  setAside: number; returned: number;
}
export interface Activity {
  /** 普通預金の明細。取り分けと戻しも含む。新しい順 */
  lines: Line[];
  /** AI 用カードでの買い物と、カードへの返金。新しい順 */
  cardLines: Line[];
  totals: Totals;
  /** out と in の、分類ごとの額。多い順 */
  spent: Sum[]; earned: Sum[];
}

const isMove = (l: Line) => l.category === '振替';
/** 解約した後の返金、申し出による返金、届かずに戻った振込は、普通預金に入る */
const isRefund = (l: Line) => l.amount > 0 && /^(card|report|transfer)-refund-/.test(l.journalId);
/** 入金に数えるもの。取り分けの戻しと返金は数えない */
export const isIncome = (l: Line) => l.amount > 0 && !isMove(l) && !isRefund(l);
const sum = (ls: Line[]) => ls.reduce((n, l) => n + Math.abs(l.amount), 0);
function byCategory(ls: Line[]): Sum[] {
  const m = new Map<string, number>();
  for (const l of ls) m.set(l.category, (m.get(l.category) ?? 0) + Math.abs(l.amount));
  return [...m].sort((x, y) => y[1] - x[1]).map(([category, amount]) => ({ category, amount }));
}

/** 取り分けと戻しの仕訳の相手側から、カードのお金の置き場所をたどる。解約したカードは、一覧に残っていないため */
async function pocketsIn(accountId: string, moves: Line[]): Promise<string[]> {
  const journals = await Promise.all(moves.map(async (l) => (await db.send(new GetCommand({ TableName: env('BANK_TABLE'), Key: journalKey(l.journalId), ConsistentRead: true }))).Item as Journal));
  return journals.flatMap((j) => j.postings.map((p) => customerIdOf(p.account))).filter((id) => id !== undefined && id !== accountId) as string[];
}

/** from から to まで（両端を含む）。open は、その人の解約していないカード */
export async function activityOf(a: Account, from: string, to: string, open: OpenCard[]): Promise<Activity> {
  // 買い物に使えるのは発行から daysMax 日後までで、引き落としはその HOLD_DAYS 日後まで。その分さかのぼれば、期間の中の買い物は、必ずこの中の発行につながる。
  // それより前に発行したカードに入った返金は、まだ開いているカードか、その後の解約の戻しからたどれる
  const wide = await linesOf(a.accountId, addDays(from, -CARD_LIMITS.daysMax - HOLD_DAYS - 1), todayJst());
  const pockets = new Set([...open.map((c) => c.pocketId), ...await pocketsIn(a.accountId, wide.filter(isMove))]);
  const cardLines = (await Promise.all([...pockets].map((p) => linesOf(p, from, to)))).flat().filter((l) => !isMove(l)).sort((x, y) => (x.at < y.at ? 1 : x.at > y.at ? -1 : 0));
  const lines = wide.filter((l) => l.at.slice(0, 10) >= from && l.at.slice(0, 10) <= to);
  const own = lines.filter((l) => !isMove(l) && !isRefund(l)), moves = lines.filter(isMove);
  const bought = cardLines.filter((l) => l.amount < 0);
  const paid = [...own.filter((l) => l.amount < 0), ...bought], got = lines.filter(isIncome);
  return {
    lines, cardLines, spent: byCategory(paid), earned: byCategory(got),
    totals: {
      in: sum(got), out: sum(paid), cardSpent: sum(bought), refunded: sum([...lines, ...cardLines].filter(isRefund)),
      setAside: sum(moves.filter((l) => l.amount < 0)), returned: sum(moves.filter((l) => l.amount > 0)),
    },
  };
}
