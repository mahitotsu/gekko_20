import { expect, it } from 'vitest';
import { cardFact, factsText, type CardNow } from './notices.ts';

const TODAY = '2026-12-29';
const card = (over: Partial<CardNow>): CardNow => ({ name: '食費', status: 'ACTIVE', total: 10_000, remaining: 5000, lastDay: '2027-01-20', ...over });
const fact = (over: Partial<CardNow>) => cardFact(card(over), TODAY);

it('期限が近い、残りが少ない、期限の後に残っている、の境目で正しく出る', () => {
  expect(fact({})).toBeUndefined();
  expect([fact({ lastDay: '2027-01-02' }), fact({ lastDay: '2027-01-01' })]).toEqual([undefined, 'AI 用カード「食費」の期限は 1月1日まで。残りは 5,000円']);
  expect(fact({ lastDay: TODAY })).toContain('12月29日まで');
  expect([fact({ remaining: 2100 }), fact({ remaining: 2001 }), fact({ remaining: 2000 }), fact({ remaining: 0 })]).toEqual([undefined, undefined, 'AI 用カード「食費」の残りは 2,000円（合計 10,000円）', expect.stringContaining('残りは 0円')]);
  expect(fact({ remaining: 1500, lastDay: '2027-01-01', status: 'STOPPED' })).toBe('AI 用カード「食費」（停止中）の期限は 1月1日まで。残りは 1,500円（合計 10,000円）');
  expect([fact({ lastDay: '2026-12-28', remaining: 0 }), fact({ lastDay: '2026-12-28', remaining: 1 })]).toEqual([undefined, 'AI 用カード「食費」は期限が過ぎ、1円 が残っている。解約すると普通預金に戻る']);
});
it('当てはまることがなければ、何も足さない', () => {
  expect([factsText([]), factsText([undefined, undefined])]).toEqual(['', '']);
  expect(factsText([undefined, 'あ'])).toBe('\n今、当てはまること:\n- あ');
});
