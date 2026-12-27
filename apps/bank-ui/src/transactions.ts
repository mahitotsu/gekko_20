import { $, errorText, money, monthLabel, signed, start } from './host.ts';

interface Line { at: string; description: string; category: string; amount: number; balance: number }
interface Data { last4: string; month: string; months: string[]; direction: 'all' | 'in' | 'out'; in: number; out: number; lines: Line[] }

const PAGE = 10;
let latest = 0;

const el = (tag: string, cls: string, text: string) => {
  const e = document.createElement(tag);
  e.className = cls; e.textContent = text;
  return e;
};
function row(l: Line) {
  const li = document.createElement('li');
  li.append(
    el('span', 'd num', `${Number(l.at.slice(5, 7))}/${Number(l.at.slice(8, 10))}`), el('span', 't', l.description), el('span', 'a num', signed(l.amount)),
    el('span', 'c soft', l.category), el('span', 'b soft num', `残高 ${money(l.balance)}`),
  );
  return li;
}

const app = start<Data>('gekko-transactions', render);

function render(d: Data) {
  const kind = d.direction === 'in' ? '入金の明細' : d.direction === 'out' ? '出金の明細' : '明細';
  $('account').textContent = `普通預金 …${d.last4} の${kind}`;
  $('in').textContent = d.in ? signed(d.in) : '0円';
  $('out').textContent = d.out ? signed(-d.out) : '0円';
  const canSwitch = !!app.getHostCapabilities()?.serverTools;
  $('months').replaceChildren(...d.months.map((m) => {
    const b = document.createElement('button');
    b.textContent = monthLabel(m);
    b.setAttribute('aria-label', `${m.slice(0, 4)}年${monthLabel(m)}`);
    b.setAttribute('aria-pressed', String(m === d.month));
    b.dataset.month = m;
    b.disabled = !canSwitch && m !== d.month;
    b.onclick = () => { if (m !== d.month) void change(m, d.direction); };
    return b;
  }));
  $('none').hidden = d.lines.length > 0;
  $('lines').hidden = d.lines.length === 0;
  let shown = 0;
  $('lines').replaceChildren();
  const more = $<HTMLButtonElement>('more');
  const add = () => {
    const rows = d.lines.slice(shown, shown + PAGE).map(row);
    $('lines').append(...rows);
    shown += rows.length;
    more.hidden = shown >= d.lines.length;
    more.textContent = `さらに表示（残り${d.lines.length - shown}件）`;
  };
  more.onclick = add;
  add();
}

async function change(month: string, direction: Data['direction']) {
  const n = ++latest;
  $('error').textContent = '';
  try {
    const r = await app.callServerTool({ name: 'list_transactions', arguments: { month, direction } });
    if (n !== latest) return; // 続けて押されたときは、最後の月だけを描く
    if (r.isError || !r.structuredContent) { $('error').textContent = errorText(r as any); return; }
    const d = r.structuredContent as unknown as Data;
    render(d);
    document.querySelector<HTMLElement>(`[data-month="${month}"]`)?.focus();
    // 画面で切り替えた月を Claude にも伝え、「この月は？」のような続きの質問に答えられるようにする
    if (app.getHostCapabilities()?.updateModelContext) {
      await app.updateModelContext({ content: [{ type: 'text', text: `利用者は画面で ${month} の明細を見ています。入金の合計 ${d.in}円、出金の合計 ${d.out}円。この月についての質問には、read_transactions で明細を調べて文字で答えてください。同じ画面をもう一度出す必要はありません。` }] }).catch(() => {});
    }
  } catch {
    if (n === latest) $('error').textContent = '明細を取得できませんでした。もう一度お試しください。';
  }
}
