import { expect, it } from 'vitest';
import { nodeBridge } from './lambda-http.ts';

it('内部の接続を使い回さない（Lambda の休止後に、閉じた接続に当たるのを防ぐ）', async () => {
  const seen: (string | undefined)[] = [];
  const call = nodeBridge('bank.example', (req, res) => { seen.push(req.headers.connection); res.end('ok'); });
  const event = { rawPath: '/', rawQueryString: '', headers: {}, isBase64Encoded: false, requestContext: { domainName: 'x', http: { method: 'GET' } } };
  expect((await call(event)).statusCode).toBe(200);
  expect((await call(event)).statusCode).toBe(200);
  expect(seen).toEqual(['close', 'close']);
});
