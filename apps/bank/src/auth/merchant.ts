/** お店からの請求と返金の受け口。誰でも呼べる URL なので、お店の署名を確かめてから扱う */
import { errors } from 'jose';
import { authorize, refund, type Answer } from '../lib/payments.ts';

export const MERCHANT_PATHS = ['/card/authorize', '/card/refund'];
const MAX_BODY = 8_192;

export async function merchantRequest(path: string, body: string): Promise<{ status: number; body: Answer | { error: string } }> {
  if (body.length > MAX_BODY) return { status: 413, body: { error: '長すぎます' } };
  try {
    return { status: 200, body: await (path === '/card/authorize' ? authorize(body) : refund(body)) };
  } catch (e) {
    // 署名の鍵を読めないのは銀行の側の都合なので、お店にやり直してもらう
    const unreadable = e instanceof errors.JWKSTimeout || !(e instanceof errors.JOSEError || (e as Error).message.startsWith('登録簿にない'));
    console.error('merchant', (e as Error).message);
    return unreadable ? { status: 503, body: { error: 'もう一度お試しください' } } : { status: 401, body: { error: '署名を確かめられません' } };
  }
}
