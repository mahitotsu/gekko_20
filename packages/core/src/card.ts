/** AI 用カードの条件と判定。銀行に LLM はないので、金額、お店、期限のように機械的に比べられるものだけを扱う */
import { addDays } from './dates.ts';

export const CARD_LIMITS = { totalMin: 1_000, totalMax: 100_000, daysMin: 1, daysMax: 30, shopsMax: 3 } as const;

export interface CardTerms {
  /** 合計の上限。発行のときに、同じ額を普通預金から取り分ける */
  total: number;
  /** 1 回の支払いの上限 */
  perPayment: number;
  /** 使えるお店の ID */
  shops: string[];
  /** 使える最後の日。この日の終わりまで使える */
  lastDay: string;
}
/** ACTIVE 以外では支払えない */
export type CardState = 'ACTIVE' | 'STOPPED' | 'CLOSED';
export type DeclineCode = 'STOPPED' | 'CLOSED' | 'ENDED' | 'SHOP' | 'AMOUNT' | 'PER_PAYMENT' | 'TOTAL';
export type Verdict = { ok: true } | { ok: false; code: DeclineCode; reason: string };

const yen = (n: number) => `${n.toLocaleString('ja-JP')}円`;

/** 使える最後の日。期間の初日は数えない（民法 第140条）ので、7 日間なら 7 日後の終わりまで */
export const lastDayFor = (today: string, days: number) => addDays(today, days);

/** 条件に問題があれば、利用者にそのまま見せてよい理由を返す。knownShops は、加盟店の登録簿にあるお店の ID */
export function checkTerms(t: { total: number; perPayment: number; shops: string[]; days: number }, knownShops: readonly string[]): string | undefined {
  const L = CARD_LIMITS;
  if (!Number.isSafeInteger(t.total) || t.total < L.totalMin || t.total > L.totalMax) return `合計の上限は、${yen(L.totalMin)}から ${yen(L.totalMax)}までです。`;
  if (!Number.isSafeInteger(t.perPayment) || t.perPayment < 1) return '1 回の上限は、1円以上で指定してください。';
  if (t.perPayment > t.total) return '1 回の上限は、合計の上限以下にしてください。';
  if (!Number.isSafeInteger(t.days) || t.days < L.daysMin || t.days > L.daysMax) return `使える期間は、${L.daysMin} 日から ${L.daysMax} 日までです。`;
  if (!t.shops.length || t.shops.length > L.shopsMax) return `使えるお店は、1 店から ${L.shopsMax} 店まで選んでください。`;
  if (new Set(t.shops).size !== t.shops.length) return '同じお店が 2 回選ばれています。';
  if (t.shops.some((s) => !knownShops.includes(s))) return '登録されていないお店は選べません。';
  return undefined;
}

/** この注文を払ってよいか。today は日本時間の日付 */
export function judge(terms: CardTerms, state: CardState, remaining: number, order: { shop: string; amount: number }, today: string): Verdict {
  const no = (code: DeclineCode, reason: string): Verdict => ({ ok: false, code, reason });
  if (state === 'CLOSED') return no('CLOSED', 'AI 用カードは解約されています。');
  if (state !== 'ACTIVE') return no('STOPPED', 'AI 用カードは停止中です。');
  if (today > terms.lastDay) return no('ENDED', 'AI 用カードの期限が過ぎています。');
  if (!Number.isSafeInteger(order.amount) || order.amount < 1) return no('AMOUNT', '注文の金額が正しくありません。');
  if (!terms.shops.includes(order.shop)) return no('SHOP', 'このお店は、AI 用カードの使えるお店に入っていません。');
  if (order.amount > terms.perPayment) return no('PER_PAYMENT', `1 回の上限 ${yen(terms.perPayment)}を超えています。`);
  if (order.amount > remaining) return no('TOTAL', `カードの残り ${yen(remaining)}を超えています。`);
  return { ok: true };
}
