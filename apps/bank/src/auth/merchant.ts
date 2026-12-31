/** 決済会社からの請求、番号の取り消し、確定、承認の取り消し、返金と、ほかの銀行からの照会と入金の依頼の受け口。誰でも呼べる URL なので、送った側の署名を確かめてから扱う */
import { errors } from 'jose';
import { UnknownSignerError, type Answer } from '../../../network/src/papers.ts';
import { BadPaperError, answerCredit, answerName } from '../lib/interbank.ts';
import { authorize, capture, refund, release, voidNumber } from '../lib/payments.ts';

const HANDLERS: Record<string, (jws: string) => Promise<Answer | { found: boolean; name?: string }>> = { '/card/charge': authorize, '/card/void': voidNumber, '/card/capture': capture, '/card/release': release, '/card/refund': refund, '/interbank/account': answerName, '/interbank/credit': answerCredit };
export const MERCHANT_PATHS = Object.keys(HANDLERS);
const MAX_BODY = 8_192;

export async function merchantRequest(path: string, body: string): Promise<{ status: number; body: Answer | { found: boolean; name?: string } | { error: string } }> {
  if (body.length > MAX_BODY) return { status: 413, body: { error: '長すぎます' } };
  try {
    return { status: 200, body: await HANDLERS[path]!(body) };
  } catch (e) {
    if (e instanceof BadPaperError) return { status: 400, body: { error: e.message } };
    // 署名の鍵を読めないのは銀行の側の都合なので、もう一度送ってもらう
    const unreadable = e instanceof errors.JWKSTimeout || !(e instanceof errors.JOSEError || e instanceof UnknownSignerError);
    console.error('merchant', (e as Error).message);
    return unreadable ? { status: 503, body: { error: 'もう一度お試しください' } } : { status: 401, body: { error: '署名を確かめられません' } };
  }
};
