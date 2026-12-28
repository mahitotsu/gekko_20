import { describe, expect, it } from 'vitest';
import { addMonths, applyTo, customer, fingerprint, isDay, lastDayOf, sampleJournals, todayJst, validate, type Journal } from './index.ts';

const j = (over: Partial<Journal> = {}): Journal => ({
  id: 'x', at: '2026-12-01T09:00:00', description: 'てすと', category: 'その他',
  postings: [{ account: customer('a'), amount: 100 }, { account: 'ext:x', amount: -100 }], ...over,
});

describe('仕訳', () => {
  it('合計が 0 でない、整数でない、0 円、口座の重複、片側だけの仕訳を拒む', () => {
    expect(() => validate(j())).not.toThrow();
    const bad: Journal['postings'][] = [
      [{ account: 'a', amount: 100 }, { account: 'b', amount: -99 }],
      [{ account: 'a', amount: 0.5 }, { account: 'b', amount: -0.5 }],
      [{ account: 'a', amount: 0 }, { account: 'b', amount: 0 }],
      [{ account: 'a', amount: 1 }, { account: 'a', amount: -1 }],
      [{ account: 'a', amount: 0 }],
    ];
    for (const postings of bad) expect(() => validate(j({ postings }))).toThrow();
  });
  it('残高が負になる仕訳を拒む', () => {
    const out = j({ postings: [{ account: customer('a'), amount: -101 }, { account: 'ext:x', amount: 101 }] });
    expect(() => applyTo('a', 100, [out])).toThrow('残高が足りません');
    expect(applyTo('a', 101, [out]).balance).toBe(0);
  });
  it('中身が同じかどうかを、口座の並び順によらず比べる', () => {
    expect(fingerprint(j())).toBe(fingerprint(j({ id: 'y', postings: [...j().postings].reverse() })));
    expect(fingerprint(j())).not.toBe(fingerprint(j({ description: '別' })));
    // 記録済みの仕訳と比べる値なので、形を固定する
    expect(fingerprint(j())).toBe('["2026-12-01T09:00:00","てすと","その他",[["acct:a",100],["ext:x",-100]]]');
  });
  it('振込では、送り手と受け手の明細に別々の文が出る', () => {
    const t = j({ postings: [{ account: customer('a'), amount: -100, description: '振込 乙' }, { account: customer('b'), amount: 100, description: '振込 甲' }] });
    expect(applyTo('a', 100, [t]).lines[0]!.description).toBe('振込 乙');
    expect(applyTo('b', 0, [t]).lines[0]!.description).toBe('振込 甲');
    expect(fingerprint(t)).not.toBe(fingerprint(j({ postings: t.postings.map(({ account, amount }) => ({ account, amount })) })));
  });
});

describe('見本データ', () => {
  it('どの口座と日付でも、合計 0、残高が負にならない、時刻順、期間内', () => {
    const days = ['2026-12-28', '2027-02-28', '2028-02-29', '2027-05-31', '2027-01-01'];
    for (let n = 0; n < 200; n++) {
      const today = days[n % days.length]!;
      const js = sampleJournals(`acct${n}`, today);
      const { balance, lines } = applyTo(`acct${n}`, 0, js);
      expect(balance).toBeGreaterThan(0);
      expect(lines.map((l) => l.at)).toEqual(lines.map((l) => l.at).toSorted());
      expect(lines[0]!.at.slice(0, 10)).toBe(addMonths(today, -3));
      expect(lines.at(-1)!.at.slice(0, 10) < today).toBe(true);
      expect(lines.filter((l) => l.category === '給与').length).toBeGreaterThanOrEqual(2);
      expect(lines.filter((l) => l.category === '給与').length).toBeLessThanOrEqual(4);
      expect(new Set(js.map((x) => x.id)).size).toBe(js.length);
    }
  });
  it('同じ口座と日付なら同じ結果になる', () => {
    expect(sampleJournals('a', '2026-12-28')).toEqual(sampleJournals('a', '2026-12-28'));
    expect(sampleJournals('a', '2026-12-28')).not.toEqual(sampleJournals('b', '2026-12-28'));
  });
});

describe('日付', () => {
  it('日本時間の日付、月末、実在の確認', () => {
    expect(todayJst(new Date('2026-12-27T15:00:00Z'))).toBe('2026-12-28');
    expect(addMonths('2027-05-31', -3)).toBe('2027-02-28');
    expect(lastDayOf('2028-02')).toBe('2028-02-29');
    expect(isDay('2026-02-30')).toBe(false);
    expect(isDay('2026-02-28')).toBe(true);
  });
});
