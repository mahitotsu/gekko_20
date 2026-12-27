/** 口座開設時に入れる、架空の 3 か月分の明細。同じ口座と同じ日なら、何度作っても同じ結果になる */
import { addDays, addMonths, weekday } from './dates.ts';
import { customer, type Category, type Journal } from './ledger.ts';

export const SAMPLE_MONTHS = 3;

function random(seed: string): () => number {
  let h = 2166136261;
  for (const c of seed) h = Math.imul(h ^ c.codePointAt(0)!, 16777619);
  return () => {
    h = (h + 0x6d2b79f5) | 0;
    let t = Math.imul(h ^ (h >>> 15), 1 | h);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 曜日ごとではなく 1 日ごとに、この確率で起きる買い物。店名はすべて架空 */
const SHOPPING: { rate: number; category: Category; shops: string[]; min: number; max: number; hour: number }[] = [
  { rate: 0.3, category: '食費', shops: ['スーパーみかづき', '八百屋こもれび', 'ヤモリマート'], min: 900, max: 5200, hour: 18 },
  { rate: 0.14, category: '外食', shops: ['食堂ひだまり', '喫茶しっぽ', 'そば処つきあかり'], min: 750, max: 4200, hour: 12 },
  { rate: 0.09, category: '日用品', shops: ['ドラッグほたる', '雑貨こかげ'], min: 480, max: 3800, hour: 17 },
  { rate: 0.05, category: '娯楽', shops: ['書店よみち', 'シネマ月光'], min: 700, max: 3600, hour: 15 },
  { rate: 0.03, category: '医療', shops: ['やもり内科クリニック'], min: 1100, max: 3900, hour: 10 },
];

export function sampleJournals(accountId: string, today: string): Journal[] {
  const rnd = random(`${accountId}/${today}`);
  const between = (a: number, b: number) => a + Math.floor(rnd() * (b - a + 1));
  const start = addMonths(today, -SAMPLE_MONTHS);
  const out: Omit<Journal, 'id'>[] = [];
  const add = (day: string, time: string, description: string, category: Category, amount: number, ext: string) =>
    out.push({ at: `${day}T${time}`, description, category, postings: [{ account: customer(accountId), amount }, { account: `ext:${ext}`, amount: -amount }] });

  const salary = between(268, 312) * 1000;
  const rent = between(68, 82) * 1000;
  add(start, '09:00:00', '開設時の入金（見本）', 'その他', between(380, 620) * 1000, 'opening');

  for (let day = addDays(start, 1); day < today; day = addDays(day, 1)) {
    const d = Number(day.slice(8));
    // 給与は 25 日。土日に当たるときは直前の金曜日
    const w = weekday(day);
    if ((d === 25 && w !== 0 && w !== 6) || (w === 5 && (d === 24 || d === 23))) add(day, '09:00:00', '給与 カブシキガイシャヨアケ', '給与', salary, 'payroll');
    if (d === 27) add(day, '09:10:00', '家賃 コモレビ不動産', '家賃', -rent, 'rent');
    if (d === 5) add(day, '09:10:00', 'しろくま電力', '水道・光熱', -between(5200, 9800), 'utility');
    if (d === 8) add(day, '09:10:00', 'あおぞらガス', '水道・光熱', -between(3100, 6900), 'utility');
    if (d === 15 && Number(day.slice(5, 7)) % 2 === 0) add(day, '09:10:00', '月見市水道局', '水道・光熱', -between(4200, 6100), 'utility');
    if (d === 10) add(day, '09:10:00', 'ペンギンモバイル', '通信', -3278, 'telecom');
    if (d === 12) add(day, '09:10:00', '動画配信ヨルノトリ', '娯楽', -990, 'subscription');
    if (d === 1) add(day, '08:15:00', '交通カードへのチャージ', '交通', -5000, 'transit');
    if (d === 16) add(day, '12:20:00', 'ATM 引き出し', '現金', -between(1, 3) * 10000, 'cash');
    for (const s of SHOPPING) {
      if (rnd() >= s.rate) continue;
      const shop = s.shops[Math.floor(rnd() * s.shops.length)]!;
      add(day, `${s.hour}:${String(between(0, 59)).padStart(2, '0')}:00`, shop, s.category, -between(s.min, s.max), 'shop');
    }
  }
  return out
    .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0))
    .map((j, i) => ({ id: `sample-${accountId}-${String(i).padStart(3, '0')}`, ...j }));
}
