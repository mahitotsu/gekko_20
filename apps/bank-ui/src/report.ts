import { watch, type Watch } from '@gekko/approval-watch';
import { $, bigMoney, canSay, dayLabel, el, money, sayer, start, trouble } from './host.ts';

type Status = 'DRAFT' | 'CANCELLED' | 'RECEIVED' | 'INVESTIGATING' | 'REFUNDED' | 'CLOSED' | 'WITHDRAWN';
interface Report {
  id: string; title: string; status: Status; number?: string; refund?: number;
  tx: { at: string; name: string; amount: number; where: string };
  story: string; rows: [string, string][]; notes: string[];
  history: { at: string; status: Status; message?: string }[];
  /** 画面に出していない、ほかの申し出の数 */
  more: number;
}
const TITLE: Record<Status, string> = {
  DRAFT: '申し出の内容', CANCELLED: '申し出をやめました', RECEIVED: '申し出を受け付けました', INVESTIGATING: '担当者が調べています', REFUNDED: '返金しました', CLOSED: '調査が終わりました', WITHDRAWN: '申し出を取り下げました',
};
/** 進んだ段階の数。取り下げたものと、申し出る前は出さない */
const STEP: Partial<Record<Status, number>> = { RECEIVED: 1, INVESTIGATING: 2, REFUNDED: 3, CLOSED: 3 };
const at = (x: string) => `${dayLabel(x)} ${x.slice(11, 16)}`;

let r: Report | undefined;
let known = false; // サーバーで今の状態を確かめたか
let w: Watch<Report> | undefined;

const app = start<Report>('gekko-report', (first) => {
  w?.stop();
  r = first; known = false;
  render();
  if (app.getHostCapabilities()?.serverTools) w = watch<Report>(app, {
    first, read: { name: 'get_report_state', arguments: { id: first.id } },
    accept: (next, now) => ({ ...next, more: now.more }),
    // 担当者の対応は急には進まないので、受け付けた後はゆっくり読み直す
    next: (x) => (STEP[x.status] === 3 || x.status === 'CANCELLED' || x.status === 'WITHDRAWN' ? false : x.status === 'DRAFT' ? 5000 : 15000),
    draw: (x) => { r = x; known = true; render(); },
    context: (before, x) => (x.status === before.status ? undefined : `${x.tx.name} ${money(x.tx.amount)} の申し出: ${TITLE[x.status]}。${x.number ? `受付番号は ${x.number}。` : ''}画面に表示済み。`),
    say: sayer(app), trouble: trouble('申し出の状態を確かめられません。もう一度試しています。'),
  });
  else if (first.status === 'DRAFT') $('error').textContent = 'この環境では、画面から申し出られません。PC の claude.ai で開いてください。';
});

const pairs = (id: string, xs: [string, string][]) => { $(id).hidden = !xs.length; $(id).replaceChildren(...xs.flatMap(([k, v]) => [el('dt', '', k), el('dd', '', v)])); };
function render() {
  if (!r) return;
  const x = r, step = STEP[x.status] ?? 0;
  // 会話を開き直すと、最初の結果から描き直される。今の状態を読むまで、申し出る前だとは言い切らない
  const draft = x.status === 'DRAFT';
  $('title').textContent = draft && !known ? '申し出' : TITLE[x.status];
  $('still').hidden = $('act').hidden = !draft || !known;
  $('note').hidden = $('act').hidden || !canSay(app);
  $('steps').hidden = !step;
  [...$('steps').children].forEach((e, i) => { e.className = `${i < step ? 'on' : ''}${i === step - 1 ? ' now' : ''}`; if (i === step - 1) e.setAttribute('aria-current', 'step'); else e.removeAttribute('aria-current'); });
  const last = x.history.findLast((h) => h.message);
  $('reply').hidden = !last;
  if (last) { $('from').textContent = `担当者からの連絡 ${at(last.at)}`; $('message').textContent = last.message!; }
  $('name').textContent = x.tx.name;
  bigMoney($('amount'), x.tx.amount);
  $('where').textContent = `${at(x.tx.at)}、${x.tx.where}`;
  pairs('facts', [['申し出の種類', x.title], ...(x.number ? [['受付番号', x.number] as [string, string], ['受付の日時', at(x.history[0]!.at)] as [string, string]] : []), ...(x.refund ? [['普通預金に戻した額', money(x.refund)] as [string, string]] : [])]);
  $('story').textContent = x.story;
  pairs('rows', x.rows);
  $('notes').hidden = !x.notes.length;
  $('notes').replaceChildren(...x.notes.map((n) => el('li', '', n)));
  $('more').hidden = !x.more;
  $('more').textContent = `ほかに ${x.more} 件の申し出があります。`;
}

async function press(name: 'submit_report' | 'cancel_report') {
  if (!w) return;
  const buttons = [$<HTMLButtonElement>('main'), $<HTMLButtonElement>('second')];
  for (const b of buttons) b.disabled = true;
  $('error').textContent = '';
  // 会話の文が「まだ申し出ていない」のまま終わらないように、事実だけを送る
  const why = await w.act({ name, arguments: { id: r!.id } }, { failed: '送れませんでした。もう一度お試しください。', say: (x) => (name === 'submit_report' && x.number ? `${x.tx.name} ${money(x.tx.amount)}の申し出をしました。受付番号は ${x.number} です` : undefined) });
  for (const b of buttons) b.disabled = false;
  if (why) $('error').textContent = why;
}
$('main').onclick = () => void press('submit_report');
$('second').onclick = () => void press('cancel_report');
