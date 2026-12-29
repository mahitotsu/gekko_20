/** Claude に返す文字の最後に添える、今の事実。何をするかは書かない。利用者に伝えるかどうかは Claude が決める */
import { addDays } from '@gekko/core';
import { dayText } from '../pages/views.ts';
import type { Approval } from './approvals.ts';

/** 期限が近いと見なす、残りの日数。今日が最後の日なら 0 */
const NEAR_DAYS = 3;
/** 残りが少ないと見なす、合計に対する割合（%） */
const LOW_PERCENT = 20;

const yen = (n: number) => `${n.toLocaleString('ja-JP')}円`;
export interface CardNow { name: string; status: string; total: number; remaining: number; lastDay: string }

/** カード 1 枚について、当てはまること。なければ undefined */
export function cardFact(c: CardNow, today: string): string | undefined {
  const name = `AI 用カード「${c.name}」`;
  if (today > c.lastDay) return c.remaining > 0 ? `${name}は期限が過ぎ、${yen(c.remaining)} が残っている。解約すると普通預金に戻る` : undefined;
  const near = c.lastDay <= addDays(today, NEAR_DAYS), low = c.remaining * 100 <= c.total * LOW_PERCENT;
  if (!near && !low) return undefined;
  const left = `残りは ${yen(c.remaining)}${low ? `（合計 ${yen(c.total)}）` : ''}`;
  return `${name}${c.status === 'STOPPED' ? '（停止中）' : ''}${near ? `の期限は ${dayText(c.lastDay)}まで。${left}` : `の${left}`}`;
}

/** 承認待ちの手続きがあれば、その事実 */
export async function approvalFact(a: Approval | undefined): Promise<string | undefined> {
  if (a?.status !== 'PENDING') return undefined;
  const { amount, minutes } = await a.view();
  const what = { transfer: `${yen(amount)} の振込`, card: `合計 ${yen(amount)} の AI 用カードの発行`, resume: 'AI 用カードの停止の解除', payment: `AI 用カードでの ${yen(amount)} の支払い` }[a.kind];
  return `${what}が承認待ち。期限まであと ${minutes} 分`;
}

/** 文字の最後に足す形。当てはまることがなければ、何も足さない */
export function factsText(facts: (string | undefined)[]): string {
  const now = facts.filter((f) => f !== undefined);
  return now.length ? `\n今、当てはまること:\n${now.map((f) => `- ${f}`).join('\n')}` : '';
}
