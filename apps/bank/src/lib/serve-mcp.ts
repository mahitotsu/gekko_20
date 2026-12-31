/**
 * MCP の 1 回の呼び出しに答える。銀行とお店で同じものを使う。
 * Claude は、公開の前に取ったツールの一覧で呼ぶことがある。どの一覧を渡したかを記録し、合わない呼び出しには、一覧が古い可能性を伝える
 */
import { createHash } from 'node:crypto';
import type { createMcpHandler } from '@modelcontextprotocol/server';
import { fromResponse, toRequest, type UrlEvent, type UrlResult } from './lambda-http.ts';

type Mcp = Pick<ReturnType<typeof createMcpHandler>, 'fetch'>;
const parse = (x: string | undefined): any => { try { return JSON.parse(x ?? ''); } catch { return undefined; } };
const short = (x: unknown) => (typeof x === 'string' ? x.slice(0, 64) : undefined);
const REFRESH = 'コネクタの設定でツールリストを更新し、新しいチャットを開くと、今のツールを使えます。';

export async function serveMcp(mcp: Mcp, event: UrlEvent, name: string, options?: Parameters<Mcp['fetch']>[1]): Promise<UrlResult> {
  const r = await fromResponse(await mcp.fetch(toRequest(event), options));
  const ask = parse(event.isBase64Encoded ? Buffer.from(event.body ?? '', 'base64').toString() : event.body), reply = parse(r.body);
  const { method, params } = ask ?? {}, client = params?._meta?.['io.modelcontextprotocol/clientInfo'] ?? params?.clientInfo;
  // 引数と利用者は記録しない
  console.log(JSON.stringify({
    method: short(method), version: event.headers['mcp-protocol-version'], ua: event.headers['user-agent'], client: short(client?.name), clientVersion: short(client?.version), status: r.statusCode,
    tool: method === 'tools/call' ? short(params?.name) : undefined,
    tools: reply?.result?.tools && createHash('sha256').update(JSON.stringify(reply.result.tools)).digest('hex').slice(0, 10),
  }));
  if (method !== 'tools/call' || !reply) return r;

  // SDK は、ないツールを JSON-RPC の失敗で、合わない引数をツールの失敗で返す
  const [first] = reply.result?.isError ? reply.result.content ?? [] : [];
  if (reply.error?.code === -32602 && / not found$/.test(reply.error.message)) reply.error.message += `。このツールは、今の${name}にはありません。Claude が前のツールリストを使っている可能性があります。${REFRESH}`;
  else if (first?.text?.startsWith('Input validation error')) first.text += `\n引数が、今の${name}のツールの形と合いません。Claude が前のツールリストを使っている可能性もあります。その場合は、${REFRESH}`;
  else return r;
  const { 'content-length': _, ...headers } = r.headers;
  return { ...r, headers, body: JSON.stringify(reply) };
}
