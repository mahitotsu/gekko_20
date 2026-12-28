/** AI 用カードの試験。本物のお店のコードと、銀行の受け口を、手元の HTTP でつないで動かす */
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { CreateTableCommand } from '@aws-sdk/client-dynamodb';
import { GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { SignJWT, generateKeyPair, importJWK } from 'jose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { addDays, todayJst } from '@gekko/core';
import { handler as shopHandler } from '../../../shop/src/index.ts';
import { sign } from '../../../shop/src/keys.ts';
import { createOrder, getOrder, returnOrder } from '../../../shop/src/orders.ts';
import { merchantRequest } from '../auth/merchant.ts';
import { getApproval, latestApproval } from './approvals.ts';
import { balanceOf, linesOf, openAccount, type Account } from './bank.ts';
import { cancelIssue, closeCard, executeIssue, executeResume, getIssue, getResume, issueChallenge, openCardOf, prepareCard, prepareResume, readCard, remainingOf, resumeChallenge, stopCard, type Card } from './cards.ts';
import { db } from './db.ts';
import { payOrder, usesOf } from './payments.ts';
import { audit, createTestTable } from './testing.ts';
import { challengeOf, executeTransfer, getTransfer, prepareTransfer } from './transfers.ts';

const servers: Server[] = [];
/** 途中で切れる場面を作るために、試験ごとに差し替える */
let hook: { bank?: (path: string) => 'drop-after' | 'fail' | undefined; seen: { path: string; body: string }[] } = { seen: [] };
const bodyOf = async (q: IncomingMessage) => { const c: Buffer[] = []; for await (const x of q) c.push(x as Buffer); return Buffer.concat(c).toString(); };
const listen = async (f: Parameters<typeof createServer>[1]) => {
  const s = createServer(f); servers.push(s);
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
};

beforeAll(async () => {
  await createTestTable();
  process.env.SHOP_TABLE = `${process.env.BANK_TABLE}-shop`;
  await db.send(new CreateTableCommand({
    TableName: process.env.SHOP_TABLE, BillingMode: 'PAY_PER_REQUEST',
    AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }, { AttributeName: 'sk', AttributeType: 'S' }],
    KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }, { AttributeName: 'sk', KeyType: 'RANGE' }],
  }));
  process.env.MERCHANT_ORIGIN = await listen(async (q, r) => {
    const body = await bodyOf(q);
    hook.seen.push({ path: q.url!, body });
    const x = await shopHandler({ rawPath: q.url!, rawQueryString: '', headers: q.headers as Record<string, string>, body: body || undefined, isBase64Encoded: false, requestContext: { domainName: 'shop.test', http: { method: q.method! } } });
    r.writeHead(x.statusCode, x.headers).end(x.body);
  });
  process.env.ISSUER = process.env.BANK_ORIGIN = await listen(async (q, r) => {
    const body = await bodyOf(q), what = hook.bank?.(q.url!);
    hook.seen.push({ path: q.url!, body });
    if (what === 'fail') return void r.writeHead(503).end();
    const x = await merchantRequest(q.url!, body);
    // 記録は済んだが、返事がお店に届かなかった場面
    if (what === 'drop-after') return void q.socket.destroy();
    r.writeHead(x.status, { 'content-type': 'application/json' }).end(JSON.stringify(x.body));
  });
});
beforeEach(() => { hook = { seen: [] }; });
afterAll(() => servers.forEach((s) => s.close()));

let n = 0;
async function person(): Promise<Account> {
  const id = `card-user-${++n}`;
  return openAccount(id, { name: '月光 花子', kana: '', birthday: '1990-04-01', address: '月見市' }, { purpose: 'x', occupation: 'x' }, `card-${id}`);
}
const WANT = { total: 5000, perPayment: 2000, shops: ['hidamari'], days: 7 };
async function issued(over: Partial<typeof WANT> = {}) {
  const a = await person(), before = await balanceOf(a.accountId);
  const card = await prepareCard(a.userId, { ...WANT, ...over });
  expect(await executeIssue(card)).toBe('DONE');
  return { a, before, card };
}
const order = (...items: [string, number?][]) => createOrder(items.map(([productId, quantity = 1]) => ({ productId, quantity })));
const patch = (pk: string, field: string, value: unknown, table = process.env.BANK_TABLE) => db.send(new UpdateCommand({
  TableName: table, Key: { pk, sk: 'META' }, UpdateExpression: 'SET #f = :v', ExpressionAttributeNames: { '#f': field }, ExpressionAttributeValues: { ':v': value },
}));
const left = (c: Card) => balanceOf(c.pocketId);
const post = async (path: string, jws: string) => { const r = await merchantRequest(path, jws); return 'approved' in r.body ? r.body.approved : r.status; };

describe('AI 用カードの発行、停止、解約', () => {
  it('用意だけではお金は動かない。発行すると、合計の額が普通預金から移る。2 回実行しても 1 回だけ', async () => {
    const a = await person(), before = await balanceOf(a.accountId);
    const card = await prepareCard(a.userId, WANT);
    expect([await balanceOf(a.accountId), await openCardOf(a.userId)]).toEqual([before, undefined]);
    expect((await Promise.all([executeIssue(card), executeIssue(card), executeIssue(card)]))).toEqual(['DONE', 'DONE', 'DONE']);
    expect([await balanceOf(a.accountId), await left(card)]).toEqual([before - 5000, 5000]);
    expect((await linesOf(a.accountId, '2000-01-01', '2999-12-31', 1))[0]).toMatchObject({ description: 'AI 用カードへ取り分け', category: '振替', amount: -5000 });
    expect((await openCardOf(a.userId))).toMatchObject({ id: card.id, status: 'ACTIVE', lastDay: addDays(todayJst(), 7) });
    await expect(prepareCard(a.userId, WANT)).rejects.toThrow('1 人 1 枚');
    await audit();
  });
  it('条件の外、残高不足、口座のない人は、用意の時点で断る', async () => {
    const a = await person();
    await expect(prepareCard(a.userId, { ...WANT, total: 100_001 })).rejects.toThrow('合計の上限');
    await expect(prepareCard(a.userId, { ...WANT, shops: ['unknown'] })).rejects.toThrow('登録されていない');
    await expect(prepareCard('nobody', WANT)).rejects.toThrow('口座がまだありません');
    const all = await balanceOf(a.accountId);
    const card = await prepareCard(a.userId, { ...WANT, total: 100_000 });
    // 承認までの間に残高が減った
    while (await balanceOf(a.accountId) >= 100_000) {
      const amount = Math.min(await balanceOf(a.accountId) - 99_999, 1_000_000);
      await executeTransfer((await prepareTransfer(a.userId, { bank: 'みかづき銀行', number: '1234567' }, amount)).transfer);
    }
    await db.send(new UpdateCommand({ TableName: process.env.BANK_TABLE, Key: { pk: `USER#${a.userId}`, sk: 'LATEST_APPROVAL' }, UpdateExpression: 'SET approvalId = :i, kind = :k', ExpressionAttributeValues: { ':i': card.id, ':k': 'card' } }));
    expect(await executeIssue(card)).toBe('FAILED');
    expect(await balanceOf(a.accountId)).toBe(99_999);
    expect(all).toBeGreaterThan(99_999);
  });
  it('承認できるのは、振込も含めて最後に用意した 1 件だけ。取り消しと期限切れでも発行されない', async () => {
    const a = await person(), before = await balanceOf(a.accountId);
    const { transfer } = await prepareTransfer(a.userId, { bank: 'みかづき銀行', number: '1234567' }, 100);
    const c1 = await prepareCard(a.userId, WANT);
    expect(await executeTransfer(transfer)).toBe('SUPERSEDED');
    expect(await latestApproval(a.userId)).toMatchObject({ kind: 'card', id: c1.id, status: 'PENDING' });
    const c2 = await prepareCard(a.userId, WANT);
    expect(await executeIssue(c1)).toBe('SUPERSEDED');
    await cancelIssue(c2.id);
    expect(await executeIssue(c2)).toBe('CANCELLED');
    const c3 = await prepareCard(a.userId, WANT);
    await patch(`CARD#${c3.id}`, 'expiresAt', 1);
    expect(await executeIssue(c3)).toBe('EXPIRED');
    expect([await balanceOf(a.accountId), await openCardOf(a.userId)]).toEqual([before, undefined]);
  });
  it('署名の対象は、条件と手続きの種類に結び付く。承認の前に条件を書き換えると、発行できない', async () => {
    const a = await person(), before = await balanceOf(a.accountId);
    const card = await prepareCard(a.userId, WANT), c = issueChallenge(card);
    for (const over of [{ total: 50_000 }, { perPayment: 5000 }, { shops: ['hidamari', 'asatsuyu'] }, { lastDay: '2099-01-01' }, { accountId: 'x' }, { userId: 'x' }, { nonce: 'x' }]) expect(issueChallenge({ ...card, ...over })).not.toBe(c);
    expect(resumeChallenge({ ...card, cardId: card.id, status: 'PENDING' })).not.toBe(c);
    const { transfer } = await prepareTransfer(a.userId, { bank: 'みかづき銀行', number: '1234567' }, 5000);
    expect(challengeOf({ ...transfer, id: card.id, nonce: card.nonce, expiresAt: card.expiresAt })).not.toBe(c);
    for (const [field, value] of [['total', 50_000], ['perPayment', 5000], ['shops', ['hidamari', 'tsukiakari']], ['lastDay', '2099-01-01']] as const) {
      const x = await prepareCard(a.userId, WANT);
      await patch(`CARD#${x.id}`, field, value);
      expect(await executeIssue(x)).toBe('PENDING');
      expect((await getApproval(x.id))!.challenge).not.toBe(issueChallenge(x));
    }
    expect(await balanceOf(a.accountId)).toBe(before);
  });
  it('停止はすぐ効き、解除は承認まで効かない。解除を待つ間に停止し直すと、その承認は使えない', async () => {
    const { a, card } = await issued();
    await expect(prepareResume(a.userId)).rejects.toThrow('停止していません');
    expect((await stopCard(a.userId)).status).toBe('STOPPED');
    expect((await stopCard(a.userId)).status).toBe('STOPPED');
    const r1 = await prepareResume(a.userId);
    expect((await openCardOf(a.userId))!.status).toBe('STOPPED');
    await stopCard(a.userId);
    expect(await executeResume(r1)).toBe('CANCELLED');
    const r2 = await prepareResume(a.userId);
    expect((await (await getApproval(r2.id))!.view())).toMatchObject({ amount: 5000, prefix: '残り' });
    expect(await executeResume(r2)).toBe('DONE');
    expect((await openCardOf(a.userId))!.status).toBe('ACTIVE');
    await stopCard(a.userId);
    expect(await executeResume(r2)).toBe('DONE'); // 済んだ承認を使い回しても、停止のまま
    expect((await openCardOf(a.userId))!.status).toBe('STOPPED');
    const r3 = await prepareResume(a.userId);
    await patch(`RESUME#${r3.id}`, 'expiresAt', 1);
    expect([await executeResume(r3), (await getResume(r3.id))!.status]).toEqual(['EXPIRED', 'EXPIRED']);
    await patch(`CARD#${card.id}`, 'lastDay', '2020-01-01');
    await expect(prepareResume(a.userId)).rejects.toThrow('期限が過ぎている');
  });
  it('解約すると残額が普通預金に戻り、新しいカードを作れる。同時に解約しても 1 回だけ', async () => {
    const { a, before, card } = await issued();
    const o = await order(['hidamari-tissue']);
    expect((await payOrder(a.userId, o.id)).result).toBe('PAID');
    const rs = await Promise.allSettled([closeCard(a.userId), closeCard(a.userId)]);
    for (const r of rs) if (r.status === 'fulfilled') expect(r.value.returned).toBe(5000 - 398); else expect(String(r.reason)).toMatch(/ありません/);
    expect(rs.some((r) => r.status === 'fulfilled')).toBe(true);
    expect([await balanceOf(a.accountId), await left(card), await openCardOf(a.userId)]).toEqual([before - 398, 0, undefined]);
    expect((await getIssue(card.id))!.status).toBe('DONE');
    await expect(stopCard(a.userId)).rejects.toThrow('ありません');
    const next = await prepareCard(a.userId, { ...WANT, total: 1000, perPayment: 1000 });
    expect(await executeIssue(next)).toBe('DONE');
    // 使い切ったカードも解約できる
    const all = await order(['hidamari-tissue'], ['hidamari-toilet']);
    expect(await payOrder(a.userId, all.id)).toMatchObject({ result: 'PAID', amount: 996, remaining: 4 });
    expect((await closeCard(a.userId)).returned).toBe(4);
    const zero = await prepareCard(a.userId, { ...WANT, total: 1000, perPayment: 1000 });
    await executeIssue(zero);
    const [x, y] = [await order(['hidamari-tissue', 2]), await order(['hidamari-tissue'])];
    await payOrder(a.userId, x.id);
    expect(await payOrder(a.userId, y.id)).toMatchObject({ result: 'DECLINED', remaining: 204 });
    await audit();
  });
});

describe('条件の中の支払い', () => {
  it('注文 ID だけで払え、カードの残りだけが減る。普通預金は動かず、お店の注文も支払い済みになる', async () => {
    const { a, before, card } = await issued();
    const o = await order(['hidamari-detergent'], ['hidamari-soap', 2]);
    const r = await payOrder(a.userId, o.id);
    // 銀行のお知らせと、お店の記録に、同じ取引番号が残る
    expect([r.orderId, 'number' in r && r.number]).toEqual([o.id, (await getOrder(o.id))!.number]);
    expect((await getOrder(o.id))!.number).toMatch(/^([2-9A-HJ-NP-Z]{4}-){2}[2-9A-HJ-NP-Z]{4}$/);
    expect(r).toMatchObject({ result: 'PAID', shop: 'ひだまり日用品店', amount: 1276, remaining: 3724, already: false });
    expect([await balanceOf(a.accountId), await left(card), (await getOrder(o.id))!.status]).toEqual([before - 5000, 3724, 'PAID']);
    expect(await usesOf(card)).toMatchObject([{ description: 'ひだまり日用品店', category: '日用品', amount: -1276, balance: 3724 }]);
    // お店には、利用者や口座のことを何も渡さない
    const toShop = hook.seen.filter((x) => x.path.startsWith('/orders/')).map((x) => x.body).join('');
    for (const secret of [a.number, a.userId, a.person.name, card.id]) expect(toShop).not.toContain(secret);
    await audit();
  });
  it('同じ注文を続けて、または同時に払っても、引き落とすのは 1 回だけ', async () => {
    const { a, card } = await issued();
    const o = await order(['hidamari-tissue']);
    const rs = await Promise.all(Array.from({ length: 6 }, () => payOrder(a.userId, o.id)));
    expect(rs.every((r) => r.result === 'PAID')).toBe(true);
    expect(new Set(rs.map((r) => 'number' in r && r.number))).toEqual(new Set([(await getOrder(o.id))!.number]));
    expect(await payOrder(a.userId, o.id)).toMatchObject({ result: 'PAID', already: true });
    expect(await left(card)).toBe(5000 - 398);
    await audit();
  });
  it('引き落とした後でお店への返事が切れても、もう一度呼べば、2 重に払わずに注文が完了する', async () => {
    const { a, card } = await issued();
    const o = await order(['hidamari-tissue']);
    hook.bank = () => 'drop-after';
    const cut = await payOrder(a.userId, o.id);
    expect(cut).toMatchObject({ result: 'UNCONFIRMED', remaining: 4602, number: expect.any(String) });
    expect((await getOrder(o.id))!.status).toBe('UNPAID');
    // カードを止めた後や、注文の期限が過ぎた後でも、済んだ引き落としの続きは終えられる
    await stopCard(a.userId);
    await patch(`ORDER#${o.id}`, 'payBy', 1, process.env.SHOP_TABLE);
    hook.bank = undefined;
    const number = 'number' in cut && cut.number;
    expect(await payOrder(a.userId, o.id)).toMatchObject({ result: 'PAID', already: true, remaining: 4602, number });
    expect((await getOrder(o.id))!.number).toBe(number);
    expect([(await getOrder(o.id))!.status, await left(card)]).toEqual(['PAID', 4602]);
  });
  it('銀行に請求が届かなかったときは、お金は動かず、その支払いトークンは後から使えない', async () => {
    const { a, card } = await issued();
    const o = await order(['hidamari-tissue']);
    hook.bank = () => 'fail';
    expect(await payOrder(a.userId, o.id)).toMatchObject({ result: 'DECLINED', remaining: 5000, reason: expect.stringContaining('途中で止まりました') });
    const late = hook.seen.filter((x) => x.path === '/card/authorize').at(-1)!.body;
    expect(await post('/card/authorize', late)).toBe(false);
    expect(await left(card)).toBe(5000);
    hook.bank = undefined;
    expect((await payOrder(a.userId, o.id)).result).toBe('PAID');
  });
});

describe('範囲を破る試み。すべて断り、残高が変わらない', () => {
  const refused = async (userId: string, card: Card, orderId: string, why: RegExp) => {
    const [x, y] = [await left(card), await balanceOf(card.accountId)];
    const r = await payOrder(userId, orderId);
    expect(r.result).toBe('DECLINED');
    expect((r as { reason: string }).reason).toMatch(why);
    expect([await left(card), await balanceOf(card.accountId)]).toEqual([x, y]);
    expect((await getOrder(orderId))!.status).toBe('UNPAID');
  };
  it('1 回の上限、使えるお店、合計、停止中、期限切れ、解約後', async () => {
    const { a, card } = await issued({ total: 3000 });
    await refused(a.userId, card, (await order(['hidamari-towel'])).id, /1 回の上限 2,000円/);
    await refused(a.userId, card, (await order(['asatsuyu-jam'])).id, /使えるお店に入っていません/);
    expect((await payOrder(a.userId, (await order(['hidamari-tissue', 5])).id)).result).toBe('PAID'); // 1,990 円
    await refused(a.userId, card, (await order(['hidamari-toilet', 2])).id, /残り 1,010円/);
    const cheap = await order(['hidamari-soap']);
    await stopCard(a.userId);
    await refused(a.userId, card, cheap.id, /停止中/);
    expect(await executeResume(await prepareResume(a.userId))).toBe('DONE');
    await patch(`CARD#${card.id}`, 'lastDay', addDays(todayJst(), -1));
    await refused(a.userId, card, cheap.id, /期限が過ぎています/);
    await closeCard(a.userId);
    await refused(a.userId, card, cheap.id, /カードがありません/);
  });
  it('合計を超える 2 件を同時に払うと、通るのは 1 件だけ', async () => {
    for (let i = 0; i < 4; i++) {
      const { a, card } = await issued({ total: 3000 });
      const os = await Promise.all([order(['hidamari-tissue', 5]), order(['hidamari-tissue', 5])]);
      const rs = await Promise.all(os.map((o) => payOrder(a.userId, o.id)));
      expect(rs.map((r) => r.result).sort()).toEqual(['DECLINED', 'PAID']);
      expect(await left(card)).toBe(1010);
    }
    await audit();
  });
  it('支払いと停止、支払いと解約が同時に来ても、お金が消えたり増えたりしない', async () => {
    for (let i = 0; i < 6; i++) {
      const { a, before, card } = await issued();
      const o = await order(['hidamari-tissue']);
      const act = i % 2 ? stopCard : closeCard;
      const [r] = await Promise.all([payOrder(a.userId, o.id), act(a.userId)]);
      const spent = r.result === 'PAID' ? 398 : 0;
      expect(await balanceOf(a.accountId) + await left(card)).toBe(before - spent);
      expect((await getOrder(o.id))!.status).toBe(spent ? 'PAID' : 'UNPAID');
      // 停止が済んだ後の支払いは、必ず断る
      if (i % 2) await refused(a.userId, card, (await order(['hidamari-soap'])).id, /停止中/);
    }
    await audit();
  });
  it('他人のカードでは払えず、他人が払った注文を自分のものにもできない', async () => {
    const { a, card } = await issued();
    const b = await person();
    const o = await order(['hidamari-tissue']);
    expect(await payOrder(b.userId, o.id)).toMatchObject({ result: 'DECLINED', reason: expect.stringContaining('カードがありません') });
    expect((await payOrder(a.userId, o.id)).result).toBe('PAID');
    expect(await payOrder(b.userId, o.id)).toMatchObject({ result: 'DECLINED', reason: expect.stringContaining('すでに支払われています') });
    expect(await left(card)).toBe(4602);
  });
  it('お店にない注文 ID と、形の違う ID は、問い合わせ先を変えられずに断る', async () => {
    const { a } = await issued();
    await expect(payOrder(a.userId, `order-${'x'.repeat(24)}`)).rejects.toThrow('お店にありません');
    for (const bad of ['../../card/authorize-xxxxxx', 'https://evil.example/orders/1', 'short', `${'x'.repeat(24)}?a=1`]) await expect(payOrder(a.userId, bad)).rejects.toThrow('形が正しくありません');
  });
  it('支払いトークンは、発行した注文、金額、お店にしか使えない。署名のない請求と別の鍵の請求も断る', async () => {
    const { a, card } = await issued({ shops: ['hidamari', 'asatsuyu'] });
    const [o, other] = [await order(['hidamari-tissue']), await order(['hidamari-soap'])];
    // 支払いトークンを、お店に届く直前で横取りし、銀行には届かせない
    hook.bank = () => 'fail';
    await payOrder(a.userId, o.id);
    hook.bank = undefined;
    const payment = JSON.parse(hook.seen.find((x) => x.path.endsWith('/pay'))!.body).payment as string;
    const Key = { pk: `PAY#${createHash('sha256').update(payment).digest('hex')}`, sk: 'META' };
    const { Item } = await db.send(new GetCommand({ TableName: process.env.BANK_TABLE, Key }));
    expect(Item).toMatchObject({ orderId: o.id, status: 'REVOKED' });
    expect(JSON.stringify(Item)).not.toContain(payment); // 番号そのものは保存しない
    await patch(Key.pk, 'status', 'ISSUED');
    const ask = async (shop: string, id: string, claims: Record<string, unknown>, paper: 'charge' | 'order' | 'refund' = 'charge') => post('/card/authorize', await sign(shop, paper, id, claims));
    expect(await ask('hidamari', o.id, { amount: 1, payment })).toBe(false);
    expect(await ask('hidamari', o.id, { amount: 2000, payment })).toBe(false);
    expect(await ask('hidamari', other.id, { amount: 398, payment })).toBe(false);
    expect(await ask('asatsuyu', o.id, { amount: 398, payment })).toBe(false);
    expect(await ask('hidamari', o.id, { amount: 398, payment: 'guess' })).toBe(false);
    expect(await ask('hidamari', o.id, { amount: 398 })).toBe(false);
    expect(await ask('hidamari', o.id, { amount: 398, payment }, 'order')).toBe(401); // 注文の署名を請求に使い回す
    expect(await post('/card/authorize', JSON.stringify({ amount: 398, payment }))).toBe(401);
    const forge = async (key: CryptoKey, kid: string, iss = 'hidamari', aud = process.env.ISSUER!, age = 0) => post('/card/authorize', await new SignJWT({ amount: 398, payment })
      .setProtectedHeader({ alg: 'ES256', typ: 'gekko-charge+jwt', kid }).setIssuer(iss).setAudience(aud).setSubject(o.id).setIssuedAt(Math.floor(Date.now() / 1000) - age).setExpirationTime('1m').sign(key));
    expect(await forge((await generateKeyPair('ES256')).privateKey, 'hidamari')).toBe(401);
    const keyOf = async (shop: string) => importJWK(JSON.parse((await db.send(new GetCommand({ TableName: process.env.SHOP_TABLE, Key: { pk: `KEY#${shop}`, sk: 'v1' } }))).Item!.jwk), 'ES256') as Promise<CryptoKey>;
    expect(await forge(await keyOf('asatsuyu'), 'asatsuyu')).toBe(401); // ほかの店を名乗る
    expect(await forge(await keyOf('hidamari'), 'hidamari', 'hidamari', 'https://other.example')).toBe(401);
    expect(await forge(await keyOf('hidamari'), 'hidamari', 'hidamari', process.env.ISSUER!, 600)).toBe(401);
    expect(await left(card)).toBe(5000);
    // 正しい請求なら通る。同じ番号の 2 回目は、引き落とさずに「済み」と答える
    expect(await ask('hidamari', o.id, { amount: 398, payment })).toBe(true);
    expect(await ask('hidamari', o.id, { amount: 398, payment })).toBe(true);
    expect(await left(card)).toBe(4602);
  });
  it('注文の後で金額を書き換えると、銀行が読んだ金額と合わず、払えない', async () => {
    const { a, card } = await issued();
    const o = await order(['hidamari-tissue']);
    const real = process.env.MERCHANT_ORIGIN!;
    // 銀行が注文を読んだ後、請求の前に、お店の側で金額が変わる
    process.env.MERCHANT_ORIGIN = await listen(async (q, r) => {
      const body = await bodyOf(q);
      if (q.url!.endsWith('/pay')) await patch(`ORDER#${o.id}`, 'amount', 1900, process.env.SHOP_TABLE);
      const x = await fetch(real + q.url, { method: q.method, body: body || undefined, headers: { 'content-type': 'application/json' } });
      r.writeHead(x.status, { 'content-type': 'application/json' }).end(await x.text());
    });
    try { expect((await payOrder(a.userId, o.id)).result).toBe('DECLINED'); } finally { process.env.MERCHANT_ORIGIN = real; }
    expect([await left(card), (await getOrder(o.id))!.status]).toEqual([5000, 'UNPAID']);
  });
});

describe('返品', () => {
  it('カードに戻る。同じ返金の 2 回目と、払った額を超える返金では動かない', async () => {
    const { a, card } = await issued();
    const o = await order(['hidamari-pan', 1]).then(async (x) => { await expect(returnOrder(x.id)).rejects.toThrow('まだ支払われていない'); return order(['hidamari-detergent']); });
    await payOrder(a.userId, o.id);
    const { number } = (await getOrder(o.id))!;
    const back = async (amount: number, refundId: string, shop = 'hidamari', id = o.id, no: string | undefined = number) => post('/card/refund', await sign(shop, 'refund', id, { amount, refundId, number: no }));
    const rid = 'refund-aaaaaaaaaaaaaaaaaaaa';
    expect(await back(781, rid)).toBe(false);
    // 取引番号が違う、または付いていない返金
    expect(await back(780, rid, 'hidamari', o.id, '2222-2222-2222')).toBe(false);
    expect(await post('/card/refund', await sign('hidamari', 'refund', o.id, { amount: 780, refundId: rid }))).toBe(false);
    expect(await back(0, rid)).toBe(false);
    expect(await back(-5, rid)).toBe(false);
    expect(await back(780, rid, 'asatsuyu')).toBe(false);
    expect(await back(780, rid, 'hidamari', 'order-never-paid-xxxxxxxxxx')).toBe(false);
    expect(await left(card)).toBe(4220);
    // 応答が切れてから、やり直す
    hook.bank = () => 'drop-after';
    await expect(returnOrder(o.id)).rejects.toThrow('銀行に返金を頼めませんでした');
    hook.bank = undefined;
    expect((await returnOrder(o.id)).status).toBe('REFUNDED');
    expect((await returnOrder(o.id)).status).toBe('REFUNDED');
    expect(await back(780, o.id)).toBe(true); // 同じ返金の番号。もう動かない
    expect(await back(1, rid)).toBe(false);
    expect(await left(card)).toBe(5000);
    expect((await usesOf(card)).map((l) => [l.description, l.amount])).toEqual([['返金 ひだまり日用品店', 780], ['ひだまり日用品店', -780]]);
    expect(await payOrder(a.userId, o.id)).toMatchObject({ result: 'DECLINED', reason: expect.stringContaining('返品されています') });
    await audit();
  });
  it('一部ずつの返金を同時に受けても、合計は払った額まで。解約と重なっても、お金は消えない', async () => {
    const { a, before, card } = await issued();
    const o = await order(['hidamari-detergent']);
    await payOrder(a.userId, o.id);
    const { number } = (await getOrder(o.id))!;
    const jws = await Promise.all(Array.from({ length: 4 }, (_, i) => sign('hidamari', 'refund', o.id, { number, amount: 300, refundId: `refund-part-xxxxxxxxxxxx${i}` })));
    const rs = await Promise.all([...jws.map((j) => post('/card/refund', j)), closeCard(a.userId).then(() => 'closed')]);
    expect(rs.filter((r) => r === true)).toHaveLength(2);
    expect([await balanceOf(a.accountId), await left(card)]).toEqual([before - 780 + 600, 0]);
    await audit();
  });
  it('取引番号を付け始める前の引き落としは、注文番号だけで返金できる', async () => {
    const { a, card } = await issued();
    const o = await order(['hidamari-detergent']);
    await payOrder(a.userId, o.id);
    for (const [pk, TableName] of [[`CHARGE#hidamari#${o.id}`, process.env.BANK_TABLE], [`ORDER#${o.id}`, process.env.SHOP_TABLE]]) {
      await db.send(new UpdateCommand({ TableName, Key: { pk, sk: 'META' }, UpdateExpression: 'REMOVE #n', ExpressionAttributeNames: { '#n': 'number' } }));
    }
    expect(await payOrder(a.userId, o.id)).toMatchObject({ result: 'PAID', already: true });
    expect((await returnOrder(o.id)).status).toBe('REFUNDED');
    expect(await left(card)).toBe(5000);
  });
  it('解約した後の返金は、普通預金に戻る', async () => {
    const { a, before, card } = await issued();
    const o = await order(['hidamari-detergent']);
    await payOrder(a.userId, o.id);
    await closeCard(a.userId);
    expect((await returnOrder(o.id)).status).toBe('REFUNDED');
    expect([await balanceOf(a.accountId), await remainingOf((await readCard(card.id))!)]).toEqual([before, 0]);
    expect((await linesOf(a.accountId, '2000-01-01', '2999-12-31', 1))[0]).toMatchObject({ description: '返金 ひだまり日用品店', amount: 780 });
    expect(await getTransfer(card.id)).toBeUndefined();
  });
});
