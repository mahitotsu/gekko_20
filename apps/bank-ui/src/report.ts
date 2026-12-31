import { $, bigMoney, canSay, dayLabel, el, errorText, money, say, start } from './host.ts';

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
let timer: ReturnType<typeof setTimeout> | undefined;
let busy = false;
const RETRY = '申し出の状態を確かめられません。もう一度試しています。';

const app = start<Report>('gekko-report', (first) => {
  r = first; known = false;
  render();
  if (app.getHostCapabilities()?.serverTools) void check();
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

async function call(name: 'get_report_state' | 'submit_report' | 'cancel_report'): Promise<string | undefined> {
  const a = await app.callServerTool({ name, arguments: { id: r!.id } });
  if (a.isError || !a.structuredContent) return errorText(a as Parameters<typeof errorText>[0]);
  const next = a.structuredContent as unknown as Report, changed = known && next.status !== r!.status;
  r = { ...next, more: r!.more }; known = true;
  render();
  if (changed) await app.updateModelContext({ content: [{ type: 'text', text: `${r.tx.name} ${money(r.tx.amount)} の申し出: ${TITLE[r.status]}。${r.number ? `受付番号は ${r.number}。` : ''}画面に表示済み。` }] }).catch(() => {});
  return undefined;
}

async function check() {
  clearTimeout(timer);
  if (!r || busy || document.hidden) return;
  busy = true;
  let bad: string | undefined;
  try { bad = await call('get_report_state'); } catch { bad = '-'; } finally { busy = false; }
  if (bad) $('error').textContent = RETRY;
  else if ($('error').textContent === RETRY) $('error').textContent = '';
  // 担当者の対応は急には進まないので、受け付けた後はゆっくり読み直す
  if (bad || STEP[r.status] !== 3 && r.status !== 'CANCELLED' && r.status !== 'WITHDRAWN') timer = setTimeout(check, bad ? 6000 : r.status === 'DRAFT' ? 5000 : 15000);
}

async function press(name: 'submit_report' | 'cancel_report') {
  if (busy) return void setTimeout(() => press(name), 200);
  busy = true;
  const buttons = [$<HTMLButtonElement>('main'), $<HTMLButtonElement>('second')];
  for (const b of buttons) b.disabled = true;
  let bad: string | undefined;
  try { bad = await call(name); } catch { bad = '送れませんでした。もう一度お試しください。'; }
  for (const b of buttons) b.disabled = false;
  busy = false;
  $('error').textContent = bad ?? '';
  if (bad) return;
  // 会話の文が「まだ申し出ていない」のまま終わらないように、事実だけを送る
  if (name === 'submit_report' && r!.number && canSay(app)) await say(app, `${r!.tx.name} ${money(r!.tx.amount)}の申し出をしました。受付番号は ${r!.number} です`);
  clearTimeout(timer);
  timer = setTimeout(check, 15000);
}
$('main').onclick = () => void press('submit_report');
$('second').onclick = () => void press('cancel_report');
document.addEventListener('visibilitychange', () => { if (!document.hidden) void check(); });
