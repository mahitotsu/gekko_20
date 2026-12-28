import { $, canSay, el, say, start } from './host.ts';
import { icon } from './icons.ts';

const ITEMS: Record<string, { label: string; help: string; text: string }> = {
  balance: { label: '残高を見る', help: 'この1か月の動きも出します', text: '残高を見せて' },
  transactions: { label: '明細を見る', help: '何に使ったかが分かります', text: '明細を見せて' },
  transfer: { label: '振り込む', help: '承認はパスキーで行います', text: '振り込みたい' },
};

start<{ items: string[] }>('gekko-menu', (d, app) => {
  $('items').replaceChildren(...d.items.filter((k) => ITEMS[k]).map((k) => {
    const { label, help, text } = ITEMS[k]!;
    const b = el('button') as HTMLButtonElement;
    const name = el('span');
    name.append(el('b', '', label), el('span', 'soft', help));
    const pic = icon(k === 'balance' ? '残高' : '明細');
    if (k === 'transfer') pic.replaceChildren($<HTMLTemplateElement>('gecko').content.cloneNode(true));
    b.append(pic, name, el('i', 'go'));
    b.disabled = !canSay(app);
    b.onclick = () => void say(app, text);
    const li = el('li');
    li.append(b);
    return li;
  }));
  if (!canSay(app)) $('error').textContent = 'したいことを、会話に入力してください。';
});
