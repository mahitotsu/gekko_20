/**
 * 会話の中に出す画面。
 * claude.ai は、同じ URI の画面を控えから出すので、公開し直しても古い画面が残る。中身から作った文字を URI に入れ、変わったら別の画面として読ませる
 */
import { createHash } from 'node:crypto';
import aiCardHtml from '../../../bank-ui/dist/ai-card.html';
import balanceHtml from '../../../bank-ui/dist/balance.html';
import caseHtml from '../../../bank-ui/dist/case.html';
import paymentHtml from '../../../bank-ui/dist/payment.html';
import reportHtml from '../../../bank-ui/dist/report.html';
import transactionsHtml from '../../../bank-ui/dist/transactions.html';
import transferHtml from '../../../bank-ui/dist/transfer.html';

const screen = (name: string, title: string, html: string) => ({ name, title, html, uri: `ui://gekko/${name}.${createHash('sha256').update(html).digest('hex').slice(0, 10)}.html` });
export const SCREENS = [
  screen('balance', '残高', balanceHtml), screen('transactions', '明細', transactionsHtml), screen('transfer', '振込', transferHtml),
  screen('ai-card', 'AI 用カード', aiCardHtml), screen('payment', '利用のお知らせ', paymentHtml), screen('report', '申し出', reportHtml),
  screen('case', '担当者への引き継ぎ', caseHtml),
];
export const [BALANCE, TRANSACTIONS, TRANSFER, AI_CARD, PAYMENT, REPORT, CASE] = SCREENS.map((s) => s.uri) as [string, string, string, string, string, string, string];
/** 前の公開のときの URI。古い会話を開いたときに、今の画面を返す */
export const screenOf = (uri: string) => SCREENS.find((s) => new RegExp(`^ui://gekko/${s.name}(\\.[0-9a-f]{10})?\\.html$`).test(uri));
