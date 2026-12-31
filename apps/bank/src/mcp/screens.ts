/** 銀行が会話の中に出す画面 */
import { brand } from '../lib/brand.ts';
import { dress } from '../lib/look.ts';
import { screen } from '../lib/screen.ts';
import aiCardHtml from '../../../bank-ui/dist/ai-card.html';
import balanceHtml from '../../../bank-ui/dist/balance.html';
import caseHtml from '../../../bank-ui/dist/case.html';
import paymentHtml from '../../../bank-ui/dist/payment.html';
import reportHtml from '../../../bank-ui/dist/report.html';
import transactionsHtml from '../../../bank-ui/dist/transactions.html';
import transferHtml from '../../../bank-ui/dist/transfer.html';

const make = () => {
  const own = (id: string, title: string, html: string) => screen(brand().id, id, title, dress(html));
  return {
    balance: own('balance', '残高', balanceHtml), transactions: own('transactions', '明細', transactionsHtml), transfer: own('transfer', '振込', transferHtml),
    aiCard: own('ai-card', 'AI 用カード', aiCardHtml), payment: own('payment', 'AI 用カードの支払い', paymentHtml), report: own('report', '申し出', reportHtml),
    case: own('case', '担当者への引き継ぎ', caseHtml),
  };
};
const made = new Map<string, ReturnType<typeof make>>();
export function screens() {
  const { name } = brand();
  if (!made.has(name)) made.set(name, make());
  return made.get(name)!;
}
