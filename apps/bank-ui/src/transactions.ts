import { $, bigMoney, dayLabel, el, errorText, money, monthLabel, signed, start } from './host.ts';
import { icon } from './icons.ts';

interface Line { at: string; description: string; category: string; amount: number; balance: number }
type Direction = 'all' | 'in' | 'out';
interface Data {
  last4: string; month: string; months: string[]; direction: Direction; in: number; out: number; lines: Line[]; categories: { category: string; amount: number }[];
}
/** 会話の中に出す件数。残りは大きな画面で見せる */
const INLINE = 5;
const DIRECTIONS: [Direction, string][] = [['all', 'すべて'], ['in', '入金'], ['out', '出金']];

let data: Data | undefined;
let latest = 0;
const app = start<Data>('gekko-transactions', (d) => { data = d; render(); }, ['inline', 'fullscreen']);
const isFull = () => app.getHostContext()?.displayMode === 'fullscreen';
let wasFull = false;
app.addEventListener('hostcontextchanged', () => { if (isFull() !== wasFull) render(); });

function row(l: Line, full: boolean) {
  const li = el('li');
  const name = el('span', 't', l.description);
  name.append(el('span', 'soft', full ? l.category : `${Number(l.at.slice(5, 7))}/${Number(l.at.slice(8, 10))}・${l.category}`));
  const amount = el('span', 'a num', signed(l.amount));
  if (full) amount.append(el('span', 'soft', `残高 ${money(l.balance)}`));
  li.append(icon(l.category), name, amount);
  return li;
}
function group(lines: Line[], full: boolean) {
  const ul = el('ul');
  ul.append(...lines.map((l) => row(l, full)));
  return ul;
}
function pick(id: string, items: [string, string, string?][], now: string, choose: (v: string) => void) {
  const canSwitch = !!app.getHostCapabilities()?.serverTools;
  $(id).replaceChildren(...items.map(([value, text, spoken]) => {
    const b = el('button', '', text) as HTMLButtonElement;
    if (spoken) b.setAttribute('aria-label', spoken);
    b.setAttribute('aria-pressed', String(value === now));
    b.dataset.pick = `${id}-${value}`;
    b.disabled = !canSwitch && value !== now;
    b.onclick = () => { if (value !== now) choose(value); };
    return b;
  }));
}

/** 多い順に 4 つまで。残りは 1 つにまとめる */
function breakdown(d: Data) {
  const top = d.categories.slice(0, d.categories.length > 5 ? 4 : 5);
  const rest = d.categories.slice(top.length);
  if (!rest.length) return top;
  const other = top.findIndex((c) => c.category === 'その他');
  const sum = rest.reduce((s, c) => s + c.amount, 0) + (other >= 0 ? top.splice(other, 1)[0]!.amount : 0);
  return [...top, { category: 'その他', amount: sum }];
}

function render() {
  if (!data) return;
  const d = data, full = wasFull = isFull();
  document.body.classList.toggle('full', full);
  document.body.style.setProperty('--safe', `${app.getHostContext()?.safeAreaInsets?.bottom ?? 0}px`);
  $('title').textContent = full ? `普通預金 …${d.last4} の明細` : `${monthLabel(d.month)}の${d.direction === 'in' ? '入金' : d.direction === 'out' ? '出金' : ''}明細`;
  $('switches').hidden = !full;
  pick('months', d.months.map((m) => [m, monthLabel(m), `${m.slice(0, 4)}年${monthLabel(m)}`]), d.month, (m) => void change(m, d.direction));
  pick('directions', DIRECTIONS, d.direction, (x) => void change(d.month, x as Direction));

  const incoming = d.direction === 'in';
  $('totallabel').textContent = `${incoming ? '入金' : '出金'}の合計`;
  bigMoney($('total'), incoming ? d.in : d.out);
  const parts = breakdown(d);
  // 色は多い順に決め、「その他」だけはいつも灰色にする
  const color = (i: number) => `var(--c${parts[i]!.category === 'その他' ? 4 : Math.min(i, 3)})`;
  $('band').hidden = $('keys').hidden = parts.length === 0;
  $('band').setAttribute('aria-label', `${incoming ? '入金' : '出金'}の内訳。${parts.map((c) => `${c.category} ${money(c.amount)}`).join('、')}`);
  $('band').replaceChildren(...parts.map((c, i) => { const e = el('i'); e.style.cssText = `flex:${c.amount} 1 0;background:${color(i)}`; return e; }));
  $('keys').replaceChildren(...parts.map((c, i) => {
    const li = el('li'), mark = el('i');
    mark.style.background = color(i);
    li.append(mark, c.category, el('span', 'num', money(c.amount)));
    return li;
  }));

  $('none').hidden = d.lines.length > 0;
  $('none').textContent = d.direction === 'all' ? 'この月の明細はありません。' : `この月の${incoming ? '入金' : '出金'}はありません。`;
  if (full) {
    const days = new Map<string, Line[]>();
    for (const l of d.lines) days.set(l.at.slice(0, 10), [...(days.get(l.at.slice(0, 10)) ?? []), l]);
    $('lines').replaceChildren(...[...days].flatMap(([day, ls]) => [el('h2', '', dayLabel(day)), group(ls, true)]));
  } else $('lines').replaceChildren(group(d.lines.slice(0, INLINE), false));

  const all = $<HTMLButtonElement>('all');
  const more = d.lines.length > INLINE;
  const canGrow = !!app.getHostContext()?.availableDisplayModes?.includes('fullscreen');
  all.hidden = full || !canGrow;
  all.textContent = more ? `${d.lines.length}件をすべて見る` : 'ほかの月も見る';
  all.onclick = async () => {
    const r = await app.requestDisplayMode({ mode: 'fullscreen' }).catch(() => undefined);
    if (r?.mode !== 'fullscreen') $('error').textContent = '大きな画面を開けませんでした。続きは「残りの明細も教えて」と会話で聞けます。';
  };
  if (!full && !canGrow && more) $('error').textContent = `ほかに${d.lines.length - INLINE}件あります。会話で聞くと答えます。`;
}

async function change(month: string, direction: Direction) {
  const n = ++latest;
  const focused = (document.activeElement as HTMLElement | null)?.dataset.pick;
  $('error').textContent = '';
  try {
    const r = await app.callServerTool({ name: 'list_transactions', arguments: { month, direction } });
    if (n !== latest) return; // 続けて押されたときは、最後の選択だけを描く
    if (r.isError || !r.structuredContent) { $('error').textContent = errorText(r as any); return; }
    data = r.structuredContent as unknown as Data;
    render();
    if (focused) document.querySelector<HTMLElement>(`[data-pick="${focused}"]`)?.focus();
    // 画面で切り替えた月を Claude にも伝え、「この月は？」のような続きの質問に答えられるようにする
    if (app.getHostCapabilities()?.updateModelContext) {
      await app.updateModelContext({ content: [{ type: 'text', text: `利用者は画面で ${month} の明細を見ています。入金の合計 ${data.in}円、出金の合計 ${data.out}円。この月についての質問には、read_transactions で明細を調べて文字で答えてください。同じ画面をもう一度出す必要はありません。` }] }).catch(() => {});
    }
  } catch {
    if (n === latest) $('error').textContent = '明細を取得できませんでした。もう一度お試しください。';
  }
}
