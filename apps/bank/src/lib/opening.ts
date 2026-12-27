/** 口座開設で確かめる事項と、模擬の本人確認。人物はすべて架空 */
import { createHash } from 'node:crypto';
import type { Declaration, Person } from './bank.ts';

export const PURPOSES = ['生計費の決済', '給与・年金の受け取り', '貯蓄・資産運用', '融資', '外国為替取引', 'その他'];
export const OCCUPATIONS = ['会社員・団体職員', '公務員', '会社役員・団体役員', '個人事業主・自営業', 'パート・アルバイト', '主婦・主夫', '学生', '退職・無職', 'その他'];

const PEOPLE: Person[] = [
  { name: '月光 花子', kana: 'ゲッコウ ハナコ', birthday: '1990-04-12', address: '架空県月見市こもれび町 1-2-3' },
  { name: '星野 太郎', kana: 'ホシノ タロウ', birthday: '1985-11-03', address: '架空県月見市ひだまり町 4-5' },
  { name: '守宮 みどり', kana: 'ヤモリ ミドリ', birthday: '1978-07-21', address: '架空県夜明市石垣町 6-7-8' },
  { name: '朝日 ゆう', kana: 'アサヒ ユウ', birthday: '1999-01-30', address: '架空県夜明市あおぞら町 9-10' },
  { name: '小暮 しずか', kana: 'コグレ シズカ', birthday: '1968-09-15', address: '架空県月見市みかづき町 11-2' },
];

/** 同じ利用者なら、読み取り結果はいつも同じ人物になる */
export const readIcChip = (userId: string): Person => PEOPLE[createHash('sha256').update(userId).digest()[0]! % PEOPLE.length]!;

/** 試験する人を見分けるための名前。実際の銀行にはない項目で、これだけではログインできない */
export function parseTestName(v: unknown): { testName: string } | string {
  const testName = typeof v === 'string' ? v.normalize('NFKC').trim().toLowerCase() : '';
  return /^[a-z0-9-]{3,20}$/.test(testName) ? { testName } : '試験用の名前を、半角の英数字とハイフンで 3〜20 文字にしてください。';
}

/** 申告の内容を確かめる。直してほしい点があれば文章で返す */
export function parseDeclaration(b: any): Declaration | string {
  if (!PURPOSES.includes(b?.purpose)) return '取引の目的を選んでください。';
  if (!OCCUPATIONS.includes(b?.occupation)) return 'ご職業を選んでください。';
  if (b?.notPep !== true) return '外国の重要な公的地位についての確認に、チェックを入れてください。該当する方は、このダミー銀行では開設できません。';
  return { purpose: b.purpose, occupation: b.occupation };
}
