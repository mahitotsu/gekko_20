/** AI 用カードの条件と判定。銀行に LLM はないので、金額、お店、期限のように機械的に比べられるものだけを扱う */
import { addDays } from './dates.ts';

export const CARD_LIMITS = { totalMin: 1_000, totalMax: 100_000, daysMin: 1, daysMax: 30, shopsMax: 3, cardsMax: 5, nameMax: 12 } as const;

export interface CardTerms {
  /** 合計の上限。発行のときに、同じ額を普通預金から取り分ける */
  total: number;
  /** 1 回の支払いの上限 */
  perPayment: number;
  /** この額を超えた支払いは、1 件ごとに本人の承認を求める。なければ求めない。0 なら毎回求める */
  approveOver?: number;
  /** 使えるお店の ID */
  shops: string[];
  /** 使える最後の日。この日の終わりまで使える */
  lastDay: string;
}
/** ACTIVE 以外では支払えない */
export type CardState = 'ACTIVE' | 'STOPPED' | 'CLOSED';
export type DeclineCode = 'STOPPED' | 'CLOSED' | 'ENDED' | 'SHOP' | 'AMOUNT' | 'PER_PAYMENT' | 'TOTAL';
/** approval は、範囲の中だが、本人の承認が要る支払い */
export type Verdict = { ok: true; approval: boolean } | { ok: false; code: DeclineCode; reason: string };

const yen = (n: number) => `${n.toLocaleString('ja-JP')}円`;

/** 使える最後の日。期間の初日は数えない（民法 第140条）ので、7 日間なら 7 日後の終わりまで */
export const lastDayFor = (today: string, days: number) => addDays(today, days);

/** 条件に問題があれば、利用者にそのまま見せてよい理由を返す。knownShops は、加盟店の登録簿にあるお店の ID */
export function checkTerms(t: { total: number; perPayment: number; approveOver?: number; shops: string[]; days: number }, knownShops: readonly string[]): string | undefined {
  const L = CARD_LIMITS;
  if (!Number.isSafeInteger(t.total) || t.total < L.totalMin || t.total > L.totalMax) return `合計の上限は、${yen(L.totalMin)}から ${yen(L.totalMax)}までです。`;
  if (!Number.isSafeInteger(t.perPayment) || t.perPayment < 1) return '1 回の上限は、1円以上で指定してください。';
  if (t.perPayment > t.total) return '1 回の上限は、合計の上限以下にしてください。';
  if (t.approveOver !== undefined && (!Number.isSafeInteger(t.approveOver) || t.approveOver < 0 || t.approveOver >= t.perPayment)) return '承認を求める額は、0円以上で、1 回の上限より小さくしてください。';
  if (!Number.isSafeInteger(t.days) || t.days < L.daysMin || t.days > L.daysMax) return `使える期間は、${L.daysMin} 日から ${L.daysMax} 日までです。`;
  if (!t.shops.length || t.shops.length > L.shopsMax) return `使えるお店は、1 店から ${L.shopsMax} 店まで選んでください。`;
  if (new Set(t.shops).size !== t.shops.length) return '同じお店が 2 回選ばれています。';
  if (t.shops.some((s) => !knownShops.includes(s))) return '登録されていないお店は選べません。';
  return undefined;
}

export interface WantedCard { name: string; total: number; perPayment: number; approveOver?: number; shops: string[]; days: number }
/** 持っているカードと比べるのに使う部分。停止中と期限切れも、解約するまで数える */
export interface HeldCard { name: string; shops: string[]; total: number }
/** 呼び名を比べるときの形 */
export const cardNameKey = (name: string) => name.normalize('NFKC').trim().toLowerCase();

/** まとめて発行する 1〜5 枚の条件を確かめる。1 つの店は 1 枚にだけ入れるので、払うカードは店だけで決まる */
export function checkPlan(want: WantedCard[], held: HeldCard[], shops: readonly { id: string; name: string }[]): string | undefined {
  const L = CARD_LIMITS;
  if (!want.length) return 'カードを 1 枚以上指定してください。';
  if (want.length + held.length > L.cardsMax) return `AI 用カードは ${L.cardsMax} 枚までです。${held.length ? `今 ${held.length} 枚あります。使わないカードを解約すると、作れます。` : ''}`;
  const names = new Set(held.map((h) => cardNameKey(h.name)));
  const used = new Map(held.flatMap((h) => h.shops.map((s) => [s, h.name] as const)));
  for (const w of want) {
    const at = (why: string) => (want.length > 1 ? `「${w.name}」: ${why}` : why);
    if (!w.name.trim() || [...w.name].length > L.nameMax || /\p{C}/u.test(w.name)) return `カードの呼び名は、${L.nameMax} 文字までにしてください。`;
    const bad = checkTerms(w, shops.map((s) => s.id));
    if (bad) return at(bad);
    for (const s of w.shops) {
      const by = used.get(s);
      if (by !== undefined) return at(`${shops.find((x) => x.id === s)!.name}は、「${by}」のカードに入っています。1 つのお店は、1 枚のカードにだけ入れられます。${held.some((h) => h.name === by) ? '作り直すには、先にそのカードを解約してください。' : ''}`);
      used.set(s, w.name);
    }
    if (names.has(cardNameKey(w.name))) return `「${w.name}」という呼び名のカードが重なっています。別の呼び名にしてください。`;
    names.add(cardNameKey(w.name));
  }
  const now = held.reduce((n, h) => n + h.total, 0), all = want.reduce((n, w) => n + w.total, now);
  if (all > L.totalMax) return `全部のカードの合計は、${yen(L.totalMax)}までです。${now ? `今のカードで ${yen(now)}を使っているので、あと ${yen(L.totalMax - now)}まで作れます。` : `今の条件では ${yen(all)}になります。`}`;
  return undefined;
}

/** この注文を払ってよいか。today は日本時間の日付 */
export function judge(terms: CardTerms, state: CardState, remaining: number, order: { shop: string; amount: number }, today: string): Verdict {
  const no = (code: DeclineCode, reason: string): Verdict => ({ ok: false, code, reason });
  if (state === 'CLOSED') return no('CLOSED', 'このお店の AI 用カードは解約されています。');
  if (state !== 'ACTIVE') return no('STOPPED', 'このお店の AI 用カードは停止中です。');
  if (today > terms.lastDay) return no('ENDED', 'このお店の AI 用カードは、期限が過ぎています。');
  if (!Number.isSafeInteger(order.amount) || order.amount < 1) return no('AMOUNT', '注文の金額が正しくありません。');
  if (!terms.shops.includes(order.shop)) return no('SHOP', 'このお店は、AI 用カードの使えるお店に入っていません。');
  if (order.amount > terms.perPayment) return no('PER_PAYMENT', `1 回の上限 ${yen(terms.perPayment)}を超えています。`);
  if (order.amount > remaining) return no('TOTAL', `カードの残り ${yen(remaining)}を超えています。`);
  return { ok: true, approval: terms.approveOver !== undefined && order.amount > terms.approveOver };
}
