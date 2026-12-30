/**
 * 会話で対応しきれない用件を、人の担当者に引き継ぐ。
 * 起票は模擬で、番号を作って返すだけ。どこにも送らず、記録もしない。続きは、本人が電話かメールで連絡して始まる
 */
import { randomInt } from 'node:crypto';
import { registerAppTool } from '@modelcontextprotocol/ext-apps/server';
import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { brand } from '../lib/brand.ts';
import { reportNumbered } from '../lib/reports.ts';
import { screens } from './screens.ts';

/** 間違ってもつながらない連絡先。番号は伏せ字、メールは見本用に予約されたドメイン（RFC 2606） */
export const contact = () => ({ phone: '0120-XXX-XXX', hours: '24 時間', mail: `support@${brand().short}.example` });

export function registerCases(server: McpServer, userId: string) {
  registerAppTool(server, 'open_case', {
    title: '担当者への引き継ぎ',
    description: '会話で対応しきれない用件を、銀行の人の担当者に引き継ぐケースを起票し、ケース番号と連絡先を会話の中の画面に出す。利用者が、その電話かメールにケース番号を伝えて連絡すると、担当者が続きを対応する。担当者から利用者に連絡することはない。取引の申し出は prepare_report で受け付ける。',
    inputSchema: {
      subject: z.string().min(1).max(60).describe('用件。短い見出し'),
      story: z.string().min(1).max(600).describe('ここまでの話の要約。画面に出て、担当者も読む。推測は入れない'),
      open: z.string().min(1).max(300).describe('まだ解決していないこと。担当者にしてほしいこと'),
      reportNumber: z.string().max(20).optional().describe('関係する申し出があれば、その受付番号（例 R01234567）'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    _meta: { ui: { resourceUri: screens().case.uri } },
  }, async ({ subject, story, open, reportNumber }) => {
    const report = reportNumber ? await reportNumbered(reportNumber) : undefined;
    if (reportNumber && report?.userId !== userId) return { isError: true, content: [{ type: 'text' as const, text: 'その受付番号の申し出はありません。ケースは起票していません。' }] };
    const number = `C${String(randomInt(0, 100_000_000)).padStart(8, '0')}`;
    return {
      content: [{ type: 'text' as const, text: [
        `ケース番号 ${number} で起票し、画面に表示済み。用件: ${subject}${report ? `（申し出 ${report.number}）` : ''}`,
        `連絡先: 電話 ${contact().phone}（${contact().hours}）、メール ${contact().mail}。模擬の連絡先なので、実際にはつながらない。`,
        '利用者が電話かメールでケース番号を伝えると、担当者が続きを対応する。担当者から利用者に連絡することはない。その後のやり取りは、この会話には届かない。',
      ].join('\n') }],
      structuredContent: { number, subject, story, open, report: report?.number, contact: contact() },
    };
  });
}
