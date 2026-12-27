/** Lambda の関数 URL のイベントと、Web 標準・Node の HTTP サーバーをつなぐ */
import http from 'node:http';

export interface UrlEvent {
  rawPath: string;
  rawQueryString: string;
  headers: Record<string, string | undefined>;
  cookies?: string[];
  body?: string;
  isBase64Encoded: boolean;
  requestContext: { domainName: string; http: { method: string } };
}
export interface UrlResult {
  statusCode: number;
  headers: Record<string, string>;
  cookies?: string[];
  body: string;
  isBase64Encoded: boolean;
}

const bodyOf = (e: UrlEvent) =>
  e.body === undefined ? undefined : Buffer.from(e.body, e.isBase64Encoded ? 'base64' : 'utf8');
const pathOf = (e: UrlEvent) => e.rawPath + (e.rawQueryString ? `?${e.rawQueryString}` : '');

export function toRequest(e: UrlEvent): Request {
  const headers = new Headers();
  for (const [k, v] of Object.entries(e.headers)) if (v !== undefined) headers.set(k, v);
  const method = e.requestContext.http.method;
  return new Request(`https://${e.requestContext.domainName}${pathOf(e)}`, {
    method,
    headers,
    body: method === 'GET' || method === 'HEAD' ? undefined : bodyOf(e),
  });
}

export async function fromResponse(res: Response): Promise<UrlResult> {
  const headers: Record<string, string> = {};
  res.headers.forEach((v, k) => { if (k !== 'set-cookie') headers[k] = v; });
  return { statusCode: res.status, headers, body: await res.text(), isBase64Encoded: false };
}

/** Node 用のハンドラー（oidc-provider など）を、Lambda の中のローカルポート経由で呼ぶ */
export function nodeBridge(host: string, listener: http.RequestListener) {
  const server = http.createServer(listener);
  const ready = new Promise<number>((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve((server.address() as { port: number }).port)));
  return async (e: UrlEvent): Promise<UrlResult> => {
    const port = await ready;
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(e.headers)) if (v !== undefined) headers[k] = v;
    delete headers['content-length'];
    delete headers['transfer-encoding'];
    headers.host = host;
    headers['x-forwarded-host'] = host;
    headers['x-forwarded-proto'] = 'https';
    if (e.cookies?.length) headers.cookie = e.cookies.join('; ');
    const body = bodyOf(e);
    if (body) headers['content-length'] = String(body.length);
    return new Promise((resolve, reject) => {
      const req = http.request(
        // 接続を使い回さない。Lambda の休止中に閉じられた接続に当たると、ECONNRESET で 500 になる
        { agent: false, host: '127.0.0.1', port, method: e.requestContext.http.method, path: pathOf(e), headers },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c) => chunks.push(c));
          res.on('error', reject);
          res.on('end', () => {
            const out: Record<string, string> = {};
            for (const [k, v] of Object.entries(res.headers)) {
              if (k === 'set-cookie' || k === 'connection' || k === 'transfer-encoding' || v === undefined) continue;
              out[k] = Array.isArray(v) ? v.join(', ') : v;
            }
            resolve({
              statusCode: res.statusCode ?? 500, headers: out, cookies: res.headers['set-cookie'],
              body: Buffer.concat(chunks).toString('base64'), isBase64Encoded: true,
            });
          });
        });
      req.on('error', reject);
      req.end(body);
    });
  };
}
