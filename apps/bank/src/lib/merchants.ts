/** 加盟店の登録簿。どの店の注文かは、この登録簿と、店ごとの鍵の署名で確かめる */
import type { Category } from '@gekko/core';
import { createRemoteJWKSet, jwtVerify, type JWTPayload } from 'jose';
import { env } from './db.ts';

export interface Merchant {
  id: string; name: string;
  /** 明細の分類。店ごとに固定で、支払いの判定には使わない */
  category: Category;
}
export const MERCHANTS: readonly Merchant[] = [
  { id: 'hidamari', name: 'ひだまり日用品店', category: '日用品' },
  { id: 'asatsuyu', name: 'あさつゆ食品', category: '食費' },
  { id: 'tsukiakari', name: 'つきあかり電器', category: 'その他' },
  { id: 'koharu', name: 'こはる書房', category: '娯楽' },
  { id: 'amayadori', name: 'あまやどり薬店', category: '医療' },
];
export const MERCHANT_IDS = MERCHANTS.map((m) => m.id);
export const merchantOf = (id: string) => MERCHANTS.find((m) => m.id === id);
/** お店の ID を、利用者が読む名前にする */
export const shopNames = (ids: string[]) => ids.map((id) => merchantOf(id)?.name ?? id);
export const ORDER_ID = /^[\w-]{20,64}$/;

/** 問い合わせ先は、ここに固定する。注文や Claude から受け取った URL は使わない */
export const merchantUrl = (path: string) => new URL(path, env('MERCHANT_ORIGIN'));

let keys: { origin: string; get: ReturnType<typeof createRemoteJWKSet> } | undefined;
function keySet() {
  const origin = env('MERCHANT_ORIGIN');
  if (keys?.origin !== origin) keys = { origin, get: createRemoteJWKSet(merchantUrl('/.well-known/jwks.json')) };
  return keys.get;
}
/** お店が送ってくる文書の種類。別の種類の署名を使い回せないように分ける */
export type Paper = 'order' | 'charge' | 'refund';
/** お店の署名を確かめ、どの店かを返す。鍵は店ごとに違い、ほかの店を名乗ると断る */
export async function verifyMerchant(jws: string, paper: Paper): Promise<{ merchant: Merchant; claims: JWTPayload }> {
  const { payload, protectedHeader } = await jwtVerify(jws, keySet(), {
    audience: env('ISSUER'), algorithms: ['ES256'], typ: `gekko-${paper}+jwt`, maxTokenAge: '2m', requiredClaims: ['exp', 'sub'],
  });
  const merchant = merchantOf(payload.iss ?? '');
  if (!merchant || protectedHeader.kid !== merchant.id) throw new Error('登録簿にないお店か、ほかの店の鍵の署名です');
  return { merchant, claims: payload };
}
