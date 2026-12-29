import { $, accountName, bigMoney, canSay, dayLabel, money, say, signed, start } from './host.ts';
import { canGrow, grow, inNote, isFull, linesView, outNote, type Totals } from './lines.ts';

interface Balance extends Totals {
  last4: string; balance: number; asOf: string;
  /** AI 用カードに取り分けてある額。カードがなければ届かない */
  aiCard?: number; aiCards?: number;
  days: { day: string; balance: number }[]; topDeposit?: { day: string; category: string };
}
const TOP = 8, BOTTOM = 92;

let last4 = '';
const app = start<Balance>('gekko-balance', (b) => {
  last4 = b.last4;
  void account.load();
  bigMoney($('balance'), b.balance);
  $('asof').textContent = `${dayLabel(b.asOf)} ${b.asOf.slice(11, 16)} 時点`;
  $('aicard').hidden = b.aiCard === undefined;
  if (b.aiCard !== undefined) $('aicard').textContent = `ほかに AI 用カード${(b.aiCards ?? 1) > 1 ? ` ${b.aiCards} 枚` : ''}に ${money(b.aiCard)}`;
  $('in').textContent = signed(b.in);
  $('out').textContent = signed(-b.out);
  $('innote').textContent = inNote(b);
  $('outnote').textContent = outNote(b);

  // 残高は次の入出金まで変わらないので、斜めに結ばず階段の線にする。右端にはヤモリの場所を空けてある
  const max = Math.max(...b.days.map((d) => d.balance)), min = Math.min(...b.days.map((d) => d.balance));
  const y = (n: number) => (max === min ? (TOP + BOTTOM) / 2 : BOTTOM - ((n - min) / (max - min)) * (BOTTOM - TOP));
  const x = (i: number) => (i / Math.max(b.days.length - 1, 1)) * 100;
  $('line').setAttribute('d', b.days.map((d, i) => (i ? `H${x(i)}V${y(d.balance)}` : `M0 ${y(d.balance)}`)).join(''));
  const last = y(b.days.at(-1)!.balance);
  $('dot').style.cssText = `left:${x(b.days.length - 1)}%;top:${last}px`;
  document.querySelector<SVGElement>('#chart .gecko')!.style.top = `${Math.min(Math.max(last - 22, 0), 58)}px`;
  $('first').textContent = dayLabel(b.days[0]!.day);
  $('today').style.right = '0';
  const at = b.topDeposit ? b.days.findIndex((d) => d.day === b.topDeposit!.day) : -1;
  const mark = $('mark');
  mark.textContent = b.topDeposit ? `${Number(b.topDeposit.day.slice(8))}日 ${b.topDeposit.category}` : '';
  // 印は入金の日の真下に置き、両端の日付に触れるときは、触れない所まで寄せる。幅が変わったときも置き直す
  const place = () => {
    const [first, today, chart, plot] = ['first', 'today', 'chart', 'plot'].map((id) => $(id).offsetWidth) as [number, number, number, number];
    const from = first + 12, to = chart - today - 12 - mark.offsetWidth;
    mark.style.left = `${Math.min(Math.max((x(at) / 100) * plot - mark.offsetWidth / 2, from), to)}px`;
    mark.style.visibility = at < 0 || to < from ? 'hidden' : '';
  };
  new ResizeObserver(place).observe($('chart'));
  $('chart').setAttribute('aria-label', `この1か月の残高の動き。${dayLabel(b.days[0]!.day)}は${money(b.days[0]!.balance)}、最も少ない日で${money(min)}、最も多い日で${money(max)}、今は${money(b.balance)}`);

  // 大きく開ける環境では、会話に何も足さずに、このカードのまま明細を見せる
  const opens = canGrow(app) && !!app.getHostCapabilities()?.serverTools;
  $('more').hidden = !opens && !canSay(app);
  $('more').onclick = async () => {
    if (!opens) return void say(app, '明細を見せて');
    if (!(await grow(app))) $('error').textContent = '大きな画面を開けませんでした。「明細を見せて」と入力してください。';
  };
  turn();
}, ['inline', 'fullscreen']);

const account = accountName(app, () => heading());
const view = linesView(app, account.text, () => isFull(app));
const heading = () => { $('title').textContent = `${account.text(last4)}${isFull(app) ? ' の明細' : ''}`; };
let wasFull = false;
/** 大きな表示では明細、会話の中では残高を見せる。開くたびに、明細を読み直す */
function turn() {
  const full = isFull(app);
  $('now').hidden = full;
  document.body.classList.toggle('full', full);
  heading();
  if (!full) $('detail').hidden = true;
  if (full && !wasFull) {
    $('detail').hidden = true;
    $('wait').hidden = false;
    void view.load().then(() => { $('wait').hidden = true; if (isFull(app) && !$('error').textContent) $('detail').hidden = false; });
  }
  if (!full) $('error').textContent = '';
  wasFull = full;
}
app.addEventListener('hostcontextchanged', () => { if (last4 && isFull(app) !== wasFull) turn(); });
