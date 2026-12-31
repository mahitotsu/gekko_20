import { watch, type Watch } from '@gekko/approval-watch';
import { $, bigMoney, canSay, dayLabel, money, openApproval, sayer, start, trouble } from './host.ts';

type Result = 'ISSUED' | 'PAID' | 'DECLINED' | 'NEEDS_APPROVAL' | 'APPROVED' | 'USED' | 'CANCELLED' | 'EXPIRED' | 'SUPERSEDED' | 'FAILED';
interface Payment {
  /** 番号か、承認の手続きの目印。断られたものにはない。PAID は、引き落としと同時に出していたころの結果で、古い会話に残っている */
  id?: string;
  number?: string; result: Result; shop: string; amount: number; card?: string; at?: string; remaining?: number; reason?: string; points?: number;
  /** 画面が今の状態を読んだときだけ届く */
  approveUrl?: string; phone?: boolean;
}
const TITLE: Record<Result, string> = {
  ISSUED: 'お店に渡すカード番号を出しました', PAID: 'AI 用カードから引き落としました', APPROVED: '支払いを承認しました', USED: '支払いを承認しました', DECLINED: '支払いを断りました', NEEDS_APPROVAL: 'この支払いには承認が要ります',
  CANCELLED: '支払いをやめました', EXPIRED: '期限が切れました', SUPERSEDED: 'この支払いは承認できません', FAILED: '支払えませんでした',
};
const WHY: Partial<Record<Result, string>> = {
  ISSUED: 'このお店とこの金額にだけ、1 回使えます。支払いは、Claude がお店に番号を渡すと進みます。', APPROVED: '承認したことを Claude に伝えると、支払いに進みます。', NEEDS_APPROVAL: 'カードで決めた「1 件ごとの承認を求める額」を超えています。',
  EXPIRED: 'もう一度支払いを頼むと、続けられます。', SUPERSEDED: '新しい手続きを用意したためです。もう一度支払いを頼むと、続けられます。', FAILED: 'カードの停止や残り不足などの理由です。',
};
let p: Payment | undefined;
let w: Watch<Payment> | undefined;
/** 承認したことを会話に送れたか */
let told = false;

/** 今の状態を読み直すもの。承認を待つ間だけにする。番号を出した後のことは、お店の画面と、カードの利用の一覧で分かるので、ここは出した時点の記録として残す */
const live = (x: Payment) => x.result === 'NEEDS_APPROVAL';
/** 番号を出すまでの、銀行の判断を伝える画面 */
const app = start<Payment>('gekko-payment', (first) => {
  w?.stop();
  p = first; told = false;
  render();
  if (!live(p)) return;
  if (app.getHostCapabilities()?.serverTools) w = watch<Payment>(app, {
    first, read: { name: 'get_payment_state', arguments: { id: first.id! } },
    next: (x) => (live(x) ? 3000 : false), onReturn: live,
    draw: (x) => { p = x; render(); },
    context: (before, x) => (x.result === before.result ? undefined : `${x.shop}への ${money(x.amount)}の支払いの今の状態: ${TITLE[x.result]}。${x.number ? `取引番号は ${x.number}。` : ''}画面に表示済み。`),
    news: result,
    say: sayer(app), sent: (ok) => { told = ok; render(); }, trouble: trouble('支払いの状態を確かめられません。もう一度試しています。'),
  });
  else $('note').textContent = 'この環境では、画面から承認に進めません。PC の claude.ai で開いてください。';
});

function render() {
  const x = p!, paid = x.result === 'PAID';
  $('title').textContent = TITLE[x.result];
  $('shop').textContent = x.shop;
  bigMoney($('amount'), x.amount);
  $('still').hidden = paid || x.result === 'USED';
  $('still').textContent = live(x) || x.result === 'ISSUED' || x.result === 'APPROVED' ? 'まだお金は動いていません' : 'お金は動いていません';
  $('why').textContent = x.result === 'APPROVED' && told ? '承認したことを、この画面から会話に送りました。' : (x.reason ?? WHY[x.result] ?? '') + (live(x) && canSay(app) ? '承認すると、そのことをこの画面が会話に送り、支払いに進みます。' : '');
  for (const [k, v, text] of [['k1', 'at', x.at && `${dayLabel(x.at)} ${x.at.slice(11, 16)}`], ['k5', 'card', x.card], ['k2', 'left', x.remaining === undefined ? undefined : money(x.remaining)], ['k3', 'number', x.number], ['k6', 'points', x.points === undefined ? undefined : `${x.points.toLocaleString('ja-JP')} ポイント`]] as const) {
    $(k).hidden = $(v).hidden = !text;
    $(v).textContent = text ?? '';
  }
  $('rows').hidden = !x.at && x.remaining === undefined;
  const waiting = x.result === 'NEEDS_APPROVAL' && !!x.approveUrl;
  $('act').hidden = !waiting;
  $('phone').hidden = !waiting || !!x.phone;
  $('phone').onclick = () => void app.openLink({ url: new URL('/phone', x.approveUrl).href }).catch(() => {});
  $('note').textContent = !waiting ? '' : x.phone ? 'スマホの画面に通知しました。通知を押して承認すると、この画面が変わります。' : '下のボタンを押すと、承認のページが新しいタブで開きます。';
  const main = $<HTMLButtonElement>('main'), second = $<HTMLButtonElement>('second');
  main.disabled = second.disabled = false;
  main.textContent = x.phone ? '通知が届かないときは、別のタブで承認する' : '銀行のページで承認する';
  main.className = x.phone ? 'quiet' : '';
  main.onclick = () => void openApproval(app, x.approveUrl!);
  second.onclick = async () => {
    main.disabled = second.disabled = true;
    const why = await w!.act({ name: 'cancel_payment', arguments: { id: x.id! } }, { failed: '取りやめられませんでした。もう一度お試しください。' });
    main.disabled = second.disabled = false;
    if (why) $('error').textContent = why;
  };
}
/** 利用者が承認した後の結果。会話が止まらないように、事実だけを送る。FAILED は、承認の後にだけなる */
function result(before: Payment, x: Payment): string | undefined {
  if (before.result !== 'NEEDS_APPROVAL') return undefined;
  const what = `${x.shop}への ${money(x.amount)}の支払いを承認しました`;
  return x.result === 'APPROVED' ? what : x.result === 'FAILED' ? `${what}が、支払えませんでした` : undefined;
}
