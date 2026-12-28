/** お店ごとの署名鍵。最初の 1 回だけ作り、以後は同じものを使う。固定費を増やさないため、有料の保管庫ではなく、この Lambda だけが読めるテーブルに置く */
import { GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { SignJWT, exportJWK, generateKeyPair, importJWK, type JWK } from 'jose';
import { db, env } from '../../bank/src/lib/db.ts';
import { SHOPS } from './catalog.ts';

const T = () => env('SHOP_TABLE');
let cached: { table: string; keys: Promise<Record<string, JWK>> } | undefined;

async function load(): Promise<Record<string, JWK>> {
  const one = async (shop: string): Promise<[string, JWK]> => {
    const Key = { pk: `KEY#${shop}`, sk: 'v1' };
    const read = async () => (await db.send(new GetCommand({ TableName: T(), Key, ConsistentRead: true }))).Item?.jwk;
    const found = await read();
    if (found) return [shop, JSON.parse(found)];
    const jwk = await exportJWK((await generateKeyPair('ES256', { extractable: true })).privateKey);
    try {
      await db.send(new PutCommand({ TableName: T(), Item: { ...Key, jwk: JSON.stringify(jwk) }, ConditionExpression: 'attribute_not_exists(pk)' }));
      return [shop, jwk];
    } catch (e) {
      if ((e as Error).name !== 'ConditionalCheckFailedException') throw e;
      return [shop, JSON.parse(await read())];
    }
  };
  return Object.fromEntries(await Promise.all(SHOPS.map((s) => one(s.id))));
}
function keys() {
  if (cached?.table !== T()) {
    cached = { table: T(), keys: load() };
    cached.keys.catch(() => { cached = undefined; });
  }
  return cached.keys;
}

/** 銀行が署名を確かめるための、公開鍵の一覧 */
export async function publicKeys(): Promise<{ keys: JWK[] }> {
  return { keys: Object.entries(await keys()).map(([kid, { d: _, ...jwk }]) => ({ ...jwk, kid, use: 'sig', alg: 'ES256' })) };
}
/** 銀行あての文書に、その店の鍵で署名する。種類ごとに typ を変え、別の用途に使い回せなくする */
export async function sign(shop: string, paper: 'order' | 'charge' | 'refund', orderId: string, claims: Record<string, unknown>): Promise<string> {
  const jwk = (await keys())[shop]!;
  return new SignJWT(claims).setProtectedHeader({ alg: 'ES256', typ: `gekko-${paper}+jwt`, kid: shop })
    .setIssuer(shop).setAudience(env('BANK_ORIGIN')).setSubject(orderId).setIssuedAt().setExpirationTime('1m').sign(await importJWK(jwk, 'ES256'));
}
