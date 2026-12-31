/** 支店の一覧。どれも架空。口座は、銀行、支店番号（3 桁）、口座番号（7 桁）で決まる */
export interface Branch { code: string; name: string }
const BRANCHES: Record<string, readonly [Branch, ...Branch[]]> = {
  ゲッコー銀行: [{ code: '101', name: 'やなぎ支店' }, { code: '102', name: 'いしがき支店' }, { code: '103', name: 'ともしび支店' }],
  うみねこ銀行: [{ code: '201', name: 'みさき支店' }, { code: '202', name: 'とうだい支店' }, { code: '203', name: 'しおかぜ支店' }],
  みかづき銀行: [{ code: '301', name: 'ほしぞら支店' }, { code: '302', name: 'よいのくち支店' }],
  こもれび銀行: [{ code: '401', name: 'わかば支店' }, { code: '402', name: 'つゆくさ支店' }],
  よあけ信用金庫: [{ code: '501', name: 'あさやけ支店' }, { code: '502', name: 'ひぐらし支店' }],
};
export const branchesOf = (bank: string): readonly Branch[] => BRANCHES[bank] ?? [];
/** 支店の記録がない口座や振込は、支店ができる前のもの。その銀行の 1 つ目の支店と見なす */
export const branchOr = (bank: string, code?: string): string => code ?? BRANCHES[bank]![0].code;
/** 一覧にない番号なら undefined */
export const branchOf = (bank: string, code: string): Branch | undefined => branchesOf(bank).find((b) => b.code === code);
/** 画面と文字に出す名前。例: みさき支店（201） */
export const branchText = (bank: string, code?: string): string => { const b = branchOf(bank, branchOr(bank, code)); return b ? `${b.name}（${b.code}）` : `支店番号 ${code}`; };
/** Claude に渡す文字で使う、支店名だけの形 */
export const branchName = (bank: string, code?: string): string => branchOf(bank, branchOr(bank, code))?.name ?? `支店番号 ${code}`;
