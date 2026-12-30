/** 銀行ごとの見た目。画面とページは 1 組だけ作り、名前、ロゴ、配色を入れ替える。元はゲッコー銀行の形 */
import gecko from '../../dist/gecko.svg.txt';
import icon from '../../dist/icon.txt';
import logo from '../../dist/logo.svg.txt';
import gull from '../../dist/umineko-gull.svg.txt';
import uminekoIcon from '../../dist/umineko-icon.txt';
import uminekoLogo from '../../dist/umineko-logo.svg.txt';
import { BRANDS, brand } from './brand.ts';

/** うみねこ銀行の配色。左がゲッコー銀行の色。海の藍色と、朝日の色。明るさの差は、元の色とほぼ同じにする */
const UMINEKO: [string, string][] = [
  ['#0f5f63', '#1f4f8c'], ['#63bcbe', '#8ab4ee'], ['#0c3b40', '#14305c'], ['#efe6c8', '#f6d9b8'], ['#6e6053', '#56616e'], ['#b8a898', '#b4bfcc'],
  ['#0b4a4d', '#163c70'], ['#d3eeee', '#d8e6fb'], ['#2f7f83', '#3f70b0'], ['#93cfd0', '#a4c5f2'], ['#5b9ea1', '#6d96cc'], ['#5fa5a7', '#6b97d2'], ['#8fbfc0', '#a1bde0'], ['#3f7f82', '#4a72a8'],
];
const other = () => brand().id === 'umineko';
export function dress(text: string): string {
  if (!other()) return text;
  return UMINEKO.reduce((t, [from, to]) => t.replaceAll(from, to), text.replaceAll(gecko, () => gull)).replaceAll(BRANDS.gekko.name, brand().name);
}
export const logoSvg = () => (other() ? uminekoLogo : logo);
export const iconUrl = () => (other() ? uminekoIcon : icon);
