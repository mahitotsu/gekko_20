import { $, money, monthLabel, signed, start } from './host.ts';

interface Balance { last4: string; balance: number; asOf: string; month: string; in: number; out: number }

start<Balance>('gekko-balance', (b, app) => {
  $('account').textContent = `普通預金 …${b.last4} の残高`;
  $('balance').textContent = money(b.balance);
  const [, m, d, h, min] = b.asOf.match(/^\d+-(\d+)-(\d+)T(\d+):(\d+)/)!;
  $('asof').textContent = `${Number(m)}月${Number(d)}日 ${h}:${min} 時点`;
  $('inlabel').textContent = `${monthLabel(b.month)}の入金`;
  $('outlabel').textContent = `${monthLabel(b.month)}の出金`;
  $('in').textContent = b.in ? signed(b.in) : '0円';
  $('out').textContent = b.out ? signed(-b.out) : '0円';
  // 会話に頼んで明細を出す。発言を送れないホストでは、押せないボタンを見せない
  const button = $<HTMLButtonElement>('lines');
  button.hidden = !app.getHostCapabilities()?.message;
  button.onclick = async () => {
    button.disabled = true;
    const r = await app.sendMessage({ role: 'user', content: [{ type: 'text', text: '明細を見せて' }] }).catch(() => ({ isError: true }));
    button.disabled = false;
    $('error').textContent = r.isError ? '会話に送れませんでした。「明細を見せて」と入力してください。' : '';
  };
});
