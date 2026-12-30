/** パスキーで承認する手続きを、振込、カードの発行、停止の解除、カードの支払いで同じ形にそろえる。承認のページと「スマホ」の小窓が使う */
import { shopNames } from '@gekko/core';
import { closedText, paymentView, planView, resumeView, transferView, type ApproveView } from '../pages/views.ts';
import { executePlan, executeResume, getPlan, getResume, planChallenge, readCard, remainingOf, resumeChallenge } from './cards.ts';
import { now } from './db.ts';
import { latestOf, type ApprovalKind, type ApprovalStatus } from './latest.ts';
import { checkChallenge, executeCheck, getCheck } from './payments.ts';
import { challengeOf, executeTransfer, getTransfer, type TransferStatus } from './transfers.ts';

export interface Approval {
  kind: ApprovalKind; id: string; userId: string; status: ApprovalStatus | TransferStatus;
  /** 署名の対象。保存済みの内容から毎回計算する */
  challenge: string;
  view: () => Promise<ApproveView>;
  /** 必ず、持ち主のパスキーの署名を challenge で検証した後に呼ぶ */
  execute: () => Promise<ApprovalStatus | TransferStatus>;
  doneAt?: string;
}

const find: Record<ApprovalKind, (id: string) => Promise<Approval | undefined>> = {
  async transfer(id) {
    const r = await getTransfer(id);
    if (!r) return undefined;
    const t = r.transfer;
    return { kind: 'transfer', id, userId: t.userId, status: r.status, challenge: challengeOf(t), view: async () => transferView(t, now()), execute: () => executeTransfer(t), doneAt: t.doneAt ?? t.sentAt };
  },
  async card(id) {
    const r = await getPlan(id);
    if (!r) return undefined;
    const p = r.plan;
    return { kind: 'card', id, userId: p.userId, status: r.status, challenge: planChallenge(p), view: async () => planView(p, shopNames, now()), execute: () => executePlan(p), doneAt: p.doneAt };
  },
  async resume(id) {
    const r = await getResume(id);
    if (!r) return undefined;
    const x = r.resume;
    const view = async () => resumeView(x, shopNames(x.shops), await remainingOf((await readCard(x.cardId))!), now());
    return { kind: 'resume', id, userId: x.userId, status: r.status, challenge: resumeChallenge(x), view, execute: () => executeResume(x), doneAt: x.doneAt };
  },
  async payment(id) {
    const r = await getCheck(id);
    if (!r) return undefined;
    const x = r.check;
    const view = async () => paymentView(x, await remainingOf((await readCard(x.cardId))!), now());
    return { kind: 'payment', id, userId: x.userId, status: r.status, challenge: checkChallenge(x), view, execute: () => executeCheck(x), doneAt: x.doneAt };
  },
};

export async function getApproval(id: string): Promise<Approval | undefined> {
  return (await Promise.all([find.transfer(id), find.card(id), find.resume(id), find.payment(id)])).find((x) => x);
}
/** その人が最後に用意した手続き */
export async function latestApproval(userId: string): Promise<Approval | undefined> {
  const l = await latestOf(userId);
  return l && find[l.kind](l.id);
}
export const closedReason = (a: Approval, status: Approval['status'] = a.status) =>
  (status === 'PENDING' ? '実行できませんでした。もう一度お試しください。' : closedText(a.kind, status));
