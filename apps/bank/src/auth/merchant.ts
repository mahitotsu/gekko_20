/** 決済会社からの請求、番号の取り消し、返金の受け口。誰でも呼べる URL なので、決済会社の署名を確かめてから扱う */
import { errors } from 'jose';
import { UnknownSignerError, type Answer } from '../../../network/src/papers.ts';
import { authorize, refund, voidNumber } from '../lib/payments.ts';

const HANDLERS: Record<string, (jws: string) => Promise<Answer>> = { '/card/charge': authorize, '/card/void': voidNumber, '/card/refund': refund };
export const MERCHANT_PATHS = Object.keys(HANDLERS);
const MAX_BODY = 8_192;

export async function merchantRequest(path: string, body: string): Promise<{ status: number; body: Answer | { error: string } }> {
  if (body.length > MAX_BODY) return { status: 413, body: { error: '長すぎます' } };
  try {
    return { status: 200, body: await HANDLERS[path]!(body) };
  } catch (e) {
    // 署名の鍵を読めないのは銀行の側の都合なので、もう一度送ってもらう
    const unreadable = e instanceof errors.JWKSTimeout || !(e instanceof errors.JOSEError || e instanceof UnknownSignerError);
    console.error('merchant', (e as Error).message);
    return unreadable ? { status: 503, body: { error: 'もう一度お試しください' } } : { status: 401, body: { error: '署名を確かめられません' } };
  }
};
