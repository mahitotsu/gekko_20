import { $, bigMoney, canSay, dayLabel, el, errorText, money, say, signed, start } from './host.ts';

type Status = 'PENDING' | 'CANCELLED' | 'FAILED' | 'EXPIRED' | 'SUPERSEDED' | 'ACTIVE' | 'STOPPED' | 'ENDED' | 'CLOSED';
interface Card {
  id: string; status: Status; total: number; perPayment: number; shops: string[]; lastDay: string; fromLast4: string; remaining?: number;
  uses: { at: string; description: string; amount: number }[];
  /** 画面が今の状態を読んだときだけ届く。口座番号の全桁は、会話には送らない */
  fromNumber?: string; waiting?: 'card' | 'resume'; phone?: boolean; approveUrl?: string;
}
const TITLE: Record<Status, string> = {
  PENDING: 'AI 用カードの準備ができました', CANCELLED: '取り消しました', FAILED: '発行できませんでした', EXPIRED: '承認の期限が切れました', SUPERSEDED: 'この発行は使えません',
  ACTIVE: 'AI 用カード', STOPPED: 'AI 用カード（停止中）', ENDED: 'AI 用カード（期限切れ）', CLOSED: 'AI 用カード（解約済み）',
};
const NOTE: Record<Status, string> = {
  PENDING: '', CANCELLED: 'お金は動いていません。', FAILED: '承認の時点で残高が足りないなどの理由で、発行できませんでした。お金は動いていません。', EXPIRED: 'お金は動いていません。もう一度用意すると、続けられます。',
  SUPERSEDED: '新しい手続きを用意したので、こちらは承認できません。お金は動いていません。', ACTIVE: '', STOPPED: '支払いはできません。残りのお金はカードに残っています。', ENDED: '支払いはできません。解約すると、残額が普通預金に戻ります。', CLOSED: '残額は普通預金に戻しました。',
};
let c: Card | undefined;
let known = false; // サーバーで今の状態を確かめたか
let closing = false; // 解約を、もう一度押して確かめているところか
let timer: ReturnType<typeof setTimeout> | undefined;
let checking = false;
const issued = (s: Status) => s === 'ACTIVE' || s === 'STOPPED' || s === 'ENDED' || s === 'CLOSED';

const app = start<Card>('gekko-ai-card', (first) => {
  c = first; known = closing = false;
  // 会話を開き直すと、最初の結果から描き直される。今の状態を読むまで、ボタンは出さない
  render();
  if (app.getHostCapabilities()?.serverTools) void check();
  else $('note').textContent = 'この環境では、画面から手続きに進めません。PC の claude.ai で開いてください。';
});

function button(id: 'main' | 'second', label?: string, act?: () => void) {
  const b = $<HTMLButtonElement>(id);
  b.hidden = !label;
  b.textContent = label ?? '';
  b.disabled = false;
  b.onclick = act ?? null;
}

function render() {
  if (!c) return;
  const x = c, live = issued(x.status), waiting = known && !!x.waiting;
  $('title').textContent = known ? TITLE[x.status] : 'AI 用カード';
  $('still').hidden = !(known && x.status === 'PENDING');
  const open = live && x.status !== 'CLOSED';
  $('label').textContent = open ? `残り（合計 ${money(x.total)}のうち）` : '合計の上限';
  bigMoney($('amount'), open ? x.remaining ?? 0 : x.total);
  $('meter').hidden = !open;
  $('meter').setAttribute('aria-label', `合計 ${money(x.total)}のうち、残り ${money(x.remaining ?? 0)}`);
  $('left').style.width = `${Math.min(100, ((x.remaining ?? 0) / x.total) * 100)}%`;
  $('body').classList.toggle('off', x.status !== 'ACTIVE');
  $('shops').textContent = x.shops.join('、');
  $('per').textContent = money(x.perPayment);
  $('until').textContent = `${dayLabel(x.lastDay)}まで`;
  // 引き落とし元は、承認の前に照らし合わせるためのもの
  $('k2').hidden = $('from').hidden = live;
  $('from').textContent = x.fromNumber ? `普通預金 ${x.fromNumber}` : known || !app.getHostCapabilities()?.serverTools ? `普通預金 …${x.fromLast4}` : '普通預金';
  $('limit').hidden = !(x.status === 'PENDING' || x.status === 'ACTIVE' || waiting);
  $('uses').hidden = !x.uses.length;
  $('uses').replaceChildren(...x.uses.map((u) => {
    const li = el('li'), name = el('span', 'n', `${u.description} `);
    name.append(el('span', 'soft', `${dayLabel(u.at)} ${u.at.slice(11, 16)}`));
    li.append(name, el('span', 'num', signed(u.amount)));
    return li;
  }));
  $('phone').hidden = !waiting || !!x.phone;
  $('phone').onclick = () => void app.openLink({ url: new URL('/phone', x.approveUrl).href }).catch(() => {});
  $('main').className = '';
  button('main'); button('second');
  if (!known) return;
  $('note').textContent = !waiting ? NOTE[x.status] : x.phone ? 'スマホの画面に通知しました。通知を押して承認すると、この画面が変わります。'
    : `${x.waiting === 'resume' ? '停止を解除するには、銀行のページで承認します。' : ''}下のボタンを押すと、承認のページが新しいタブで開きます。スマホの画面を登録して開いておくと、通知から承認できます。`;
  if (waiting) {
    button('main', x.phone ? '通知が届かないときは、別のタブで承認する' : '銀行のページで承認する', () => void approve());
    if (x.phone) $('main').className = 'quiet';
  }
  const close = () => button('second', closing ? '解約を確定する（元に戻せません）' : '解約して残額を戻す', () => { if (closing) void act('close_ai_card'); else { closing = true; render(); } });
  if (x.status === 'PENDING') button('second', canSay(app) ? '修正する' : '取り消す', () => void revise());
  else if (x.status === 'ACTIVE') { button('main', '停止する', () => void act('stop_ai_card')); $('main').className = 'sub'; close(); }
  else if (x.status === 'STOPPED') { if (!waiting) button('main', '停止を解除する', () => void resume()); close(); }
  else if (x.status === 'ENDED') close();
  else if (canSay(app) && x.status !== 'SUPERSEDED' && x.status !== 'CLOSED') button('second', 'もう一度用意する', () => void say(app, `AI 用カードを、合計 ${money(x.total)}、1 回 ${money(x.perPayment)}まで、${x.shops.join('と')}で、もう一度用意して`));
}

const shape = (x: Card) => JSON.stringify([x.status, x.waiting, x.phone, x.remaining, x.uses.length, x.approveUrl]);
async function call(name: 'get_card_state' | 'cancel_ai_card' | 'prepare_card_resume'): Promise<string | undefined> {
  const r = await app.callServerTool({ name, arguments: { id: c!.id } });
  if (r.isError || !r.structuredContent) return errorText(r as Parameters<typeof errorText>[0]);
  const next = r.structuredContent as unknown as Card;
  const changed = known && next.status !== c!.status;
  const redraw = !known || shape(next) !== shape(c!);
  c = next; known = true;
  if (changed) closing = false;
  if (redraw) render();
  if (changed) await app.updateModelContext({ content: [{ type: 'text', text: `AI 用カードの今の状態: ${c.status === 'ACTIVE' ? '使える' : TITLE[c.status]}。${issued(c.status) && c.status !== 'CLOSED' ? `残り ${money(c.remaining ?? 0)}。` : ''}画面に表示済み。` }] }).catch(() => {});
  return undefined;
}

async function check() {
  clearTimeout(timer);
  if (!c || checking || document.hidden) return;
  checking = true;
  let ok = false;
  try { ok = !(await call('get_card_state')); } catch { /* 下で知らせ、次の回でもう一度試す */ } finally { checking = false; }
  $('error').textContent = ok ? '' : 'カードの状態を確かめられません。もう一度試しています。';
  if (!ok || c.waiting) timer = setTimeout(check, ok ? 3000 : 6000);
}

/** ボタンを止めて実行し、失敗したら理由を出して戻す */
async function busy(f: () => Promise<string | undefined>, failed: string) {
  for (const id of ['main', 'second']) $<HTMLButtonElement>(id).disabled = true;
  $('error').textContent = '';
  const why = await f().catch(() => failed);
  if (why) { render(); $('error').textContent = why; }
  return !why;
}
const act = (name: 'stop_ai_card' | 'close_ai_card') => busy(async () => {
  // 古い会話に残った画面から、作り直した別のカードを止めないように、先に今の状態を確かめる
  const before = c!.status;
  const lost = await call('get_card_state');
  if (lost || c!.status !== before) return lost;
  const r = await app.callServerTool({ name, arguments: {} });
  return r.isError ? errorText(r as Parameters<typeof errorText>[0]) : call('get_card_state');
}, name === 'stop_ai_card' ? '停止できませんでした。もう一度お試しください。' : '解約できませんでした。もう一度お試しください。');

async function resume() {
  if (!(await busy(() => call('prepare_card_resume'), '用意できませんでした。もう一度お試しください。'))) return;
  if (!c!.phone) await approve();
  void check();
}
async function approve() {
  if (!c?.approveUrl) return;
  const r = await app.openLink({ url: c.approveUrl }).catch(() => ({ isError: true }));
  $('note').textContent = r.isError ? '銀行のページを開きませんでした。もう一度押すと開けます。' : '銀行のページで承認すると、この画面が変わります。';
}
async function revise() {
  // 取り消しと承認が重なり、先に発行されていたときは、直す話に進まない
  if (await busy(() => call('cancel_ai_card'), '取り消せませんでした。もう一度お試しください。') && c!.status === 'CANCELLED' && canSay(app)) await say(app, 'AI 用カードの条件を直したい');
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) void check(); });
