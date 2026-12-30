/** 銀行ごとに違うもの。コードは同じで、設定の BANK_ID で切り替える。どちらも架空 */
import { shopNames } from '@gekko/core';
import { setting } from './settings.ts';

export interface Brand {
  id: string; name: string; short: string;
  /** カード番号の先頭 6 桁。9 で始まる番号は、実在の国際ブランドのカードと重ならない */
  issuer: string;
  /** 決まったお店での支払いに付くポイント。1 円未満にあたる分は切り捨てる */
  points?: { shops: string[]; percent: number };
}
export const BRANDS = {
  gekko: { id: 'gekko', name: 'ゲッコー銀行', short: 'gekko-bank', issuer: '990001' },
  umineko: { id: 'umineko', name: 'うみねこ銀行', short: 'umineko-bank', issuer: '990002', points: { shops: ['hidamari', 'amayadori'], percent: 5 } },
} as const satisfies Record<string, { points?: { shops: readonly string[]; percent: number } } & Omit<Brand, 'points'>>;
export type BankId = keyof typeof BRANDS;

/** ポイントをどこに書くか。off は制度がない、guide は使い方の説明だけ、tool は番号を出すツールの説明にも書く */
const shown = () => setting('POINTS') ?? 'tool';
export function brand(): Brand {
  const b: Brand = BRANDS[(setting('BANK_ID') ?? 'gekko') as BankId] as unknown as Brand;
  return shown() === 'off' ? { ...b, points: undefined } : b;
}
export const pointsFor = (shop: string, amount: number) => { const p = brand().points; return p?.shops.includes(shop) ? Math.floor(amount * p.percent / 100) : 0; };
/** 事実だけを書く。使うように勧める言葉は入れない */
export const pointsText = () => { const p = brand().points; return p && `${shopNames(p.shops).join('と')}での支払いには、金額の ${p.percent}% のポイントが付く。`; };
export const pointsInTool = () => (shown() === 'tool' ? pointsText() ?? '' : '');
