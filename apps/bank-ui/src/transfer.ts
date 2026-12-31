import { watch, type Watch } from '@gekko/approval-watch';
import { $, bigMoney, canSay, dayLabel, money, openApproval, place, say, sayer, start, trouble, type Branch } from './host.ts';

type Status = 'PENDING' | 'DONE' | 'CANCELLED' | 'FAILED' | 'EXPIRED' | 'SUPERSEDED' | 'SENDING' | 'RETURNED';
interface Transfer {
  id: string; name: string; bank: string; last4: string; fromLast4: string; amount: number; fee: number;
  status: Status; doneAt?: string; balanceAfter?: number; approveUrl?: string;
  /** 相手と自分の口座番号の全桁。画面が今の状態を読んだときだけ届く。会話には送らない */
  number?: string; fromNumber?: string; branch?: Branch; fromBranch?: Branch;
  /** 候補にない、初めての相手か */
  first?: boolean;
  /** 「スマホ」の小窓が開いていて、通知が届くか */
  phone?: boolean;
}
const TITLE: Record<Status, string> = {
  PENDING: '振込の準備ができました', DONE: '振り込みました', CANCELLED: '取り消しました', FAILED: '振り込めませんでした', EXPIRED: '承認の期限が切れました', SUPERSEDED: 'この振込は使えません', SENDING: '届いたか確かめています', RETURNED: '届かずに戻りました',
};
const NOTE: Record<Status, string> = {
  PENDING: '', DONE: '', CANCELLED: 'お金は動いていません。', FAILED: '承認の時点で残高が足りないなどの理由で、実行できませんでした。お金は動いていません。',
  EXPIRED: 'お金は動いていません。もう一度用意すると、続けられます。', SUPERSEDED: '新しい手続きを用意したので、こちらは承認できません。お金は動いていません。',
  SENDING: '残高から引き、相手の銀行に送りました。届いたかを確かめています。届かなければ、口座に戻します。', RETURNED: '相手の銀行で入金できなかったため、全額を口座に戻しました。',
};
let t: Transfer | undefined;
let known = false; // サーバーで今の状態を確かめたか
let w: Watch<Transfer> | undefined;

const app = start<Transfer>('gekko-transfer', (first) => {
  w?.stop();
  t = first; known = false;
  // 会話を開き直すと、最初の結果から描き直される。今の状態を読むまで、ボタンは出さない
  render();
  if (app.getHostCapabilities()?.serverTools) w = watch<Transfer>(app, {
    first, read: { name: 'get_transfer', arguments: { id: first.id } },
    next: (x) => (x.status === 'PENDING' || x.status === 'SENDING' ? 3000 : false),
    draw: (x) => { t = x; known = true; render(); },
    context: (before, x) => (x.status === before.status ? undefined : `${who(x)}への ${money(x.amount)} の振込: ${TITLE[x.status]}。画面に表示済み。`),
    news: result,
    // 届いたかの確認はふつうすぐ済むので、確かめ始めた直後は送らずに、次の回まで待つ
    hold: (before, x) => x.status === 'SENDING' && before.status !== 'SENDING',
    say: sayer(app), trouble: trouble('振込の状態を確かめられません。もう一度試しています。'),
  });
  else $('note').textContent = 'この環境では、画面から承認に進めません。PC の claude.ai で開いてください。';
});

function button(id: 'main' | 'second', label: string | undefined, act?: () => void) {
  const b = $<HTMLButtonElement>(id);
  b.hidden = !label;
  b.textContent = label ?? '';
  b.disabled = false;
  b.onclick = act ?? null;
}
const who = (x: Transfer) => `${x.name} さん（${x.bank} ${x.branch ? `${x.branch.name} ` : ''}…${x.last4}）`;

/** 口座番号。全桁が届くまでは出さない。全桁を読めない環境と、古い振込でだけ、末尾 4 桁にする */
const digits = (full: string | undefined, last4: string) => full ?? (known || !app.getHostCapabilities()?.serverTools ? `…${last4}` : '');

function render() {
  if (!t) return;
  const x = t, done = x.status === 'DONE';
  $('title').textContent = known ? TITLE[x.status] : '振込';
  bigMoney($('amount'), x.amount);
  $('way').className = `way${done ? ' done' : x.status === 'PENDING' || x.status === 'SENDING' ? '' : ' stopped'}`;
  $('way').setAttribute('aria-label', done ? `普通預金から ${x.name} さんへ届きました` : x.status === 'PENDING' ? `普通預金から ${x.name} さんへ、これから送ります` : x.status === 'SENDING' ? `普通預金から ${x.name} さんへ送り、届いたかを確かめています` : x.status === 'RETURNED' ? `${x.name} さんへは届かず、口座に戻りました` : `${x.name} さんへは送っていません`);
  $('me').textContent = 'あなた';
  $('you').textContent = x.name;
  $('bank').textContent = `${x.bank} ${place(x.branch)}`.trim();
  $('from').textContent = `${place(x.fromBranch)}普通預金\u00a0${digits(x.fromNumber, x.fromLast4)}`;
  $('number').textContent = digits(x.number, x.last4);
  $('k1').hidden = $('v1').hidden = !done || !x.doneAt;
  if (x.doneAt) $('v1').textContent = `${dayLabel(x.doneAt)} ${x.doneAt.slice(11, 16)}`;
  $('fee').textContent = money(x.fee);
  $('k3').hidden = $('v3').hidden = x.balanceAfter === undefined;
  if (x.balanceAfter !== undefined) $('v3').textContent = money(x.balanceAfter);
  const waiting = known && x.status === 'PENDING';
  $('still').hidden = !waiting;
  $('first').hidden = !waiting || !x.first;
  $('name').textContent = `${x.name} さん`;
  if (known) $('note').textContent = !waiting ? NOTE[x.status] : x.phone ? 'スマホの画面に通知しました。通知を押して承認すると、この画面が変わります。'
    : '下のボタンを押すと、承認のページが新しいタブで開きます。スマホの画面を登録して開いておくと、通知から承認できます。';
  if (waiting && canSay(app)) $('note').textContent += '承認すると、そのことをこの画面が会話に送ります。';
  $('phone').hidden = !waiting || !!x.phone;
  $('phone').onclick = () => void app.openLink({ url: new URL('/phone', x.approveUrl).href }).catch(() => {});
  const talk = canSay(app);
  if (!known) { button('main', undefined); button('second', undefined); return; }
  if (x.status === 'PENDING') {
    button('main', x.phone ? '通知が届かないときは、別のタブで承認する' : '銀行のページで承認する', () => void openApproval(app, x.approveUrl!));
    button('second', talk ? '修正する' : '取り消す', () => void revise());
  } else {
    // 済んだ振込は記録として残し、別の用件へ進むボタンは置かない
    button('main', undefined);
    button('second', !talk || done || x.status === 'SENDING' || x.status === 'SUPERSEDED' ? undefined : 'もう一度用意する', () => void say(app, `${who(x)}への ${money(x.amount)}の振込を、もう一度用意して`));
  }
  $('main').className = waiting && x.phone ? 'quiet' : '';
}

/** 利用者が承認した後の結果。会話の文が「まだ振り込まれていない」のまま終わらないように、事実だけを送る */
function result({ status: before }: Transfer, x: Transfer, unsent: string | undefined): string | undefined {
  const what = `${who(x)}への ${money(x.amount)}の振込`;
  if (before === 'PENDING') {
    if (x.status === 'DONE') return `${what}を承認し、振り込みました`;
    if (x.status === 'SENDING') return `${what}を承認しました。相手の銀行に届いたかは、銀行が確かめています`;
    if (x.status === 'RETURNED') return `${what}を承認しましたが、届かずに口座へ戻りました`;
    if (x.status === 'FAILED') return `${what}を承認しましたが、振り込めませんでした`;
  }
  if (before === 'SENDING') {
    // 途中の知らせをまだ送っていなければ、結果だけを 1 回で送る
    if (x.status === 'DONE') return unsent ? `${what}を承認し、振り込みました` : `${what}が、相手の銀行に届きました`;
    if (x.status === 'RETURNED') return unsent ? `${what}を承認しましたが、届かずに口座へ戻りました` : `${what}は、届かずに口座へ戻りました`;
  }
  return undefined;
}

async function revise() {
  const x = t!, buttons = [$<HTMLButtonElement>('main'), $<HTMLButtonElement>('second')];
  for (const b of buttons) b.disabled = true;
  // 取り消しと承認が重なり、振込が先に済んでいたときは、直す話に進まない
  const why = await w!.act({ name: 'cancel_transfer', arguments: { id: x.id } }, { failed: '-', say: (after) => (after.status === 'CANCELLED' ? `${who(x)}への ${money(x.amount)} の振込を直したい` : undefined) });
  for (const b of buttons) b.disabled = false;
  if (why) $('error').textContent = '取り消せませんでした。もう一度お試しください。';
}
