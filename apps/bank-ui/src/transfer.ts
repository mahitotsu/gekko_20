import { $, bigMoney, canSay, dayLabel, money, place, say, start, type Branch } from './host.ts';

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
let timer: ReturnType<typeof setTimeout> | undefined;
let checking = false;
const RETRY = '振込の状態を確かめられません。もう一度試しています。';
/** 会話にまだ送っていない、承認の結果 */
let news: string | undefined;

const app = start<Transfer>('gekko-transfer', (first) => {
  t = first; known = false; news = undefined;
  // 会話を開き直すと、最初の結果から描き直される。今の状態を読むまで、ボタンは出さない
  render();
  if (app.getHostCapabilities()?.serverTools) void check();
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
    button('main', x.phone ? '通知が届かないときは、別のタブで承認する' : '銀行のページで承認する', () => void approve());
    button('second', talk ? '修正する' : '取り消す', () => void revise());
  } else {
    // 済んだ振込は記録として残し、別の用件へ進むボタンは置かない
    button('main', undefined);
    button('second', !talk || done || x.status === 'SENDING' || x.status === 'SUPERSEDED' ? undefined : 'もう一度用意する', () => void say(app, `${who(x)}への ${money(x.amount)}の振込を、もう一度用意して`));
  }
  $('main').className = waiting && x.phone ? 'quiet' : '';
}

async function call(name: 'get_transfer' | 'cancel_transfer'): Promise<boolean> {
  const r = await app.callServerTool({ name, arguments: { id: t!.id } });
  if (r.isError || !r.structuredContent) return false;
  const next = r.structuredContent as unknown as Transfer;
  const changed = known && next.status !== t!.status;
  const redraw = !known || changed || next.phone !== t!.phone;
  if (changed) news = result(t!.status, next) ?? news;
  t = next; known = true;
  if (redraw) render();
  if (changed) await app.updateModelContext({ content: [{ type: 'text', text: `${who(t)}への ${money(t.amount)} の振込: ${TITLE[t.status]}。画面に表示済み。` }] }).catch(() => {});
  return true;
}

/** 利用者が承認した後の結果。会話の文が「まだ振り込まれていない」のまま終わらないように、事実だけを送る */
function result(before: Status, x: Transfer): string | undefined {
  const what = `${who(x)}への ${money(x.amount)}の振込`;
  if (before === 'PENDING') {
    if (x.status === 'DONE') return `${what}を承認し、振り込みました`;
    if (x.status === 'SENDING') return `${what}を承認しました。相手の銀行に届いたかは、銀行が確かめています`;
    if (x.status === 'RETURNED') return `${what}を承認しましたが、届かずに口座へ戻りました`;
    if (x.status === 'FAILED') return `${what}を承認しましたが、振り込めませんでした`;
  }
  if (before === 'SENDING') {
    // 途中の知らせをまだ送っていなければ、結果だけを 1 回で送る
    if (x.status === 'DONE') return news ? `${what}を承認し、振り込みました` : `${what}が、相手の銀行に届きました`;
    if (x.status === 'RETURNED') return news ? `${what}を承認しましたが、届かずに口座へ戻りました` : `${what}は、届かずに口座へ戻りました`;
  }
  return undefined;
}
async function tell() {
  const text = news;
  news = undefined;
  if (text && canSay(app)) await say(app, text);
}

async function check() {
  clearTimeout(timer);
  if (!t || checking || document.hidden) return;
  checking = true;
  const before = t.status;
  let ok = false;
  try { ok = await call('get_transfer'); } catch { /* 下で知らせ、次の回でもう一度試す */ } finally { checking = false; }
  if (!ok) $('error').textContent = RETRY;
  else if ($('error').textContent === RETRY) $('error').textContent = '';
  // 届いたかの確認はふつうすぐ済むので、確かめ始めた直後は送らずに、次の回まで待つ
  if (ok && !(t.status === 'SENDING' && before !== 'SENDING')) await tell();
  if (!ok || t.status === 'PENDING' || t.status === 'SENDING') timer = setTimeout(check, ok ? 3000 : 6000);
}

async function approve() {
  if (!t?.approveUrl) return;
  const r = await app.openLink({ url: t.approveUrl }).catch(() => ({ isError: true }));
  $('note').textContent = r.isError ? '銀行のページを開きませんでした。もう一度押すと開けます。' : '銀行のページで承認すると、この画面が変わります。';
}

async function revise() {
  const x = t!;
  $<HTMLButtonElement>('main').disabled = $<HTMLButtonElement>('second').disabled = true;
  try {
    if (!(await call('cancel_transfer'))) throw new Error();
  } catch {
    $<HTMLButtonElement>('main').disabled = $<HTMLButtonElement>('second').disabled = false;
    $('error').textContent = '取り消せませんでした。もう一度お試しください。';
    return;
  }
  // 取り消しと承認が重なり、振込が先に済んでいたときは、直す話に進まない
  if (t!.status === 'CANCELLED' && canSay(app)) await say(app, `${who(x)}への ${money(x.amount)} の振込を直したい`);
  else await tell();
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) void check(); });
