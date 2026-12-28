import { $, bigMoney, dayLabel, money, start } from './host.ts';

interface Payment { orderId?: string; number?: string; result: 'PAID' | 'UNCONFIRMED' | 'DECLINED'; shop: string; amount: number; at?: string; remaining?: number; reason?: string; already?: boolean }
const TITLE = { PAID: 'AI 用カードで支払いました', UNCONFIRMED: 'お店の確認を待っています', DECLINED: '支払いを断りました' };

/** その時の結果を記録として残す画面。後から変わらないので、読み直さない */
start<Payment>('gekko-payment', (p) => {
  $('title').textContent = p.already ? 'この注文は支払い済みです' : TITLE[p.result];
  $('shop').textContent = p.shop;
  bigMoney($('amount'), p.amount);
  $('still').hidden = p.result !== 'DECLINED';
  $('why').textContent = p.result === 'DECLINED' ? p.reason ?? '' : p.result === 'UNCONFIRMED' ? '引き落としは済みましたが、お店が受け取ったかを確かめられません。もう一度支払いを頼むと、2 重に払わずに完了します。'
    : p.already ? '2 重には引き落としていません。' : '';
  $('k1').hidden = $('at').hidden = !p.at;
  if (p.at) $('at').textContent = `${dayLabel(p.at)} ${p.at.slice(11, 16)}`;
  $('k2').hidden = $('left').hidden = p.remaining === undefined;
  if (p.remaining !== undefined) $('left').textContent = money(p.remaining);
  for (const [k, v, text] of [['k3', 'number', p.number], ['k4', 'order', p.orderId]] as const) {
    $(k).hidden = $(v).hidden = !text;
    $(v).textContent = text ?? '';
  }
  $('rows').hidden = !p.at && p.remaining === undefined && !p.orderId;
});
