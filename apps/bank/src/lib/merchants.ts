/** 銀行が受け取る請求。銀行は、お店とは直接やり取りせず、決済会社の署名だけを確かめる */
import { merchantOf, type Merchant } from '@gekko/core';
import { NETWORK, UnknownSignerError, verify, type Paper } from '../../../network/src/papers.ts';
import { env } from './db.ts';

export async function verifyRequest(jws: string, paper: Paper): Promise<{ merchant: Merchant; claims: Awaited<ReturnType<typeof verify>>['claims'] }> {
  const { by, claims } = await verify(jws, paper, env('NETWORK_ORIGIN'), env('ISSUER'));
  const merchant = merchantOf(String(claims.merchant));
  if (by !== NETWORK || !merchant) throw new UnknownSignerError();
  return { merchant, claims };
}
