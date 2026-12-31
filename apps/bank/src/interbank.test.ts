/** 2 つの銀行の間の振込の試験。両方の受け口を手元の HTTP でつなぎ、途中で切れる場面も作る */
import { UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { todayJst } from '@gekko/core';
import { accountOf, linesOf } from './lib/bank.ts';
import type { BankId } from './lib/brand.ts';
import { db, env, settings } from './lib/db.ts';
import { approve, at, link, listen, person, said, setPeers, start, stop, type Person } from './lib/harness.ts';
import { answerCredit } from './lib/interbank.ts';
import { answerReport } from './lib/reports.ts';
import { audit, newTable, owedTo } from './lib/testing.ts';
import { banks, executeTransfer, getTransfer, payeesOf, prepareTransfer, sendOut } from './lib/transfers.ts';
import { handler as retry } from './retry.ts';
import { merchantRequest } from './auth/merchant.ts';
import { keyring, verify, type BankPaper, type Paper } from '../../network/src/papers.ts';

const NAME: Record<BankId, string> = { gekko: 'ゲッコー銀行', umineko: 'うみねこ銀行' };
beforeAll(start);
afterAll(stop);
/** どの試験の後も、行ごとの帳簿と、2 行の間の貸し借りが合う */
afterEach(async () => {
  link.fault = undefined; link.seen = [];
  await audit(); await at('umineko', audit);
  const [x, y] = [await owedTo('umineko'), await at('umineko', () => owedTo('gekko'))];
  expect([x.owed + y.owed, x.sending, y.sending]).toEqual([0, 0, 0]);
});

let n = 0;
const pair = async (from: BankId = 'gekko') => {
  const to = from === 'gekko' ? 'umineko' : 'gekko', id = ++n;
  const a = await person(`送り手${id}`, 5, from), b = await person(`受け手${id}`, 5, to);
  return { a, b, number: await numberOf(b), before: [await a.balance(), await b.balance()] as [number, number] };
};
const numberOf = (p: Person) => at(p.bank, async () => (await accountOf(p.userId))!.number);
const branchAt = (p: Person) => at(p.bank, async () => (await accountOf(p.userId))!.branch);
const ready = async (a: Person, b: Person, number: string, amount: number) => { const branch = await branchAt(b); return at(a.bank, async () => (await prepareTransfer(a.userId, { bank: NAME[b.bank], branch, number }, amount)).transfer); };
const run = (a: Person, t: Awaited<ReturnType<typeof ready>>) => at(a.bank, () => executeTransfer(t));
const state = (a: Person, id: string) => at(a.bank, async () => (await getTransfer(id))!.status);
const moved = async (a: Person, b: Person, before: [number, number]) => [await a.balance() - before[0], await b.balance() - before[1]];
const patch = (p: Person, pk: string, sk: string, expression: string, names: Record<string, string>, values?: Record<string, unknown>) => at(p.bank, () => db.send(new UpdateCommand({ TableName: env('BANK_TABLE'), Key: { pk, sk }, UpdateExpression: expression, ExpressionAttributeNames: names, ExpressionAttributeValues: values })));
/** 前に頼んでから 10 秒たったことにして、頼み直す */
const again = async (a: Person, id: string) => { await patch(a, `TRANSFER#${id}`, 'META', 'SET #t = :z', { '#t': 'triedAt' }, { ':z': 1 }); await at(a.bank, () => sendOut(id)); return state(a, id); };
const today = (p: Person) => at(p.bank, () => linesOf(p.accountId, todayJst(), todayJst()));

describe('届く', () => {
  it('どちらの向きでも、名義を相手の銀行に確かめ、両方の残高と明細が合う', async () => {
    for (const from of ['gekko', 'umineko'] as const) {
      const { a, b, number, before } = await pair(from);
      const p = await a.call('prepare_transfer', { bank: NAME[b.bank], branchCode: await branchAt(b), accountNumber: number, amount: 3000 }), { id } = p.structuredContent;
      expect(p.structuredContent).toMatchObject({ name: b.userId.slice(2), bank: NAME[b.bank], first: true });
      expect(await moved(a, b, before)).toEqual([0, 0]);
      expect((await approve(a, `/approve/${id}`)).status).toBe(200);
      expect(await moved(a, b, before)).toEqual([-3000, 3000]);
      expect((await a.call('get_transfer', { id })).structuredContent).toMatchObject({ status: 'DONE', balanceAfter: before[0] - 3000, number });
      expect((await today(a))[0]).toMatchObject({ description: `振込 ${b.userId.slice(2)}`, amount: -3000 });
      expect((await today(b))[0]).toMatchObject({ description: `振込 ${a.userId.slice(2)}`, amount: 3000 });
      expect(said(await b.call('look_up_transaction', { amount: 3000, name: '送り手' }))).toContain(`${NAME[a.bank]}からの振込`);
      // 2 回目からは候補から選べ、名義は聞き直す
      const known = (await at(a.bank, () => payeesOf(a.userId)))[0]!;
      expect(known).toMatchObject({ bank: NAME[b.bank], number });
      link.seen = [];
      expect((await a.call('prepare_transfer', { payeeId: known.payeeId, amount: 1 })).structuredContent.first).toBe(false);
      expect(link.seen.map((x) => x.path)).toEqual(['/interbank/account']);
      for (const x of [p, await a.call('find_payees')]) expect(JSON.stringify(x)).not.toContain(number);
    }
  });
  it('同じ振込を同時に 10 回実行しても、入金は 1 回だけ', async () => {
    const { a, b, number, before } = await pair(), t = await ready(a, b, number, 700);
    await Promise.all(Array.from({ length: 10 }, () => run(a, t)));
    expect([await state(a, t.id), ...await moved(a, b, before)]).toEqual(['DONE', -700, 700]);
    // 同じ依頼が、同時に何度届いても増えない
    const credit = link.seen.find((x) => x.path === '/interbank/credit')!.body;
    expect(await Promise.all(Array.from({ length: 5 }, () => at('umineko', () => answerCredit(credit))))).toEqual(Array(5).fill({ approved: true }));
    expect(await moved(a, b, before)).toEqual([-700, 700]);
  });
  it('初めて届いた依頼が、同時に重なっても、入金は 1 回だけ', async () => {
    const { a, b, number, before } = await pair(), t = await ready(a, b, number, 50);
    link.fault = (p) => (p === '/interbank/credit' ? 'fail' : undefined);
    await run(a, t);
    const { body } = link.seen.at(-1)!;
    expect(await Promise.all(Array.from({ length: 8 }, () => at('umineko', () => answerCredit(body))))).toEqual(Array(8).fill({ approved: true }));
    link.fault = undefined;
    expect([await again(a, t.id), ...await moved(a, b, before)]).toEqual(['DONE', -50, 50]);
  });
});

describe('途中で切れる', () => {
  it('入金の後で返事が切れても、頼み直すと済みになり、入金は 1 回だけ', async () => {
    const { a, b, number, before } = await pair(), t = await ready(a, b, number, 1200);
    link.fault = (p) => (p === '/interbank/credit' ? 'drop-after' : undefined);
    expect([await run(a, t), ...await moved(a, b, before)]).toEqual(['SENDING', -1200, 1200]);
    // 10 秒たつまでは頼み直さない
    const asked = link.seen.length;
    await at(a.bank, () => sendOut(t.id));
    expect(link.seen).toHaveLength(asked);
    link.fault = undefined;
    expect([await again(a, t.id), ...await moved(a, b, before)]).toEqual(['DONE', -1200, 1200]);
  });
  it('依頼が届かない間は、戻さずに確かめ続ける。承認のページと残高に、そのことが出る。つながると、残高を見たときに届く', async () => {
    const { a, b, number, before } = await pair(), t = await ready(a, b, number, 900);
    link.fault = () => 'fail';
    const done = await approve(a, `/approve/${t.id}`);
    expect([done.status, done.json().done]).toEqual([200, '振込を送りました']);
    expect((await approve(a, `/approve/${t.id}`).catch(() => ({ status: 409 }))).status).toBe(409);
    expect([await again(a, t.id), ...await moved(a, b, before)]).toEqual(['SENDING', -900, 0]);
    expect(said(await a.call('get_balance'))).toMatch(/900円 の振込は、残高から引いてあり、うみねこ銀行に届いたかを確かめている/);
    expect((await at(a.bank, () => payeesOf(a.userId))).some((p) => p.number === number)).toBe(false);
    link.fault = undefined;
    await patch(a, `TRANSFER#${t.id}`, 'META', 'SET #t = :z', { '#t': 'triedAt' }, { ':z': 1 });
    expect(said(await a.call('get_balance'))).not.toContain('届いたかを確かめている');
    expect([await state(a, t.id), ...await moved(a, b, before)]).toEqual(['DONE', -900, 900]);
  });
  it('口座の名義が変わっていると断られ、1 回だけ戻る。遅れて届いた同じ依頼では、名義が合っても入金しない', async () => {
    const { a, b, number, before } = await pair(), t = await ready(a, b, number, 2500), out = (await a.call('get_balance')).structuredContent;
    const rename = (name: string) => patch(b, `USER#${b.userId}`, 'ACCOUNT', 'SET #p.#n = :n', { '#p': 'person', '#n': 'name' }, { ':n': name });
    await rename('別の名義');
    link.fault = (p) => (p === '/interbank/credit' ? 'drop-after' : undefined);
    expect([await run(a, t), ...await moved(a, b, before)]).toEqual(['SENDING', -2500, 0]);
    link.fault = undefined;
    await rename(t.name); // 断られた後で名義が戻っても、最初の答えは変わらない
    await Promise.all([again(a, t.id), again(a, t.id), again(a, t.id)]);
    expect([await state(a, t.id), ...await moved(a, b, before)]).toEqual(['RETURNED', 0, 0]);
    for (const { body } of link.seen.filter((x) => x.path === '/interbank/credit')) expect(await at('umineko', () => answerCredit(body))).toEqual({ approved: false });
    expect(await moved(a, b, before)).toEqual([0, 0]);
    // 戻ったお金は、入金ではなく返金として伝える
    const now = await a.call('get_balance');
    expect(now.structuredContent).toMatchObject({ in: out.in, out: out.out + 2500, refunded: out.refunded + 2500 });
    expect(said(now)).toContain('うみねこ銀行で入金できず');
    const look = said(await a.call('look_up_transaction', { amount: 2500, name: t.name }));
    expect(look).toContain('全額がすでに普通預金に戻っている');
    expect((await approve(a, `/approve/${t.id}`).catch(() => ({ status: 409 }))).status).toBe(409);
    expect((await a.call('get_transfer', { id: t.id })).structuredContent).toMatchObject({ status: 'RETURNED' });
  });
  it('持ち主が何も見なくても、定期の頼み直しで届く。断られたら 1 回だけ戻る。終わった振込は、もう頼まない', async () => {
    const ok = await pair(), no = await pair(), t = await ready(ok.a, ok.b, ok.number, 600), u = await ready(no.a, no.b, no.number, 800);
    link.fault = () => 'fail';
    expect([await run(ok.a, t), await run(no.a, u)]).toEqual(['SENDING', 'SENDING']);
    link.fault = undefined;
    await patch(no.b, `USER#${no.b.userId}`, 'ACCOUNT', 'SET #p.#n = :n', { '#p': 'person', '#n': 'name' }, { ':n': '別の名義' });
    for (const [p, id] of [[ok.a, t.id], [no.a, u.id]] as const) await patch(p, `TRANSFER#${id}`, 'META', 'SET #t = :z', { '#t': 'triedAt' }, { ':z': 1 });
    await Promise.all([retry(), retry()]);
    expect([await state(ok.a, t.id), ...await moved(ok.a, ok.b, ok.before)]).toEqual(['DONE', -600, 600]);
    expect([await state(no.a, u.id), ...await moved(no.a, no.b, no.before)]).toEqual(['RETURNED', 0, 0]);
    link.seen = [];
    await retry();
    expect(link.seen).toEqual([]);
  });
  it('名義を確かめられないときと、口座がないときは、用意しない', async () => {
    const { a, b, number, before } = await pair(), branchCode = await branchAt(b), to = (accountNumber: string) => a.call('prepare_transfer', { bank: NAME[b.bank], branchCode, accountNumber, amount: 1 });
    expect(said(await to('0000000'))).toContain('うみねこ銀行にありません');
    const wrong = ['201', '202', '203'].find((x) => x !== branchCode);
    expect(said(await a.call('prepare_transfer', { bank: NAME[b.bank], branchCode: wrong, accountNumber: number, amount: 1 }))).toContain('うみねこ銀行にありません');
    for (const what of ['fail', 'drop-after'] as const) { link.fault = () => what; expect(said(await to(number))).toContain('確かめられませんでした'); }
    expect(await moved(a, b, before)).toEqual([0, 0]);
  });
});

describe('信じる相手', () => {
  it('知らない銀行、別の鍵、別の種類の署名、宛先違い、書き換えた中身を断る。断りの答えにはしない', async () => {
    const { a, b, number, before } = await pair(), origin = JSON.parse(process.env.BANK_PEERS!).umineko.origin as string;
    const mine = keyring(() => process.env.BANK_TABLE!, ['gekko']), stranger = keyring(() => process.env.NETWORK_TABLE!, ['gekko', 'yoake']);
    const claims = { from: 'gekko', to: 'umineko', number, name: b.userId.slice(2), amount: 100, fromName: 'x' }, ref = 'r'.repeat(32);
    const post = async (jws: string) => (await at('umineko', () => merchantRequest('/interbank/credit', jws))).status;
    const sign = (over: object = {}, by = mine, id = 'gekko', paper: Paper | BankPaper = 'credit', to = origin) => by.sign(id, to, paper, ref, { ...claims, ...over });
    await mine.publicKeys();
    const good = await sign(), [h, body, s] = good.split('.') as [string, string, string];
    const changed = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, 'base64url').toString()), amount: 100_000 })).toString('base64url');
    expect(await Promise.all([
      sign({ from: 'yoake' }), sign({}, stranger), sign({}, stranger, 'yoake'), sign({}, mine, 'gekko', 'account'), sign({}, mine, 'gekko', 'charge'),
      sign({}, mine, 'gekko', 'credit', 'https://other.test'), sign({ to: 'gekko' }), sign({ from: undefined }), Promise.resolve(`${h}.${changed}.${s}`), Promise.resolve('x'),
    ].map(async (x) => post(await x)))).toEqual(Array(10).fill(401));
    expect(await Promise.all([sign({ amount: 0 }), sign({ amount: 1.5 }), sign({ number: '1' }), sign({ name: 1 })].map(async (x) => post(await x)))).toEqual([400, 400, 400, 400]);
    expect(await moved(a, b, before)).toEqual([0, 0]);
  });
  it('支店番号のない依頼は、1 つ目の支店の口座に届く。支店が違えば、番号が合っていても入金せず、全額を戻す', async () => {
    const { a, b, number, before } = await pair(), name = b.userId.slice(2), ring = keyring(() => process.env.BANK_TABLE!, ['gekko']);
    const origin = JSON.parse(process.env.BANK_PEERS!).umineko.origin as string;
    await ring.publicKeys();
    const ask = async (paper: BankPaper, ref: string, over: object = {}) => (await at('umineko', async () => merchantRequest(`/interbank/${paper}`, await ring.sign('gekko', origin, paper, ref, { from: 'gekko', to: 'umineko', ...over })))).body;
    const t = await ready(a, b, number, 700), other = ['202', '203'].find((x) => x !== t.branch)!;
    // 送り手が用意した後に、受け手の口座が別の支店へ移ったことにする
    await patch(b, `USER#${b.userId}`, 'ACCOUNT', 'SET #b = :b', { '#b': 'branch' }, { ':b': other });
    expect([await run(a, t), ...await moved(a, b, before)]).toEqual(['RETURNED', 0, 0]);
    expect(await ask('account', number)).toEqual({ found: false });
    await patch(b, `USER#${b.userId}`, 'ACCOUNT', 'REMOVE #b', { '#b': 'branch' }, undefined);
    expect(await ask('account', number)).toEqual({ found: true, name });
    expect(await ask('account', number, { branch: '201' })).toEqual({ found: true, name });
    expect(await ask('credit', 'z'.repeat(32), { number: '0000000', name, amount: 1, fromName: 'x' })).toEqual({ approved: false });
  });
  it('間に中継役を挟み、宛先と署名の名前を設定で替えても、同じ文書の形のまま届く', async () => {
    const { a, b, number, before } = await pair(), direct = { gekko: process.env.ISSUER!, umineko: JSON.parse(process.env.BANK_PEERS!).umineko.origin as string };
    const table = await newTable('relay'), ring = keyring(() => table, ['relay']);
    let passed = 0;
    const json = (body: unknown) => ({ statusCode: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), isBase64Encoded: false });
    const relay: string = await listen(async (method, path, body) => {
      if (method === 'GET') return json(await ring.publicKeys());
      const paper = path.split('/').at(-1) as BankPaper, { claims: { sub, from, to, iss: _, aud: _a, iat: _i, exp: _e, ...rest } } = await verify(body, paper, direct.gekko, relay);
      passed++;
      const signed = await ring.sign('relay', direct[to as BankId], paper, sub, { ...rest, from, to });
      // 受け口のサーバーは、立てたときの設定を持ち続けるので、替えた設定で受け口を直接呼ぶ
      const r = await at(to as BankId, () => merchantRequest(path, signed));
      return { ...json(r.body), statusCode: r.status };
    });
    const old = process.env.BANK_PEERS!;
    const kept = at('umineko', () => settings.getStore()!.BANK_PEERS!);
    try {
      process.env.BANK_PEERS = JSON.stringify({ umineko: { origin: relay, signer: 'relay' } });
      setPeers(JSON.stringify({ gekko: { origin: relay, signer: 'relay' } }));
      const t = await ready(a, b, number, 400);
      expect([await run(a, t), ...await moved(a, b, before), passed]).toEqual(['DONE', -400, 400, 2]);
    } finally { process.env.BANK_PEERS = old; setPeers(kept); }
  });
  it('相手の銀行の設定がなければ、振り込める銀行は模擬の 3 行と自分だけ', async () => {
    expect(banks()).toEqual(['ゲッコー銀行', 'うみねこ銀行', 'みかづき銀行', 'こもれび銀行', 'よあけ信用金庫']);
    expect(settings.run({ BANK_PEERS: '{}' }, banks)).toEqual(['ゲッコー銀行', 'みかづき銀行', 'こもれび銀行', 'よあけ信用金庫']);
  });
});

describe('振込の間違いの申し出', () => {
  it('届いた振込は、申し出を受け付けるが、担当者は返金できない。相手が振り込んで返す', async () => {
    const { a, b, number, before } = await pair();
    expect(await run(a, await ready(a, b, number, 5000))).toBe('DONE');
    const look = said(await a.call('look_up_transaction', { amount: 5000, name: '受け手' }));
    const p = await a.call('prepare_report', { transactionId: look.match(/tx-[0-9a-f]+/)![0], kind: 'wrong_transfer', story: '相手を間違えた' });
    expect(said(p)).toContain('相手が応じたら、相手が振り込んで返します');
    const { number: receipt } = (await a.call('submit_report', { id: p.structuredContent.id })).structuredContent;
    await expect(answerReport(receipt, 'REFUNDED', 'x')).rejects.toThrow('返金できません');
    expect(await moved(a, b, before)).toEqual([-5000, 5000]);
    expect(await run(b, await ready(b, a, await numberOf(a), 5000))).toBe('DONE');
    expect(await moved(a, b, before)).toEqual([0, 0]);
  });
});
