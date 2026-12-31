/** 店、決済会社、銀行の間でやり取りする、署名付きの文書。書く側と確かめる側で同じ決まりを使う */
import { GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { SignJWT, createRemoteJWKSet, exportJWK, generateKeyPair, importJWK, jwtVerify, type JWK, type JWTPayload } from 'jose';
import { db } from '../../bank/src/lib/db.ts';

/** 決済会社の名前。銀行は、この署名だけを受け付ける */
export const NETWORK = 'tsukikage';
/** 文書の種類。charge は請求（銀行が承認し、額を押さえる）、void は使われていない番号の取り消し、capture は発送のときの確定、release は確定の前の承認の取り消し、refund は返金。別の種類の署名を使い回せないように分ける */
export type Paper = 'charge' | 'void' | 'capture' | 'release' | 'refund';
/** 銀行どうしの文書。決済会社は通らない。account は口座の名義の照会、credit は振込の入金の依頼 */
export type BankPaper = 'account' | 'credit';
/** 返事。断る理由は、お店には渡さない。残りや上限を推測されないため */
export interface Answer { approved: boolean; /** 銀行の取引番号 */ number?: string }
const typOf = (paper: Paper | BankPaper) => `${paper === 'account' || paper === 'credit' ? 'bank' : 'card'}-${paper}+jwt`;
/** 注文番号と返金の番号の形 */
export const REFERENCE = /^[\w-]{20,64}$/;
/** カード番号。先頭の 6 桁が、発行した銀行を表す */
export const CARD_NUMBER = /^\d{16}$/;
export const issuerOf = (cardNumber: string) => cardNumber.slice(0, 6);

/** 署名鍵の束。最初の 1 回だけ作り、以後は同じものを使う。固定費を増やさないため、有料の保管庫ではなく、持ち主の Lambda だけが読めるテーブルに置く */
export function keyring(table: () => string, ids: readonly string[] | (() => readonly string[])) {
  let cached: { table: string; keys: Promise<Record<string, JWK>> } | undefined;
  const one = async (id: string): Promise<[string, JWK]> => {
    const TableName = table(), Key = { pk: `KEY#${id}`, sk: 'v1' };
    const read = async () => (await db.send(new GetCommand({ TableName, Key, ConsistentRead: true }))).Item?.jwk;
    const found = await read();
    if (found) return [id, JSON.parse(found)];
    const jwk = await exportJWK((await generateKeyPair('ES256', { extractable: true })).privateKey);
    try {
      await db.send(new PutCommand({ TableName, Item: { ...Key, jwk: JSON.stringify(jwk) }, ConditionExpression: 'attribute_not_exists(pk)' }));
      return [id, jwk];
    } catch (e) {
      if ((e as Error).name !== 'ConditionalCheckFailedException') throw e;
      return [id, JSON.parse(await read())];
    }
  };
  const keys = () => {
    if (cached?.table !== table()) {
      cached = { table: table(), keys: Promise.all((typeof ids === 'function' ? ids() : ids).map(one)).then(Object.fromEntries) };
      cached.keys.catch(() => { cached = undefined; });
    }
    return cached!.keys;
  };
  return {
    /** 署名を確かめるための、公開鍵の一覧 */
    publicKeys: async (): Promise<{ keys: JWK[] }> => ({ keys: Object.entries(await keys()).map(([kid, { d: _, ...jwk }]) => ({ ...jwk, kid, use: 'sig', alg: 'ES256' })) }),
    /** 相手あての文書に、id の鍵で署名する。reference は注文番号か、振込の番号 */
    async sign(id: string, to: string, paper: Paper | BankPaper, reference: string, claims: Record<string, unknown>): Promise<string> {
      const jwk = (await keys())[id]!;
      return new SignJWT(claims).setProtectedHeader({ alg: 'ES256', typ: typOf(paper), kid: id })
        .setIssuer(id).setAudience(to).setSubject(reference).setIssuedAt().setExpirationTime('1m').sign(await importJWK(jwk, 'ES256'));
    },
  };
}

const keySets = new Map<string, ReturnType<typeof createRemoteJWKSet>>();
/** 署名を確かめ、書いた人（iss）と中身を返す。鍵は人ごとに違い、ほかの人を名乗ると断る */
export async function verify(jws: string, paper: Paper | BankPaper, from: string, me: string): Promise<{ by: string; claims: JWTPayload & { sub: string } }> {
  if (!keySets.has(from)) keySets.set(from, createRemoteJWKSet(new URL('/.well-known/jwks.json', from)));
  const { payload, protectedHeader } = await jwtVerify(jws, keySets.get(from)!, { audience: me, algorithms: ['ES256'], typ: typOf(paper), maxTokenAge: '2m', requiredClaims: ['iss', 'exp', 'sub'] });
  if (protectedHeader.kid !== payload.iss) throw new UnknownSignerError();
  return { by: payload.iss!, claims: payload as JWTPayload & { sub: string } };
}
export class UnknownSignerError extends Error { constructor() { super('名簿にない相手か、ほかの相手の鍵の署名です'); this.name = 'UnknownSignerError'; } }

/** 文書を送って、返事の本文を受け取る。返事が読めないときは例外にする。届いたかどうかは分からない */
export async function deliver(url: URL, body: string, timeout: number): Promise<Record<string, unknown>> {
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/jose' }, body, redirect: 'error', signal: AbortSignal.timeout(timeout) });
  if (!res.ok) throw new Error(`${url.pathname} の応答 ${res.status}`);
  return (await res.json()) as Record<string, unknown>;
}
/** カードの支払いの文書を送る */
export async function send(url: URL, body: string, timeout: number): Promise<Answer> {
  const { approved, number } = await deliver(url, body, timeout);
  return { approved: approved === true, number: typeof number === 'string' ? number : undefined };
}
