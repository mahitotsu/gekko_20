import { RESOURCE_MIME_TYPE, registerAppResource, registerAppTool } from '@modelcontextprotocol/ext-apps/server';
import { McpServer, createMcpHandler, type McpRequestContext } from '@modelcontextprotocol/server';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { z } from 'zod';
import { createApproval, getApproval, statusOf } from '../lib/approvals.ts';
import { accountOf, balanceOf, linesOf, type Account } from '../lib/bank.ts';
import { env } from '../lib/db.ts';
import { fromResponse, toRequest, type UrlEvent, type UrlResult } from '../lib/lambda-http.ts';
import { addMonths, lastDayOf, monthOf, nowJst, todayJst, SAMPLE_MONTHS, type Line } from '@gekko/core';
import balanceHtml from '../../../bank-ui/dist/balance.html';
import probeHtml from '../../../bank-ui/dist/probe.html';
import transactionsHtml from '../../../bank-ui/dist/transactions.html';
import icon from '../../dist/icon.txt';

const issuer = env('ISSUER').replace(/\/$/, '');
const resource = env('RESOURCE');
const jwks = createRemoteJWKSet(new URL(`${issuer}/jwks`));
const PROBE = 'ui://gekko/probe.html';
const BALANCE = 'ui://gekko/balance.html';
const TRANSACTIONS = 'ui://gekko/transactions.html';
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };

const yen = (n: number) => `${n.toLocaleString('ja-JP')}円`;
const error = (text: string) => ({ isError: true, content: [{ type: 'text' as const, text }] });
const NO_ACCOUNT = '口座がまだありません。コネクタの設定でゲッコー銀行を一度切断し、もう一度接続すると、口座開設に進めます。';
const totals = (lines: Line[]) => ({
  in: lines.reduce((s, l) => s + Math.max(l.amount, 0), 0), out: lines.reduce((s, l) => s + Math.max(-l.amount, 0), 0),
});
/** 明細のある月。口座開設時の見本の最初の月から、今月まで */
function monthsOf(a: Account, today: string): string[] {
  const out: string[] = [];
  for (let m = addMonths(`${monthOf(a.openedOn)}-01`, -SAMPLE_MONTHS); m <= today; m = addMonths(m, 1)) out.push(monthOf(m));
  return out;
}

function build(ctx: McpRequestContext): McpServer {
  const userId = ctx.authInfo!.extra!.sub as string;
  const server = new McpServer({ name: 'gekko-bank', title: 'ゲッコー銀行（ダミー）', version: '0.1.0', icons: [{ src: icon, mimeType: 'image/png', sizes: ['128x128'] }] }, {
    // ツールも画面も動いている間に変わらないので、変更の通知は出さない
    capabilities: { tools: { listChanged: false }, resources: { listChanged: false } },
  });

  for (const [name, uri, text] of [['残高', BALANCE, balanceHtml], ['明細', TRANSACTIONS, transactionsHtml]] as const) {
    registerAppResource(server, name, uri, { mimeType: RESOURCE_MIME_TYPE }, async () => ({
      contents: [{ uri, mimeType: RESOURCE_MIME_TYPE, text, _meta: { ui: { prefersBorder: true } } }],
    }));
  }

  registerAppTool(server, 'get_balance', {
    title: '残高',
    description: 'ログイン中の利用者の、普通預金の残高と今月の入出金の合計を調べ、画面に出す。ダミー銀行なので実際のお金ではない。',
    inputSchema: {},
    annotations: READ_ONLY,
    _meta: { ui: { resourceUri: BALANCE } },
  }, async () => {
    const a = await accountOf(userId);
    if (!a) return error(NO_ACCOUNT);
    const asOf = nowJst();
    const month = monthOf(asOf);
    const [balance, lines] = await Promise.all([balanceOf(a.accountId), linesOf(a.accountId, `${month}-01`, lastDayOf(month))]);
    const data = { last4: a.number.slice(-4), balance, asOf, month, ...totals(lines) };
    return {
      content: [{ type: 'text' as const, text: `普通預金（末尾 ${data.last4}）の残高は ${yen(balance)} です（${asOf.replace('T', ' ')} 時点）。${month} の入金の合計は ${yen(data.in)}、出金の合計は ${yen(data.out)}。画面に表示済み。` }],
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
      data: { last4: a.number.slice(-4), month, months: recent.includes(month) ? recent : [month, ...recent], direction, ...sum, lines },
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
    const byCategory = (sign: 1 | -1) => {
      const m = new Map<string, number>();
      for (const l of r.data.lines) if (l.amount * sign > 0) m.set(l.category, (m.get(l.category) ?? 0) + Math.abs(l.amount));
      return [...m].sort((x, y) => y[1] - x[1]).map(([c, n]) => `${c} ${yen(n)}`).join('、') || 'なし';
    };
    const text = [`${r.summary}利用者には見えていない。`, `出金の分類ごとの合計（多い順）: ${byCategory(-1)}`, `入金の分類ごとの合計（多い順）: ${byCategory(1)}`, ...r.rows].join('\n');
    return { content: [{ type: 'text' as const, text }] };
  });

  registerAppResource(server, '検証画面', PROBE, { mimeType: RESOURCE_MIME_TYPE }, async () => ({
    contents: [{
      uri: PROBE, mimeType: RESOURCE_MIME_TYPE, text: probeHtml,
      _meta: { ui: { csp: { frameDomains: [issuer] }, prefersBorder: true } },
    }],
  }));

  registerAppTool(server, 'prepare_transfer', {
    title: '振込の準備',
    description: 'ダミー銀行の振込を準備し、確認画面を出す。この時点ではお金は動かない。検証用のため、承認しても残高は変わらない。利用者が銀行のページでパスキーを使って承認したときだけ承認済みになる。',
    inputSchema: { payee: z.string().min(1).max(50).describe('振込先の名前（架空）'), amount: z.number().int().min(1).max(1_000_000).describe('金額（円）') },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    _meta: { ui: { resourceUri: PROBE } },
  }, async ({ payee, amount }) => {
    const a = await createApproval(userId, payee, amount);
    return {
      content: [{ type: 'text', text: `${payee} への ${amount.toLocaleString('ja-JP')}円の振込を準備しました。画面から承認するまで実行されません。` }],
      structuredContent: { id: a.id, payee, amount, status: 'PENDING', approveUrl: `${issuer}/approve/${a.id}`, embedUrl: `${issuer}/embed-probe` },
    };
  });

  registerAppTool(server, 'get_transfer_status', {
    title: '振込の状態',
    description: '準備した振込が承認されたかを調べる。',
    inputSchema: { id: z.string().max(64) },
    annotations: { readOnlyHint: true, openWorldHint: false },
    _meta: { ui: { visibility: ['app'] } },
  }, async ({ id }) => {
    const a = await getApproval(id);
    if (!a || a.owner !== userId) return { isError: true, content: [{ type: 'text', text: '振込が見つかりません。' }] };
    return { content: [{ type: 'text', text: statusOf(a) }], structuredContent: { status: statusOf(a) } };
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
