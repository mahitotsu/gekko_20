import { AsyncLocalStorage } from 'node:async_hooks';

/** 試験と会話評価で、1 つのプロセスの中に 2 つの銀行を立てるときの、銀行ごとの設定。公開した環境では使わない */
export const settings = new AsyncLocalStorage<Record<string, string>>();
export const setting = (name: string): string | undefined => settings.getStore()?.[name] ?? process.env[name];
export function env(name: string): string {
  const v = setting(name);
  if (!v) throw new Error(`環境変数 ${name} がありません`);
  return v;
}
