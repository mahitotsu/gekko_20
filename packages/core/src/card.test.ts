import { describe, expect, it } from 'vitest';
import { checkPlan, checkTerms, judge, lastDayFor, type CardTerms } from './index.ts';

const terms: CardTerms = { total: 5000, perPayment: 2000, shops: ['a', 'b'], lastDay: '2027-01-05' };
const code = (...x: Parameters<typeof judge>) => { const v = judge(...x); return v.ok ? 'OK' : v.code; };

describe('AI 用カードの条件', () => {
  it('期間の初日は数えず、月と年をまたげる', () => {
    expect([lastDayFor('2026-12-29', 7), lastDayFor('2026-12-29', 1)]).toEqual(['2027-01-05', '2026-12-30']);
  });
  it('範囲の端は通し、外は理由を付けて断る', () => {
    const base = { total: 5000, perPayment: 2000, shops: ['a'], days: 7 };
    const check = (over: object) => checkTerms({ ...base, ...over }, ['a', 'b', 'c', 'd']);
    for (const good of [{}, { total: 1000, perPayment: 1000 }, { total: 100_000 }, { perPayment: 1 }, { approveOver: 0 }, { approveOver: 1999 }, { days: 1 }, { days: 30 }, { shops: ['a', 'b', 'c'] }]) expect(check(good)).toBeUndefined();
    for (const [bad, why] of [
      [{ total: 999 }, /合計/], [{ total: 100_001 }, /合計/], [{ total: 1000.5 }, /合計/], [{ total: Number.NaN }, /合計/], [{ perPayment: 0 }, /1円以上/], [{ perPayment: 5001 }, /合計の上限以下/],
      [{ approveOver: -1 }, /承認を求める額/], [{ approveOver: 2000 }, /承認を求める額/], [{ approveOver: 0.5 }, /承認を求める額/],
      [{ days: 0 }, /期間/], [{ days: 31 }, /期間/], [{ days: 1.5 }, /期間/], [{ shops: [] }, /お店/], [{ shops: ['a', 'b', 'c', 'd'] }, /お店/], [{ shops: ['a', 'a'] }, /2 回/], [{ shops: ['x'] }, /登録されていない/],
    ] as const) expect(check(bad)).toMatch(why);
  });
  it('条件と状態だけで判定し、上限ちょうどは通す', () => {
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
  it('決めた額を超えたときだけ、承認が要ると答える。範囲の外なら、承認があっても断る', () => {
    const ask = (approveOver: number | undefined, amount: number) => { const v = judge({ ...terms, approveOver }, 'ACTIVE', 5000, { shop: 'a', amount }, '2027-01-05'); return v.ok ? v.approval : v.code; };
    expect([ask(undefined, 2000), ask(1000, 1000), ask(1000, 1001), ask(0, 1), ask(1000, 2001)]).toEqual([false, false, true, true, 'PER_PAYMENT']);
  });
  it('計画は、枚数、全部の合計、店と呼び名の重なりを、持っているカードも含めて確かめる', () => {
    const shops = ['a', 'b', 'c', 'd', 'e', 'f'].map((id) => ({ id, name: `店${id}` }));
    const w = (id: string, total = 5000, over: object = {}) => ({ name: `札${id}`, total, perPayment: 1000, shops: [id], days: 7, ...over });
    const h = (id: string, total = 5000) => ({ name: `札${id}`, total, shops: [id] });
    const all = ['a', 'b', 'c', 'd', 'e'];
    expect(checkPlan(all.map((x) => w(x, 20_000)), [], shops)).toBeUndefined();
    expect(checkPlan([w('e', 20_000)], all.slice(0, 4).map((x) => h(x, 20_000)), shops)).toBeUndefined();
    for (const [want, held, why] of [
      [[], [], /1 枚以上/], [[...all, 'f'].map((x) => w(x)), [], /5 枚まで/], [[w('f')], all.map((x) => h(x)), /5 枚まで[\s\S]*今 5 枚/],
      [[w('a', 50_000), w('b', 50_001)], [], /100,000円まで/], [[w('b', 50_001)], [h('a', 50_000)], /あと 50,000円/],
      [[w('a'), w('a', 5000, { name: '別' })], [], /1 枚のカードにだけ/], [[w('a', 5000, { name: '別' })], [h('a')], /「札a」[\s\S]*先にそのカードを解約/],
      [[w('b', 5000, { name: ' 札Ａ' })], [h('a')], /呼び名/], [[w('a', 5000, { name: '' })], [], /12 文字/], [[w('a', 5000, { name: 'あ'.repeat(13) })], [], /12 文字/], [[w('a', 5000, { name: 'a\nb' })], [], /12 文字/],
      [[w('a'), w('b', 999)], [], /「札b」: 合計/],
    ] as [Parameters<typeof checkPlan>[0], Parameters<typeof checkPlan>[1], RegExp][]) expect(checkPlan(want, held, shops)).toMatch(why);
  });
});
