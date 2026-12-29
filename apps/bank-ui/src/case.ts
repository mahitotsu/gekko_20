import { $, el, start } from './host.ts';

interface Case { number: string; subject: string; story: string; open: string; report?: string; contact: { phone: string; hours: string; mail: string } }

const pairs = (id: string, xs: [string, string][]) => $(id).replaceChildren(...xs.flatMap(([k, v]) => [el('dt', '', k), el('dd', '', v)]));
// 渡した内容は後から変わらないので、読み直さない
start<Case>('gekko-case', (c) => {
  $('number').textContent = c.number;
  pairs('contact', [[`電話（${c.contact.hours}）`, c.contact.phone], ['メール', c.contact.mail]]);
  pairs('facts', [['用件', c.subject], ...(c.report ? [['関係する申し出', c.report] as [string, string]] : [])]);
  $('story').textContent = c.story;
  $('open').textContent = c.open;
});
