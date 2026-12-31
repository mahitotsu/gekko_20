/** お店の画面。支払いの結果を、注文の側から伝える。操作はなく、出た時点の記録として残す */
import { $, bigMoney, el, money, start } from './host.ts';

type State = 'ACCEPTED' | 'ALREADY' | 'UNKNOWN' | 'DECLINED';
interface View { state: State; shop: string; items: { name: string; price: number; quantity: number }[]; amount: number; address: string; orderId: string }
const TEXT: Record<State, [title: string, why: string]> = {
  ACCEPTED: ['ご注文ありがとうございます', 'ご注文を受け付けました。代金は、発送のときに引き落とされます。'],
  ALREADY: ['このご注文は、受け付け済みです', '2 重には支払いません。'],
  UNKNOWN: ['お支払いを確かめています', 'ご注文は、まだ確定していません。'],
  DECLINED: ['お支払いできませんでした', 'お金は動いていません。理由は、カードを発行した銀行で確かめられます。'],
};
start<View>('kokage-order', (x) => {
  const [title, why] = TEXT[x.state];
  // SVG の要素には hidden の仕組みがないので、属性で切り替える
  $('check').toggleAttribute('hidden', x.state !== 'ACCEPTED');
  $('title').textContent = title;
  $('why').textContent = why;
  $('shop').textContent = x.shop;
  $('items').replaceChildren(...x.items.map((i) => {
    const li = el('li');
    li.append(el('span', '', `${i.name} × ${i.quantity}`), el('span', 'num', money(i.price * i.quantity)));
    return li;
  }));
  bigMoney($('amount'), x.amount);
  $('address').textContent = x.address;
  $('order').textContent = x.orderId;
});
