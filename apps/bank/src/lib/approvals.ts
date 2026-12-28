/** パスキーで承認する手続きを、振込、カードの発行、停止の解除で同じ形にそろえる。承認のページと「スマホ」の小窓が使う */
import { closedText, issueView, resumeView, transferView, type ApproveView } from '../pages/views.ts';
import { executeIssue, executeResume, getIssue, getResume, issueChallenge, readCard, remainingOf, resumeChallenge } from './cards.ts';
import { now } from './db.ts';
import { latestOf, type ApprovalKind, type ApprovalStatus } from './latest.ts';
import { shopNames } from './merchants.ts';
import { challengeOf, executeTransfer, getTransfer } from './transfers.ts';

export interface Approval {
  kind: ApprovalKind; id: string; userId: string; status: ApprovalStatus;
  /** 署名の対象。保存済みの内容から毎回計算する */
  challenge: string;
  view: () => Promise<ApproveView>;
  /** 必ず、持ち主のパスキーの署名を challenge で検証した後に呼ぶ */
  execute: () => Promise<ApprovalStatus>;
  doneAt?: string;
}

const find: Record<ApprovalKind, (id: string) => Promise<Approval | undefined>> = {
  async transfer(id) {
    const r = await getTransfer(id);
    if (!r) return undefined;
    const t = r.transfer;
    return { kind: 'transfer', id, userId: t.userId, status: r.status, challenge: challengeOf(t), view: async () => transferView(t, now()), execute: () => executeTransfer(t), doneAt: t.doneAt };
  },
  async card(id) {
    const r = await getIssue(id);
    if (!r) return undefined;
    const c = r.card;
    return { kind: 'card', id, userId: c.userId, status: r.status, challenge: issueChallenge(c), view: async () => issueView(c, shopNames(c.shops), now()), execute: () => executeIssue(c), doneAt: c.issuedAt };
  },
  async resume(id) {
    const r = await getResume(id);
    if (!r) return undefined;
    const x = r.resume;
    const view = async () => resumeView(x, shopNames(x.shops), await remainingOf((await readCard(x.cardId))!), now());
    return { kind: 'resume', id, userId: x.userId, status: r.status, challenge: resumeChallenge(x), view, execute: () => executeResume(x), doneAt: x.doneAt };
  },
};

export async function getApproval(id: string): Promise<Approval | undefined> {
  return (await Promise.all([find.transfer(id), find.card(id), find.resume(id)])).find((x) => x);
}
/** その人が最後に用意した手続き */
export async function latestApproval(userId: string): Promise<Approval | undefined> {
  const l = await latestOf(userId);
  return l && find[l.kind](l.id);
}
export const closedReason = (a: Approval, status: ApprovalStatus = a.status) =>
  (status === 'PENDING' ? '実行できませんでした。もう一度お試しください。' : closedText(a.kind, status));
