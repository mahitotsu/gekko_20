/** 銀行の MCP が、だれの呼び出しを受け付けるか。トークンの検証は SDK に任せているので、任せた後の動きをここで確かめる */
import { generateKeyPair } from 'jose';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { event, mcp, person, start, stop, textOf, tokenOf } from './lib/harness.ts';

beforeAll(start);
afterAll(stop);
const METADATA = 'resource_metadata="https://bank.test/.well-known/oauth-protected-resource/bank/mcp"';
const knock = (authorization?: string, handler = mcp) => handler(event('POST', '/mcp', '{}', { 'content-type': 'application/json', ...(authorization && { authorization }) }));

describe('アクセストークンの検証', () => {
  it.each<[string, number, () => Promise<string | undefined>]>([
    ['トークンがない', 401, async () => undefined],
    ['Bearer ではない', 401, async () => 'Basic eDp5'],
    ['トークンの形ではない', 401, async () => 'Bearer x'],
    ['期限が過ぎた', 401, async () => `Bearer ${await tokenOf('a', { exp: '-1m' })}`],
    ['期限がない', 401, async () => `Bearer ${await tokenOf('a', { exp: null })}`],
    ['ほかの銀行あて', 401, async () => `Bearer ${await tokenOf('a', { audience: 'https://other.test/bank/mcp' })}`],
    ['ほかの鍵の署名', 401, async () => `Bearer ${await tokenOf('a', { key: (await generateKeyPair('RS256')).privateKey })}`],
    ['銀行を使う権限がない', 403, async () => `Bearer ${await tokenOf('a', { scope: 'openid' })}`],
  ])('断る: %s', async (_, status, header) => {
    const r = await knock(await header());
    expect(r.statusCode).toBe(status);
    // Claude は、この案内からログインの場所を知る
    expect(r.headers['www-authenticate']).toContain(METADATA);
  });
  it('正しいトークンなら、その人として答える', async () => {
    const a = await person('入');
    expect((await a.call('get_balance')).isError).toBeFalsy();
  });
  it('鍵を取れないときは、ログインのやり直しを求めずに 500 で返す', async () => {
    const good = `Bearer ${await tokenOf('a')}`;
    vi.resetModules();
    vi.stubEnv('ISSUER', 'http://127.0.0.1:1');
    try {
      const r = await knock(good, (await import('./mcp/index.ts')).handler);
      expect([r.statusCode, r.headers['www-authenticate']]).toEqual([500, undefined]);
      expect(textOf(r)).not.toContain('127.0.0.1');
    } finally { vi.unstubAllEnvs(); }
  });
});
