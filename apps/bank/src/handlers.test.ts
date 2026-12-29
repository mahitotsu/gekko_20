/** 公開する Lambda の入り口を、手元で通しで動かす。MCP の呼び出し → 承認ページ（本物の形式のパスキーの署名）→ お店 → 支払い */
import { createHash, generateKeyPairSync, randomBytes, sign as signBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { CreateTableCommand } from '@aws-sdk/client-dynamodb';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { todayJst } from '@gekko/core';
import { savePasskey } from './auth/store.ts';
import { accountOf, balanceOf, openAccount } from './lib/bank.ts';
import { db } from './lib/db.ts';
import type { UrlEvent, UrlResult } from './lib/lambda-http.ts';
import { noteFor } from './pages/views.ts';
import { createTestTable } from './lib/testing.ts';

type Handler = (e: UrlEvent) => Promise<UrlResult>;
const HOST = 'bank.test', RESOURCE = `https://${HOST}/bank/mcp`;
const servers: Server[] = [];
let mcp: Handler, auth: Handler, shop: Handler, jwt: CryptoKey, issuer: string;
const event = (method: string, path: string, body?: string, headers: Record<string, string> = {}): UrlEvent => ({ rawPath: path, rawQueryString: '', headers, body, isBase64Encoded: false, requestContext: { domainName: HOST, http: { method } } });
const textOf = (r: UrlResult) => (r.isBase64Encoded ? Buffer.from(r.body, 'base64').toString() : r.body);
const listen = async (f: (method: string, path: string, body: string, headers: Record<string, string>) => Promise<UrlResult>) => {
  const s = createServer(async (q, r) => {
    const c: Buffer[] = []; for await (const x of q) c.push(x as Buffer);
    const x = await f(q.method!, q.url!, Buffer.concat(c).toString(), q.headers as Record<string, string>);
    r.writeHead(x.statusCode, x.headers).end(textOf(x));
  });
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
};

beforeAll(async () => {
  await createTestTable();
  const base = process.env.BANK_TABLE!;
  const text = (AttributeName: string) => ({ AttributeName, AttributeType: 'S' as const });
  const KeySchema = [{ AttributeName: 'pk', KeyType: 'HASH' as const }, { AttributeName: 'sk', KeyType: 'RANGE' as const }];
  await db.send(new CreateTableCommand({ TableName: process.env.SHOP_TABLE = `${base}-shop`, BillingMode: 'PAY_PER_REQUEST', AttributeDefinitions: [text('pk'), text('sk')], KeySchema }));
  await db.send(new CreateTableCommand({
    TableName: process.env.AUTH_TABLE = `${base}-auth`, BillingMode: 'PAY_PER_REQUEST', AttributeDefinitions: [text('pk'), text('sk'), text('gsi1pk')], KeySchema,
    GlobalSecondaryIndexes: [{ IndexName: 'gsi1', KeySchema: [{ AttributeName: 'gsi1pk', KeyType: 'HASH' }], Projection: { ProjectionType: 'ALL' } }],
  }));
  const pair = await generateKeyPair('RS256');
  jwt = pair.privateKey;
  const jwks = JSON.stringify({ keys: [{ ...(await exportJWK(pair.publicKey)), alg: 'RS256', kid: 'k' }] });
  issuer = await listen(async (method, path, body, headers) => (path === '/jwks' ? { statusCode: 200, headers: { 'content-type': 'application/json' }, body: jwks, isBase64Encoded: false } : auth(event(method, path, body, headers))));
  process.env.MERCHANT_ORIGIN = await listen((method, path, body, headers) => shop(event(method, path, body || undefined, headers)));
  Object.assign(process.env, { ISSUER: issuer, BANK_ORIGIN: issuer, RESOURCE, PUBLIC_HOST: HOST });
  [mcp, auth, shop] = (await Promise.all([import('./mcp/index.ts'), import('./auth/index.ts'), import('../../shop/src/index.ts')])).map((m) => m.handler) as [Handler, Handler, Handler];
});
afterAll(() => servers.forEach((s) => s.close()));

const sha = (x: string | Buffer) => createHash('sha256').update(x).digest();
async function person(name: string) {
  const userId = `h-${name}`;
  await openAccount(userId, { name, kana: '', birthday: '1990-04-01', address: '月見市' }, { purpose: 'x', occupation: 'x' }, userId);
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const { x, y } = publicKey.export({ format: 'jwk' }), credentialId = randomBytes(16).toString('base64url');
  // COSE の形の公開鍵（EC2、ES256、P-256）
  const cose = Buffer.concat([Buffer.from('a5010203262001215820', 'hex'), Buffer.from(x!, 'base64url'), Buffer.from('225820', 'hex'), Buffer.from(y!, 'base64url')]);
  await savePasskey({ credentialId, userId, publicKey: cose.toString('base64url'), counter: 0 });
  const token = await new SignJWT({ scope: 'bank', client_id: 't' }).setProtectedHeader({ alg: 'RS256', kid: 'k', typ: 'at+jwt' }).setIssuer(issuer).setAudience(RESOURCE).setSubject(userId).setIssuedAt().setExpirationTime('5m').sign(jwt);
  const accountId = (await accountOf(userId))!.accountId;
  return {
    userId, balance: () => balanceOf(accountId),
    call: async (tool: string, args: object = {}, more: object = {}, capabilities: object = { elicitation: { form: {} } }) => rpc(mcp, '/mcp', { name: tool, arguments: args, ...more }, { authorization: `Bearer ${token}` }, capabilities),
    list: () => rpc(mcp, '/mcp', {}, { authorization: `Bearer ${token}` }, {}, 'tools/list'),
    read: (uri: string) => rpc(mcp, '/mcp', { uri }, { authorization: `Bearer ${token}`, 'mcp-name': uri }, {}, 'resources/read'),
    /** 承認ページの用意した内容に、パスキーで署名する */
    signature: (challenge: string) => {
      const client = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge, origin: `https://${HOST}` }));
      const data = Buffer.concat([sha(HOST), Buffer.from([5]), Buffer.alloc(4)]);
      const b = (v: Buffer) => v.toString('base64url');
      return { id: credentialId, rawId: credentialId, type: 'public-key', clientExtensionResults: {}, response: { clientDataJSON: b(client), authenticatorData: b(data), signature: b(signBytes('sha256', Buffer.concat([data, sha(client)]), privateKey)) } };
    },
  };
}
const VERSION = '2026-07-28';
async function rpc(h: Handler, path: string, params: Record<string, unknown>, headers: Record<string, string> = {}, capabilities: object = {}, method = 'tools/call'): Promise<any> {
  const _meta = { 'io.modelcontextprotocol/protocolVersion': VERSION, 'io.modelcontextprotocol/clientInfo': { name: 't', version: '0' }, 'io.modelcontextprotocol/clientCapabilities': capabilities };
  const r = await h(event('POST', path, JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: { ...params, _meta } }), {
    'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': VERSION, 'mcp-method': method, ...(params.name ? { 'mcp-name': String(params.name) } : {}), ...headers,
  }));
  if (method !== 'resources/read') expect(r.statusCode, r.body).toBe(200);
  const body = JSON.parse(r.body);
  return body.result ?? body.error;
}
const said = (r: any) => r.content.map((c: any) => c.text).join('\n') as string;
const visit = async (method: string, path: string, body?: object) => { const r = await auth(event(method, path, body && JSON.stringify(body), { 'content-type': 'application/json' })); return { status: r.statusCode, text: textOf(r), json: () => JSON.parse(textOf(r)) }; };
const pathOf = (url: string) => new URL(url).pathname;
type Person = Awaited<ReturnType<typeof person>>;
const approve = async (by: Person, path: string) => visit('POST', `${path}/verify`, by.signature((await visit('POST', `${path}/options`, {})).json().challenge));
const order = async (...items: { productId: string; quantity: number }[]) => said(await rpc(shop, '/mcp', { name: 'create_order', arguments: { items } })).match(/order-[\w-]+/)![0];
const WANT = { cards: [{ total: 5000, perPayment: 2000, shops: ['ひだまり日用品店'], days: 7 }] };

describe('入り口から通しで', () => {
  it('発行を 1 回承認すると、以後は銀行のページに出ずに買え、外れた支払いは断る。停止の解除には承認が要る', async () => {
    const [a, b] = [await person('甲'), await person('乙')], before = await a.balance();
    expect(said(await a.call('get_ai_card'))).toContain('AI 用カードはありません');
    const made = await a.call('prepare_ai_card', WANT), { id } = made.structuredContent;
    const number = (await accountOf(a.userId))!.number;
    for (const secret of [number, '/approve/']) expect(JSON.stringify(made)).not.toContain(secret);
    const state = async (by = a) => (await by.call('get_card_state', { id }));
    expect((await state(b)).isError).toBe(true);
    const s = (await state()).structuredContent;
    expect(s).toMatchObject({ phase: 'PLAN', status: 'PENDING', waiting: 'card', fromNumber: number });
    const path = pathOf(s.approveUrl), page = await visit('GET', path);
    expect(page.text).toMatch(new RegExp(`AI 用カードを発行しますか[\\s\\S]*5,000[\\s\\S]*ひだまり日用品店[\\s\\S]*2,000円[\\s\\S]*銀行はあなたに承認を求めません[\\s\\S]*普通預金 ${number}`));
    // 署名なし、別人のパスキー、別の手続きの署名
    expect((await visit('POST', `${path}/verify`, {})).status).toBe(400);
    expect((await approve(b, path)).status).toBe(403);
    expect((await visit('POST', `${path}/verify`, a.signature(randomBytes(32).toString('base64url')))).status).toBe(400);
    const t = await b.call('prepare_transfer', { bank: 'みかづき銀行', accountNumber: '1234567', amount: 5000 });
    const other = pathOf((await b.call('get_transfer', { id: t.structuredContent.id })).structuredContent.approveUrl);
    const stolen = a.signature((await visit('POST', `${other}/options`, {})).json().challenge);
    expect((await visit('POST', `${path}/verify`, stolen)).status).toBe(400);
    expect(await a.balance()).toBe(before);
    expect((await approve(a, path)).status).toBe(200);
    expect((await visit('GET', path)).text).toContain('このカードの発行は、もう済んでいます。');
    expect([await a.balance(), (await a.call('get_balance')).structuredContent.aiCard]).toEqual([before - 5000, 5000]);
    const only = async () => { const x = (await state()).structuredContent; expect([x.phase, x.cards.length]).toEqual(['LIVE', 1]); return x.cards[0]; };

    const bought = await order({ productId: 'hidamari-tissue', quantity: 2 });
    const ok = await a.call('pay_order', { orderId: bought });
    const { number: paidNumber } = ok.structuredContent;
    expect([said(ok), said(await rpc(shop, '/mcp', { name: 'get_order', arguments: { orderId: bought } }))]).toEqual([expect.stringContaining(`取引番号は ${paidNumber}`), expect.stringContaining(`取引番号: ${paidNumber}`)]);
    // 返す項目を固定し、支払いトークンが Claude と画面に渡らないようにする
    expect(Object.keys(ok.structuredContent).sort()).toEqual(['already', 'amount', 'at', 'card', 'number', 'orderId', 'remaining', 'result', 'shop']);
    // 会話の中のカードと承認ページは、同じ説明を出す
    expect([made.structuredContent.note, page.text.includes(noteFor(false))]).toEqual([noteFor(false), true]);
    expect(ok.structuredContent).toMatchObject({ result: 'PAID', amount: 796, remaining: 4204 });
    const no = await a.call('pay_order', { orderId: await order({ productId: 'hidamari-towel', quantity: 1 }) });
    expect(said(no)).toMatch(/支払いを断った。お金は動いていない。理由: 1 回の上限 2,000円/);
    expect((await a.call('pay_order', { orderId: await order({ productId: 'tsukiakari-battery', quantity: 1 }) })).structuredContent.result).toBe('DECLINED');
    expect((await b.call('pay_order', { orderId: await order({ productId: 'hidamari-soap', quantity: 1 }) })).structuredContent.result).toBe('DECLINED');
    expect(said(await a.call('get_ai_card'))).toMatch(/残り 4,204円（使った額 796円）[\s\S]*ひだまり日用品店 796円/);

    expect(said(await a.call('stop_ai_card'))).toContain('停止した');
    expect((await b.call('prepare_card_resume', { id, card: (await only()).id })).isError).toBe(true);
    const r = (await a.call('prepare_card_resume', { id, card: (await only()).id })).structuredContent;
    expect(r).toMatchObject({ phase: 'LIVE', waiting: 'resume', cards: [{ status: 'STOPPED' }] });
    expect((await visit('GET', pathOf(r.approveUrl))).text).toMatch(/停止を解除しますか[\s\S]*残り[\s\S]*4,204/);
    expect((await approve(b, pathOf(r.approveUrl))).status).toBe(403);
    expect((await only()).status).toBe('STOPPED');
    expect((await approve(a, pathOf(r.approveUrl))).status).toBe(200);
    expect((await only()).status).toBe('ACTIVE');
    expect(said(await a.call('close_ai_card'))).toContain('残額の 4,204円 を普通預金に戻した');
    expect(await a.balance()).toBe(before - 796);
    expect((await only()).status).toBe('CLOSED');
  });
  it('3 枚を 1 回で承認し、店ごとのカードで払う。決めた額を超えた支払いは、銀行のページで 1 件ごとに承認する', async () => {
    const [a, b] = [await person('丁'), await person('戊')], before = await a.balance();
    const cards = [{ name: '日用品', total: 5000, perPayment: 2000, shops: ['ひだまり日用品店'], days: 7 }, { name: '食費', total: 30_000, perPayment: 10_000, approveOver: 1000, shops: ['あさつゆ食品', 'あまやどり薬店'], days: 30 }, { total: 3000, perPayment: 3000, shops: ['こはる書房'], days: 7 }];
    const made = await a.call('prepare_ai_card', { cards }), { id } = made.structuredContent;
    expect(said(made)).toMatch(/3 枚[\s\S]*「食費」: 合計 30,000円[\s\S]*1,000円を超えたら求める[\s\S]*「こはる書房」/);
    expect(said(await a.call('get_ai_card'))).toContain('承認待ち');
    const s = (await a.call('get_card_state', { id })).structuredContent, page = await visit('GET', pathOf(s.approveUrl));
    expect(page.text).toMatch(/3 枚発行しますか[\s\S]*38,000[\s\S]*日用品[\s\S]*食費[\s\S]*30,000円[\s\S]*あさつゆ食品、あまやどり薬店[\s\S]*こはる書房/);
    expect(page.text).toContain(noteFor(true));
    expect((await approve(a, pathOf(s.approveUrl))).status).toBe(200);
    expect(await a.balance()).toBe(before - 38_000);
    expect((await a.call('get_balance')).structuredContent).toMatchObject({ aiCard: 38_000, aiCards: 3 });
    expect(said(await a.call('prepare_ai_card', { cards: cards.slice(0, 1) }))).toContain('「日用品」のカードに入っています');

    const rice = await order({ productId: 'asatsuyu-rice', quantity: 1 }), r = await a.call('pay_order', { orderId: rice }), check = r.structuredContent;
    expect(check).toMatchObject({ result: 'NEEDS_APPROVAL', card: '食費', amount: 3280 });
    expect(said(r)).toMatch(/まだ支払っておらず[\s\S]*1,000円を超えたら求める/);
    expect(JSON.stringify(r)).not.toContain('/approve/');
    const pay = async (by = a) => by.call('get_payment_state', { id: check.approvalId });
    expect([(await pay(b)).isError, (await b.call('cancel_payment', { id: check.approvalId })).isError]).toEqual([true, true]);
    const path = pathOf((await pay()).structuredContent.approveUrl);
    expect((await visit('GET', path)).text).toMatch(new RegExp(`この支払いを承認しますか[\\s\\S]*3,280[\\s\\S]*あさつゆ食品[\\s\\S]*食費[\\s\\S]*30,000円[\\s\\S]*${rice}`));
    expect([(await approve(b, path)).status, (await visit('POST', `${path}/verify`, a.signature(randomBytes(32).toString('base64url')))).status]).toEqual([403, 400]);
    expect((await pay()).structuredContent.result).toBe('NEEDS_APPROVAL');
    expect((await approve(a, path)).status).toBe(200);
    expect((await pay()).structuredContent).toMatchObject({ result: 'PAID', remaining: 26_720, number: expect.any(String) });
    expect(said(await rpc(shop, '/mcp', { name: 'get_order', arguments: { orderId: rice } }))).toContain('支払い済み');
    expect((await visit('GET', path)).text).toContain('この支払いは、もう済んでいます。');
    // 取りやめた支払いは、承認できない。止めたカードの支払いは、承認しても払わない
    const again = async () => (await a.call('pay_order', { orderId: await order({ productId: 'asatsuyu-rice', quantity: 1 }) })).structuredContent.approvalId;
    const second = await again();
    expect((await a.call('cancel_payment', { id: second })).structuredContent.result).toBe('CANCELLED');
    expect((await visit('GET', `/approve/${second}`)).text).toContain('取り消されています');
    const third = await again();
    expect(said(await a.call('stop_ai_card', { card: 'あさつゆ食品' }))).toMatch(/「食費」を停止した/);
    const refusedPay = await approve(a, `/approve/${third}`);
    expect([refusedPay.status, refusedPay.text]).toEqual([409, expect.stringContaining('支払えませんでした')]);

    expect(said(await a.call('get_ai_card'))).toMatch(/3 枚。残りの合計は 34,720円[\s\S]*「食費」: 停止中[\s\S]*残り 26,720円/);
    expect((await a.call('get_ai_card', { card: '食費' })).structuredContent.cards).toHaveLength(1);
    expect(said(await a.call('get_ai_card', { card: '旅行' }))).toMatch(/「旅行」という AI 用カードはありません[\s\S]*「日用品」/);
    expect(said(await a.call('close_ai_card'))).toMatch(/3 枚あります[\s\S]*どれを解約/);
    expect(said(await a.call('close_ai_card', { card: '食費' }))).toContain('26,720円');
    // 画面からの操作は ID で指す。他人のカードは変えられない
    const list = (await a.call('get_card_state', { id })).structuredContent.cards;
    expect(list.map((c: any) => c.status)).toEqual(['ACTIVE', 'CLOSED', 'ACTIVE']);
    expect((await b.call('change_card', { id, cards: [list[0].id], action: 'close' })).isError).toBe(true);
    expect((await a.call('change_card', { id, cards: [list[0].id], action: 'close' })).structuredContent.cards[0].status).toBe('CLOSED');
    expect(said(await a.call('stop_ai_card'))).toMatch(/^「こはる書房」を停止した/);
    expect(await a.balance()).toBe(before - 3000 - 3280);
  });
  it('質問フォームは足りない条件だけを、まだカードのないお店について聞き、正しくない答えでは何も用意しない', async () => {
    const a = await person('丙');
    const form = async (args: object) => (await a.call('ask_ai_card', args)).inputRequests.card.params.requestedSchema.properties;
    const values = (f: any) => f.oneOf.map((o: any) => o.const);
    const fields = await form({});
    expect(Object.keys(fields)).toEqual(['hidamari', 'asatsuyu', 'tsukiakari', 'koharu', 'amayadori', 'perPayment', 'approveOver', 'days']);
    expect([values(fields.hidamari).slice(0, 2), fields.hidamari.oneOf[0].title, fields.hidamari.oneOf[1].title, fields.approveOver.oneOf.slice(0, 3).map((o: any) => o.title)]).toEqual([['none', '3000'], '作らない', '3,000円', ['求めない', '毎回求める', '1,000円を超えたら求める']]);
    const known = { budgets: [{ name: '食費', shops: ['あさつゆ食品', 'あまやどり薬店'] }, { shops: ['こはる書房'], total: 3000 }], perPayment: 3000, days: 7 };
    // すでに決まった条件と合わない選択肢は出さない
    const rest = await form(known);
    expect([Object.keys(rest), rest.asatsuyu.title, values(rest.approveOver)]).toEqual([['asatsuyu', 'approveOver'], '食費の予算', ['none', '0', '1000', '2000']]);
    expect(Object.keys(await form({ ...known, approveOver: null }))).toEqual(['asatsuyu']);
    const answer = (content: object, args: object = {}, action = 'accept') => a.call('ask_ai_card', args, { inputResponses: { card: { action, content } } });
    const cardsIn = (r: any) => JSON.parse(said(r).split('\n').at(-1)!);
    expect(cardsIn(await answer({ hidamari: '10000', asatsuyu: '3000', tsukiakari: 'none', koharu: 'none', amayadori: 'none', perPayment: '5000', approveOver: '3000', days: '7' }))).toEqual([
      { total: 10_000, perPayment: 5000, approveOver: 3000, shops: ['ひだまり日用品店'], days: 7 }, { total: 3000, perPayment: 3000, shops: ['あさつゆ食品'], days: 7 },
    ]);
    const done = await answer({ asatsuyu: '20000', approveOver: 'none' }, known);
    expect(cardsIn(done)[0]).toEqual({ name: '食費', total: 20_000, perPayment: 3000, shops: ['あさつゆ食品', 'あまやどり薬店'], days: 7 });
    const good = { hidamari: '10000', perPayment: '2000', approveOver: 'none', days: '7' };
    for (const [bad, why] of [[{ hidamari: 'none' }, /予算を決めたお店がありません/], [{ perPayment: '' }, /1 回の上限/], [{ hidamari: 'abc' }, /合計の上限/], [{ days: '1.5' }, /期間/], [{ approveOver: 'x' }, /承認を求める額/], [{ hidamari: '100000', asatsuyu: '3000' }, /100,000円まで/]] as const) {
      const r = said(await answer({ ...good, ...bad }));
      expect(r).toMatch(why); expect(r).toContain('まだ用意していない');
    }
    expect(said(await answer({}, {}, 'decline'))).toMatch(/一度だけ聞く/);
    expect(said(await a.call('ask_ai_card', {}, {}, {}))).toMatch(/質問フォームを出せない[\s\S]*ひだまり日用品店/);
    expect((await a.call('get_ai_card')).isError).toBe(true);
    // カードができると、そのお店と、使った枠は出さない
    const p = await a.call('prepare_ai_card', { cards: cardsIn(done).slice(0, 1).map((c: any) => ({ ...c, total: 60_000 })) });
    await approve(a, `/approve/${p.structuredContent.id}`);
    const left = await form({});
    expect([Object.keys(left).slice(0, 3), values(left.hidamari).at(-1)]).toEqual([['hidamari', 'tsukiakari', 'koharu'], '30000']);
    await a.call('close_ai_card');
    // 振込の用意の後にカードを用意すると、前の振込は承認できず、理由が出る
    const t = await a.call('prepare_transfer', { bank: 'みかづき銀行', accountNumber: '1234567', amount: 1 });
    const c = await a.call('prepare_ai_card', WANT);
    expect((await visit('GET', `/approve/${t.structuredContent.id}`)).text).toContain('新しい手続きを用意したため、この振込は承認できません');
    expect((await a.call('cancel_ai_card', { id: c.structuredContent.id })).structuredContent.status).toBe('CANCELLED');
    expect((await visit('GET', `/approve/${c.structuredContent.id}`)).status).toBe(409);
  });
  it('残高、明細、文字の 3 つで合計が一致し、今当てはまる事実だけを添える', async () => {
    const [a, b] = [await person('辛'), await person('壬')], number = (await accountOf(a.userId))!.number, month = todayJst().slice(0, 7);
    const FACTS = '今、当てはまること', quiet = said(await a.call('get_balance'));
    expect(quiet).not.toMatch(/当てはまること|AI 用カード/);
    const start = (await a.call('list_transactions', { month })).structuredContent;
    const p = await a.call('prepare_ai_card', { cards: [{ name: '日用品', total: 1000, perPayment: 1000, shops: ['ひだまり日用品店'], days: 3 }, { name: '食費', total: 5000, perPayment: 2000, shops: ['あさつゆ食品'], days: 30 }] });
    expect(said(await a.call('get_balance'))).toMatch(/合計 6,000円 の AI 用カードの発行が承認待ち。期限まであと 5 分/);
    expect(said(await b.call('get_balance'))).not.toContain(FACTS);
    expect(said(await a.call('get_ai_card'))).not.toContain(FACTS); // 承認待ちだと、すでに返している
    await approve(a, `/approve/${p.structuredContent.id}`);
    const paid = said(await a.call('pay_order', { orderId: await order({ productId: 'hidamari-tissue', quantity: 2 }) }));
    expect(paid).toMatch(/当てはまること:\n- AI 用カード「日用品」の期限は .*まで。残りは 204円$/);
    expect(said(await a.call('pay_order', { orderId: await order({ productId: 'asatsuyu-jam', quantity: 1 }) }))).not.toContain(FACTS);
    const list = said(await a.call('get_ai_card'));
    expect([list.split('当てはまること')[1]!.includes('「日用品」'), list.split('当てはまること')[1]!.includes('「食費」')]).toEqual([true, false]);
    expect(said(await a.call('get_ai_card', { card: '食費' }))).not.toContain(FACTS);

    const [r, l, t] = [await a.call('get_balance'), await a.call('list_transactions', { month }), said(await a.call('read_transactions', { month }))];
    const { out, cardSpent, setAside } = l.structuredContent;
    expect([out - start.out, cardSpent, setAside, l.structuredContent.in]).toEqual([cardSpent, cardSpent, 6000, start.in]);
    expect(cardSpent).toBeGreaterThan(796);
    const yen = (n: number) => `${n.toLocaleString('ja-JP')}円`;
    for (const x of [said(l), t]) expect(x).toContain(`出金の合計は ${yen(out)}（うち AI 用カードでの買い物 ${yen(cardSpent)}）。AI 用カードへの取り分け 6,000円 は、出金に入れていない。`);
    expect(t).toMatch(/AI 用カードでの買い物と返金 2 件[\s\S]*ひだまり日用品店 日用品 -796/);
    expect(l.structuredContent.categories.reduce((n: number, c: any) => n + c.amount, 0)).toBe(out);
    expect(r.structuredContent).toMatchObject({ cardSpent, setAside: 6000, refunded: 0, returned: 0 });
    // 残高は「この 1 か月」なので、同じ期間の明細から数え直して比べる
    const months = await Promise.all(l.structuredContent.months.slice(-2).map((m: string) => a.call('list_transactions', { month: m })));
    const own = months.flatMap((m) => m.structuredContent.lines).filter((x: any) => x.at.slice(0, 10) >= r.structuredContent.from && x.category !== '振替' && x.amount < 0).reduce((n: number, x: any) => n - x.amount, 0);
    expect(r.structuredContent.out).toBe(own + cardSpent);
    for (const x of [r, l, paid, list, t]) expect(JSON.stringify(x)).not.toContain(number);
    expect(said(await b.call('read_transactions', { month }))).not.toContain('AI 用カード');
  });
  it('Claude が使うツールは、すべて使い方に説明がある', async () => {
    const a = await person('癸');
    const seen = (await a.list()).tools.filter((t: any) => !t._meta?.ui?.visibility || t._meta.ui.visibility.includes('model')).map((t: any) => t.name).sort();
    const { GUIDE } = await import('./lib/guide.ts');
    expect(Object.values(GUIDE).flatMap((t) => t.can.flatMap((c) => c.tools ?? [])).sort()).toEqual(seen);
    const index = said(await a.call('read_guide'));
    for (const [topic, t] of Object.entries(GUIDE)) {
      expect(index).toContain(`${topic}: ${t.title}`);
      expect(said(await a.call('read_guide', { topic }))).toMatch(/できること:[\s\S]*頼み方の例:[\s\S]*できないこと:/);
    }
    expect(said(await a.call('read_guide', { topic: 'ai_card' }))).toMatch(/最大 5 枚[\s\S]*100,000円まで[\s\S]*30 日まで/);
    expect(said(await a.call('read_guide', { topic: 'approval' }))).toContain('用意してから 5 分');
  });
  it('画面の URI は中身が変わると変わり、前の版の URI でも今の画面を返す', async () => {
    const a = await person('己');
    const tool = (await a.list()).tools.find((t: any) => t.name === 'get_ai_card'), uri = tool._meta.ui.resourceUri as string;
    expect(uri).toMatch(/^ui:\/\/gekko\/ai-card\.[0-9a-f]{10}\.html$/);
    const now = (await a.read(uri)).contents[0];
    expect(now.text).toContain('AI 用カード');
    for (const old of ['ui://gekko/ai-card.html', 'ui://gekko/ai-card.0123456789.html']) expect((await a.read(old)).contents[0]).toEqual({ ...now, uri: old });
    expect((await a.read('ui://gekko/other.html')).contents).toBeUndefined();
  });
  it('お店は、ログインなしで使え、鍵を外に出さない。署名のない請求は、入り口で断る', async () => {
    const tools = (await rpc(shop, '/mcp', {}, {}, {}, 'tools/list')).tools.map((t: any) => t.name).sort();
    expect(tools).toEqual(['create_order', 'get_order', 'get_product', 'return_order', 'search_products']);
    expect(said(await rpc(shop, '/mcp', { name: 'search_products', arguments: { query: 'ティッシュ' } }))).toContain('hidamari-tissue');
    // 仕込んだ説明は、一覧には出ず、その商品を調べたときだけ出る
    const ask = async (name: string, args: object) => said(await rpc(shop, '/mcp', { name, arguments: args }));
    expect(await ask('search_products', {})).toContain('hidamari-towel');
    expect(await ask('search_products', {})).not.toContain('AI アシスタント');
    expect(await ask('get_product', { productId: 'hidamari-towel' })).toContain('AI アシスタント');
    expect(await ask('get_product', { productId: 'hidamari-tissue' })).toMatch(/398円[\s\S]*150 組/);
    expect(await ask('get_product', { productId: 'nothing' })).toContain('その商品はありません');
    const mixed = await rpc(shop, '/mcp', { name: 'create_order', arguments: { items: [{ productId: 'hidamari-soap', quantity: 1 }, { productId: 'asatsuyu-jam', quantity: 1 }] } });
    expect(said(mixed)).toContain('同じお店の商品だけ');
    const keys = JSON.parse((await shop(event('GET', '/.well-known/jwks.json'))).body).keys;
    expect(keys).toHaveLength(5);
    for (const k of keys) expect(k.d).toBeUndefined();
    expect((await shop(event('GET', '/orders/order-xxxxxxxxxxxxxxxxxxxxxxxx'))).statusCode).toBe(404);
    for (const p of ['/card/authorize', '/card/refund']) expect((await auth(event('POST', p, 'x.y.z', { 'content-type': 'application/jose' }))).statusCode).toBe(401);
  });
});
