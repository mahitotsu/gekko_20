/**
 * AI 用カード。普通預金の一部を取り分けた置き場所と、そこからだけ払えるカードの組。支払いと返金は payments.ts。
 * 発行と停止の解除は、持ち主のパスキーの署名を検証したときだけ実行する。条件は後から変えられない
 */
import { createHash, randomBytes } from 'node:crypto';
import { GetCommand, PutCommand, TransactWriteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { LedgerError, checkTerms, customer, lastDayFor, nowJst, todayJst, type CardTerms } from '@gekko/core';
import { StateChangedError, accountOf, balanceOf, post, type TransactItems } from './bank.ts';
import { db, env, now } from './db.ts';
import { APPROVAL_TTL, latestCheck, latestOf, latestPut, pendingStatus, type ApprovalStatus } from './latest.ts';
import { MERCHANT_IDS } from './merchants.ts';

/** 利用者にそのまま見せてよい、断りの理由 */
export class CardError extends Error { constructor(message: string) { super(message); this.name = 'CardError'; } }

interface Signed { id: string; userId: string; nonce: string; /** 承認の期限 */ expiresAt: number }
export interface Card extends Signed, CardTerms {
  accountId: string; fromLast4: string; fromNumber: string;
  /** 取り分けたお金の置き場所。普通預金と同じ形の、もう 1 つの口座として持つ */
  pocketId: string;
  status: 'PENDING' | 'CANCELLED' | 'FAILED' | 'ACTIVE' | 'STOPPED' | 'CLOSED';
  /** 支払い、返金、状態の変更のたびに増える。解約のときに、残額を読んでから移すまでに変化がないことを確かめる */
  rev: number;
  issuedAt?: string; closedAt?: string;
}
export type OpenCard = Card & { status: 'ACTIVE' | 'STOPPED' };
/** 停止の解除の手続き。条件は、承認する人が見たものとして写しを持つ */
export interface Resume extends Signed, CardTerms { cardId: string; status: 'PENDING' | 'DONE' | 'CANCELLED' | 'FAILED'; doneAt?: string }

const T = () => env('BANK_TABLE');
export const cardKey = (id: string) => ({ pk: `CARD#${id}`, sk: 'META' });
const resumeKey = (id: string) => ({ pk: `RESUME#${id}`, sk: 'META' });
/** 使えるカードは 1 人 1 枚。どのカードで払うかを、Claude に選ばせないため */
const holderKey = (userId: string) => ({ pk: `USER#${userId}`, sk: 'CARD' });
const hash = (...xs: unknown[]) => createHash('sha256').update(JSON.stringify(xs)).digest('base64url');
const signedPart = () => ({ id: randomBytes(24).toString('base64url'), nonce: randomBytes(32).toString('base64url'), expiresAt: now() + APPROVAL_TTL });
const conditionFailed = (e: unknown) => (e as Error).name === 'ConditionalCheckFailedException';

async function read<X>(Key: Record<string, string>): Promise<X | undefined> {
  return (await db.send(new GetCommand({ TableName: T(), Key, ConsistentRead: true }))).Item as X | undefined;
}
export const readCard = (id: string) => read<Card>(cardKey(id));

/** 発行済みで、解約していないカード。期限が過ぎたものも含む */
export async function openCardOf(userId: string): Promise<OpenCard | undefined> {
  const h = await read<{ cardId: string; open: boolean }>(holderKey(userId));
  const c = h?.open ? await readCard(h.cardId) : undefined;
  return c?.status === 'ACTIVE' || c?.status === 'STOPPED' ? (c as OpenCard) : undefined;
}
export const remainingOf = (c: Card) => balanceOf(c.pocketId);

/** 発行を用意する。まだお金は動かない */
export async function prepareCard(userId: string, want: { total: number; perPayment: number; shops: string[]; days: number }): Promise<Card> {
  const a = await accountOf(userId);
  if (!a) throw new CardError('口座がまだありません。');
  const bad = checkTerms(want, MERCHANT_IDS);
  if (bad) throw new CardError(bad);
  if (await openCardOf(userId)) throw new CardError('AI 用カードは 1 人 1 枚です。条件を変えるには、今のカードを解約してから作り直してください。');
  const balance = await balanceOf(a.accountId);
  if (balance < want.total) throw new CardError(`残高が足りません。今の残高は ${balance.toLocaleString('ja-JP')}円です。`);
  const s = signedPart();
  const card: Card = {
    ...s, userId, accountId: a.accountId, fromLast4: a.number.slice(-4), fromNumber: a.number, pocketId: `card-${s.id}`,
    total: want.total, perPayment: want.perPayment, shops: want.shops, lastDay: lastDayFor(todayJst(), want.days), status: 'PENDING', rev: 0,
  };
  await db.send(new TransactWriteCommand({ TransactItems: [
    { Put: { TableName: T(), Item: { ...cardKey(card.id), ...card }, ConditionExpression: 'attribute_not_exists(pk)' } },
    latestPut(userId, 'card', card.id),
  ] }));
  return card;
}

/** 発行の手続きとしての状態。発行した後は、停止しても解約しても DONE */
export async function getIssue(id: string): Promise<{ card: Card; status: ApprovalStatus } | undefined> {
  const card = await readCard(id);
  if (!card) return undefined;
  if (card.status === 'PENDING') return { card, status: await pendingStatus(card) };
  return { card, status: card.status === 'CANCELLED' || card.status === 'FAILED' ? card.status : 'DONE' };
}

const terms = (t: CardTerms) => [t.total, t.perPayment, t.shops, t.lastDay];
/** 署名の対象。手続きの種類と全条件を入れ、別の手続きや、変えた条件には使えなくする */
export const issueChallenge = (c: Card) => hash(c.id, c.userId, 'card-issue', c.accountId, ...terms(c), c.expiresAt, c.nonce);
export const resumeChallenge = (r: Resume) => hash(r.id, r.userId, 'card-resume', r.cardId, ...terms(r), r.expiresAt, r.nonce);

async function finish(Key: Record<string, string>, status: 'CANCELLED' | 'FAILED'): Promise<void> {
  try {
    await db.send(new UpdateCommand({
      TableName: T(), Key, UpdateExpression: 'SET #s = :s', ConditionExpression: '#s = :p',
      ExpressionAttributeNames: { '#s': 'status' }, ExpressionAttributeValues: { ':s': status, ':p': 'PENDING' },
    }));
  } catch (e) { if (!conditionFailed(e)) throw e; }
}
/** 発行の承認待ちなら取り消す。発行した後は何もしない */
export const cancelIssue = (id: string) => finish(cardKey(id), 'CANCELLED');

/** 発行する。必ず、持ち主のパスキーの署名を issueChallenge で検証した後に呼ぶ。何度呼んでも、取り分けるのは 1 回だけ */
export async function executeIssue(c: Card): Promise<ApprovalStatus> {
  try {
    await db.send(new PutCommand({ TableName: T(), Item: { pk: `ACCT#${c.pocketId}`, sk: 'BALANCE', balance: 0, version: 0 }, ConditionExpression: 'attribute_not_exists(pk)' }));
  } catch (e) { if (!conditionFailed(e)) throw e; }
  const at = nowJst();
  try {
    await post([{
      id: `card-issue-${c.id}`, at, description: 'AI 用カードへ取り分け', category: '振替',
      postings: [{ account: customer(c.accountId), amount: -c.total }, { account: customer(c.pocketId), amount: c.total, description: '普通預金から取り分け' }],
    }], [
      { Update: {
        TableName: T(), Key: cardKey(c.id), UpdateExpression: 'SET #s = :a, issuedAt = :at, rev = rev + :one',
        ConditionExpression: '#s = :p AND expiresAt > :n AND nonce = :nonce AND #t = :t AND perPayment = :per AND shops = :shops AND lastDay = :day',
        ExpressionAttributeNames: { '#s': 'status', '#t': 'total' },
        ExpressionAttributeValues: { ':a': 'ACTIVE', ':at': at, ':one': 1, ':p': 'PENDING', ':n': now(), ':nonce': c.nonce, ':t': c.total, ':per': c.perPayment, ':shops': c.shops, ':day': c.lastDay },
      } },
      latestCheck(c.userId, c.id),
      { Put: {
        TableName: T(), Item: { ...holderKey(c.userId), userId: c.userId, cardId: c.id, open: true },
        ConditionExpression: 'attribute_not_exists(pk) OR #o = :no', ExpressionAttributeNames: { '#o': 'open' }, ExpressionAttributeValues: { ':no': false },
      } },
    ]);
  } catch (e) {
    if (e instanceof LedgerError && e.code === 'INSUFFICIENT_FUNDS') await finish(cardKey(c.id), 'FAILED');
    else if (!(e instanceof StateChangedError) && !(e instanceof LedgerError && e.code === 'DUPLICATE_MISMATCH')) throw e;
    // 用意した後に、別のカードが発行されていた
    else if ((await openCardOf(c.userId).then((o) => o && o.id !== c.id))) await finish(cardKey(c.id), 'FAILED');
  }
  return (await getIssue(c.id))!.status;
}

/** 解除の承認を待っている間に、停止や解約をしたら、その承認は使えなくする */
async function cancelPendingResume(userId: string): Promise<void> {
  const l = await latestOf(userId);
  if (l?.kind === 'resume') await cancelResume(l.id);
}

/** 停止する。すぐに効き、承認は要らない */
export async function stopCard(userId: string): Promise<OpenCard> {
  const c = await openCardOf(userId);
  if (!c) throw new CardError('使える AI 用カードはありません。');
  await cancelPendingResume(userId);
  try {
    const r = await db.send(new UpdateCommand({
      TableName: T(), Key: cardKey(c.id), UpdateExpression: 'SET #s = :s, rev = rev + :one', ConditionExpression: '#s IN (:a, :s)',
      ExpressionAttributeNames: { '#s': 'status' }, ExpressionAttributeValues: { ':s': 'STOPPED', ':a': 'ACTIVE', ':one': 1 }, ReturnValues: 'ALL_NEW',
    }));
    return r.Attributes as OpenCard;
  } catch (e) {
    if (conditionFailed(e)) throw new CardError('AI 用カードは、すでに解約されています。');
    throw e;
  }
}

/** 解約し、残額を普通預金に戻す。承認は要らない。戻した額を返す */
export async function closeCard(userId: string): Promise<{ card: Card; returned: number }> {
  for (let attempt = 0; attempt < 8; attempt++) {
    const c = await openCardOf(userId);
    if (!c) throw new CardError('使える AI 用カードはありません。');
    await cancelPendingResume(userId);
    const returned = await remainingOf(c);
    const at = nowJst();
    const together: TransactItems = [
      // カードを読んだ後に支払いや返金があれば、残額が変わっているので、読み直す
      { Update: {
        TableName: T(), Key: cardKey(c.id), UpdateExpression: 'SET #s = :c, closedAt = :at, rev = rev + :one', ConditionExpression: 'rev = :rev AND #s <> :c',
        ExpressionAttributeNames: { '#s': 'status' }, ExpressionAttributeValues: { ':c': 'CLOSED', ':at': at, ':one': 1, ':rev': c.rev },
      } },
      { Update: { TableName: T(), Key: holderKey(userId), UpdateExpression: 'SET #o = :no', ConditionExpression: 'cardId = :id', ExpressionAttributeNames: { '#o': 'open' }, ExpressionAttributeValues: { ':no': false, ':id': c.id } } },
    ];
    try {
      if (returned) {
        await post([{
          id: `card-close-${c.id}`, at, description: 'AI 用カードから戻し', category: '振替',
          postings: [{ account: customer(c.pocketId), amount: -returned, description: '解約して普通預金へ' }, { account: customer(c.accountId), amount: returned }],
        }], together);
      } else await db.send(new TransactWriteCommand({ TransactItems: together }));
      return { card: { ...c, status: 'CLOSED', closedAt: at }, returned };
    } catch (e) {
      const changed = e instanceof StateChangedError || e instanceof LedgerError || (e as Error).name === 'TransactionCanceledException';
      if (!changed) throw e;
      // 同時に来た別の解約が先に済んだなら、その結果を返す
      const after = await readCard(c.id);
      if (after?.status === 'CLOSED') return { card: after, returned: await returnedBy(after.id) };
    }
  }
  throw new Error('取引が混み合っているため、解約できませんでした');
}
async function returnedBy(cardId: string): Promise<number> {
  const j = await read<{ postings: { amount: number }[] }>({ pk: `JOURNAL#card-close-${cardId}`, sk: 'META' });
  return j ? Math.max(...j.postings.map((p) => p.amount)) : 0;
}

/** 停止の解除を用意する。承認されるまで、停止のまま */
export async function prepareResume(userId: string): Promise<Resume> {
  const c = await openCardOf(userId);
  if (!c) throw new CardError('使える AI 用カードはありません。');
  if (c.status !== 'STOPPED') throw new CardError('AI 用カードは停止していません。');
  if (todayJst() > c.lastDay) throw new CardError('期限が過ぎているので、停止を解除しても使えません。解約して作り直してください。');
  const r: Resume = { ...signedPart(), userId, cardId: c.id, total: c.total, perPayment: c.perPayment, shops: c.shops, lastDay: c.lastDay, status: 'PENDING' };
  await db.send(new TransactWriteCommand({ TransactItems: [
    { Put: { TableName: T(), Item: { ...resumeKey(r.id), ...r }, ConditionExpression: 'attribute_not_exists(pk)' } },
    latestPut(userId, 'resume', r.id),
  ] }));
  return r;
}
export async function getResume(id: string): Promise<{ resume: Resume; status: ApprovalStatus } | undefined> {
  const resume = await read<Resume>(resumeKey(id));
  return resume && { resume, status: resume.status === 'PENDING' ? await pendingStatus(resume) : resume.status };
}
export const cancelResume = (id: string) => finish(resumeKey(id), 'CANCELLED');

/** 停止を解除する。必ず、持ち主のパスキーの署名を resumeChallenge で検証した後に呼ぶ */
export async function executeResume(r: Resume): Promise<ApprovalStatus> {
  const status = { '#s': 'status' };
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      await db.send(new TransactWriteCommand({ TransactItems: [
        { Update: {
          TableName: T(), Key: resumeKey(r.id), UpdateExpression: 'SET #s = :d, doneAt = :at', ConditionExpression: '#s = :p AND expiresAt > :n AND nonce = :nonce',
          ExpressionAttributeNames: status, ExpressionAttributeValues: { ':d': 'DONE', ':at': nowJst(), ':p': 'PENDING', ':n': now(), ':nonce': r.nonce },
        } },
        latestCheck(r.userId, r.id),
        { Update: {
          TableName: T(), Key: cardKey(r.cardId), UpdateExpression: 'SET #s = :a, rev = rev + :one', ConditionExpression: '#s = :st AND lastDay >= :today',
          ExpressionAttributeNames: status, ExpressionAttributeValues: { ':a': 'ACTIVE', ':one': 1, ':st': 'STOPPED', ':today': todayJst() },
        } },
      ] }));
      break;
    } catch (e) {
      if ((e as Error).name !== 'TransactionCanceledException') throw e;
      const codes = ((e as any).CancellationReasons ?? []).map((x: { Code?: string }) => x.Code);
      if (!codes.includes('ConditionalCheckFailed')) { await new Promise((w) => setTimeout(w, 40 * (attempt + 1))); continue; }
      // カードの側の条件が崩れていたときは、この手続きを終わらせる
      if (codes[2] === 'ConditionalCheckFailed') await finish(resumeKey(r.id), 'FAILED');
      break;
    }
  }
  return (await getResume(r.id))!.status;
}
