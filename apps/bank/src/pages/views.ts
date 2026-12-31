/** 承認の画面に出す内容。別のタブのページと「スマホ」の小窓で同じものを使う。本人が見る画面なので、口座番号は全桁を出す */
import { branchText } from '../lib/branches.ts';
import { brand } from '../lib/brand.ts';
import type { Plan, Resume } from '../lib/cards.ts';
import type { ApprovalKind } from '../lib/latest.ts';
import type { PayCheck } from '../lib/payments.ts';
import type { Transfer, TransferStatus } from '../lib/transfers.ts';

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
  /** まとめて発行するカード。1 枚ずつ囲んで並べる */
  cards?: { name: string; amount: number; shops: string; rows: [string, string][] }[];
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
  facts: [{ label: '振込先', name: t.name, detail: `${t.bank} ${branchText(t.bank, t.branch)}`, number: t.number }],
  rows: [['振込元', `${branchText(brand().name, t.fromBranch)} 普通預金\u00a0${t.fromNumber ?? `…${t.fromLast4}`}`], ['手数料', '0円']],
  minutes: minutesTo(t.expiresAt, now), done: '振り込みました', after: '会話の中の画面も「振り込みました」に変わります。',
});
type Limits = { perPayment: number; approveOver?: number; lastDay: string };
/** 承認を求める額の言い方。会話の文字と画面で同じにする */
export const approveText = (n?: number) => (n === undefined ? '求めない' : n === 0 ? '毎回求める' : `${yen(n)}を超えたら求める`);
const limitRows = (t: Limits): [string, string][] => [['1 回の上限', yen(t.perPayment)], ['1 件ごとの承認', approveText(t.approveOver)], ['使える期限', `${dayText(t.lastDay)}まで`]];
/** 発行の承認、停止の解除、条件のフォーム、会話の中のカードで同じ文を出す。asks は、承認を求める額を決めたカードがあるか */
export const noteFor = (asks: boolean) => `${asks ? '承認を求める額を超えた支払いのほかは' : 'この範囲の支払いでは'}、銀行はあなたに承認を求めません。Claude の確認も省くには、Claude にそう伝えてください。何を買うかは、銀行では確かめません。この予算が効くのは、AI 用カードの支払いだけです。`;
export const countText = (n: number) => (n > 1 ? `を ${n} 枚` : 'を');
export function planView(p: Plan, names: (ids: string[]) => string[], now: number): ApproveView {
  const n = p.cards.length;
  return {
    id: p.id, title: 'AI 用カードの発行', heading: `AI 用カード${countText(n)}発行しますか`, prefix: '合計', amount: p.cards.reduce((s, c) => s + c.total, 0), facts: [],
    cards: p.cards.map((c) => ({ name: c.name, amount: c.total, shops: names(c.shops).join('、'), rows: limitRows(c) })),
    rows: [['引き落とし元', `${branchText(brand().name, p.fromBranch)} 普通預金\u00a0${p.fromNumber}`]], note: noteFor(p.cards.some((c) => c.approveOver !== undefined)),
    minutes: minutesTo(p.expiresAt, now), done: `AI 用カード${countText(n)}発行しました`, after: '会話の中の画面も、発行済みに変わります。',
  };
}
export function resumeView(r: Resume, shops: string[], remaining: number, now: number): ApproveView {
  return {
    id: r.id, title: '停止の解除', heading: 'AI 用カードの停止を解除しますか', prefix: '残り', amount: remaining, facts: [],
    cards: [{ name: r.name, amount: r.total, shops: shops.join('、'), rows: limitRows(r) }], rows: [], note: noteFor(r.approveOver !== undefined),
    minutes: minutesTo(r.expiresAt, now), done: '停止を解除しました', after: '会話の中の画面も、使える状態に変わります。',
  };
}
export const paymentView = (x: PayCheck, remaining: number, now: number): ApproveView => ({
  id: x.id, title: '支払いの承認', heading: 'この支払いを承認しますか', prefix: '', amount: x.amount,
  facts: [{ label: '支払い先', name: x.shopName }, { label: 'AI 用カード', name: x.cardName }],
  rows: [['カードの残り', yen(remaining)]],
  note: '承認すると、このお店とこの金額に 1 回だけ使えるカード番号を、Claude に渡せるようになります。何を買うかは銀行では分からないので、会話かお店で確かめてください。',
  minutes: minutesTo(x.expiresAt, now), done: '支払いを承認しました', after: '会話に戻ると、支払いに進みます。進まないときは、承認したことを Claude に伝えてください。',
});

/** 振込を承認したが、相手の銀行からまだ答えがないときに、済んだときの文の代わりに出す */
export const sendingText = () => ({ done: '振込を送りました', after: '残高から引きました。相手の銀行に届いたかを確かめています。届かなければ、口座に戻します。' });

/** 承認待ちでない手続きのページを開いたときの知らせ */
export function closedText(kind: ApprovalKind, status: Exclude<TransferStatus, 'PENDING'>): string {
  const [name, still] = { transfer: ['振込', 'お金は動いていません。'], card: ['カードの発行', 'お金は動いていません。'], resume: ['停止の解除', 'カードは停止したままです。'], payment: ['支払いの承認', 'お金は動いていません。'] }[kind] as [string, string];
  return {
    DONE: `この${name}は、もう済んでいます。`, CANCELLED: `この${name}は取り消されています。${still}`, EXPIRED: `承認の期限が切れました。${still}Claude の会話からやり直してください。`,
    SENDING: `この${name}は、もう承認されています。相手の銀行に届いたかを確かめています。`, RETURNED: '相手の銀行で入金できなかったため、お金は普通預金に戻しました。',
    SUPERSEDED: `新しい手続きを用意したため、この${name}は承認できません。Claude の会話で、新しいほうの画面から進んでください。`,
    FAILED: { transfer: '残高が足りないなどの理由で、振り込めませんでした。', card: '残高が足りない、同じお店のカードがほかにあるなどの理由で、発行できませんでした。', payment: 'カードの停止や残り不足などの理由で、承認できませんでした。', resume: 'カードが解約されたなどの理由で、解除できませんでした。' }[kind] + (kind === 'resume' ? '' : still),
  }[status];
}
