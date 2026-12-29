/** AI 用カードの試験。本物のお店のコードと、銀行の受け口を、手元の HTTP でつないで動かす */
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { CreateTableCommand } from '@aws-sdk/client-dynamodb';
import { GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { SignJWT, generateKeyPair, importJWK } from 'jose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { addDays, customer, todayJst } from '@gekko/core';
import { handler as shopHandler } from '../../../shop/src/index.ts';
import { sign } from '../../../shop/src/keys.ts';
import { createOrder, getOrder, returnOrder } from '../../../shop/src/orders.ts';
import { merchantRequest } from '../auth/merchant.ts';
import { activityOf } from './activity.ts';
import { getApproval, latestApproval } from './approvals.ts';
import { balanceOf, linesOf, openAccount, post as record, type Account } from './bank.ts';
import { cancelPlan, closeCard, executePlan, executeResume, getPlan, getResume, openCardsOf, planChallenge, preparePlan, prepareResume, readCard, remainingOf, resumeChallenge, stopCard, type Card, type Want } from './cards.ts';
import { db } from './db.ts';
import { cancelCheck, checkChallenge, executeCheck, getCheck, payOrder, usesOf } from './payments.ts';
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
const WANT: Want = { total: 5000, perPayment: 2000, shops: ['hidamari'], days: 7 };
/** 計画を発行し、できたカードを順に返す */
async function issueTo(userId: string, ...want: Partial<Want>[]) {
  const plan = await preparePlan(userId, want.map((w) => ({ ...WANT, ...w })));
  expect(await executePlan(plan)).toBe('DONE');
  return Promise.all(plan.cards.map(async (c) => (await readCard(c.id))!));
}
async function issued(...want: Partial<Want>[]) {
  const a = await person(), before = await balanceOf(a.accountId);
  const cards = await issueTo(a.userId, ...(want.length ? want : [{}]));
  return { a, before, card: cards[0]!, cards };
}
const openOf = async (userId: string) => (await openCardsOf(userId))[0];
const order = (...items: [string, number?][]) => createOrder(items.map(([productId, quantity = 1]) => ({ productId, quantity })));
const patch = (pk: string, field: string, value: unknown, table = process.env.BANK_TABLE) => db.send(new UpdateCommand({
  TableName: table, Key: { pk, sk: 'META' }, UpdateExpression: 'SET #f = :v', ExpressionAttributeNames: { '#f': field }, ExpressionAttributeValues: { ':v': value },
}));
const latest = (userId: string, kind: string, id: string) => db.send(new UpdateCommand({ TableName: process.env.BANK_TABLE, Key: { pk: `USER#${userId}`, sk: 'LATEST_APPROVAL' }, UpdateExpression: 'SET approvalId = :i, kind = :k', ExpressionAttributeValues: { ':i': id, ':k': kind } }));
const left = (c: Card) => balanceOf(c.pocketId);
const post = async (path: string, jws: string) => { const r = await merchantRequest(path, jws); return 'approved' in r.body ? r.body.approved : r.status; };

describe('AI 用カードの発行、停止、解約', () => {
  it('用意だけではお金は動かない。1 回の承認で全部を発行し、合計の額が普通預金から移る。何度実行しても 1 回だけ', async () => {
    const a = await person(), before = await balanceOf(a.accountId);
    const plan = await preparePlan(a.userId, [{ ...WANT, name: '日用品' }, { ...WANT, name: ' 食費 ', total: 30_000, approveOver: 1000, shops: ['asatsuyu'], days: 30 }, { ...WANT, shops: ['koharu', 'amayadori'] }]);
    expect([await balanceOf(a.accountId), await openCardsOf(a.userId)]).toEqual([before, []]);
    expect(await Promise.all([executePlan(plan), executePlan(plan), executePlan(plan)])).toEqual(['DONE', 'DONE', 'DONE']);
    expect(await balanceOf(a.accountId)).toBe(before - 40_000);
    expect((await linesOf(a.accountId, '2000-01-01', '2999-12-31', 1))[0]).toMatchObject({ description: 'AI 用カードへ取り分け（3 枚）', category: '振替', amount: -40_000 });
    const cards = await openCardsOf(a.userId);
    expect(cards).toMatchObject([
      { name: '日用品', status: 'ACTIVE', lastDay: addDays(todayJst(), 7) }, { name: '食費', approveOver: 1000, lastDay: addDays(todayJst(), 30) }, { name: 'こはる書房ほか', shops: ['koharu', 'amayadori'] },
    ]);
    expect(await Promise.all(cards.map(left))).toEqual([5000, 30_000, 5000]);
    await audit();
  });
  it('枚数、全部の合計、店の重なりは、停止中と期限切れのカードも数える。解約すると空く', async () => {
    const { a, cards: [x, y] } = await issued({ total: 60_000 }, { total: 30_000, shops: ['asatsuyu'] });
    await stopCard(a.userId, x!.id);
    await patch(`CARD#${y!.id}`, 'lastDay', '2020-01-01');
    for (const [want, why] of [
      [{ total: 10_001, shops: ['koharu'] }, /あと 10,000円/], [{ total: 1000, perPayment: 1000 }, /「ひだまり日用品店」のカードに入っています[\s\S]*解約/], [{ total: 1000, perPayment: 1000, shops: ['koharu', 'asatsuyu'] }, /「あさつゆ食品」のカード/],
      [{ total: 1000, perPayment: 1000, shops: ['koharu'], name: 'あさつゆ食品' }, /呼び名/],
    ] as [Partial<Want>, RegExp][]) await expect(preparePlan(a.userId, [{ ...WANT, ...want }])).rejects.toThrow(why);
    await expect(preparePlan(a.userId, [{ ...WANT, shops: ['koharu'] }, { ...WANT, shops: ['koharu'], name: '別' }])).rejects.toThrow('1 枚のカードにだけ');
    await closeCard(a.userId, x!.id); await closeCard(a.userId, y!.id);
    // 1 店ずつで 5 枚、合計ちょうど 10 万円
    expect(await issueTo(a.userId, ...['hidamari', 'asatsuyu', 'tsukiakari', 'koharu', 'amayadori'].map((s) => ({ total: 20_000, shops: [s] })))).toHaveLength(5);
    await expect(preparePlan(a.userId, [{ ...WANT, total: 1000, perPayment: 1000 }])).rejects.toThrow('5 枚まで');
    await audit();
  });
  it('用意した後に別のカードが発行されていれば、重なる計画は 1 枚も発行しない。発行と解約が同時でも決まりを破らない', async () => {
    const a = await person();
    const late = await preparePlan(a.userId, [{ ...WANT, shops: ['koharu'] }, WANT]);
    const [first] = await issueTo(a.userId, {});
    await latest(a.userId, 'card', late.id);
    const before = await balanceOf(a.accountId);
    expect(await executePlan(late)).toBe('FAILED');
    expect([await balanceOf(a.accountId), (await openCardsOf(a.userId)).length]).toEqual([before, 1]);
    for (let i = 0, old = first!; i < 4; i++) {
      const next = await preparePlan(a.userId, [{ ...WANT, total: 80_000, shops: [i % 2 ? 'asatsuyu' : 'koharu'] }]);
      const [status] = await Promise.all([executePlan(next), closeCard(a.userId, old.id)]);
      const open = await openCardsOf(a.userId);
      expect(open.map((c) => c.id)).toEqual(status === 'DONE' ? [next.cards[0]!.id] : []);
      await Promise.all(open.map((c) => closeCard(a.userId, c.id)));
      old = (await issueTo(a.userId, {}))[0]!;
    }
    await audit();
  });
  it('条件の外、残高不足、口座のない人は断る。承認の時点で残高が足りなければ、一部だけ発行することもない', async () => {
    const a = await person();
    await expect(preparePlan(a.userId, [{ ...WANT, total: 100_001 }])).rejects.toThrow('合計の上限');
    await expect(preparePlan(a.userId, [{ ...WANT, shops: ['unknown'] }])).rejects.toThrow('登録されていない');
    await expect(preparePlan('nobody', [WANT])).rejects.toThrow('口座がまだありません');
    const plan = await preparePlan(a.userId, [{ ...WANT, total: 50_000 }, { ...WANT, total: 50_000, shops: ['asatsuyu'] }]);
    // 承認までの間に残高が減った
    while (await balanceOf(a.accountId) >= 100_000) {
      const amount = Math.min(await balanceOf(a.accountId) - 99_999, 1_000_000);
      await executeTransfer((await prepareTransfer(a.userId, { bank: 'みかづき銀行', number: '1234567' }, amount)).transfer);
    }
    await latest(a.userId, 'card', plan.id);
    expect(await executePlan(plan)).toBe('FAILED');
    expect([await balanceOf(a.accountId), await openCardsOf(a.userId)]).toEqual([99_999, []]);
  });
  it('承認できるのは、振込も含めて最後に用意した 1 件だけ。取り消しと期限切れでも発行されない', async () => {
    const a = await person(), before = await balanceOf(a.accountId);
    const { transfer } = await prepareTransfer(a.userId, { bank: 'みかづき銀行', number: '1234567' }, 100);
    const c1 = await preparePlan(a.userId, [WANT]);
    expect(await executeTransfer(transfer)).toBe('SUPERSEDED');
    expect(await latestApproval(a.userId)).toMatchObject({ kind: 'card', id: c1.id, status: 'PENDING' });
    const c2 = await preparePlan(a.userId, [WANT]);
    expect(await executePlan(c1)).toBe('SUPERSEDED');
    await cancelPlan(c2.id);
    expect(await executePlan(c2)).toBe('CANCELLED');
    const c3 = await preparePlan(a.userId, [WANT]);
    await patch(`PLAN#${c3.id}`, 'expiresAt', 1);
    expect(await executePlan(c3)).toBe('EXPIRED');
    expect([await balanceOf(a.accountId), await openCardsOf(a.userId)]).toEqual([before, []]);
  });
  it('署名の対象は、全部のカードの条件と手続きの種類に結び付く。承認の前に 1 枚でも書き換えると、発行できない', async () => {
    const a = await person(), before = await balanceOf(a.accountId), two = [WANT, { ...WANT, shops: ['asatsuyu'], approveOver: 500 }];
    const plan = await preparePlan(a.userId, two), c = planChallenge(plan);
    const second = (over: object) => ({ ...plan, cards: [plan.cards[0]!, { ...plan.cards[1]!, ...over }] });
    for (const over of [{ accountId: 'x' }, { userId: 'x' }, { nonce: 'x' }, { cards: plan.cards.slice(0, 1) }]) expect(planChallenge({ ...plan, ...over })).not.toBe(c);
    const changes = [{ total: 50_000 }, { perPayment: 5000 }, { approveOver: 1999 }, { approveOver: undefined }, { shops: ['asatsuyu', 'koharu'] }, { lastDay: '2099-01-01' }, { name: '別' }];
    for (const over of changes) expect(planChallenge(second(over))).not.toBe(c);
    expect(resumeChallenge({ ...plan, ...plan.cards[0]!, id: plan.id, cardId: plan.cards[0]!.id, status: 'PENDING' })).not.toBe(c);
    const { transfer } = await prepareTransfer(a.userId, { bank: 'みかづき銀行', number: '1234567' }, 5000);
    expect(challengeOf({ ...transfer, id: plan.id, nonce: plan.nonce, expiresAt: plan.expiresAt })).not.toBe(c);
    for (const over of changes) {
      const x = await preparePlan(a.userId, two);
      const { approveOver, ...rest } = { ...x.cards[1]!, ...over };
      await patch(`PLAN#${x.id}`, 'cards', [x.cards[0], { ...rest, ...(approveOver !== undefined && { approveOver }) }]);
      expect(await executePlan(x)).toBe('PENDING');
      expect((await getApproval(x.id))!.challenge).not.toBe(planChallenge(x));
    }
    expect([await balanceOf(a.accountId), await openCardsOf(a.userId)]).toEqual([before, []]);
  });
  it('停止はすぐ効き、解除は承認まで効かない。解除を待つ間に停止し直すと、その承認は使えない', async () => {
    const { a, card } = await issued();
    await expect(prepareResume(a.userId, card.id)).rejects.toThrow('停止していません');
    expect((await stopCard(a.userId, card.id)).status).toBe('STOPPED');
    expect((await stopCard(a.userId, card.id)).status).toBe('STOPPED');
    const r1 = await prepareResume(a.userId, card.id);
    expect((await openOf(a.userId))!.status).toBe('STOPPED');
    await stopCard(a.userId, card.id);
    expect(await executeResume(r1)).toBe('CANCELLED');
    const r2 = await prepareResume(a.userId, card.id);
    expect((await (await getApproval(r2.id))!.view())).toMatchObject({ amount: 5000, prefix: '残り' });
    expect(await executeResume(r2)).toBe('DONE');
    expect((await openOf(a.userId))!.status).toBe('ACTIVE');
    await stopCard(a.userId, card.id);
    expect(await executeResume(r2)).toBe('DONE'); // 済んだ承認を使い回しても、停止のまま
    expect((await openOf(a.userId))!.status).toBe('STOPPED');
    const r3 = await prepareResume(a.userId, card.id);
    await patch(`RESUME#${r3.id}`, 'expiresAt', 1);
    expect([await executeResume(r3), (await getResume(r3.id))!.status]).toEqual(['EXPIRED', 'EXPIRED']);
    await patch(`CARD#${card.id}`, 'lastDay', '2020-01-01');
    await expect(prepareResume(a.userId, card.id)).rejects.toThrow('期限が過ぎている');
  });
  it('解約すると残額が普通預金に戻り、新しいカードを作れる。同時に解約しても 1 回だけ', async () => {
    const { a, before, card } = await issued();
    const o = await order(['hidamari-tissue']);
    expect((await payOrder(a.userId, o.id)).result).toBe('PAID');
    const rs = await Promise.allSettled([closeCard(a.userId, card.id), closeCard(a.userId, card.id)]);
    for (const r of rs) if (r.status === 'fulfilled') expect(r.value.returned).toBe(5000 - 398); else expect(String(r.reason)).toMatch(/解約されています/);
    expect(rs.some((r) => r.status === 'fulfilled')).toBe(true);
    expect([await balanceOf(a.accountId), await left(card), await openOf(a.userId)]).toEqual([before - 398, 0, undefined]);
    await expect(stopCard(a.userId, card.id)).rejects.toThrow('解約されています');
    const [next] = await issueTo(a.userId, { total: 1000, perPayment: 1000 });
    // 使い切ったカードも解約できる
    const all = await order(['hidamari-tissue'], ['hidamari-toilet']);
    expect(await payOrder(a.userId, all.id)).toMatchObject({ result: 'PAID', amount: 996, remaining: 4 });
    expect((await closeCard(a.userId, next!.id)).returned).toBe(4);
    await issueTo(a.userId, { total: 1000, perPayment: 1000 });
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
    await stopCard(a.userId, card.id);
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
    await refused(a.userId, card, (await order(['asatsuyu-jam'])).id, /このお店を使える AI 用カードがありません/);
    expect((await payOrder(a.userId, (await order(['hidamari-tissue', 5])).id)).result).toBe('PAID'); // 1,990 円
    await refused(a.userId, card, (await order(['hidamari-toilet', 2])).id, /残り 1,010円/);
    const cheap = await order(['hidamari-soap']);
    await stopCard(a.userId, card.id);
    await refused(a.userId, card, cheap.id, /停止中/);
    expect(await executeResume(await prepareResume(a.userId, card.id))).toBe('DONE');
    await patch(`CARD#${card.id}`, 'lastDay', addDays(todayJst(), -1));
    await refused(a.userId, card, cheap.id, /期限が過ぎています/);
    await closeCard(a.userId, card.id);
    await refused(a.userId, card, cheap.id, /カードがありません/);
  });
  it('払うカードは注文の店だけで決まり、ほかのカードの残りでは払えない。1 枚の停止と解約は、ほかのカードに響かない', async () => {
    const { a, before, cards: [daily, food] } = await issued({ name: '日用品', total: 1000, perPayment: 1000 }, { name: '食費', total: 30_000, shops: ['asatsuyu'] });
    expect(await payOrder(a.userId, (await order(['hidamari-detergent'])).id)).toMatchObject({ result: 'PAID', card: '日用品', remaining: 220 });
    await refused(a.userId, daily!, (await order(['hidamari-tissue'])).id, /残り 220円/);
    expect(await payOrder(a.userId, (await order(['asatsuyu-jam'])).id)).toMatchObject({ result: 'PAID', card: '食費', remaining: 29_460 });
    await stopCard(a.userId, daily!.id);
    expect((await payOrder(a.userId, (await order(['asatsuyu-jam'])).id)).result).toBe('PAID');
    const resume = await prepareResume(a.userId, daily!.id);
    await stopCard(a.userId, food!.id); // ほかのカードの停止では、解除の手続きは消えない
    expect(await executeResume(resume)).toBe('DONE');
    expect((await closeCard(a.userId, food!.id)).returned).toBe(28_920);
    expect([(await openCardsOf(a.userId)).map((c) => c.name), await left(daily!), await balanceOf(a.accountId)]).toEqual([['日用品'], 220, before - 1000 - 1080]);
    // 他人は、カードの ID を知っていても操作できない
    const b = await person();
    for (const f of [stopCard, closeCard, prepareResume]) await expect(f(b.userId, daily!.id)).rejects.toThrow('ありません');
    await audit();
  });
  it('5 枚を同時に解約しても、全額が普通預金に戻る', async () => {
    const { a, before, cards } = await issued(...['hidamari', 'asatsuyu', 'tsukiakari', 'koharu', 'amayadori'].map((s) => ({ shops: [s] })));
    await Promise.all(cards.map((c) => closeCard(a.userId, c.id)));
    expect([await balanceOf(a.accountId), await openCardsOf(a.userId)]).toEqual([before, []]);
    await audit();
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
      const [r] = await Promise.all([payOrder(a.userId, o.id), act(a.userId, card.id)]);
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

describe('決めた額を超える支払いの承認', () => {
  const waiting = async (over: Partial<Want> = {}) => {
    const x = await issued({ approveOver: 500, ...over });
    const o = await order(['hidamari-detergent']), r = await payOrder(x.a.userId, o.id);
    if (r.result !== 'NEEDS_APPROVAL') throw new Error(r.result);
    return { ...x, o, r, check: (await getCheck(r.approvalId))!.check };
  };
  const unpaid = async (card: Card, orderId: string) => expect([await left(card), (await getOrder(orderId))!.status]).toEqual([5000, 'UNPAID']);
  it('額以下はそのまま払い、超えると承認を待つ。承認すると、そのまま支払いまで進む。同時に何度承認しても 1 回だけ', async () => {
    const { a, card, o, r, check } = await waiting();
    expect(r).toMatchObject({ amount: 780, approveOver: 500, remaining: 5000 });
    await unpaid(card, o.id);
    // 同じ注文なら、承認待ちを作り直さない
    expect(await payOrder(a.userId, o.id)).toEqual(r);
    expect((await (await getApproval(check.id))!.view())).toMatchObject({ amount: 780, facts: [{ name: 'ひだまり日用品店' }, { name: 'ひだまり日用品店' }], rows: [['カードの残り', '5,000円'], ['注文番号', o.id]] });
    expect(await Promise.all([executeCheck(check), executeCheck(check), executeCheck(check)])).toContain('DONE');
    expect((await getCheck(check.id))!.status).toBe('DONE');
    expect([await left(card), (await getOrder(o.id))!.status]).toEqual([4220, 'PAID']);
    expect(await executeCheck(check)).toBe('DONE');
    expect(await payOrder(a.userId, o.id)).toMatchObject({ result: 'PAID', already: true });
    expect((await payOrder(a.userId, (await order(['hidamari-tissue'])).id)).result).toBe('PAID');
    // 前の承認は、次の支払いには使えない
    expect((await payOrder(a.userId, (await order(['hidamari-detergent'])).id)).result).toBe('NEEDS_APPROVAL');
    expect(await left(card)).toBe(4220 - 398);
    await audit();
  });
  it('0 円なら、少額でも毎回承認を待つ', async () => {
    const { a } = await issued({ approveOver: 0 });
    expect((await payOrder(a.userId, (await order(['hidamari-soap'])).id)).result).toBe('NEEDS_APPROVAL');
  });
  it('署名は、カード、店、注文、金額に結び付く。書き換えた手続き、取り消し、期限切れ、古い手続きでは払えない', async () => {
    const { a, card, o, check } = await waiting(), c = checkChallenge(check);
    for (const over of [{ amount: 1 }, { orderId: 'x' }, { shop: 'asatsuyu' }, { cardId: 'x' }, { userId: 'x' }, { nonce: 'x' }]) expect(checkChallenge({ ...check, ...over })).not.toBe(c);
    await patch(`CHECK#${check.id}`, 'amount', 1);
    expect(await executeCheck(check)).toBe('PENDING');
    await patch(`CHECK#${check.id}`, 'amount', 780);
    await patch(`CHECK#${check.id}`, 'expiresAt', 1);
    expect(await executeCheck(check)).toBe('EXPIRED');
    const again = async () => { const r = await payOrder(a.userId, o.id); return (await getCheck((r as { approvalId: string }).approvalId))!.check; };
    const second = await again();
    expect(second.id).not.toBe(check.id);
    await cancelCheck(second.id);
    expect(await executeCheck(second)).toBe('CANCELLED');
    const third = await again();
    await prepareTransfer(a.userId, { bank: 'みかづき銀行', number: '1234567' }, 1);
    expect(await executeCheck(third)).toBe('SUPERSEDED');
    await unpaid(card, o.id);
  });
  it('お店からの請求は、銀行の承認の記録がなければ断る。別の注文の承認も使えない', async () => {
    const { a, card, o, check } = await waiting({ approveOver: 700 });
    hook.bank = () => 'fail';
    expect(await executeCheck(check)).toBe('PENDING'); // 請求が届かなかった。承認は期限まで残る
    hook.bank = undefined;
    const jws = hook.seen.filter((x) => x.path === '/card/authorize').at(-1)!.body;
    const payment = JSON.parse(hook.seen.filter((x) => x.path.endsWith('/pay')).at(-1)!.body).payment as string;
    const pk = `PAY#${createHash('sha256').update(payment).digest('hex')}`;
    expect(await post('/card/authorize', jws)).toBe(false); // 無効にしたトークン
    await patch(pk, 'status', 'ISSUED');
    const cheap = await order(['hidamari-detergent']);
    await payOrder(a.userId, cheap.id);
    for (const [key, field, bad, good] of [[pk, 'approvalId', 'none', check.id], [pk, 'approvalId', '', check.id], [`CHECK#${check.id}`, 'status', 'PENDING', 'APPROVED'], [`CHECK#${check.id}`, 'status', 'CANCELLED', 'APPROVED'], [`CHECK#${check.id}`, 'expiresAt', 1, check.expiresAt], [`CHECK#${check.id}`, 'orderId', cheap.id, o.id], [`CHECK#${check.id}`, 'amount', 779, 780], [`CHECK#${check.id}`, 'userId', 'x', a.userId]] as const) {
      await patch(key, field, bad);
      expect(await post('/card/authorize', jws), `${field} ${bad}`).toBe(false);
      await patch(key, field, good);
    }
    await unpaid(card, o.id);
    expect(await post('/card/authorize', jws)).toBe(true);
    expect([(await getCheck(check.id))!.check.status, await left(card)]).toEqual(['DONE', 4220]);
  });
  it('承認を待つ間に、停止、解約、残り不足、期限切れになれば、承認しても払えない', async () => {
    for (const [i, act] of ([
      (u, c) => stopCard(u, c.id), (u, c) => closeCard(u, c.id), (_, c) => patch(`CARD#${c.id}`, 'lastDay', '2020-01-01'),
      async (u) => { for (let n = 0; n < 11; n++) await payOrder(u, (await order(['hidamari-tissue'])).id); },
    ] as ((userId: string, card: Card) => Promise<unknown>)[]).entries()) {
      const { a, card, o, check } = await waiting();
      await act(a.userId, card);
      const [x, y] = [await left(card), await balanceOf(a.accountId)];
      expect(await executeCheck(check), String(i)).toBe('FAILED');
      expect([await left(card), await balanceOf(a.accountId), (await getOrder(o.id))!.status]).toEqual([x, y, 'UNPAID']);
    }
    await audit();
  });
  it('承認の後で切れても、もう一度の依頼で 2 重に払わずに終わる', async () => {
    const { a, card, o, check } = await waiting();
    hook.bank = () => 'fail';
    expect(await executeCheck(check)).toBe('PENDING');
    hook.bank = undefined;
    await unpaid(card, o.id);
    expect(await payOrder(a.userId, o.id)).toMatchObject({ result: 'PAID', already: false, remaining: 4220 });
    const next = await waiting();
    hook.bank = () => 'drop-after';
    expect(await executeCheck(next.check)).toBe('DONE'); // 引き落としは済み、返事だけが切れた
    hook.bank = undefined;
    expect((await getCheck(next.check.id))!.check.unconfirmed).toBe(true);
    expect(await payOrder(next.a.userId, next.o.id)).toMatchObject({ result: 'PAID', already: true, remaining: 4220 });
    expect((await getCheck(next.check.id))!.check.unconfirmed).toBe(false);
    expect((await returnOrder(next.o.id)).status).toBe('REFUNDED');
    expect(await left(next.card)).toBe(5000);
    await audit();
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
    const rs = await Promise.all([...jws.map((j) => post('/card/refund', j)), closeCard(a.userId, card.id).then(() => 'closed')]);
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
    await closeCard(a.userId, card.id);
    expect((await returnOrder(o.id)).status).toBe('REFUNDED');
    expect([await balanceOf(a.accountId), await remainingOf((await readCard(card.id))!)]).toEqual([before, 0]);
    expect((await linesOf(a.accountId, '2000-01-01', '2999-12-31', 1))[0]).toMatchObject({ description: '返金 ひだまり日用品店', amount: 780 });
    expect(await getTransfer(card.id)).toBeUndefined();
  });
});

describe('使った額', () => {
  afterEach(() => { vi.useRealTimers(); });
  /** 日本時間の、その日の昼にする */
  const at = (day: string) => vi.useFakeTimers({ toFake: ['Date'], now: new Date(`${day}T03:00:00Z`) });
  const see = async (a: Account, from: string, to: string) => activityOf(a, from, to, await openCardsOf(a.userId));
  const buy = async (a: Account, ...items: Parameters<typeof order>) => { const o = await order(...items); expect((await payOrder(a.userId, o.id)).result).toBe('PAID'); return o; };

  it('取り分けと戻しを数えず、解約したカードの買い物を数える。返金は別に出し、使った額から引かない', async () => {
    const a = await person(), today = todayJst(), base = (await see(a, today, today)).totals;
    expect(base).toEqual({ in: 0, out: 0, cardSpent: 0, refunded: 0, setAside: 0, returned: 0 });
    const [c, d] = await issueTo(a.userId, {}, { total: 3000, shops: ['asatsuyu'] });
    expect((await see(a, today, today)).totals).toEqual({ ...base, setAside: 8000 });
    const o1 = await buy(a, ['hidamari-detergent']), o2 = await buy(a, ['hidamari-soap']);
    await returnOrder(o1.id); // カードに戻る
    await closeCard(a.userId, c!.id); await closeCard(a.userId, d!.id);
    await returnOrder(o2.id); // 普通預金に戻る
    const x = await see(a, today, today);
    expect(x.totals).toEqual({ in: 0, out: 780 + 248, cardSpent: 780 + 248, refunded: 780 + 248, setAside: 8000, returned: 5000 - 248 + 3000 });
    expect([x.spent, x.earned]).toEqual([[{ category: '日用品', amount: 1028 }], []]);
    expect(x.cardLines.map((l) => l.amount).sort((p, q) => p - q)).toEqual([-780, -248, 780]);
    // 普通預金の明細は、残高とつじつまが合うように、取り分けも残す
    expect(x.lines.reduce((n, l) => n + l.amount, 0)).toBe(0);
    // ほかの人には混ざらない
    expect((await see(await person(), today, today)).totals).toEqual(base);
  });
  it('前の月に発行したカードの買い物、前の形のカード、期限後の返金を、数え漏らさず、2 重にも数えない', async () => {
    at('2027-03-02');
    const a = await person();
    // 複数枚にする前の形。1 枚ずつの仕訳で、カードの一覧には載っていない
    const pocket = `card-old-${a.accountId}`;
    await db.send(new UpdateCommand({ TableName: process.env.BANK_TABLE, Key: { pk: `ACCT#${pocket}`, sk: 'BALANCE' }, UpdateExpression: 'SET balance = :z, version = :z', ExpressionAttributeValues: { ':z': 0 } }));
    const move = (id: string, day: string, amount: number) => record([{ id: `${id}-${a.accountId}`, at: `${day}T12:00:00`, description: 'x', category: '振替', postings: [{ account: customer(a.accountId), amount: -amount }, { account: customer(pocket), amount }] }]);
    await move('card-issue', '2027-03-02', 2000);
    await record([{ id: `old-pay-${a.accountId}`, at: '2027-04-01T12:00:00', description: 'ひだまり日用品店', category: '日用品', postings: [{ account: customer(pocket), amount: -796 }, { account: 'ext:merchant-hidamari', amount: 796 }] }]);
    await move('card-close', '2027-04-01', -1204);
    const [c] = await issueTo(a.userId, { days: 30, shops: ['asatsuyu'], perPayment: 5000 });
    at('2027-04-01'); // 発行から 30 日後。使える最後の日
    const o = await buy(a, ['asatsuyu-rice']);
    const april = () => see(a, '2027-04-01', '2027-04-30');
    expect((await april()).totals).toEqual({ in: 0, out: 3280 + 796, cardSpent: 3280 + 796, refunded: 0, setAside: 0, returned: 1204 });
    at('2027-06-10'); // 期限が過ぎてから、カードに返金される
    await returnOrder(o.id);
    const june = () => see(a, '2027-06-01', '2027-06-30');
    expect((await june()).totals).toMatchObject({ out: 0, refunded: 3280, returned: 0 });
    at('2027-07-20');
    await closeCard(a.userId, c!.id);
    // 後から前の月を調べても、解約の前と同じ
    expect((await june()).totals).toMatchObject({ out: 0, refunded: 3280, returned: 0 });
    expect((await april()).totals).toMatchObject({ out: 4076, cardSpent: 4076, refunded: 0 });
    expect((await see(a, '2027-07-01', '2027-07-31')).totals).toMatchObject({ in: 0, out: 0, returned: 5000 });
  });
});
