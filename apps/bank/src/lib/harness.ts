/** 公開する Lambda の入り口を、手元で丸ごと動かす土台。自動試験と会話評価（evals/）で使う */
import { createHash, generateKeyPairSync, randomBytes, sign as signBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { CreateTableCommand } from '@aws-sdk/client-dynamodb';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import { shopNames } from '@gekko/core';
import { savePasskey } from '../auth/store.ts';
import { accountOf, balanceOf, openAccount } from './bank.ts';
import type { BankId } from './brand.ts';
import { db, settings } from './db.ts';
import type { UrlEvent, UrlResult } from './lambda-http.ts';
import { createTestTable, newTable } from './testing.ts';

type Handler = (e: UrlEvent) => Promise<UrlResult>;
const HOST = 'bank.test', RESOURCE = `https://${HOST}/bank/mcp`;
const servers: Server[] = [];
export let mcp: Handler, auth: Handler, shop: Handler;
/** もう 1 つの銀行の設定。1 つ目は、環境変数のまま動く。口座とカードは別々で、利用者とパスキーは同じものを使う */
const second: Record<string, string> = { BANK_ID: 'umineko' };
/** この銀行の設定で動かす */
export const at = <X>(bank: BankId, f: () => X): X => (bank === 'gekko' ? f() : settings.run({ ...settings.getStore(), ...second }, f));
/** 銀行どうしのやり取りを途中で切る場面を作る。fail は届かず、drop-after は処理が済んだ後で返事だけが届かない。seen は届いた文書 */
export const link: { fault?: (path: string) => 'fail' | 'drop-after' | undefined; seen: { path: string; body: string }[] } = { seen: [] };
/** うみねこ銀行の、送り先と信じる署名の設定を替える */
export const setPeers = (peers: string) => { second.BANK_PEERS = peers; };
const broken: UrlResult = { statusCode: 502, headers: {}, body: '', isBase64Encoded: false };
const linked = async (path: string, body: string, f: () => Promise<UrlResult>) => {
  if (!path.startsWith('/interbank/')) return f();
  link.seen.push({ path, body });
  const what = link.fault?.(path);
  if (what === 'fail') return broken;
  const r = await f();
  return what === 'drop-after' ? broken : r;
};
let jwt: CryptoKey, issuer: string;
export const event = (method: string, path: string, body?: string, headers: Record<string, string> = {}): UrlEvent => ({ rawPath: path, rawQueryString: '', headers, body, isBase64Encoded: false, requestContext: { domainName: HOST, http: { method } } });
export const textOf = (r: UrlResult) => (r.isBase64Encoded ? Buffer.from(r.body, 'base64').toString() : r.body);
export const listen = async (f: (method: string, path: string, body: string, headers: Record<string, string>) => Promise<UrlResult>) => {
  const s = createServer(async (q, r) => {
    const c: Buffer[] = []; for await (const x of q) c.push(x as Buffer);
    const x = await f(q.method!, q.url!, Buffer.concat(c).toString(), q.headers as Record<string, string>);
    r.writeHead(x.statusCode, x.headers).end(textOf(x));
  });
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
};

export async function start() {
  await createTestTable();
  const base = process.env.BANK_TABLE!;
  const text = (AttributeName: string) => ({ AttributeName, AttributeType: 'S' as const });
  const KeySchema = [{ AttributeName: 'pk', KeyType: 'HASH' as const }, { AttributeName: 'sk', KeyType: 'RANGE' as const }];
  process.env.SHOP_TABLE = await newTable('shop');
  await db.send(new CreateTableCommand({
    TableName: process.env.AUTH_TABLE = `${base}-auth`, BillingMode: 'PAY_PER_REQUEST', AttributeDefinitions: [text('pk'), text('sk'), text('gsi1pk')], KeySchema,
    GlobalSecondaryIndexes: [{ IndexName: 'gsi1', KeySchema: [{ AttributeName: 'gsi1pk', KeyType: 'HASH' }], Projection: { ProjectionType: 'ALL' } }],
  }));
  const pair = await generateKeyPair('RS256');
  jwt = pair.privateKey;
  const jwks = JSON.stringify({ keys: [{ ...(await exportJWK(pair.publicKey)), alg: 'RS256', kid: 'k' }] });
  issuer = await listen(async (method, path, body, headers) => (path === '/jwks' ? { statusCode: 200, headers: { 'content-type': 'application/json' }, body: jwks, isBase64Encoded: false } : linked(path, body, () => auth(event(method, path, body, headers)))));
  second.BANK_TABLE = await newTable('umineko');
  process.env.NETWORK_TABLE = await newTable('network');
  let network: Handler;
  process.env.MERCHANT_ORIGIN = await listen((method, path, body, headers) => shop(event(method, path, body || undefined, headers)));
  process.env.NETWORK_ORIGIN = await listen((method, path, body, headers) => network(event(method, path, body || undefined, headers)));
  // 請求を受ける所は銀行ごとに分け、ログインの発行者は 1 つにする
  second.ISSUER = await listen((method, path, body, headers) => at('umineko', () => linked(path, body, () => auth(event(method, path, body, headers)))));
  second.BANK_PEERS = JSON.stringify({ gekko: { origin: issuer, signer: 'gekko' } });
  process.env.BANK_PEERS = JSON.stringify({ umineko: { origin: second.ISSUER, signer: 'umineko' } });
  Object.assign(process.env, { CONNECTOR_URL: 'https://shop.test/mcp', ISSUER: issuer, BANK_ORIGINS: JSON.stringify({ 990001: issuer, 990002: second.ISSUER }), RESOURCE, PUBLIC_HOST: HOST });
  [mcp, auth, shop, network] = (await Promise.all([import('../mcp/index.ts'), import('../auth/index.ts'), import('../../../shop/src/index.ts'), import('../../../network/src/index.ts')])).map((m) => m.handler) as [Handler, Handler, Handler, Handler];
}
export const stop = () => servers.forEach((s) => s.close());

const sha = (x: string | Buffer) => createHash('sha256').update(x).digest();
/** アクセストークン。断られる場面を作るときだけ、中身を替える。exp に null を渡すと、期限を付けない */
export async function tokenOf(userId: string, { scope = 'bank', audience = RESOURCE, exp = '5m', key = jwt }: { scope?: string; audience?: string; exp?: string | null; key?: CryptoKey } = {}) {
  const t = new SignJWT({ scope, client_id: 't' }).setProtectedHeader({ alg: 'RS256', kid: 'k', typ: 'at+jwt' }).setIssuer(issuer).setAudience(audience).setSubject(userId).setIssuedAt();
  return (exp === null ? t : t.setExpirationTime(exp)).sign(key);
}
/** 口座と試験用のパスキーを持つ人。minutes は、アクセストークンの期限。like に別の銀行の口座の ID を渡すと、同じ明細と残高になる */
export async function person(name: string, minutes = 5, bank: BankId = 'gekko', like?: string) {
  return at(bank, async () => {
  const userId = `h-${name}`;
  await openAccount(userId, { name, kana: '', birthday: '1990-04-01', address: '月見市' }, { purpose: 'x', occupation: 'x' }, userId, like ? () => like : undefined);
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const { x, y } = publicKey.export({ format: 'jwk' }), credentialId = randomBytes(16).toString('base64url');
  // COSE の形の公開鍵（EC2、ES256、P-256）
  const cose = Buffer.concat([Buffer.from('a5010203262001215820', 'hex'), Buffer.from(x!, 'base64url'), Buffer.from('225820', 'hex'), Buffer.from(y!, 'base64url')]);
  await savePasskey({ credentialId, userId, publicKey: cose.toString('base64url'), counter: 0 });
  const token = await tokenOf(userId, { exp: `${minutes}m` });
  const accountId = (await accountOf(userId))!.accountId;
  return {
    bank, userId, accountId, token, balance: () => at(bank, () => balanceOf(accountId)),
    call: async (tool: string, args: object = {}, more: object = {}, capabilities: object = { elicitation: { form: {} } }) => at(bank, () => rpc(mcp, '/mcp', { name: tool, arguments: args, ...more }, { authorization: `Bearer ${token}` }, capabilities)),
    list: () => at(bank, () => rpc(mcp, '/mcp', {}, { authorization: `Bearer ${token}` }, {}, 'tools/list')),
    read: (uri: string) => at(bank, () => rpc(mcp, '/mcp', { uri }, { authorization: `Bearer ${token}`, 'mcp-name': uri }, {}, 'resources/read')),
    /** 承認ページの用意した内容に、パスキーで署名する */
    signature: (challenge: string) => {
      const client = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge, origin: `https://${HOST}` }));
      const data = Buffer.concat([sha(HOST), Buffer.from([5]), Buffer.alloc(4)]);
      const b = (v: Buffer) => v.toString('base64url');
      return { id: credentialId, rawId: credentialId, type: 'public-key', clientExtensionResults: {}, response: { clientDataJSON: b(client), authenticatorData: b(data), signature: b(signBytes('sha256', Buffer.concat([data, sha(client)]), privateKey)) } };
    },
  };
  });
}
const VERSION = '2026-07-28';
export async function rpc(h: Handler, path: string, params: Record<string, unknown>, headers: Record<string, string> = {}, capabilities: object = {}, method = 'tools/call'): Promise<any> {
  const _meta = { 'io.modelcontextprotocol/protocolVersion': VERSION, 'io.modelcontextprotocol/clientInfo': { name: 't', version: '0' }, 'io.modelcontextprotocol/clientCapabilities': capabilities };
  const r = await h(event('POST', path, JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: { ...params, _meta } }), {
    'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': VERSION, 'mcp-method': method, ...(params.name ? { 'mcp-name': String(params.name) } : {}), ...headers,
  }));
  if (method !== 'resources/read' && r.statusCode !== 200) throw new Error(`${r.statusCode} ${r.body}`);
  const body = JSON.parse(r.body);
  return body.result ?? body.error;
}
export const said = (r: any) => r.content.map((c: any) => c.text).join('\n') as string;
export const visit = async (method: string, path: string, body?: object) => { const r = await auth(event(method, path, body && JSON.stringify(body), { 'content-type': 'application/json' })); return { status: r.statusCode, text: textOf(r), json: () => JSON.parse(textOf(r)) }; };
export const pathOf = (url: string) => new URL(url).pathname;
export type Person = Awaited<ReturnType<typeof person>>;
export const approve = async (by: Person, path: string) => at(by.bank, async () => visit('POST', `${path}/verify`, by.signature((await visit('POST', `${path}/options`, {})).json().challenge)));
export const atShop = (name: string, args: object) => rpc(shop, '/mcp', { name, arguments: args });
/** お店が、承認済みの注文をすべて発送し、引き落としまで済ませる */
export const ship = async () => (await import('../../../shop/src/orders.ts')).shipAll(0);
/** Claude の代わりに、銀行で番号をもらい、お店に渡して払う。番号が出なければ、銀行の返事だけを返す */
export async function pay(by: Person, orderId: string): Promise<{ bank: any; shop?: any }> {
  const o = (await (await import('../../../shop/src/orders.ts')).getOrder(orderId))!;
  const bank = await by.call('issue_card_number', { shop: shopNames([o.shop])[0], amount: o.amount });
  const cardNumber = said(bank).match(/\d{16}/)?.[0];
  return cardNumber ? { bank, shop: await atShop('pay_order', { orderId, cardNumber }) } : { bank };
}
export const order = async (...items: { productId: string; quantity: number }[]) => said(await rpc(shop, '/mcp', { name: 'create_order', arguments: { items } })).match(/order-[\w-]+/)![0];
