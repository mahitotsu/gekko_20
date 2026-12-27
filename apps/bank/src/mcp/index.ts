import { RESOURCE_MIME_TYPE, registerAppResource, registerAppTool } from '@modelcontextprotocol/ext-apps/server';
import { McpServer, createMcpHandler, type McpRequestContext } from '@modelcontextprotocol/server';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { z } from 'zod';
import { createApproval, getApproval, statusOf } from '../lib/approvals.ts';
import { env } from '../lib/db.ts';
import { fromResponse, toRequest, type UrlEvent, type UrlResult } from '../lib/lambda-http.ts';
import probeHtml from '../../../bank-ui/dist/probe.html';

const issuer = env('ISSUER').replace(/\/$/, '');
const resource = env('RESOURCE');
const jwks = createRemoteJWKSet(new URL(`${issuer}/jwks`));
const PROBE = 'ui://gekko/probe.html';

function build(ctx: McpRequestContext): McpServer {
  const userId = ctx.authInfo!.extra!.sub as string;
  const server = new McpServer({ name: 'gekko-bank', title: 'ゲッコー銀行（ダミー）', version: '0.0.1' });

  registerAppResource(server, '検証画面', PROBE, { mimeType: RESOURCE_MIME_TYPE }, async () => ({
    contents: [{
      uri: PROBE, mimeType: RESOURCE_MIME_TYPE, text: probeHtml,
      _meta: { ui: { csp: { frameDomains: [issuer] }, prefersBorder: true } },
    }],
  }));

  registerAppTool(server, 'prepare_transfer', {
    title: '振込の準備',
    description: 'ダミー銀行の振込を準備し、確認画面を出す。この時点ではお金は動かない。利用者が銀行のページでパスキーを使って承認したときだけ実行される。',
    inputSchema: { payee: z.string().min(1).max(50).describe('振込先の名前（架空）'), amount: z.number().int().min(1).max(1_000_000).describe('金額（円）') },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    _meta: { ui: { resourceUri: PROBE } },
  }, async ({ payee, amount }) => {
    const a = await createApproval(userId, payee, amount);
    return {
      content: [{ type: 'text', text: `${payee} への ${amount.toLocaleString('ja-JP')}円の振込を準備しました。画面から承認するまで実行されません。` }],
      structuredContent: { id: a.id, payee, amount, status: 'PENDING', user: userId.slice(-4), approveUrl: `${issuer}/approve/${a.id}`, embedUrl: `${issuer}/embed-probe` },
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

const mcp = createMcpHandler(build, { responseMode: 'json', onerror: (e) => console.error('mcp', e.message) });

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
