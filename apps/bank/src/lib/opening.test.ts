import { expect, it } from 'vitest';
import { OCCUPATIONS, PURPOSES, parseDeclaration, parseTestName, readIcChip } from './opening.ts';

it('申告は、決めた選択肢と確認のチェックがそろったときだけ受け付ける', () => {
  const good = { purpose: PURPOSES[0], occupation: OCCUPATIONS[0], notPep: true };
  expect(parseDeclaration(good)).toEqual({ purpose: PURPOSES[0], occupation: OCCUPATIONS[0] });
  for (const bad of [null, {}, { ...good, purpose: '別' }, { ...good, occupation: undefined }, { ...good, notPep: 'true' }, { ...good, notPep: false }]) {
    expect(typeof parseDeclaration(bad)).toBe('string');
  }
});
it('模擬の読み取り結果は、利用者ごとに変わらない', () => {
  expect(readIcChip('a')).toEqual(readIcChip('a'));
  expect(new Set(Array.from({ length: 50 }, (_, i) => readIcChip(`u${i}`).name)).size).toBeGreaterThan(3);
});
it('試験用の名前は、表記の揺れをそろえ、形が違えば断る', () => {
  expect(parseTestName(' Test-Ａ ')).toEqual({ testName: 'test-a' });
  for (const bad of [undefined, 3, '', 'ab', 'a'.repeat(21), 'a_b_c', 'a@example.com', '花子です']) expect(typeof parseTestName(bad)).toBe('string');
});
