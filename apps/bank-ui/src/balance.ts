import { $, bigMoney, dayLabel, money, sayButton, signed, start } from './host.ts';

interface Balance {
  last4: string; balance: number; asOf: string; in: number; out: number;
  days: { day: string; balance: number }[]; topDeposit?: { day: string; category: string };
}
const TOP = 8, BOTTOM = 92;

start<Balance>('gekko-balance', (b, app) => {
  $('title').textContent = `普通預金 …${b.last4}`;
  bigMoney($('balance'), b.balance);
  $('asof').textContent = `${dayLabel(b.asOf)} ${b.asOf.slice(11, 16)} 時点`;
  $('in').textContent = signed(b.in);
  $('out').textContent = signed(-b.out);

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

  sayButton(app, 'transfer', '振り込みたい');
  sayButton(app, 'lines', '明細を見せて');
});
