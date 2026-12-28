import { createHash } from 'node:crypto';
import { RESOURCE_MIME_TYPE, registerAppResource, registerAppTool } from '@modelcontextprotocol/ext-apps/server';
import { McpServer, createMcpHandler, type McpRequestContext } from '@modelcontextprotocol/server';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { z } from 'zod';
import { accountOf, balanceOf, linesOf, type Account } from '../lib/bank.ts';
import { env } from '../lib/db.ts';
import { fromResponse, toRequest, type UrlEvent, type UrlResult } from '../lib/lambda-http.ts';
import { BANKS, MAX_AMOUNT, TransferError, balanceAfter, cancelTransfer, getTransfer, payeesOf, phoneActive, prepareTransfer, type Payee, type Transfer, type TransferStatus } from '../lib/transfers.ts';
import { addDays, addMonths, lastDayOf, monthOf, nowJst, todayJst, SAMPLE_MONTHS, type Line } from '@gekko/core';
import balanceHtml from '../../../bank-ui/dist/balance.html';
import menuHtml from '../../../bank-ui/dist/menu.html';
import payeesHtml from '../../../bank-ui/dist/payees.html';
import transactionsHtml from '../../../bank-ui/dist/transactions.html';
import transferHtml from '../../../bank-ui/dist/transfer.html';
import icon from '../../dist/icon.txt';

const issuer = env('ISSUER').replace(/\/$/, '');
const resource = env('RESOURCE');
const jwks = createRemoteJWKSet(new URL(`${issuer}/jwks`));
const MENU = 'ui://gekko/menu.html';
const PAYEES = 'ui://gekko/payees.html';
const TRANSFER = 'ui://gekko/transfer.html';
const BALANCE = 'ui://gekko/balance.html';
const TRANSACTIONS = 'ui://gekko/transactions.html';
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };

const yen = (n: number) => `${n.toLocaleString('ja-JP')}円`;
const error = (text: string) => ({ isError: true, content: [{ type: 'text' as const, text }] });
const NO_ACCOUNT = '口座がまだありません。コネクタの設定でゲッコー銀行を一度切断し、もう一度接続すると、口座開設に進めます。';
const totals = (lines: Line[]) => ({
  in: lines.reduce((s, l) => s + Math.max(l.amount, 0), 0), out: lines.reduce((s, l) => s + Math.max(-l.amount, 0), 0),
});
/** 分類ごとの合計。多い順 */
const byCategory = (lines: Pick<Line, 'category' | 'amount'>[], sign: 1 | -1) => {
  const m = new Map<string, number>();
  for (const l of lines) if (l.amount * sign > 0) m.set(l.category, (m.get(l.category) ?? 0) + Math.abs(l.amount));
  return [...m].sort((x, y) => y[1] - x[1]).map(([category, amount]) => ({ category, amount }));
};
/** Claude と画面に渡す振込先。口座番号は下 4 桁だけにする */
const publicPayee = (p: Payee) => ({ payeeId: p.payeeId, name: p.name, bank: p.bank, last4: p.number.slice(-4) });
const payeeRows = (ps: Payee[]) => ps.map((p) => `${p.payeeId} ${p.name}（${p.bank} 末尾 ${p.number.slice(-4)}）`);
const publicTransfer = (t: Transfer, status: TransferStatus, balance: number | undefined) => ({
  id: t.id, name: t.name, bank: t.bank, last4: t.number.slice(-4), fromLast4: t.fromLast4, amount: t.amount, fee: 0, status, doneAt: t.doneAt, balanceAfter: balance,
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
  const server = new McpServer({ name: 'gekko-bank', title: 'ゲッコー銀行（ダミー）', version: '0.1.0', icons: [{ src: icon, mimeType: 'image/png', sizes: ['128x128'] }] }, {
    // ツールも画面も動いている間に変わらないので、変更の通知は出さない
    capabilities: { tools: { listChanged: false }, resources: { listChanged: false } },
  });

  for (const [name, uri, text] of [
    ['残高', BALANCE, balanceHtml], ['明細', TRANSACTIONS, transactionsHtml], ['機能一覧', MENU, menuHtml], ['振込先', PAYEES, payeesHtml], ['振込', TRANSFER, transferHtml],
  ] as const) {
    registerAppResource(server, name, uri, { mimeType: RESOURCE_MIME_TYPE }, async () => ({
      contents: [{ uri, mimeType: RESOURCE_MIME_TYPE, text, _meta: { ui: { prefersBorder: true, domain: viewDomain } } }],
    }));
  }

  registerAppTool(server, 'show_menu', {
    title: '機能一覧',
    description: 'この銀行でできること（残高、明細、振込）を選べる一覧を、画面に出す。利用者が「何ができる？」「メニュー」のように聞いたときや、銀行の用事を決めていないときに使う。したいことが決まっているときは、それぞれのツールを直接使う。',
    inputSchema: {},
    annotations: READ_ONLY,
    _meta: { ui: { resourceUri: MENU } },
  }, async () => ({
    content: [{ type: 'text' as const, text: '機能一覧を画面に表示済み。できることは、残高を見る、明細を見る、振り込む。利用者が選ぶのを待つ。' }],
    structuredContent: { items: ['balance', 'transactions', 'transfer'] },
  }));

  registerAppTool(server, 'get_balance', {
    title: '残高',
    description: 'ログイン中の利用者の、普通預金の残高と、この 1 か月の残高の動き、入出金の合計を調べ、画面に出す。ダミー銀行なので実際のお金ではない。',
    inputSchema: {},
    annotations: READ_ONLY,
    _meta: { ui: { resourceUri: BALANCE } },
  }, async () => {
    const a = await accountOf(userId);
    if (!a) return error(NO_ACCOUNT);
    const asOf = nowJst();
    const today = asOf.slice(0, 10);
    const from = addMonths(today, -1);
    const [balance, lines] = await Promise.all([balanceOf(a.accountId), linesOf(a.accountId, from, today)]);
    // 日ごとの終わりの残高。明細は新しい順なので、各日の最初の 1 件がその日の終わりに当たる
    const ends = new Map<string, number>();
    for (const l of lines) if (!ends.has(l.at.slice(0, 10))) ends.set(l.at.slice(0, 10), l.balance);
    const oldest = lines.at(-1);
    const days: { day: string; balance: number }[] = [];
    let last = oldest ? oldest.balance - oldest.amount : balance;
    for (let d = from; d <= today; d = addDays(d, 1)) { last = ends.get(d) ?? last; days.push({ day: d, balance: last }); }
    const top = lines.filter((l) => l.amount > 0).sort((x, y) => y.amount - x.amount)[0];
    const data = { last4: a.number.slice(-4), balance, asOf, from, days, topDeposit: top && { day: top.at.slice(0, 10), category: top.category }, ...totals(lines) };
    return {
      content: [{ type: 'text' as const, text: `普通預金（末尾 ${data.last4}）の残高は ${yen(balance)} です（${asOf.replace('T', ' ')} 時点）。この 1 か月（${from} から今日まで）の入金の合計は ${yen(data.in)}、出金の合計は ${yen(data.out)}。画面に表示済み。` }],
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
    if (!a) return NO_ACCOUNT;
    const months = monthsOf(a, todayJst());
    if (wanted && !months.includes(wanted)) return `${wanted} の明細はありません。${months[0]} から ${months.at(-1)} までを指定してください。`;
    const [newest] = wanted ? [] : await linesOf(a.accountId, `${months[0]}-01`, lastDayOf(months.at(-1)!), 1);
    const month = wanted ?? monthOf(newest?.at ?? todayJst());
    const all = await linesOf(a.accountId, `${month}-01`, lastDayOf(month));
    const lines = all.filter((l) => direction === 'all' || (direction === 'in' ? l.amount > 0 : l.amount < 0))
      .map(({ journalId: _, ...l }) => l);
    const sum = totals(all);
    // 月の切り替えに出すのは、直近の 4 か月まで
    const recent = months.slice(-4);
    return {
      data: { last4: a.number.slice(-4), month, months: recent.includes(month) ? recent : [month, ...recent], direction, ...sum, categories: byCategory(all, direction === 'in' ? 1 : -1), lines },
      summary: `普通預金（末尾 ${a.number.slice(-4)}）の ${month} の明細 ${lines.length} 件。入金の合計 ${yen(sum.in)}、出金の合計 ${yen(sum.out)}。`,
      rows: ['日付、内容、分類、金額、残高の順。', ...lines.map((l) => `${l.at.slice(0, 10)} ${l.description} ${l.category} ${l.amount} ${l.balance}`)],
    };
  };

  registerAppTool(server, 'list_transactions', {
    title: '明細',
    description: 'ログイン中の利用者の、普通預金の明細を 1 か月分、会話の中の画面に出す。利用者が明細や一覧を見たいと言ったときだけ使う。使いみち、合計、月の比較などの質問に答えるために調べるときは、画面を出さない read_transactions を使う。',
    inputSchema: linesInput,
    annotations: READ_ONLY,
    _meta: { ui: { resourceUri: TRANSACTIONS } },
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
    const list = (sign: 1 | -1) => byCategory(r.data.lines, sign).map((c) => `${c.category} ${yen(c.amount)}`).join('、') || 'なし';
    const text = [`${r.summary}利用者には見えていない。`, `出金の分類ごとの合計（多い順）: ${list(-1)}`, `入金の分類ごとの合計（多い順）: ${list(1)}`, ...r.rows].join('\n');
    return { content: [{ type: 'text' as const, text }] };
  });

  registerAppTool(server, 'choose_payee', {
    title: '振込先を選ぶ',
    description: '振込先の候補を、選べる一覧として画面に出す。利用者が振り込みたいと言い、相手をまだ言っていないときだけ使う。相手が分かっているときは、find_payees で候補を調べて prepare_transfer に進む。',
    inputSchema: {},
    annotations: READ_ONLY,
    _meta: { ui: { resourceUri: PAYEES } },
  }, async () => {
    if (!(await accountOf(userId))) return error(NO_ACCOUNT);
    const ps = (await payeesOf(userId)).slice(0, 5);
    return {
      content: [{ type: 'text' as const, text: ['振込先の候補を画面に表示済み。利用者が選ぶのを待つ。選んだ後に金額が分からなければ、文字で聞く。目印、名前、銀行の順。', ...payeeRows(ps)].join('\n') }],
      structuredContent: { payees: ps.map(publicPayee) },
    };
  });

  server.registerTool('find_payees', {
    title: '振込先を調べる',
    description: '振込先の候補（過去に振り込んだ相手と見本）を、画面を出さずに調べる。利用者が相手の名前を言ったときに、prepare_transfer に渡す payeeId を得るために使う。同じ名前が複数あるときや、近い名前しかないときは、利用者に確かめる。',
    inputSchema: z.object({}),
    annotations: READ_ONLY,
  }, async () => {
    if (!(await accountOf(userId))) return error(NO_ACCOUNT);
    const ps = (await payeesOf(userId)).slice(0, 50);
    return { content: [{ type: 'text' as const, text: ['利用者には見えていない。目印、名前、銀行の順。ここにない相手は、銀行名と 7 桁の口座番号を利用者に聞く。', ...payeeRows(ps)].join('\n') }] };
  });

  registerAppTool(server, 'prepare_transfer', {
    title: '振込の確認',
    description: `振込を用意し、宛先と金額の確認画面を出す。この時点ではお金は動かない。利用者が画面から銀行のページを開き、パスキーで承認したときだけ振り込まれる。相手は、payeeId か、bank と accountNumber の組で指定する。金額や相手を推測で埋めず、分からなければ利用者に聞く。振込は承認した時にすぐ実行され、予約や日付の指定はできない。利用者が明日などの日を指定したら、予約できないことを伝え、今振り込むか、その日に改めて頼むかを聞く。日の指定がなければ、すぐに用意する。直したいと言われたら、新しい内容でもう一度呼ぶ（前の承認待ちは使えなくなる）。`,
    inputSchema: {
      payeeId: z.string().max(40).optional().describe('find_payees か choose_payee が返した目印（payee- で始まる）'),
      bank: z.enum(BANKS).optional().describe('候補にない相手の銀行名'),
      accountNumber: z.string().regex(/^\d{7}$/).optional().describe('候補にない相手の、7 桁の口座番号'),
      amount: z.number().int().min(1).max(MAX_AMOUNT).describe('金額（円）'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    _meta: { ui: { resourceUri: TRANSFER } },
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

  // 画面だけが使う。この指定は守りにならないので、持ち主かどうかを毎回確かめる
  const ownTransfer = async (id: string) => {
    const r = await getTransfer(id);
    return r?.transfer.userId === userId ? r : undefined;
  };
  const transferState = async (id: string) => {
    const r = await ownTransfer(id);
    if (!r) return error('振込が見つかりません。');
    const { transfer: t, status } = r;
    const pending = status === 'PENDING';
    const [balance, phone] = await Promise.all([pending ? balanceOf(t.accountId).then((b) => b - t.amount) : balanceAfter(t), pending && phoneActive(userId)]);
    return {
      content: [{ type: 'text' as const, text: status }],
      structuredContent: { ...publicTransfer(t, status, balance), phone, approveUrl: pending ? `${issuer}/approve/${t.id}` : undefined },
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
