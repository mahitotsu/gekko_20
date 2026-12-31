/** 困ったときの申し出。会話のツールと、担当者の対応を、手元の銀行とお店で通す */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { todayJst } from '@gekko/core';
import { approve, order, pay, person, said, ship, start, stop, type Person } from './lib/harness.ts';
import { accountOf, linesOf } from './lib/bank.ts';
import { audit } from './lib/testing.ts';

let R: typeof import('./lib/reports.ts');
beforeAll(async () => { await start(); R = await import('./lib/reports.ts'); });
afterAll(stop);

const UNKNOWN = 'GLB*DIGITALSVC', UNCLEAR = 'カ）ホシカワケッサイ';
const idsIn = (r: any) => [...said(r).matchAll(/transactionId: (tx-\w+)/g)].map((m) => m[1]!);
const find = async (a: Person, args: object) => { const [id, ...rest] = idsIn(await a.call('look_up_transaction', args)); expect(rest).toEqual([]); return id!; };
const draft = async (a: Person, transactionId: string, kind: string, more: object = {}) => a.call('prepare_report', { transactionId, kind, story: '覚えがない', ...more });
const submit = async (a: Person, r: any) => (await a.call('submit_report', { id: r.structuredContent.id })).structuredContent;
const send = async (a: Person, bank: string, branchCode: string, accountNumber: string, amount: number) => { const p = await a.call('prepare_transfer', { bank, branchCode, accountNumber, amount }); expect((await approve(a, `/approve/${p.structuredContent.id}`)).status).toBe(200); };

describe('身に覚えのない支払い', () => {
  it('名義が分かりにくいだけの支払いは、正体と過去の支払いが分かる。不審な支払いは、登録がないと分かる', async () => {
    const a = await person('甲');
    await R.debitBy(a.userId, UNCLEAR, 1980, '娯楽'); await R.debitBy(a.userId, UNKNOWN, 29_800, 'その他');
    const clear = said(await a.call('look_up_transaction', { amount: 1980, name: 'ホシカワ' }));
    expect(clear).toMatch(/代金を、お店の代わりに集める会社[\s\S]*動画配信ヨルノトリ[\s\S]*ほかの出金は 3 件[\s\S]*動画配信ヨルノトリ 990円[\s\S]*unknown_payment/);
    expect(said(await a.call('look_up_transaction', { day: todayJst(), name: 'glb' }))).toMatch(/銀行に登録されていない[\s\S]*ほかの出金はない/);
    expect(said(await a.call('look_up_transaction', { amount: 77 }))).toContain('当てはまる取引はない');
    expect((await a.call('look_up_transaction', {})).isError).toBe(true);
    expect(idsIn(await a.call('look_up_transaction', { name: 'ヨルノトリ' }))).toHaveLength(3);
  });
  it('用意だけでは受け付けず、画面で押すと 1 回だけ受け付ける。その請求元の引き落としを止め、取り下げると戻る', async () => {
    const a = await person('乙'), b = await person('丙');
    await R.debitBy(a.userId, UNKNOWN, 29_800, 'その他');
    const balance = await a.balance(), tx = await find(a, { amount: 29_800 }), p = await draft(a, tx, 'unknown_payment', { familyChecked: true });
    expect(said(p)).toMatch(/まだ受け付けていない[\s\S]*家族などの利用: ないと確かめた\n請求元への問い合わせ: 未確認/);
    expect(p.structuredContent).toMatchObject({ status: 'DRAFT', tx: { name: UNKNOWN, amount: 29_800 } });
    expect((await a.call('get_reports')).isError).toBe(true);
    expect(await R.debitBy(a.userId, UNKNOWN, 100, 'その他')).toBe(true);

    // 同じ取引の 2 つの下書きを同時に押しても、受け付けるのは 1 件
    const q = await draft(a, tx, 'unknown_payment');
    const both = await Promise.all([p, p, q].map((x) => a.call('submit_report', { id: x.structuredContent.id })));
    const numbers = new Set(both.filter((x) => !x.isError).map((x) => x.structuredContent.number));
    expect(numbers.size).toBe(1);
    const number = [...numbers][0]!;
    expect(number).toMatch(/^R\d{8}$/);
    expect(said(await draft(a, tx, 'unknown_payment'))).toContain(`受付番号 ${number} で、すでに`);
    expect(said(await a.call('look_up_transaction', { amount: 29_800 }))).toContain(`受付番号 ${number}`);
    expect(await R.debitBy(a.userId, UNKNOWN, 100, 'その他')).toBe(false);
    expect(await R.debitBy(b.userId, UNKNOWN, 100, 'その他')).toBe(true); // 人ごとに止める
    expect(await a.balance()).toBe(balance - 100);

    // 他人には、見えず、変えられない
    const id = p.structuredContent.id;
    expect(said(await draft(b, tx, 'unknown_payment'))).toContain('その目印の取引はありません');
    for (const [tool, args] of [['get_report_state', { id }], ['submit_report', { id }], ['cancel_report', { id }], ['withdraw_report', { number }]] as const) expect((await b.call(tool, args)).isError, tool).toBe(true);
    expect((await b.call('get_reports', { number })).isError).toBe(true);

    expect(said(await a.call('withdraw_report', { number }))).toContain('取り下げた');
    expect((await a.call('withdraw_report', { number })).isError).toBeFalsy();
    expect(await R.debitBy(a.userId, UNKNOWN, 100, 'その他')).toBe(true);
    await expect(R.answerReport(number, 'REFUNDED', 'x')).rejects.toThrow('取り下げたか');
    expect((await submit(a, await draft(a, tx, 'unknown_payment'))).number).not.toBe(number);
    await audit();
  });
  it('やめた下書きは申し出られない。入金と、60 日を過ぎた支払いは断る', async () => {
    const a = await person('丁');
    await R.debitBy(a.userId, UNKNOWN, 500, 'その他');
    const tx = await find(a, { name: 'GLB' }), p = await draft(a, tx, 'unknown_payment');
    expect((await a.call('cancel_report', { id: p.structuredContent.id })).structuredContent.status).toBe('CANCELLED');
    expect((await submit(a, p)).status).toBe('CANCELLED');
    const salary = idsIn(await a.call('look_up_transaction', { name: '給与' }))[0]!;
    expect(said(await draft(a, salary, 'unknown_payment'))).toContain('入金なので');
    expect(said(await draft(a, tx, 'wrong_transfer'))).toContain('振込ではない');
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 61 * 86_400_000 });
    try { await expect(R.prepareReport(a.userId, tx, 'unknown_payment', { story: 'x' })).rejects.toThrow('60 日を過ぎて'); } finally { vi.useRealTimers(); }
  });
  it('返金は 1 回だけで、対象の額まで。結果は、残高の事実、申し出の状況、画面に出る。使った額は変わらない', async () => {
    const a = await person('戊');
    await R.debitBy(a.userId, UNKNOWN, 29_800, 'その他');
    const before = await a.balance(), out = (await a.call('get_balance')).structuredContent.out, id = (await draft(a, await find(a, { amount: 29_800 }), 'unknown_payment'));
    const { number } = await submit(a, id);
    await R.answerReport(number, 'INVESTIGATING', '請求元に確かめています。');
    expect(said(await a.call('get_reports'))).toMatch(/担当者が調査中[\s\S]*請求元に確かめています/);
    expect(said(await a.call('get_balance'))).not.toContain('申し出の結果');
    await expect(R.answerReport(number, 'REFUNDED', 'x', 29_801)).rejects.toThrow('対象の額まで');
    const rs = await Promise.allSettled([1, 2, 3].map(() => R.answerReport(number, 'REFUNDED', '不正な請求と確かめました。')));
    expect(rs.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(await a.balance()).toBe(before + 29_800);
    const now = await a.call('get_balance');
    expect(said(now)).toContain(`受付番号 ${number}（${UNKNOWN} 29,800円）の申し出の結果が出ている`);
    expect(now.structuredContent).toMatchObject({ out, refunded: 29_800 });
    expect((await a.call('get_report_state', { id: id.structuredContent.id })).structuredContent).toMatchObject({ status: 'REFUNDED', refund: 29_800 });
    expect(said(await a.call('withdraw_report', { number }))).toContain('すでに結果が出ている');
    await audit();
  });
  it('取り下げと返金が同時に来ても、どちらか一方だけになる', async () => {
    const a = await person('己');
    await R.debitBy(a.userId, UNKNOWN, 1000, 'その他');
    const before = await a.balance(), { number } = await submit(a, await draft(a, await find(a, { name: 'GLB' }), 'unknown_payment'));
    await Promise.allSettled([R.withdrawReport(a.userId, number), R.answerReport(number, 'REFUNDED', 'x')]);
    const { status } = (await R.reportNumbered(number))!;
    expect(await a.balance()).toBe(before + (status === 'REFUNDED' ? 1000 : 0));
    expect(['REFUNDED', 'WITHDRAWN']).toContain(status);
    await audit();
  });
  it('AI 用カードの支払いは、注文番号が分かり、カードは自動では止まらない。返金した後に、お店からも戻すことはない', async () => {
    const a = await person('庚');
    const c = await a.call('prepare_ai_card', { cards: [{ name: '日用品', total: 5000, perPayment: 2000, shops: ['ひだまり日用品店'], days: 7 }] });
    await approve(a, `/approve/${c.structuredContent.id}`);
    const orderId = await order({ productId: 'hidamari-detergent', quantity: 1 });
    await pay(a, orderId);
    expect(said(await a.call('look_up_transaction', { amount: 780 }))).toMatch(new RegExp(`未確定の AI 用カードの支払いが 1 件ある[\\s\\S]*注文番号 ${orderId}`));
    await ship();
    expect(said(await a.call('look_up_transaction', { amount: 780 }))).toContain(`注文 ${orderId}`);
    const p = await draft(a, await find(a, { amount: 780, name: 'ひだまり' }), 'unknown_payment');
    expect(said(p)).toContain('AI 用カード「日用品」は、この申し出では止まりません');
    const { number } = await submit(a, p);
    expect(said(await a.call('get_ai_card'))).not.toContain('停止中');
    await R.answerReport(number, 'REFUNDED', '返金します。', 500);
    const { returnOrder } = await import('../../shop/src/orders.ts');
    await expect(returnOrder(orderId)).rejects.toThrow();
    await audit();
  });
});

describe('振込の間違いと詐欺', () => {
  it('ほかの銀行への振込は返金でき、ゲッコー銀行どうしは返金しない。口座番号の全桁は出ない', async () => {
    const [a, b] = [await person('辛'), await person('壬')], { number, branch } = (await accountOf(b.userId))!;
    await send(a, 'みかづき銀行', '301', '2051834', 3000); await send(a, 'ゲッコー銀行', branch, number, 4000);
    const look = await a.call('look_up_transaction', { amount: 3000, name: '星野' });
    expect(said(look)).toMatch(/星野 太郎（みかづき銀行 ほしぞら支店 末尾 1834）[\s\S]*wrong_transfer[\s\S]*scam_transfer/);
    const tx = idsIn(look)[0]!;
    expect(said(await draft(a, tx, 'unknown_payment'))).toContain('本人がパスキーで承認した振込');
    const p = await draft(a, tx, 'wrong_transfer', { intended: '青葉 さん' });
    expect(said(p)).toMatch(/正しくは: 青葉 さん[\s\S]*承諾しなければ、お金は戻りません/);
    const before = await a.balance(), first = await submit(a, p);
    await R.answerReport(first.number, 'REFUNDED', '相手の承諾が取れました。');
    expect(await a.balance()).toBe(before + 3000);
    const q = await draft(a, await find(a, { amount: 4000, name: '振込' }), 'scam_transfer', { contactBy: 'SNS' });
    expect(said(q)).toMatch(/相手と知り合った経緯: SNS\n警察への連絡: 未確認[\s\S]*#9110/);
    const second = await submit(a, q);
    await expect(R.answerReport(second.number, 'REFUNDED', 'x')).rejects.toThrow('利用者どうし');
    await R.answerReport(second.number, 'CLOSED', '相手と連絡が取れませんでした。');
    const list = await a.call('get_reports');
    expect([list.structuredContent.number, list.structuredContent.more]).toEqual([second.number, 1]);
    expect(said(list)).toContain(first.number);
    for (const x of [look, p, q, list]) for (const n of ['2051834', number, (await accountOf(a.userId))!.number]) expect(JSON.stringify(x)).not.toContain(n);
    expect((await linesOf(a.accountId, todayJst(), todayJst())).filter((l) => l.description === '返金 星野 太郎')).toHaveLength(1);
    await audit();
  });
});
