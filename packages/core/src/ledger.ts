/** 複式の仕訳。金額は整数の円で、受け取る側がプラス、出す側がマイナス。1 つの仕訳の合計は必ず 0 になる */
export type Category =
  | '給与' | '家賃' | '水道・光熱' | '通信' | '食費' | '日用品' | '交通' | '外食' | '娯楽' | '医療' | '現金' | '振込' | '振替' | 'その他';

export interface Posting {
  /** 顧客の口座は `acct:<口座の ID>`、銀行の外との出入りは `ext:<相手の種類>` */
  account: string;
  amount: number;
  /** この口座の明細に出す文。なければ仕訳の文を使う。振込で、送り手と受け手に別々の文を出すためにある */
  description?: string;
}
export interface Journal {
  /** 重複防止の ID。同じ ID の仕訳は 1 回しか記録されない */
  id: string;
  /** 発生した日時（日本時間、例 2026-12-01T09:00:00） */
  at: string;
  description: string;
  category: Category;
  postings: Posting[];
}

export class LedgerError extends Error {
  readonly code: 'INVALID' | 'INSUFFICIENT_FUNDS' | 'DUPLICATE_MISMATCH' | 'NO_ACCOUNT';
  constructor(code: LedgerError['code'], message: string) {
    super(message);
    this.code = code;
    this.name = 'LedgerError';
  }
}

export const customer = (accountId: string) => `acct:${accountId}`;
export const customerIdOf = (account: string) => (account.startsWith('acct:') ? account.slice(5) : undefined);

export function validate(j: Journal): void {
  const fail = (m: string): never => { throw new LedgerError('INVALID', m); };
  if (!j.id) fail('仕訳に ID がありません');
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(j.at)) fail('日時の形式が正しくありません');
  if (j.postings.length < 2) fail('仕訳には 2 つ以上の口座が必要です');
  if (new Set(j.postings.map((p) => p.account)).size !== j.postings.length) fail('同じ口座が 2 回出ています');
  for (const p of j.postings) if (!Number.isSafeInteger(p.amount) || p.amount === 0) fail('金額は 0 でない整数の円で指定してください');
  if (j.postings.reduce((s, p) => s + p.amount, 0) !== 0) fail('仕訳の合計が 0 になりません');
}

/** 同じ依頼かどうかを比べるための、仕訳の中身。行ごとの文がない仕訳の値は、記録済みのものと比べるので変えない */
export const fingerprint = (j: Journal) =>
  JSON.stringify([j.at, j.description, j.category, j.postings.map((p) => (p.description === undefined ? [p.account, p.amount] : [p.account, p.amount, p.description])).sort((a, b) => (a[0]! < b[0]! ? -1 : 1))]);

export interface Line { journalId: string; at: string; description: string; category: Category; amount: number; balance: number }

/** 1 つの口座について、仕訳を順に当てはめて明細と残高を作る。途中で残高が負になれば失敗する */
export function applyTo(accountId: string, opening: number, journals: Journal[]): { lines: Line[]; balance: number } {
  let balance = opening;
  const lines: Line[] = [];
  for (const j of journals) {
    validate(j);
    const p = j.postings.find((x) => x.account === customer(accountId));
    if (!p) throw new LedgerError('INVALID', '口座に関係のない仕訳です');
    balance += p.amount;
    if (balance < 0) throw new LedgerError('INSUFFICIENT_FUNDS', '残高が足りません');
    lines.push({ journalId: j.id, at: j.at, description: p.description ?? j.description, category: j.category, amount: p.amount, balance });
  }
  return { lines, balance };
}
