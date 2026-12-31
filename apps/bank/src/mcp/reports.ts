/** 困ったときの相談。Claude が話を聞き、銀行は、取引の事実、申し出の受付、進み具合を返す。どう応対するかは、銀行から指示しない */
import { registerAppTool } from '@modelcontextprotocol/ext-apps/server';
import type { McpServer } from '@modelcontextprotocol/server';
import { branchName } from '../lib/branches.ts';
import { isDay } from '@gekko/core';
import { z } from 'zod';
import { accountOf } from '../lib/bank.ts';
import { detailOf, notReportable, shopOf, transactionsOf, type Detail, type ReportKind } from '../lib/lookup.ts';
import { HELD_TEXT, heldOf } from '../lib/payments.ts';
import { ReportError, cancelReport, getReport, isOpen, prepareReport, reportNumbered, reportOn, reportsOf, submitReport, withdrawReport, type Report } from '../lib/reports.ts';
import { settleOutgoing } from '../lib/transfers.ts';
import { screens } from './screens.ts';

const say = (text: string) => ({ content: [{ type: 'text' as const, text }] });
const error = (text: string) => ({ isError: true, ...say(text) });
const yen = (n: number) => `${n.toLocaleString('ja-JP')}円`;
const time = (at: string) => at.slice(0, 16).replace('T', ' ');
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const CHANGE = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
/** 一度に詳しく返す取引の数 */
const MAX_FOUND = 5;

const KIND: Record<ReportKind, string> = { unknown_payment: '身に覚えのない支払い', wrong_transfer: '振込の間違い（返還の依頼）', scam_transfer: '振込の詐欺の被害' };
const STATUS: Record<Report['status'], string> = { DRAFT: 'まだ申し出ていない', CANCELLED: '申し出ずにやめた', RECEIVED: '受付済み。担当者の調査を待っている', INVESTIGATING: '担当者が調査中', REFUNDED: '結果が出た。返金した', CLOSED: '結果が出た。返金はない', WITHDRAWN: '取り下げた' };

const known = (x: boolean | undefined, yes: string, no: string) => (x === undefined ? '未確認' : x ? yes : no);
/** 聞き取った内容。聞いていないことは「未確認」と出す */
function heardRows({ kind, heard: h }: Report): [string, string][] {
  if (kind === 'unknown_payment') return [['家族などの利用', known(h.familyChecked, 'ないと確かめた', 'まだ確かめていない')], ['請求元への問い合わせ', known(h.contacted, 'した', 'していない')]];
  if (kind === 'wrong_transfer') return [['正しくは', h.intended ?? '未確認'], ['相手への連絡', known(h.contacted, 'した', 'していない')]];
  return [['相手と知り合った経緯', h.contactBy ?? '未確認'], ['警察への連絡', known(h.police, 'した', 'していない')]];
}
/** 銀行がすること、しないこと。本人がすること。画面と Claude の両方に、同じ文を出す */
function notesOf(r: Report): string[] {
  const { kind, tx } = r, sent = r.status !== 'DRAFT';
  if (kind === 'unknown_payment') return [
    ...(tx.card ? [`AI 用カード「${tx.card.name}」は、この申し出では止まりません。止めるときは、会話で頼めます。`] : r.blocked ? [`「${r.blocked}」からの新しい引き落としを止めました。`] : !sent && tx.name !== 'ATM 引き出し' ? [`申し出ると、「${tx.name}」からの新しい引き落としを止めます。`] : []),
    '返金するかどうかは、担当者が調べて決めます。',
  ];
  if (tx.to?.own) return ['担当者が、相手に、自分で振り込んで返すよう頼みます。相手が応じなければ、お金は戻りません。', ...(kind === 'scam_transfer' ? ['警察への届け出は、ご本人がします（緊急は 110、相談は #9110）。'] : [])];
  if (tx.to?.peer && kind === 'wrong_transfer') return ['担当者が、振込先の銀行を通じて、相手に返すよう頼みます。相手が応じたら、相手が振り込んで返します。応じなければ、お金は戻りません。'];
  if (kind === 'wrong_transfer') return ['担当者が、振込先の銀行を通じて、相手に返還を頼みます。相手が承諾しなければ、お金は戻りません。', '手数料はかかりません。'];
  return ['担当者が、振込先の銀行に、相手の口座を止めるよう頼みます。', '戻る額は、相手の口座に残っている額が上限です。引き出されていれば、戻りません。', '警察への届け出は、ご本人がします（緊急は 110、相談は #9110）。'];
}
const view = (r: Report, more = 0) => ({
  id: r.id, kind: r.kind, title: KIND[r.kind], status: r.status, number: r.number, refund: r.refund,
  tx: { at: r.tx.at, name: r.tx.name, amount: r.tx.amount, where: r.tx.to ? `${r.tx.to.bank}への振込` : r.tx.card ? `AI 用カード「${r.tx.card.name}」` : '普通預金' },
  story: r.heard.story, rows: heardRows(r), notes: isOpen(r) || r.status === 'DRAFT' ? notesOf(r) : [], history: r.history, more,
});
export type ReportView = ReturnType<typeof view>;

const subject = (r: Report) => `${time(r.tx.at)} の ${r.tx.name}${r.tx.to ? `（${[r.tx.to.bank, r.tx.to.branch].filter(Boolean).join(' ')} 末尾 ${r.tx.to.last4}）への振込` : ''} ${yen(r.tx.amount)}`;
function reportText(r: Report): string {
  const last = r.history.findLast((h) => h.message);
  return [`受付番号 ${r.number}: ${KIND[r.kind]}。対象は ${subject(r)}。状態は「${STATUS[r.status]}」${r.refund ? `。普通預金に ${yen(r.refund)} を戻した` : ''}。`,
    `経過: ${r.history.map((h) => `${time(h.at)} ${STATUS[h.status]}`).join('、')}`,
    ...(last ? [`担当者からの連絡（${time(last.at)}）: ${last.message}`] : []), ...(isOpen(r) ? notesOf(r) : [])].join('\n');
}

async function detailText(userId: string, d: Detail): Promise<string> {
  const { line: l, transfer: t, charge: c, card, others } = d, filed = await reportOn(userId, l.journalId);
  const kinds = (Object.keys(KIND) as ReportKind[]).filter((k) => !notReportable(d, k));
  const why = notReportable(d, t ? 'wrong_transfer' : 'unknown_payment');
  return [
    `transactionId: ${l.id}`,
    `${time(l.at)} ${l.description} ${yen(Math.abs(l.amount))} の${l.amount < 0 ? '出金' : '入金'}。${l.source === 'CARD' ? 'AI 用カードでの取引' : '普通預金の取引'}。分類は「${l.category}」`,
    ...(d.biller ? [`明細の名義について: ${d.biller.about}`] : []),
    ...(c ? [`AI 用カード「${card?.name ?? shopOf(c)}」（${card?.status === 'ACTIVE' ? '使える状態' : card?.status === 'STOPPED' ? '停止中' : '解約済み'}）で、${shopOf(c)} の注文 ${c.orderId} を支払ったもの。Claude などの AI から依頼された支払い。取引番号は ${c.number ?? 'なし'}${c.refunded ? `。${yen(c.refunded)} が返金済み` : ''}`] : []),
    ...(t ? [`相手は ${t.name}（${t.bank} ${branchName(t.bank, t.branch)} 末尾 ${t.number.slice(-4)}）。本人のパスキーで承認された。${t.first ? '用意した時点で、初めての相手だった' : '用意した時点で、候補にある相手だった'}`] : []),
    ...(d.from ? [`${d.from}からの振込`] : []),
    ...(l.amount < 0 ? [others.length ? `同じ${t ? '名前の相手' : '請求元'}への、ほかの出金は ${others.length} 件。新しい順に ${others.slice(0, 4).map((o) => `${o.at.slice(0, 10)} ${o.description} ${yen(-o.amount)}`).join('、')}` : `調べられる期間に、同じ${t ? '名前の相手' : '請求元'}への、ほかの出金はない`] : []),
    filed ? `この取引は、受付番号 ${filed.number} で申し出を受け付けている。状態は「${STATUS[filed.status]}」` : kinds.length ? `受け付けられる申し出: ${kinds.map((k) => `${k}（${KIND[k]}）`).join('、')}` : `申し出は受け付けられない。${why}`,
  ].map((x, i) => (i ? `- ${x}` : x)).join('\n');
}

export function registerReports(server: McpServer, userId: string, noAccount: string) {
  /** 断りの理由は、そのまま返す */
  const guard = async <R>(f: () => Promise<R>) => { try { return await f(); } catch (e) { if (e instanceof ReportError) return error(e.message); throw e; } };

  server.registerTool('look_up_transaction', {
    title: '取引を詳しく調べる',
    description: '1 件の取引について、銀行が知っていることを、画面を出さずに調べる。明細の名義がどこのものか、同じ請求元への過去の支払い、AI 用カードの注文番号、振込の相手、受け付けられる申し出が分かる。利用者が、心当たりのない支払いや、振込の間違い、詐欺の不安を話したときに使う。日付か金額で探す。不正かどうかの判断は含まない。',
    inputSchema: z.object({
      day: z.string().refine(isDay).optional().describe('取引の日（例 2026-12-29）'),
      amount: z.number().int().min(1).optional().describe('金額（円）。出金も正の数で指定する'),
      name: z.string().min(1).max(60).optional().describe('明細の内容か、相手の名前の一部'),
    }),
    annotations: READ_ONLY,
  }, async ({ day, amount, name }) => {
    const a = await accountOf(userId);
    if (!a) return error(noAccount);
    await settleOutgoing(userId);
    if (!day && !amount && !name) return error('日付、金額、名前のどれかを指定してください。');
    const plain = (s: string) => s.normalize('NFKC').replace(/\s/g, '').toLowerCase();
    const all = await transactionsOf(a);
    const found = all.filter((l) => (!day || l.at.startsWith(day)) && (!amount || Math.abs(l.amount) === amount) && (!name || plain(l.description).includes(plain(name))));
    const waiting = (await heldOf(userId)).filter((u) => (!day || u.at.startsWith(day)) && (!amount || -u.amount === amount) && (!name || plain(u.description).includes(plain(name))));
    const held = waiting.length ? `\n\n未確定の AI 用カードの支払いが ${waiting.length} 件ある。${HELD_TEXT}。申し出は、引き落とした後に受け付ける。その前なら、お店で注文を取り消せる。\n${waiting.map((u) => `${u.at.replace('T', ' ')} ${u.description} ${yen(-u.amount)}、注文番号 ${u.orderId}`).join('\n')}` : '';
    if (!found.length) return say(`${held ? '引き落としが済んだものに、' : ''}当てはまる取引はない。利用者には見えていない。日付か金額の片方だけでも探せる。最近の取引は read_transactions で調べられる。${held}`);
    const texts = await Promise.all(found.slice(0, MAX_FOUND).map(async (l) => detailText(userId, await detailOf(l, all))));
    return say([`当てはまる取引は ${found.length} 件${found.length > MAX_FOUND ? `。新しい ${MAX_FOUND} 件だけを返す` : ''}。利用者には見えていない。`, ...texts].join('\n\n') + held);
  });

  registerAppTool(server, 'prepare_report', {
    title: '申し出の用意',
    description: '身に覚えのない支払い、振込の間違い、振込の詐欺の申し出を用意し、内容を会話の中の画面に出す。look_up_transaction で取引を 1 件に決めてから使う。この時点では、まだ受け付けていない。利用者が画面の「この内容で申し出る」を押すと受付になり、担当者の調査が始まる。聞き取った内容だけを渡す。聞いていない項目は、渡さなければ「未確認」と表示される。',
    inputSchema: {
      transactionId: z.string().max(40).describe('look_up_transaction が返した目印（tx- で始まる）'),
      kind: z.enum(['unknown_payment', 'wrong_transfer', 'scam_transfer']).describe('unknown_payment は身に覚えのない支払い、wrong_transfer は振込の間違い、scam_transfer は振込の詐欺'),
      story: z.string().min(1).max(400).describe('利用者が話した事情。画面に出て、担当者も読む。推測は入れない'),
      familyChecked: z.boolean().optional().describe('unknown_payment: 家族などの利用ではないと、利用者が確かめたか'),
      contacted: z.boolean().optional().describe('unknown_payment と wrong_transfer: 請求元か相手に、利用者が連絡したか'),
      intended: z.string().min(1).max(100).optional().describe('wrong_transfer: 本来の相手や金額'),
      contactBy: z.string().min(1).max(100).optional().describe('scam_transfer: 相手と知り合った経緯や、連絡の手段'),
      police: z.boolean().optional().describe('scam_transfer: 警察に連絡したか'),
    },
    annotations: CHANGE,
    _meta: { ui: { resourceUri: screens().report.uri } },
  }, async ({ transactionId, kind, ...heard }) => guard(async () => {
    const r = await prepareReport(userId, transactionId, kind, heard);
    return {
      ...say([`申し出の内容を画面に出した。まだ受け付けていない。利用者が画面の「この内容で申し出る」を押すと、受付番号が出る。`, `種類: ${KIND[kind]}。対象: ${subject(r)}`, ...heardRows(r).map(([k, v]) => `${k}: ${v}`), ...notesOf(r)].join('\n')),
      structuredContent: view(r),
    };
  }));

  registerAppTool(server, 'get_reports', {
    title: '申し出の状況',
    description: '受け付けた申し出の状態、経過、担当者からの連絡を調べ、1 件を画面に出す。受付番号を指定しなければ、いちばん新しい申し出を画面に出し、ほかは文字で返す。',
    inputSchema: { number: z.string().max(20).optional().describe('受付番号（例 R01234567）') },
    annotations: READ_ONLY,
    _meta: { ui: { resourceUri: screens().report.uri } },
  }, async ({ number }) => guard(async () => {
    const all = await reportsOf(userId);
    if (!all.length) return error('受け付けた申し出はありません。');
    const one = number ? await reportNumbered(number) : all[0]!;
    if (one?.userId !== userId) return error('その受付番号の申し出はありません。');
    const rest = number ? [] : all.slice(1);
    return { ...say([reportText(one), '画面に表示済み。', ...(rest.length ? ['ほかの申し出（画面には出ていない）:', ...rest.map(reportText)] : [])].join('\n')), structuredContent: view(one, rest.length) };
  }));

  server.registerTool('withdraw_report', {
    title: '申し出の取り下げ',
    description: '受け付けた申し出を取り下げる。申し出で止めた請求元からの引き落としも、元に戻る。結果が出た後は取り下げられない。同じ取引を、もう一度申し出ることはできる。',
    inputSchema: z.object({ number: z.string().max(20).describe('受付番号（例 R01234567）') }),
    annotations: { ...CHANGE, idempotentHint: true },
  }, async ({ number }) => guard(async () => {
    const r = await withdrawReport(userId, number);
    return say(`受付番号 ${r.number} の申し出を取り下げた。対象は ${subject(r)}。${r.blocked ? `「${r.blocked}」からの引き落としは、また行われる。` : ''}`);
  }));

  // 画面だけが呼ぶ。本人がボタンを押したことを、申し出の確定にする
  const ownState = async (id: string) => {
    const r = await getReport(id);
    return r?.userId === userId ? { ...say(STATUS[r.status]), structuredContent: view(r) } : error('この申し出は見つかりません。');
  };
  const own = async (id: string) => (await getReport(id))?.userId === userId;
  const byId = { id: z.string().max(64) }, app = { ui: { visibility: ['app' as const] } };
  registerAppTool(server, 'get_report_state', { title: '申し出の状態', description: '画面が、申し出の今の状態を読む。', inputSchema: byId, annotations: READ_ONLY, _meta: app }, ({ id }) => ownState(id));
  registerAppTool(server, 'submit_report', { title: '申し出の確定', description: '画面から、用意した内容で申し出る。', inputSchema: byId, annotations: { ...CHANGE, idempotentHint: true }, _meta: app },
    ({ id }) => guard(async () => { if (await own(id)) await submitReport(id); return ownState(id); }));
  registerAppTool(server, 'cancel_report', { title: '申し出をやめる', description: '画面から、申し出る前の内容を取り消す。', inputSchema: byId, annotations: { ...CHANGE, idempotentHint: true }, _meta: app },
    async ({ id }) => { if (await own(id)) await cancelReport(id); return ownState(id); });
}
