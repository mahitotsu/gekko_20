import { $, bigMoney, canSay, dayLabel, el, errorText, money, place, say, signed, start, type Branch } from './host.ts';

type PlanStatus = 'PENDING' | 'CANCELLED' | 'FAILED' | 'EXPIRED' | 'SUPERSEDED';
type CardStatus = 'PLANNED' | 'ACTIVE' | 'STOPPED' | 'ENDED' | 'CLOSED';
interface Card {
  id: string; name: string; status: CardStatus; total: number; perPayment: number; approveOver?: number; approveText: string; shops: string[]; lastDay: string; remaining?: number;
  /** 残りから押さえているが、まだ引き落としていない額 */
  held?: number;
  /** held は、2 段階に分ける前の結果にはない */
  uses: { at: string; description: string; amount: number; held?: boolean }[];
}
/** PLAN は、まとめて発行する手続き。LIVE は、発行したカードの今の状態で、1 枚なら操作でき、複数なら一覧にする */
interface View {
  id: string; phase: 'PLAN' | 'LIVE'; status?: PlanStatus; cards: Card[]; fromLast4: string; note: string;
  /** 画面が今の状態を読んだときだけ届く。口座番号の全桁は、会話には送らない */
  fromNumber?: string; fromBranch?: Branch; waiting?: 'card' | 'resume'; phone?: boolean; approveUrl?: string;
}
/** 1 枚しか持てなかったころの結果。古い会話に残っている */
type Old = Omit<Card, 'status' | 'name' | 'approveText'> & { status: PlanStatus | CardStatus; fromLast4: string };
const modern = (x: View | Old): View => {
  if ('cards' in x) return x;
  const live = ['ACTIVE', 'STOPPED', 'ENDED', 'CLOSED'].includes(x.status);
  const card: Card = { ...x, name: x.shops.join('、'), approveText: '求めない', status: live ? x.status as CardStatus : 'PLANNED' };
  return { id: x.id, phase: live ? 'LIVE' : 'PLAN', status: live ? undefined : x.status as PlanStatus, cards: [card], fromLast4: x.fromLast4, note: '' };
};
const PLAN_TITLE: Record<PlanStatus, string> = { PENDING: 'AI 用カードの準備ができました', CANCELLED: '取り消しました', FAILED: '発行できませんでした', EXPIRED: '承認の期限が切れました', SUPERSEDED: 'この発行は使えません' };
const PLAN_NOTE: Record<PlanStatus, string> = {
  PENDING: '', CANCELLED: 'お金は動いていません。', FAILED: '残高が足りない、同じお店のカードがほかにあるなどの理由で、発行できませんでした。お金は動いていません。', EXPIRED: 'お金は動いていません。もう一度用意すると、続けられます。',
  SUPERSEDED: '新しい手続きを用意したので、こちらは承認できません。お金は動いていません。',
};
const STATE: Record<CardStatus, string> = { PLANNED: '', ACTIVE: '', STOPPED: '停止中', ENDED: '期限切れ', CLOSED: '解約済み' };
const CARD_NOTE: Record<CardStatus, string> = { PLANNED: '', ACTIVE: '', STOPPED: '支払いはできません。残りのお金はカードに残っています。', ENDED: '支払いはできません。解約すると、残額が普通預金に戻ります。', CLOSED: '残額は普通預金に戻しました。' };
let c: View | undefined;
let known = false; // サーバーで今の状態を確かめたか
let closing = false; // 解約を、もう一度押して確かめているところか
let timer: ReturnType<typeof setTimeout> | undefined;
let checking = false;
const RETRY = 'カードの状態を確かめられません。もう一度試しています。';
/** 会話にまだ送っていない、承認の結果 */
let news: string | undefined;

const app = start<View | Old>('gekko-ai-card', (first) => {
  c = modern(first); known = closing = false; news = undefined;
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
const sum = (f: (x: Card) => number) => c!.cards.reduce((n, x) => n + f(x), 0);
const left = (x: Card) => x.remaining ?? 0;
function meter(e: HTMLElement, remaining: number, total: number) {
  e.setAttribute('aria-label', `合計 ${money(total)}のうち、残り ${money(remaining)}`);
  (e.firstElementChild as HTMLElement).style.width = `${Math.min(100, (remaining / total) * 100)}%`;
}
/** 1 枚分の囲み。発行の前は条件、一覧では残りを出す。呼び名の用途は銀行が守れないので、お店の名前を必ず添える */
function block(x: Card, plan: boolean) {
  const e = el('section', `card${plan || x.status === 'ACTIVE' ? '' : ' off'}`), top = el('div', 'top'), shops = el('div', 'shops', '');
  top.append(el('span', '', x.name), el('span', 'num', plan ? money(x.total) : `残り ${money(left(x))}`));
  shops.append(el('span', 'soft', '使えるお店'), x.shops.join('、'));
  if (plan) {
    const dl = el('dl');
    for (const [k, v] of [['1 回の上限', money(x.perPayment)], ['1 件ごとの承認', x.approveText], ['使える期限', `${dayLabel(x.lastDay)}まで`]] as const) dl.append(el('dt', '', k), el('dd', '', v));
    e.append(top, shops, dl);
    return e;
  }
  const bar = el('div', 'meter'), foot = el('div', 'foot soft');
  bar.setAttribute('role', 'img'); bar.append(el('i')); meter(bar, left(x), x.total);
  foot.append(el('span', '', `合計 ${money(x.total)}のうち`), el('span', x.status === 'ACTIVE' ? '' : 'state', STATE[x.status] || `${dayLabel(x.lastDay)}まで`));
  e.append(top, bar, shops, foot);
  return e;
}

function render() {
  if (!c) return;
  const x = c, plan = x.phase === 'PLAN', many = !plan && x.cards.length > 1, one = !plan && !many ? x.cards[0]! : undefined, waiting = known && !!x.waiting;
  const state = one && STATE[one.status];
  $('title').textContent = plan ? (known ? PLAN_TITLE[x.status!] : 'AI 用カード') : one ? `AI 用カード「${one.name}」${state ? `（${state}）` : ''}` : `AI 用カード ${x.cards.length} 枚`;
  $('still').hidden = !(known && plan && x.status === 'PENDING');
  const open = !plan && !x.cards.every((y) => y.status === 'CLOSED');
  $('label').textContent = open ? `${many ? '全部の残り' : '残り'}（合計 ${money(sum((y) => (y.status === 'CLOSED' ? 0 : y.total)))}のうち）` : plan && x.cards.length > 1 ? `合計（${x.cards.length} 枚）` : '合計の上限';
  bigMoney($('amount'), open ? sum(left) : sum((y) => y.total));
  $('meter').hidden = !(open && one);
  if (one) meter($('meter'), left(one), one.total);
  $('body').classList.toggle('off', !!one && one.status !== 'ACTIVE');
  $('cards').hidden = !!one;
  $('cards').replaceChildren(...(one ? [] : x.cards.map((y) => block(y, plan))));
  $('one').hidden = !one;
  $('held').hidden = !one?.held;
  $('held').textContent = one?.held ? `未確定の ${money(one.held)}は、お店が発送すると引き落とされます。残りからは、もう引いてあります。` : '';
  if (one) {
    $('shops').textContent = one.shops.join('、');
    $('per').textContent = money(one.perPayment);
    $('ask').textContent = one.approveText;
    $('until').textContent = `${dayLabel(one.lastDay)}まで`;
  }
  // 引き落とし元は、承認の前に照らし合わせるためのもの
  $('source').hidden = !plan;
  $('from').textContent = x.fromNumber ? `${place(x.fromBranch)}普通預金\u00a0${x.fromNumber}` : known || !app.getHostCapabilities()?.serverTools ? `普通預金\u00a0…${x.fromLast4}` : '普通預金';
  $('limit').textContent = x.note;
  $('limit').hidden = !x.note || !((plan && x.status === 'PENDING') || x.cards.some((y) => y.status === 'ACTIVE') || waiting);
  const uses = one?.uses ?? [];
  $('uses').hidden = !uses.length;
  $('uses').replaceChildren(...uses.map((u) => {
    const li = el('li'), name = el('span', 'n', `${u.description} `);
    name.append(el('span', 'soft', `${dayLabel(u.at)} ${u.at.slice(11, 16)}${u.held === undefined || u.amount > 0 ? '' : u.held ? '・未確定' : '・確定'}`));
    li.append(name, el('span', 'num', signed(u.amount)));
    return li;
  }));
  $('phone').hidden = !waiting || !!x.phone;
  $('phone').onclick = () => void app.openLink({ url: new URL('/phone', x.approveUrl).href }).catch(() => {});
  $('main').className = '';
  button('main'); button('second');
  if (!known) return;
  const active = x.cards.filter((y) => y.status === 'ACTIVE');
  $('note').textContent = waiting ? (x.phone ? 'スマホの画面に通知しました。通知を押して承認すると、この画面が変わります。'
    : `${x.waiting === 'resume' ? '停止を解除するには、銀行のページで承認します。' : ''}下のボタンを押すと、承認のページが新しいタブで開きます。スマホの画面を登録して開いておくと、通知から承認できます。`)
    : plan ? PLAN_NOTE[x.status!] : one ? CARD_NOTE[one.status] : '1 枚だけの利用を見る、停止を解除する、解約するときは、カードの名前を会話で伝えてください。';
  if (waiting && canSay(app)) $('note').textContent += '承認すると、そのことをこの画面が会話に送ります。';
  if (waiting) {
    button('main', x.phone ? '通知が届かないときは、別のタブで承認する' : '銀行のページで承認する', () => void approve());
    if (x.phone) $('main').className = 'quiet';
  }
  const stop = (label: string) => { button('main', label, () => void change('stop', active)); $('main').className = 'sub'; };
  const close = () => button('second', closing ? '解約を確定する（元に戻せません）' : '解約して残額を戻す', () => { if (closing) void change('close', [one!]); else { closing = true; render(); } });
  if (plan) {
    if (x.status === 'PENDING') button('second', canSay(app) ? '修正する' : '取り消す', () => void revise());
    else if (canSay(app) && x.status !== 'SUPERSEDED') button('second', 'もう一度用意する', () => void say(app, `AI 用カードを、もう一度用意して。${x.cards.map((y) => `「${y.name}」は${y.shops.join('と')}で合計 ${money(y.total)}、1 回 ${money(y.perPayment)}まで、1 件ごとの承認は${y.approveText}`).join('。')}`));
  } else if (many) { if (active.length) stop('すべて停止する'); }
  else if (one!.status === 'ACTIVE') { stop('停止する'); close(); }
  else if (one!.status === 'STOPPED') { if (!waiting) button('main', '停止を解除する', () => void resume()); close(); }
  else if (one!.status === 'ENDED') close();
}

const summary = (x: View) => x.phase + (x.status ?? '') + x.cards.map((y) => y.status).join();
const shape = (x: View) => JSON.stringify([summary(x), x.waiting, x.phone, x.cards.map((y) => [y.remaining, y.held, y.uses.map((u) => [u.at, u.held])]), x.approveUrl]);
async function call(name: string, more: object = {}): Promise<string | undefined> {
  const r = await app.callServerTool({ name, arguments: { id: c!.id, ...more } });
  if (r.isError || !r.structuredContent) return errorText(r as Parameters<typeof errorText>[0]);
  // 発行が済んだ後も、手続きの ID のままで読み直せるので、ID は変えない
  const next = { ...(r.structuredContent as unknown as View), id: c!.id };
  const changed = known && summary(next) !== summary(c!);
  const redraw = !known || shape(next) !== shape(c!);
  if (changed) news = result(c!, next) ?? news;
  c = next; known = true;
  if (changed) closing = false;
  if (redraw) render();
  if (changed) await app.updateModelContext({ content: [{ type: 'text', text: `AI 用カードの今の状態: ${next.phase === 'PLAN' ? PLAN_TITLE[next.status!] : next.cards.map((y) => `「${y.name}」は${STATE[y.status] || '使える'}${y.status === 'CLOSED' ? '' : `、残り ${money(left(y))}`}`).join('。')}。画面に表示済み。` }] }).catch(() => {});
  return undefined;
}

/** 利用者が承認した後の結果。会話の文が「まだ発行していない」のまま終わらないように、事実だけを送る */
function result(before: View, x: View): string | undefined {
  const names = x.cards.map((y) => `「${y.name}」`).join('');
  if (before.phase === 'PLAN' && before.status === 'PENDING') {
    if (x.phase === 'LIVE') return `AI 用カード${names}を承認し、発行しました`;
    if (x.status === 'FAILED') return `AI 用カード${names}を承認しましたが、発行できませんでした`;
  }
  if (before.waiting === 'resume' && x.cards[0]!.status === 'ACTIVE') return `AI 用カード${names}の停止の解除を承認し、使えるようになりました`;
  return undefined;
}
async function tell() {
  const text = news;
  news = undefined;
  if (text && canSay(app)) await say(app, text);
}

async function check() {
  clearTimeout(timer);
  if (!c || checking || document.hidden) return;
  checking = true;
  let ok = false;
  try { ok = !(await call('get_card_state')); } catch { /* 下で知らせ、次の回でもう一度試す */ } finally { checking = false; }
  if (!ok) $('error').textContent = RETRY;
  else if ($('error').textContent === RETRY) $('error').textContent = '';
  if (ok) await tell();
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
/** 画面に出ているカードだけを、ID で指して変える。作り直した別のカードには触れない */
const change = (action: 'stop' | 'close', cards: Card[]) => busy(() => call('change_card', { cards: cards.map((x) => x.id), action }), action === 'stop' ? '停止できませんでした。もう一度お試しください。' : '解約できませんでした。もう一度お試しください。');

async function resume() {
  if (!(await busy(() => call('prepare_card_resume', { card: c!.cards[0]!.id }), '用意できませんでした。もう一度お試しください。'))) return;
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
  else await tell();
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) void check(); });
