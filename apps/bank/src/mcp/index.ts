import { createHash } from 'node:crypto';
import { RESOURCE_MIME_TYPE, registerAppResource, registerAppTool } from '@modelcontextprotocol/ext-apps/server';
import { CLIENT_CAPABILITIES_META_KEY, McpServer, ResourceTemplate, createMcpHandler, inputRequired, inputResponse, type McpRequestContext } from '@modelcontextprotocol/server';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { z } from 'zod';
import { activityOf, isIncome, type Sum, type Totals } from '../lib/activity.ts';
import { latestApproval } from '../lib/approvals.ts';
import { accountOf, balanceOf, linesOf, type Account } from '../lib/bank.ts';
import { openCardsOf, remainingOf } from '../lib/cards.ts';
import { env } from '../lib/db.ts';
import { guide, guideText } from '../lib/guide.ts';
import { fromResponse, toRequest, type UrlEvent, type UrlResult } from '../lib/lambda-http.ts';
import { approvalFact, cardFact, factsText } from '../lib/notices.ts';
import { reportFacts } from '../lib/reports.ts';
import { MAX_AMOUNT, TransferError, balanceAfter, banks, cancelTransfer, getTransfer, payeesOf, phoneActive, prepareTransfer, rememberPayee, sendOut, settleOutgoing, transferFacts, type Bank, type Payee, type Transfer, type TransferStatus } from '../lib/transfers.ts';
import { addDays, addMonths, lastDayOf, monthOf, nowJst, todayJst, SAMPLE_MONTHS } from '@gekko/core';
import { registerAiCard } from './ai-card.ts';
import { registerCases } from './cases.ts';
import { registerReports } from './reports.ts';
import { brand } from '../lib/brand.ts';
import { iconUrl } from '../lib/look.ts';
import { screenOf, screens } from './screens.ts';

const issuer = env('ISSUER').replace(/\/$/, '');
const resource = env('RESOURCE');
const jwks = createRemoteJWKSet(new URL(`${issuer}/jwks`));
/** 質問フォームの「ほかの相手」 */
const OTHER = 'other';
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };

const yen = (n: number) => `${n.toLocaleString('ja-JP')}円`;
const error = (text: string) => ({ isError: true, content: [{ type: 'text' as const, text }] });
const noAccount = () => `口座がまだありません。コネクタの設定で${brand().name}を一度切断し、もう一度接続すると、口座開設に進めます。`;
const sums = (xs: Sum[]) => xs.map((c) => `${c.category} ${yen(c.amount)}`).join('、') || 'なし';
/** 合計に何を入れ、何を入れていないか。当てはまるものだけを書く */
const totalsText = (t: Totals) => [
  `入金の合計は ${yen(t.in)}、出金の合計は ${yen(t.out)}${t.cardSpent ? `（うち AI 用カードでの買い物 ${yen(t.cardSpent)}）` : ''}。`,
  t.setAside && `AI 用カードへの取り分け ${yen(t.setAside)} は、出金に入れていない。`,
  t.returned && `AI 用カードから普通預金への戻し ${yen(t.returned)} は、入金に入れていない。`,
  t.refunded && `返金（買い物の返品、申し出によるもの、届かずに戻った振込）${yen(t.refunded)} は、入金に入れず、出金からも引いていない。`,
].filter(Boolean).join('');
/** Claude に渡す振込先。口座番号は下 4 桁だけにする */
const payeeRows = (ps: Payee[]) => ps.map((p) => `${p.payeeId} ${p.name}（${p.bank} 末尾 ${p.number.slice(-4)}）`);
const publicTransfer = (t: Transfer, status: TransferStatus, balance: number | undefined) => ({
  id: t.id, name: t.name, bank: t.bank, last4: t.number.slice(-4), fromLast4: t.fromLast4, amount: t.amount, first: t.first, fee: 0, status, doneAt: t.doneAt ?? t.sentAt, balanceAfter: balance,
});
/** 明細のある月。口座開設時の見本の最初の月から、今月まで */
function monthsOf(a: Account, today: string): string[] {
  const out: string[] = [];
  for (let m = addMonths(`${monthOf(a.openedOn)}-01`, -SAMPLE_MONTHS); m <= today; m = addMonths(m, 1)) out.push(monthOf(m));
  return out;
}

/** 画面の置き場所。会話が変わっても同じにするための、claude.ai の決まった形。コネクタの URL と 1 文字でも違うと、画面が出なくなる */
const viewDomain = `${createHash('sha256').update(resource).digest('hex').slice(0, 32)}.claudemcpcontent.com`;

function build(ctx: McpRequestContext): McpServer {
  const userId = ctx.authInfo!.extra!.sub as string;
  const server = new McpServer({ name: brand().short, title: `${brand().name}（ダミー）`, version: '0.1.0', icons: [{ src: iconUrl(), mimeType: 'image/png', sizes: ['128x128'] }] }, {
    // ツールも画面も動いている間に変わらないので、変更の通知は出さない
    capabilities: { tools: { listChanged: false }, resources: { listChanged: false } },
  });

  const page = (uri: string, text: string) => ({ contents: [{ uri, mimeType: RESOURCE_MIME_TYPE, text, _meta: { ui: { prefersBorder: true, domain: viewDomain } } }] });
  for (const { title, uri, html } of Object.values(screens())) registerAppResource(server, title, uri, { mimeType: RESOURCE_MIME_TYPE }, async () => page(uri, html));
  server.registerResource('前の版の画面', new ResourceTemplate('ui://gekko/{file}', { list: undefined }), { mimeType: RESOURCE_MIME_TYPE }, async (uri) => {
    const s = screenOf(uri.href);
    if (!s) throw new Error('その画面はありません');
    return page(uri.href, s.html);
  });

  registerAppTool(server, 'get_balance', {
    title: '残高',
    description: 'ログイン中の利用者の、普通預金の残高と、この 1 か月の残高の動き、入出金の合計を調べ、画面に出す。AI 用カードに取り分けたお金は残高に含まず、別に伝える。ダミー銀行なので実際のお金ではない。',
    inputSchema: {},
    annotations: READ_ONLY,
    _meta: { ui: { resourceUri: screens().balance.uri } },
  }, async () => {
    const a = await accountOf(userId);
    if (!a) return error(noAccount());
    await settleOutgoing(userId);
    const asOf = nowJst();
    const today = asOf.slice(0, 10);
    const from = addMonths(today, -1);
    const open = await openCardsOf(userId);
    const [balance, { lines, totals }, cards, approval, reports, transfers] = await Promise.all([
      balanceOf(a.accountId), activityOf(a, from, today, open), Promise.all(open.map(async (c) => ({ ...c, remaining: await remainingOf(c) }))), latestApproval(userId).then(approvalFact), reportFacts(userId), transferFacts(userId),
    ]);
    const aiCard = cards.length ? cards.reduce((n, c) => n + c.remaining, 0) : undefined, aiCards = cards.length;
    // 日ごとの終わりの残高。明細は新しい順なので、各日の最初の 1 件がその日の終わりに当たる
    const ends = new Map<string, number>();
    for (const l of lines) if (!ends.has(l.at.slice(0, 10))) ends.set(l.at.slice(0, 10), l.balance);
    const oldest = lines.at(-1);
    const days: { day: string; balance: number }[] = [];
    let last = oldest ? oldest.balance - oldest.amount : balance;
    for (let d = from; d <= today; d = addDays(d, 1)) { last = ends.get(d) ?? last; days.push({ day: d, balance: last }); }
    const top = lines.filter(isIncome).sort((x, y) => y.amount - x.amount)[0];
    const data = { last4: a.number.slice(-4), balance, asOf, from, days, topDeposit: top && { day: top.at.slice(0, 10), category: top.category }, aiCard, aiCards, ...totals };
    return {
      content: [{ type: 'text' as const, text: `普通預金（末尾 ${data.last4}）の残高は ${yen(balance)} です（${asOf.replace('T', ' ')} 時点）。${aiCard === undefined ? '' : `ほかに、AI 用カード${aiCards > 1 ? ` ${aiCards} 枚` : ''}に ${yen(aiCard)} を取り分けてある。`}この 1 か月（${from} から今日まで）の${totalsText(totals)}画面に表示済み。${factsText([approval, ...cards.map((c) => cardFact(c, today)), ...transfers, ...reports])}` }],
      structuredContent: data,
    };
  });

  const linesInput = {
    month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional().describe('対象の月（例 2026-12）。指定しなければ、明細のある最新の月'),
    direction: z.enum(['all', 'in', 'out']).default('all').describe('all は全部、in は入金だけ、out は出金だけ'),
  };
  type Direction = 'all' | 'in' | 'out';
  /** 1 か月分の明細。返せないときは、利用者に見せる理由を返す */
  const readMonth = async (wanted: string | undefined, direction: Direction) => {
    const a = await accountOf(userId);
    if (!a) return noAccount();
    await settleOutgoing(userId);
    const months = monthsOf(a, todayJst());
    if (wanted && !months.includes(wanted)) return `${wanted} の明細はありません。${months[0]} から ${months.at(-1)} までを指定してください。`;
    const [newest] = wanted ? [] : await linesOf(a.accountId, `${months[0]}-01`, lastDayOf(months.at(-1)!), 1);
    const month = wanted ?? monthOf(newest?.at ?? todayJst());
    const { lines: all, cardLines, totals, spent, earned } = await activityOf(a, `${month}-01`, lastDayOf(month), await openCardsOf(userId));
    const wantedOnly = (l: { amount: number }) => direction === 'all' || (direction === 'in' ? l.amount > 0 : l.amount < 0);
    const lines = all.filter(wantedOnly).map(({ journalId: _, ...l }) => l), bought = cardLines.filter(wantedOnly);
    // 月の切り替えに出すのは、直近の 4 か月まで
    const recent = months.slice(-4);
    return {
      data: { last4: a.number.slice(-4), month, months: recent.includes(month) ? recent : [month, ...recent], direction, ...totals, categories: direction === 'in' ? earned : spent, lines },
      summary: `普通預金（末尾 ${a.number.slice(-4)}）の ${month} の明細 ${lines.length} 件。${totalsText(totals)}`, spent, earned,
      rows: ['日付、内容、分類、金額、残高の順。', ...lines.map((l) => `${l.at.slice(0, 10)} ${l.description} ${l.category} ${l.amount} ${l.balance}`),
        ...(bought.length ? [`AI 用カードでの買い物と返金 ${bought.length} 件。普通預金の明細には載らない。日付、内容、分類、金額の順。`, ...bought.map((l) => `${l.at.slice(0, 10)} ${l.description} ${l.category} ${l.amount}`)] : [])],
    };
  };

  registerAppTool(server, 'list_transactions', {
    title: '明細',
    description: 'ログイン中の利用者の、普通預金の明細を 1 か月分、会話の中の画面に出す。利用者が明細や一覧を見たいと言ったときだけ使う。使いみち、合計、月の比較などの質問に答えるために調べるときは、画面を出さない read_transactions を使う。',
    inputSchema: linesInput,
    annotations: READ_ONLY,
    _meta: { ui: { resourceUri: screens().transactions.uri } },
  }, async ({ month, direction }) => {
    const r = await readMonth(month, direction);
    if (typeof r === 'string') return error(r);
    return { content: [{ type: 'text' as const, text: [`${r.summary}画面に表示済み。`, ...r.rows].join('\n') }], structuredContent: r.data };
  });

  // 画面を持たない。質問のたびに一覧が出直すのを防ぐため、list_transactions と分けている
  server.registerTool('read_transactions', {
    title: '明細を調べる',
    description: 'ログイン中の利用者の、普通預金の明細を 1 か月分、画面を出さずに調べる。「何に一番使った？」のような質問に答えるときに使い、答えは文字で伝える。分類ごとの合計も返す。複数の月を比べるときは、月ごとに呼ぶ。',
    inputSchema: z.object(linesInput),
    annotations: READ_ONLY,
  }, async ({ month, direction }) => {
    const r = await readMonth(month, direction);
    if (typeof r === 'string') return error(r);
    const text = [`${r.summary}利用者には見えていない。`, `出金の分類ごとの合計（多い順）: ${sums(r.spent)}`, `入金の分類ごとの合計（多い順）: ${sums(r.earned)}`, ...r.rows].join('\n');
    return { content: [{ type: 'text' as const, text }] };
  });

  server.registerTool('find_payees', {
    title: '振込先を調べる',
    description: '振込先の候補（過去に振り込んだ相手と見本）を、画面を出さずに調べる。利用者が相手の名前を言ったときに、prepare_transfer に渡す payeeId を得るために使う。同じ名前が複数あるときや、近い名前しかないときは、利用者に確かめる。',
    inputSchema: z.object({}),
    annotations: READ_ONLY,
  }, async () => {
    if (!(await accountOf(userId))) return error(noAccount());
    const ps = (await payeesOf(userId)).slice(0, 50);
    return { content: [{ type: 'text' as const, text: ['利用者には見えていない。目印、名前、銀行の順。金額が分からないときや、相手がここにないときは、ask_transfer で聞く。', ...payeeRows(ps)].join('\n') }] };
  });

  // 画面を持たない。答えがなかったときに、空のカードを会話に残さないため、prepare_transfer と分けている
  server.registerTool('ask_transfer', {
    title: '振込の相手と金額を聞く',
    description: '振込の相手と金額のうち、足りないものを、会話の中の質問フォームで利用者に聞く。利用者が振り込みたいと言い、相手か金額をまだ言っていないときに使う。文字で聞き返す前に、まずこれを使う。相手が分かっていれば、find_payees で得た payeeId を渡す。金額が分かっていれば amount を渡す。候補にない相手の口座番号も、このフォームで聞ける。両方分かっているときは使わず、prepare_transfer に進む。この時点では、振込は用意されず、お金も動かない。',
    inputSchema: z.object({
      payeeId: z.string().max(40).optional().describe('find_payees が返した目印（payee- で始まる）。相手が分かっているときだけ'),
      amount: z.number().int().min(1).max(MAX_AMOUNT).optional().describe('金額（円）。利用者が言ったときだけ'),
    }),
    annotations: READ_ONLY,
  }, async ({ payeeId, amount }, ctx) => {
    if (!(await accountOf(userId))) return error(noAccount());
    const tell = (text: string) => ({ content: [{ type: 'text' as const, text }] });
    const ready = (p: Payee, yenAmount: number) => tell(`利用者が選んだ相手は ${payeeRows([p])[0]}、金額は ${yen(yenAmount)}（${yenAmount}）。振込はまだ用意していない。続けて prepare_transfer を、この payeeId と金額で呼び、確認画面を出す。`);
    const all = await payeesOf(userId);
    const given = payeeId ? all.find((p) => p.payeeId === payeeId) : undefined;
    if (payeeId && !given) return error('その振込先は候補にありません。find_payees で調べ直すか、payeeId を指定せずに呼んでください。');
    if (given && amount) return ready(given, amount);
    const known = `${given ? `相手は ${given.name} と分かっている。` : ''}${amount ? `金額は ${yen(amount)} と分かっている。` : ''}`;
    const missing = [!given && '相手', !amount && '金額'].filter(Boolean).join('と');

    const can = (ctx.mcpReq.envelope as Record<string, any> | undefined)?.[CLIENT_CAPABILITIES_META_KEY]?.elicitation;
    // 空の指定は、フォームに対応しているという意味になる
    if (!can || (can.url && !can.form)) {
      return tell([`この会話では質問フォームを出せない。振込はまだ用意していない。${known}${missing}を、文字で利用者に聞く。${given ? '' : '次の候補の名前を添え、ほかの相手なら銀行名と 7 桁の口座番号を教えてもらう。'}`, ...(given ? [] : payeeRows(all.slice(0, 5)))].join('\n'));
    }
    const noAnswer = (action: string) => tell(action === 'decline'
      ? `利用者は質問フォームに答えないことを選んだ。振込はまだ用意していない。${known}${missing}を文字で伝えて続けるか、今回はやめるかを、一度だけ聞く。フォームは出し直さない。`
      : `質問フォームは、答えがないまま閉じた。振込はまだ用意していない。${known}そのことを伝え、続けるなら${missing}を文字で書いてもらう。フォームは出し直さない。`);
    const invalid = () => tell(`フォームの答えが正しくなかった。振込はまだ用意していない。${known}${missing}を、文字で利用者に聞く。`);
    const isAmount = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= MAX_AMOUNT;

    // 2 つ目のフォームの答え。金額は requestState で戻ってくる。書き換えられても Claude が渡す金額と同じ扱いで、確認画面とパスキーを通らないとお金は動かない
    const account = inputResponse(ctx.mcpReq.inputResponses, 'account');
    if (account.kind !== 'missing') {
      if (account.kind !== 'elicit' || account.action !== 'accept') return noAnswer(account.kind === 'elicit' ? account.action : 'cancel');
      const sum = amount ?? Number(ctx.mcpReq.requestState());
      if (!isAmount(sum)) return invalid();
      try {
        return ready(await rememberPayee(userId, account.content?.bank as Bank, String(account.content?.number ?? '').trim()), sum);
      } catch (e) {
        if (e instanceof TransferError) return tell(`${e.message}振込はまだ用意していない。金額は ${yen(sum)}。理由を伝え、銀行名と口座番号を文字で聞く。`);
        throw e;
      }
    }

    const answer = inputResponse(ctx.mcpReq.inputResponses, 'transfer');
    if (answer.kind === 'missing') {
      // フォームは利用者が見る画面なので、口座番号は全桁を出す。Claude に返す答えの文字には入れない
      const payee = { type: 'string' as const, title: '振込先', oneOf: [...all.slice(0, 20).map((p) => ({ const: p.payeeId, title: `${p.name}（${p.bank} ${p.number}）` })), { const: OTHER, title: 'ほかの相手' }] };
      const yenField = { type: 'integer' as const, title: '金額（円）', minimum: 1, maximum: MAX_AMOUNT };
      const question = given ? `${given.name} さん（${given.bank} ${given.number}）に、いくら振り込みますか。` : amount ? `だれに ${yen(amount)}を振り込みますか。` : 'だれに、いくら振り込みますか。';
      return inputRequired({ inputRequests: { transfer: inputRequired.elicit({
        message: `${brand().name}です。${question}この後、銀行の確認画面が出ます。`,
        requestedSchema: { type: 'object', properties: { ...(given ? {} : { payee }), ...(amount ? {} : { amount: yenField }) }, required: [...(given ? [] : ['payee']), ...(amount ? [] : ['amount'])] },
      }) } });
    }
    if (answer.kind !== 'elicit' || answer.action !== 'accept') return noAnswer(answer.kind === 'elicit' ? answer.action : 'cancel');
    const sum = amount ?? answer.content?.amount;
    if (!isAmount(sum)) return invalid();
    if (!given && answer.content?.payee === OTHER) {
      return inputRequired({ requestState: String(sum), inputRequests: { account: inputRequired.elicit({
        message: `${brand().name}です。ほかの相手の口座を教えてください。名前は銀行が調べて、確認画面に出します。`,
        requestedSchema: {
          type: 'object',
          properties: {
            bank: { type: 'string', title: '銀行', oneOf: banks().map((b) => ({ const: b, title: b })) },
            number: { type: 'string', title: '口座番号（7 桁）', minLength: 7, maxLength: 7 },
          },
          required: ['bank', 'number'],
        },
      }) } });
    }
    const chosen = given ?? all.find((p) => p.payeeId === answer.content?.payee);
    return chosen ? ready(chosen, sum) : invalid();
  });

  registerAppTool(server, 'prepare_transfer', {
    title: '振込の確認',
    description: `振込を用意し、宛先と金額の確認画面を出す。この時点ではお金は動かない。利用者が画面から銀行のページを開き、パスキーで承認したときだけ振り込まれる。相手は、payeeId か、bank と accountNumber の組で指定する。金額や相手を推測で埋めず、足りなければ ask_transfer で聞く。振込は承認した時にすぐ実行され、予約や日付の指定はできない。利用者が明日などの日を指定したら、予約できないことを伝え、今振り込むか、その日に改めて頼むかを聞く。日の指定がなければ、すぐに用意する。直したいと言われたら、新しい内容でもう一度呼ぶ（前の承認待ちは、AI 用カードのものも含めて使えなくなる）。`,
    inputSchema: {
      payeeId: z.string().max(40).optional().describe('find_payees か ask_transfer が返した目印（payee- で始まる）'),
      bank: z.enum(banks()).optional().describe('候補にない相手の銀行名'),
      accountNumber: z.string().regex(/^\d{7}$/).optional().describe('候補にない相手の、7 桁の口座番号'),
      amount: z.number().int().min(1).max(MAX_AMOUNT).describe('金額（円）'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    _meta: { ui: { resourceUri: screens().transfer.uri } },
  }, async ({ payeeId, bank, accountNumber, amount }) => {
    if (payeeId ? bank || accountNumber : !bank || !accountNumber) return error('相手は、payeeId だけか、bank と accountNumber の両方で指定してください。');
    try {
      const { transfer: t, balance } = await prepareTransfer(userId, payeeId ? { payeeId } : { bank: bank!, number: accountNumber! }, amount);
      return {
        content: [{ type: 'text' as const, text: `${t.name}（${t.bank} 末尾 ${t.number.slice(-4)}）への ${yen(amount)} の振込を用意し、確認画面を表示済み。まだお金は動いていない。利用者が 5 分以内に、銀行のページか、開いていれば「スマホ」の画面で承認すると、振り込まれる。` }],
        structuredContent: publicTransfer(t, 'PENDING', balance - amount),
      };
    } catch (e) {
      if (e instanceof TransferError) return error(e.message);
      throw e;
    }
  });

  registerAiCard(server, userId, noAccount());
  registerReports(server, userId, noAccount());
  registerCases(server, userId);

  server.registerTool('read_guide', {
    title: '使い方を調べる',
    description: `${brand().name}でできること、手順、上限、頼み方の例の説明を、画面を出さずに調べる。topic を指定しなければ、話題の一覧を返す。口座の情報は返さない。`,
    inputSchema: z.object({ topic: z.enum(Object.keys(guide()) as [string, ...string[]]).optional().describe(`話題。${Object.entries(guide()).map(([k, t]) => `${k} は${t.title}`).join('、')}`) }),
    annotations: READ_ONLY,
  }, async ({ topic }) => ({ content: [{ type: 'text' as const, text: guideText(topic) }] }));

  // 画面だけが使う。残高と明細の画面に、自分の口座番号を全桁で出すため。Claude が受け取る get_balance と list_transactions の結果には入れない
  registerAppTool(server, 'get_account_number', {
    title: '口座番号', description: '画面が、利用者自身の口座番号を読む。', inputSchema: {}, annotations: READ_ONLY, _meta: { ui: { visibility: ['app'] } },
  }, async () => {
    const a = await accountOf(userId);
    if (!a) return error(noAccount());
    return { content: [{ type: 'text' as const, text: '画面に表示済み。' }], structuredContent: { number: a.number } };
  });

  // 画面だけが使う。この指定は守りにならないので、持ち主かどうかを毎回確かめる
  const ownTransfer = async (id: string) => {
    const r = await getTransfer(id);
    return r?.transfer.userId === userId ? r : undefined;
  };
  const transferState = async (id: string) => {
    let r = await ownTransfer(id);
    if (r?.status === 'SENDING') { await sendOut(id); r = await ownTransfer(id); }
    if (!r) return error('振込が見つかりません。');
    const { transfer: t, status } = r;
    const pending = status === 'PENDING';
    const [balance, phone] = await Promise.all([pending ? balanceOf(t.accountId).then((b) => b - t.amount) : balanceAfter(t), pending && phoneActive(userId)]);
    return {
      content: [{ type: 'text' as const, text: status }],
      // 口座番号の全桁は、利用者が照らし合わせるために、画面だけが呼ぶこのツールで渡す。Claude が受け取る prepare_transfer の結果には入れない
      structuredContent: { ...publicTransfer(t, status, balance), number: t.number, fromNumber: t.fromNumber, phone, approveUrl: pending ? `${issuer}/approve/${t.id}` : undefined },
    };
  };
  const byId = { id: z.string().max(64) };
  registerAppTool(server, 'get_transfer', {
    title: '振込の状態', description: '画面が、振込の今の状態を読む。', inputSchema: byId, annotations: READ_ONLY, _meta: { ui: { visibility: ['app'] } },
  }, ({ id }) => transferState(id));
  registerAppTool(server, 'cancel_transfer', {
    title: '振込の取り消し', description: '画面から、承認前の振込を取り消す。', inputSchema: byId,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }, _meta: { ui: { visibility: ['app'] } },
  }, async ({ id }) => {
    if (await ownTransfer(id)) await cancelTransfer(id);
    return transferState(id);
  });

  return server;
}

const mcp = createMcpHandler(build, {
  responseMode: 'json',
  // 購読は終わらない応答になる。まとめて返す Lambda では待ち続けて異常終了するので、受け付けない
  maxSubscriptions: 0,
  onerror: (e) => console.error('mcp', e.message),
});

const deny = (): UrlResult => ({
  statusCode: 401, isBase64Encoded: false, body: JSON.stringify({ error: 'unauthorized' }),
  headers: {
    'content-type': 'application/json',
    'www-authenticate': `Bearer resource_metadata="${new URL(resource).origin}/.well-known/oauth-protected-resource${new URL(resource).pathname}"`,
  },
});

export const handler = async (event: UrlEvent): Promise<UrlResult> => {
  // Gateway でも検証しているが、関数 URL を直接呼ばれても守れるように、ここでも検証する
  const token = event.headers.authorization?.match(/^Bearer (.+)$/i)?.[1];
  if (!token) return deny();
  let sub: string, clientId: string, exp: number | undefined;
  try {
    const { payload } = await jwtVerify(token, jwks, { issuer, audience: resource, algorithms: ['RS256'], typ: 'at+jwt' });
    if (!payload.sub || !String(payload.scope ?? '').split(' ').includes('bank')) return deny();
    sub = payload.sub; clientId = String(payload.client_id); exp = payload.exp;
  } catch (e) {
    console.warn('token rejected', (e as Error).message);
    return deny();
  }
  const res = await mcp.fetch(toRequest(event), { authInfo: { token, clientId, scopes: ['bank'], expiresAt: exp, extra: { sub } } });
  console.log(JSON.stringify({ method: event.headers['mcp-method'], version: event.headers['mcp-protocol-version'], ua: event.headers['user-agent'], status: res.status }));
  return fromResponse(res);
};
