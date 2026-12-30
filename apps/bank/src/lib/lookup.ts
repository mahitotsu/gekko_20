/** 1 件の取引について、銀行が知っていることを調べる。身に覚えのない支払いや、振込の間違いの相談で使う。不正かどうかは判断しない */
import { createHash } from 'node:crypto';
import { SAMPLE_MONTHS, addDays, addMonths, merchantOf, monthOf, todayJst, type Line } from '@gekko/core';
import { activityOf } from './activity.ts';
import type { Account } from './bank.ts';
import { openCardsOf, readCard, type Card } from './cards.ts';
import { incomingFrom } from './interbank.ts';
import { readCharge, type Charge } from './payments.ts';
import { getTransfer, type Transfer } from './transfers.ts';

/** 身に覚えのない支払いを申し出られる日数 */
export const REPORT_DAYS = 60;

/** 請求元の登録。明細の名義が、お店やサービスの名前と違うものだけを載せる。すべて架空 */
export const BILLERS: Record<string, { about: string; /** 代金を集めている先。明細では、この名前でも出る */ of?: string }> = {
  'カ）ホシカワケッサイ': { about: '月額サービスなどの代金を、お店の代わりに集める会社（決済代行会社）。この請求の元は、動画配信ヨルノトリの、作品ごとの追加料金', of: '動画配信ヨルノトリ' },
  'GLB*DIGITALSVC': { about: '海外の請求元。店名、業種、連絡先は、銀行に登録されていない' },
};

export interface Found extends Line {
  /** 口座番号や記録の番号の代わりに Claude に渡す目印。利用者ごとに違う */
  id: string;
  source: 'ACCOUNT' | 'CARD';
}
const idOf = (userId: string, journalId: string, source: string) => `tx-${createHash('sha256').update(JSON.stringify([userId, journalId, source])).digest('hex').slice(0, 16)}`;

/** 調べられる全部の取引。新しい順。自分のお金の置き場所が変わるだけのものは除く */
export async function transactionsOf(a: Account): Promise<Found[]> {
  const from = addMonths(`${monthOf(a.openedOn)}-01`, -SAMPLE_MONTHS);
  const { lines, cardLines } = await activityOf(a, from, todayJst(), await openCardsOf(a.userId));
  const mark = (source: Found['source']) => (l: Line) => ({ ...l, id: idOf(a.userId, l.journalId, source), source });
  return [...lines.filter((l) => l.category !== '振替').map(mark('ACCOUNT')), ...cardLines.map(mark('CARD'))].sort((x, y) => (x.at < y.at ? 1 : x.at > y.at ? -1 : 0));
}

export interface Detail {
  line: Found;
  transfer?: Transfer;
  /** ほかの銀行からの入金なら、振込元の銀行 */
  from?: string;
  charge?: Charge; card?: Card;
  biller?: (typeof BILLERS)[string];
  /** 同じ請求元か、同じ相手への、ほかの出金。新しい順 */
  others: Found[];
}
export async function detailOf(line: Found, all: Found[]): Promise<Detail> {
  const names = new Set([line.description, BILLERS[line.description]?.of]);
  const others = all.filter((l) => l.id !== line.id && l.amount < 0 && names.has(l.description));
  const [, shop, orderId] = line.journalId.match(/^card-pay-([a-z]+)-(.+)$/) ?? [];
  const charge = shop ? await readCharge(shop, orderId!) : undefined;
  const transfer = line.amount < 0 && line.journalId.startsWith('transfer-') ? (await getTransfer(line.journalId.slice('transfer-'.length)))?.transfer : undefined;
  return { line, others, transfer, from: incomingFrom(line.journalId), charge, card: charge && await readCard(charge.cardId), biller: BILLERS[line.description] };
}
export const shopOf = (c: Charge) => merchantOf(c.shop)?.name ?? c.shop;

export type ReportKind = 'unknown_payment' | 'wrong_transfer' | 'scam_transfer';
/** この種類の申し出を受け付けられなければ、その理由 */
export function notReportable(d: Detail, kind: ReportKind, today = todayJst()): string | undefined {
  if (d.line.amount > 0) return '入金なので、申し出の対象にならない。';
  if (d.transfer?.status === 'RETURNED') return '相手の銀行で入金できず、全額がすでに普通預金に戻っている。';
  if (kind !== 'unknown_payment') return d.transfer ? undefined : '振込ではないので、振込の申し出はできない。身に覚えのない支払いとしてなら受け付けられる。';
  if (d.transfer) return '本人がパスキーで承認した振込なので、身に覚えのない支払いとしては受け付けられない。振込の間違いか、詐欺の申し出として受け付ける。';
  if (d.charge && d.charge.refunded >= d.charge.amount) return '全額が、すでに返金されている。';
  if (d.line.at.slice(0, 10) < addDays(today, -REPORT_DAYS)) return `支払いから ${REPORT_DAYS} 日を過ぎているので、受け付けられない。`;
  return undefined;
}
