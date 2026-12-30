/**
 * 会話の中に出す画面。
 * claude.ai は、同じ URI の画面を控えから出すので、公開し直しても古い画面が残る。中身から作った文字を URI に入れ、変わったら別の画面として読ませる
 */
import { createHash } from 'node:crypto';
import { brand } from '../lib/brand.ts';
import { dress } from '../lib/look.ts';
import aiCardHtml from '../../../bank-ui/dist/ai-card.html';
import balanceHtml from '../../../bank-ui/dist/balance.html';
import caseHtml from '../../../bank-ui/dist/case.html';
import paymentHtml from '../../../bank-ui/dist/payment.html';
import reportHtml from '../../../bank-ui/dist/report.html';
import transactionsHtml from '../../../bank-ui/dist/transactions.html';
import transferHtml from '../../../bank-ui/dist/transfer.html';

const screen = (name: string, title: string, html: string) => ({ name, title, html, uri: `ui://${brand().id}/${name}.${createHash('sha256').update(html).digest('hex').slice(0, 10)}.html` });
const make = () => {
  const own = (id: string, title: string, html: string) => screen(id, title, dress(html));
  return {
    balance: own('balance', '残高', balanceHtml), transactions: own('transactions', '明細', transactionsHtml), transfer: own('transfer', '振込', transferHtml),
    aiCard: own('ai-card', 'AI 用カード', aiCardHtml), payment: own('payment', '利用のお知らせ', paymentHtml), report: own('report', '申し出', reportHtml),
    case: own('case', '担当者への引き継ぎ', caseHtml),
  };
};
const made = new Map<string, ReturnType<typeof make>>();
export function screens() {
  const { name } = brand();
  if (!made.has(name)) made.set(name, make());
  return made.get(name)!;
}
/** 前の公開のときの URI。古い会話を開いたときに、今の画面を返す */
export const screenOf = (uri: string) => Object.values(screens()).find((s) => new RegExp(`^ui://${brand().id}/${s.name}(\\.[0-9a-f]{10})?\\.html$`).test(uri));
