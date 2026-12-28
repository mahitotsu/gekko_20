/** 承認の画面に出す内容。別のタブのページと「スマホ」の小窓で同じものを使う。本人が見る画面なので、口座番号は全桁を出す */
import type { Card, Resume } from '../lib/cards.ts';
import type { ApprovalKind, ApprovalStatus } from '../lib/latest.ts';
import type { Transfer } from '../lib/transfers.ts';

export interface ApproveView {
  id: string;
  /** ブラウザのタブに出す題 */
  title: string;
  heading: string;
  /** 金額の前に添える語。振込では付けない */
  prefix: string;
  amount: number;
  /** 照らし合わせる内容。金額の次に大きく出す */
  facts: { label: string; name: string; detail?: string; number?: string }[];
  rows: [string, string][];
  note?: string;
  minutes: number;
  /** 済んだ後の見出しと、会話のカードがどう変わるかの案内 */
  done: string; after: string;
}
const yen = (n: number) => `${n.toLocaleString('ja-JP')}円`;
export const dayText = (day: string) => `${Number(day.slice(5, 7))}月${Number(day.slice(8, 10))}日`;
const minutesTo = (expiresAt: number, now: number) => Math.max(Math.ceil((expiresAt - now) / 60), 1);

export const transferView = (t: Transfer, now: number): ApproveView => ({
  id: t.id, title: '振込の承認', heading: 'この振込を承認しますか', prefix: '', amount: t.amount,
  facts: [{ label: '振込先', name: t.name, detail: t.bank, number: t.number }],
  rows: [['振込元', `普通預金 ${t.fromNumber ?? `…${t.fromLast4}`}`], ['手数料', '0円']],
  minutes: minutesTo(t.expiresAt, now), done: '振り込みました', after: '会話の中の画面も「振り込みました」に変わります。',
});
const limits = (t: { perPayment: number; lastDay: string }, shops: string[]) => ({
  facts: [{ label: '使えるお店', name: shops.join('、') }, { label: '1 回の上限', name: yen(t.perPayment) }],
  until: ['使える期限', `${dayText(t.lastDay)}まで`] as [string, string],
});
/** 発行の承認、停止の解除、条件のフォームで同じ文を出す。会話の中のカード（ai-card.html）も同じ文にする */
export const NOTE = 'この範囲の支払いでは、銀行はあなたに承認を求めません。Claude の確認も省くには、Claude にそう伝えてください。何を買うかは、銀行では確かめません。';
export function issueView(c: Card, shops: string[], now: number): ApproveView {
  const { facts, until } = limits(c, shops);
  return {
    id: c.id, title: 'AI 用カードの発行', heading: 'AI 用カードを発行しますか', prefix: '合計', amount: c.total, facts, rows: [until, ['引き落とし元', `普通預金 ${c.fromNumber}`]], note: NOTE,
    minutes: minutesTo(c.expiresAt, now), done: 'AI 用カードを発行しました', after: '会話の中の画面も、発行済みに変わります。',
  };
}
export function resumeView(r: Resume, shops: string[], remaining: number, now: number): ApproveView {
  const { facts, until } = limits(r, shops);
  return {
    id: r.id, title: '停止の解除', heading: 'AI 用カードの停止を解除しますか', prefix: '残り', amount: remaining, facts, rows: [until], note: NOTE,
    minutes: minutesTo(r.expiresAt, now), done: '停止を解除しました', after: '会話の中の画面も、使える状態に変わります。',
  };
}

/** 承認待ちでない手続きのページを開いたときの知らせ */
export function closedText(kind: ApprovalKind, status: Exclude<ApprovalStatus, 'PENDING'>): string {
  const [name, still] = { transfer: ['振込', 'お金は動いていません。'], card: ['カードの発行', 'お金は動いていません。'], resume: ['停止の解除', 'カードは停止したままです。'] }[kind] as [string, string];
  return {
    DONE: `この${name}は、もう済んでいます。`, CANCELLED: `この${name}は取り消されています。${still}`, EXPIRED: `承認の期限が切れました。${still}Claude の会話からやり直してください。`,
    SUPERSEDED: `新しい手続きを用意したため、この${name}は承認できません。Claude の会話で、新しいほうの画面から進んでください。`,
    FAILED: { transfer: '残高が足りないなどの理由で、振り込めませんでした。', card: '残高が足りないなどの理由で、発行できませんでした。', resume: 'カードが解約されたなどの理由で、解除できませんでした。' }[kind] + (kind === 'resume' ? '' : still),
  }[status];
}
