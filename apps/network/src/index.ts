/**
 * 架空の決済会社。お店からの請求を、カード番号の先頭 6 桁で見分けた銀行に回す。
 * お店は銀行を知らず、銀行はお店のアドレスを知らない。お金の記録は持たず、払ってよいかも決めない
 */
import { errors } from 'jose';
import { merchantOf } from '@gekko/core';
import { env } from '../../bank/src/lib/db.ts';
import { toRequest, type UrlEvent, type UrlResult } from '../../bank/src/lib/lambda-http.ts';
import { CARD_NUMBER, NETWORK, UnknownSignerError, issuerOf, keyring, send, verify, type Answer, type Paper } from './papers.ts';

const MAX_BODY = 8_192;
const ring = keyring(() => env('NETWORK_TABLE'), [NETWORK]);
/** 先頭 6 桁と、銀行の受け口 */
const banks = () => JSON.parse(env('BANK_ORIGINS')) as Record<string, string>;

async function relay(paper: Paper, jws: string): Promise<Answer> {
  const { by, claims: { sub, amount, payment, issuer, refundId, number } } = await verify(jws, paper, env('MERCHANT_ORIGIN'), env('NETWORK_ORIGIN'));
  const merchant = merchantOf(by);
  if (!merchant) throw new UnknownSignerError();
  // 承認の後の文書は、番号の全桁を持たない。お店が残した先頭 6 桁で見分ける
  const after = paper !== 'charge' && paper !== 'void', prefix = after ? String(issuer) : typeof payment === 'string' && CARD_NUMBER.test(payment) ? issuerOf(payment) : '';
  const bank = Object.hasOwn(banks(), prefix) ? banks()[prefix]! : undefined;
  if (!bank) return { approved: false };
  const claims = { merchant: merchant.id, amount, ...(after ? { number, ...(paper === 'refund' && { refundId }) } : { payment }) };
  return send(new URL(`/card/${paper}`, bank), await ring.sign(NETWORK, bank, paper, sub, claims), 5000);
}

const json = (body: unknown, statusCode = 200, cache = 'no-store'): UrlResult => ({
  statusCode, isBase64Encoded: false, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': cache }, body: JSON.stringify(body),
});
export const handler = async (event: UrlEvent): Promise<UrlResult> => {
  const { rawPath: path, requestContext: { http: { method } } } = event;
  try {
    if (method === 'GET' && path === '/.well-known/jwks.json') return json(await ring.publicKeys(), 200, 'public, max-age=300');
    const paper = method === 'POST' ? path.match(/^\/(charge|void|capture|release|refund)$/)?.[1] as Paper | undefined : undefined;
    if (!paper) return json({ error: 'not found' }, 404);
    const body = await toRequest(event).text();
    return body.length > MAX_BODY ? json({ error: '長すぎます' }, 413) : json(await relay(paper, body));
  } catch (e) {
    console.error('network', (e as Error).message);
    // 署名が正しくないものは断る。それ以外は、銀行に届いたか分からないので、お店にやり直してもらう
    const bad = e instanceof UnknownSignerError || (e instanceof errors.JOSEError && !(e instanceof errors.JWKSTimeout));
    return bad ? json({ error: '署名を確かめられません' }, 401) : json({ error: 'もう一度お試しください' }, 503);
  }
};
