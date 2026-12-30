import { $, bigMoney, dayLabel, errorText, money, start } from './host.ts';

type Result = 'ISSUED' | 'PAID' | 'VOID' | 'DECLINED' | 'NEEDS_APPROVAL' | 'APPROVED' | 'CANCELLED' | 'EXPIRED' | 'SUPERSEDED' | 'FAILED';
interface Payment {
  /** 番号か、承認の手続きの目印。断られたものにはない */
  id?: string;
  orderId?: string; number?: string; result: Result; shop: string; amount: number; card?: string; at?: string; remaining?: number; reason?: string; points?: number;
  /** 画面が今の状態を読んだときだけ届く */
  approveUrl?: string; phone?: boolean;
}
const TITLE: Record<Result, string> = {
  ISSUED: 'お店からの請求を待っています', PAID: 'AI 用カードで支払いました', VOID: 'この番号は取り消されました', APPROVED: '支払いを承認しました', DECLINED: '支払いを断りました', NEEDS_APPROVAL: 'この支払いには承認が要ります',
  CANCELLED: '支払いをやめました', EXPIRED: '期限が切れました', SUPERSEDED: 'この支払いは承認できません', FAILED: '支払えませんでした',
};
const WHY: Partial<Record<Result, string>> = {
  ISSUED: 'このお店とこの金額にだけ、1 回使えるカード番号を Claude に渡しました。', APPROVED: '承認したことを Claude に伝えると、支払いに進みます。', NEEDS_APPROVAL: 'カードで決めた「1 件ごとの承認を求める額」を超えています。',
  EXPIRED: 'もう一度支払いを頼むと、続けられます。', SUPERSEDED: '新しい手続きを用意したためです。もう一度支払いを頼むと、続けられます。', FAILED: 'カードの停止や残り不足などの理由です。',
};
let p: Payment | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;
let checking = false;

/** まだ結果が出ていないもの */
const live = (x: Payment) => x.result === 'NEEDS_APPROVAL' || x.result === 'APPROVED' || x.result === 'ISSUED';
/** 支払いの結果を記録として残す画面。結果が出るまでは、今の状態を読み直す */
const app = start<Payment>('gekko-payment', (first) => {
  p = first;
  render();
  if (!live(p)) return;
  if (app.getHostCapabilities()?.serverTools) void check();
  else if (p.result === 'NEEDS_APPROVAL') $('note').textContent = 'この環境では、画面から承認に進めません。PC の claude.ai で開いてください。';
});

function render() {
  const x = p!, paid = x.result === 'PAID';
  $('title').textContent = TITLE[x.result];
  $('shop').textContent = x.shop;
  bigMoney($('amount'), x.amount);
  $('still').hidden = paid;
  $('still').textContent = live(x) ? 'まだお金は動いていません' : 'お金は動いていません';
  $('why').textContent = x.reason ?? WHY[x.result] ?? '';
  for (const [k, v, text] of [['k1', 'at', x.at && `${dayLabel(x.at)} ${x.at.slice(11, 16)}`], ['k5', 'card', x.card], ['k2', 'left', x.remaining === undefined ? undefined : money(x.remaining)], ['k3', 'number', x.number], ['k6', 'points', x.points === undefined ? undefined : `${x.points.toLocaleString('ja-JP')} ポイント`], ['k4', 'order', x.orderId]] as const) {
    $(k).hidden = $(v).hidden = !text;
    $(v).textContent = text ?? '';
  }
  $('rows').hidden = !x.at && x.remaining === undefined && !x.orderId;
  const waiting = x.result === 'NEEDS_APPROVAL' && !!x.approveUrl;
  $('act').hidden = !waiting;
  $('phone').hidden = !waiting || !!x.phone;
  $('phone').onclick = () => void app.openLink({ url: new URL('/phone', x.approveUrl).href }).catch(() => {});
  $('note').textContent = !waiting ? '' : x.phone ? 'スマホの画面に通知しました。通知を押して承認すると、この画面が変わります。' : '下のボタンを押すと、承認のページが新しいタブで開きます。';
  const main = $<HTMLButtonElement>('main'), second = $<HTMLButtonElement>('second');
  main.disabled = second.disabled = false;
  main.textContent = x.phone ? '通知が届かないときは、別のタブで承認する' : '銀行のページで承認する';
  main.className = x.phone ? 'quiet' : '';
  main.onclick = async () => {
    const r = await app.openLink({ url: x.approveUrl! }).catch(() => ({ isError: true }));
    $('note').textContent = r.isError ? '銀行のページを開きませんでした。もう一度押すと開けます。' : '銀行のページで承認すると、この画面が変わります。';
  };
  second.onclick = async () => {
    main.disabled = second.disabled = true;
    const why = await call('cancel_payment').catch(() => '取りやめられませんでした。もう一度お試しください。');
    if (why) { render(); $('error').textContent = why; }
  };
}
async function call(name: 'get_payment_state' | 'cancel_payment'): Promise<string | undefined> {
  const r = await app.callServerTool({ name, arguments: { id: p!.id! } });
  if (r.isError || !r.structuredContent) return errorText(r as Parameters<typeof errorText>[0]);
  const before = p!;
  p = r.structuredContent as unknown as Payment;
  if (JSON.stringify([before.result, before.approveUrl, before.phone]) !== JSON.stringify([p.result, p.approveUrl, p.phone])) render();
  if (p.result !== before.result) await app.updateModelContext({ content: [{ type: 'text', text: `${p.shop}への ${money(p.amount)}の支払いの今の状態: ${TITLE[p.result]}。${p.number ? `取引番号は ${p.number}。` : ''}画面に表示済み。` }] }).catch(() => {});
  return undefined;
}
async function check() {
  clearTimeout(timer);
  if (!p || !live(p) || checking || document.hidden) return;
  checking = true;
  let ok = false;
  try { ok = !(await call('get_payment_state')); } catch { /* 下で知らせ、次の回でもう一度試す */ } finally { checking = false; }
  $('error').textContent = ok ? '' : '支払いの状態を確かめられません。もう一度試しています。';
  if (!ok || live(p)) timer = setTimeout(check, ok ? 3000 : 6000);
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) void check(); });
