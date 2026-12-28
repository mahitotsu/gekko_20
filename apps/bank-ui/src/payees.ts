import { $, canSay, el, say, start } from './host.ts';
import { icon } from './icons.ts';

interface Payee { payeeId: string; name: string; bank: string; last4: string }

start<{ payees: Payee[] }>('gekko-payees', (d, app) => {
  $('items').replaceChildren(...d.payees.map((p) => {
    const b = el('button') as HTMLButtonElement;
    const name = el('span');
    name.append(el('b', '', p.name), el('span', 'soft', `${p.bank} …${p.last4}`));
    b.append(icon('振込'), name, el('i', 'go'));
    b.disabled = !canSay(app);
    b.onclick = () => void say(app, `${p.name} さん（${p.bank} …${p.last4}）に振り込みたい`);
    const li = el('li');
    li.append(b);
    return li;
  }));
  if (!canSay(app)) $('error').textContent = '相手の名前と金額を、会話に入力してください。';
});
