/** 決済会社の加盟店名簿。お店と、どの銀行も、同じものを使う。すべて架空 */
import type { Category } from './ledger.ts';

export interface Merchant {
  id: string; name: string;
  /** 業種。銀行は、明細の分類に使う。支払いの判定には使わない */
  category: Category;
}
export const MERCHANTS: readonly Merchant[] = [
  { id: 'hidamari', name: 'ひだまり日用品店', category: '日用品' },
  { id: 'asatsuyu', name: 'あさつゆ食品', category: '食費' },
  { id: 'tsukiakari', name: 'つきあかり電器', category: 'その他' },
  { id: 'koharu', name: 'こはる書房', category: '娯楽' },
  { id: 'amayadori', name: 'あまやどり薬店', category: '医療' },
];
export const merchantOf = (id: string) => MERCHANTS.find((m) => m.id === id);
/** お店の ID を、利用者が読む名前にする */
export const shopNames = (ids: string[]) => ids.map((id) => merchantOf(id)?.name ?? id);
