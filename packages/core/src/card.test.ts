import { describe, expect, it } from 'vitest';
import { checkTerms, judge, lastDayFor, type CardTerms } from './index.ts';

const terms: CardTerms = { total: 5000, perPayment: 2000, shops: ['a', 'b'], lastDay: '2027-01-05' };
const code = (...x: Parameters<typeof judge>) => { const v = judge(...x); return v.ok ? 'OK' : v.code; };

describe('AI 用カードの条件', () => {
  it('期間の初日は数えず、月と年をまたげる', () => {
    expect([lastDayFor('2026-12-29', 7), lastDayFor('2026-12-29', 1)]).toEqual(['2027-01-05', '2026-12-30']);
  });
  it('範囲の端は通し、外は理由を付けて断る', () => {
    const base = { total: 5000, perPayment: 2000, shops: ['a'], days: 7 };
    const check = (over: object) => checkTerms({ ...base, ...over }, ['a', 'b', 'c', 'd']);
    for (const good of [{}, { total: 1000, perPayment: 1000 }, { total: 100_000 }, { perPayment: 1 }, { days: 1 }, { days: 30 }, { shops: ['a', 'b', 'c'] }]) expect(check(good)).toBeUndefined();
    for (const [bad, why] of [
      [{ total: 999 }, /合計/], [{ total: 100_001 }, /合計/], [{ total: 1000.5 }, /合計/], [{ total: Number.NaN }, /合計/], [{ perPayment: 0 }, /1円以上/], [{ perPayment: 5001 }, /合計の上限以下/],
      [{ days: 0 }, /期間/], [{ days: 31 }, /期間/], [{ days: 1.5 }, /期間/], [{ shops: [] }, /お店/], [{ shops: ['a', 'b', 'c', 'd'] }, /お店/], [{ shops: ['a', 'a'] }, /2 回/], [{ shops: ['x'] }, /登録されていない/],
    ] as const) expect(check(bad)).toMatch(why);
  });
  it('4 つの条件と状態だけで判定し、上限ちょうどは通す', () => {
    const day = '2027-01-05', pay = (over: object = {}) => ({ shop: 'a', amount: 2000, ...over });
    expect(code(terms, 'ACTIVE', 2000, pay(), day)).toBe('OK');
    expect(code(terms, 'ACTIVE', 5000, pay({ amount: 2001 }), day)).toBe('PER_PAYMENT');
    expect(code(terms, 'ACTIVE', 1999, pay(), day)).toBe('TOTAL');
    expect(code(terms, 'ACTIVE', 5000, pay({ shop: 'c' }), day)).toBe('SHOP');
    expect(code(terms, 'ACTIVE', 5000, pay(), '2027-01-06')).toBe('ENDED');
    expect(code(terms, 'STOPPED', 5000, pay(), day)).toBe('STOPPED');
    expect(code(terms, 'CLOSED', 5000, pay(), day)).toBe('CLOSED');
    for (const amount of [0, -1, 1.5, Number.NaN]) expect(code(terms, 'ACTIVE', 5000, pay({ amount }), day)).toBe('AMOUNT');
  });
});
