/** 日付はすべて日本時間の文字列（YYYY-MM-DD）で扱う */
export const todayJst = (d = new Date()) => new Date(d.getTime() + 9 * 3600_000).toISOString().slice(0, 10);
export const nowJst = (d = new Date()) => new Date(d.getTime() + 9 * 3600_000).toISOString().slice(0, 19);

const utc = (day: string) => new Date(`${day}T00:00:00Z`);
export const addDays = (day: string, n: number) => new Date(utc(day).getTime() + n * 86400_000).toISOString().slice(0, 10);
export const weekday = (day: string) => utc(day).getUTCDay();
export const monthOf = (day: string) => day.slice(0, 7);

/** n か月前の同じ日。その月にない日は月末にそろえる */
export function addMonths(day: string, n: number): string {
  const [y, m, d] = day.split('-').map(Number) as [number, number, number];
  const first = new Date(Date.UTC(y, m - 1 + n, 1));
  const last = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  first.setUTCDate(Math.min(d, last));
  return first.toISOString().slice(0, 10);
}
export const lastDayOf = (month: string) => addDays(addMonths(`${month}-01`, 1), -1);

/** 実在する日付かどうか */
export const isDay = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(utc(s).getTime()) && utc(s).toISOString().startsWith(s);
