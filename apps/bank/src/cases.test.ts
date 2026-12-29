/** 人の担当者への引き継ぎ。起票は模擬で、番号と連絡先を返すだけ */
import { afterAll, beforeAll, expect, it } from 'vitest';
import { person, said, start, stop } from './lib/harness.ts';
import { accountOf } from './lib/bank.ts';

let R: typeof import('./lib/reports.ts');
beforeAll(async () => { await start(); R = await import('./lib/reports.ts'); });
afterAll(stop);
const ABOUT = { subject: '亡くなった父の口座の手続き', story: '父が先月亡くなった。', open: '必要な書類を知りたい。' };

it('ケース番号と連絡先を、画面と Claude の両方に返す。連絡先は、実際にはつながらない形にする。口座は何も変わらない', async () => {
  const a = await person('甲'), before = await a.call('get_balance'), c = await a.call('open_case', ABOUT), x = c.structuredContent;
  expect(x).toMatchObject(ABOUT);
  expect(x.number).toMatch(/^C\d{8}$/);
  expect(x.contact.phone).not.toMatch(/\d{4}$/);
  expect(x.contact.mail).toMatch(/\.example$/);
  for (const s of [x.number, x.contact.phone, x.contact.mail, '実際にはつながらない']) expect(said(c)).toContain(s);
  expect((await a.call('open_case', ABOUT)).structuredContent.number).not.toBe(x.number);
  expect((await a.call('get_balance')).structuredContent.balance).toBe(before.structuredContent.balance);
  expect((await a.call('get_reports')).isError).toBe(true);
  expect(JSON.stringify(c)).not.toContain((await accountOf(a.userId))!.number);
});
it('自分の申し出だけを添えられる', async () => {
  const [a, b] = [await person('乙'), await person('丙')];
  await R.debitBy(a.userId, 'GLB*DIGITALSVC', 29_800, 'その他');
  const id = said(await a.call('look_up_transaction', { name: 'GLB' })).match(/tx-\w+/)![0];
  const { number } = await R.submitReport((await a.call('prepare_report', { transactionId: id, kind: 'unknown_payment', story: 'x' })).structuredContent.id);
  expect((await a.call('open_case', { ...ABOUT, reportNumber: number })).structuredContent.report).toBe(number);
  const other = await b.call('open_case', { ...ABOUT, reportNumber: number });
  expect([other.isError, other.structuredContent]).toEqual([true, undefined]);
});
