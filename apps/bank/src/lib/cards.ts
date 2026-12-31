/**
 * AI 用カード。普通預金の一部を取り分けた置き場所と、そこからだけ払えるカードの組。支払いと返金は payments.ts。
 * 1 人 5 枚まで。1〜5 枚を 1 つの計画にまとめ、1 回の承認で全部を発行する。1 つの店は 1 枚にだけ入るので、払うカードは店だけで決まる。
 * 発行と停止の解除は、持ち主のパスキーの署名を検証したときだけ実行する。条件は後から変えられない
 */
import { createHash, randomBytes } from 'node:crypto';
import { GetCommand, PutCommand, TransactWriteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { LedgerError, MERCHANTS, cardNameKey, checkPlan, customer, lastDayFor, nowJst, shopNames, todayJst, type CardTerms } from '@gekko/core';
import { StateChangedError, accountOf, balanceOf, post, type TransactItems } from './bank.ts';
import { db, env, now } from './db.ts';
import { APPROVAL_TTL, latestCheck, latestOf, latestPut, pendingStatus, type ApprovalStatus } from './latest.ts';

/** 利用者にそのまま見せてよい、断りの理由 */
export class CardError extends Error { constructor(message: string) { super(message); this.name = 'CardError'; } }

export interface Signed { id: string; userId: string; nonce: string; /** 承認の期限 */ expiresAt: number }
/** 発行する 1 枚の条件 */
export interface PlannedCard extends CardTerms {
  id: string; name: string;
  /** 取り分けたお金の置き場所。普通預金と同じ形の、もう 1 つの口座として持つ */
  pocketId: string;
}
/** まとめて発行する手続き。中身は書き換えず、直すときは作り直す */
export interface Plan extends Signed {
  accountId: string; fromLast4: string; fromNumber: string; /** 支店ができる前のものにはない */ fromBranch?: string; cards: PlannedCard[];
  status: 'PENDING' | 'CANCELLED' | 'FAILED' | 'DONE'; doneAt?: string;
}
/** 承認したが、まだ引き落としていない支払い。お店が発送して確定すると引き落とし、取り消しか期限切れで消える */
export interface Hold { shop: string; orderId: string; amount: number; at: string }
export interface Card extends CardTerms {
  id: string; userId: string; accountId: string; fromLast4: string; fromNumber: string; fromBranch?: string; pocketId: string;
  /** 複数枚にする前のカードにはない */
  name?: string;
  /** ACTIVE、STOPPED、CLOSED のほかは、複数枚にする前に、発行されずに終わったもの */
  status: 'PENDING' | 'CANCELLED' | 'FAILED' | 'ACTIVE' | 'STOPPED' | 'CLOSED';
  /** 押さえている支払い。帳簿には、引き落とすまで書かない。解約した後も、結果が決まるまで残る */
  holds?: Hold[];
  /** 支払いの承認、引き落とし、返金、状態の変更のたびに増える。残りを読んでから書くまでに、変化がないことを確かめる */
  rev: number;
  issuedAt?: string; closedAt?: string;
}
export type OpenCard = Card & { status: 'ACTIVE' | 'STOPPED'; name: string };
/** 停止の解除の手続き。条件は、承認する人が見たものとして写しを持つ */
export interface Resume extends Signed, CardTerms { cardId: string; name: string; status: 'PENDING' | 'DONE' | 'CANCELLED' | 'FAILED'; doneAt?: string }

const T = () => env('BANK_TABLE');
export const cardKey = (id: string) => ({ pk: `CARD#${id}`, sk: 'META' });
const planKey = (id: string) => ({ pk: `PLAN#${id}`, sk: 'META' });
const resumeKey = (id: string) => ({ pk: `RESUME#${id}`, sk: 'META' });
/** 解約していないカードの一覧。発行と解約のたびに版を確かめて書き、枚数、合計、店の重なりの決まりを守る */
const walletKey = (userId: string) => ({ pk: `USER#${userId}`, sk: 'CARDS' });
interface Wallet { rev: number; open: { cardId: string; name: string; shops: string[]; total: number }[] }
export const hash = (...xs: unknown[]) => createHash('sha256').update(JSON.stringify(xs)).digest('base64url');
export const signedPart = () => ({ id: randomBytes(24).toString('base64url'), nonce: randomBytes(32).toString('base64url'), expiresAt: now() + APPROVAL_TTL });
const conditionFailed = (e: unknown) => (e as Error).name === 'ConditionalCheckFailedException';

async function read<X>(Key: Record<string, string>): Promise<X | undefined> {
  return (await db.send(new GetCommand({ TableName: T(), Key, ConsistentRead: true }))).Item as X | undefined;
}
export const readCard = (id: string) => read<Card>(cardKey(id));
const walletOf = async (userId: string): Promise<Wallet> => (await read<Wallet>(walletKey(userId))) ?? { rev: 0, open: [] };
const walletPut = (userId: string, before: Wallet, open: Wallet['open']) => ({ Put: {
  TableName: T(), Item: { ...walletKey(userId), userId, rev: before.rev + 1, open },
  ConditionExpression: before.rev ? 'rev = :r' : 'attribute_not_exists(pk)', ...(before.rev && { ExpressionAttributeValues: { ':r': before.rev } }),
} });

const isOpen = (c: Card | undefined): c is OpenCard => c?.status === 'ACTIVE' || c?.status === 'STOPPED';
/** 発行済みで、解約していないカード。発行した順。停止中と、期限が過ぎたものも含む */
export async function openCardsOf(userId: string): Promise<OpenCard[]> {
  return (await Promise.all((await walletOf(userId)).open.map((o) => readCard(o.cardId)))).filter(isOpen);
}
/** この店の支払いに使うカード。1 つの店は 1 枚にしか入らない */
export async function cardForShop(userId: string, shop: string): Promise<OpenCard | undefined> {
  const o = (await walletOf(userId)).open.find((x) => x.shops.includes(shop));
  const c = o && await readCard(o.cardId);
  return isOpen(c) ? c : undefined;
}
/** 呼び名か、入っている店の名前で、カードを 1 枚に決める。どちらも、カードどうしで重ならない */
export async function openCardNamed(userId: string, name: string): Promise<OpenCard> {
  const cards = await openCardsOf(userId), k = cardNameKey(name);
  const c = cards.find((x) => cardNameKey(x.name) === k) ?? cards.find((x) => shopNames(x.shops).some((s) => cardNameKey(s) === k));
  if (!c) throw new CardError(cards.length ? `「${name}」という AI 用カードはありません。今あるのは、${cards.map((x) => `「${x.name}」`).join('、')}です。` : NO_CARDS);
  return c;
}
export const NO_CARDS = '使える AI 用カードはありません。';
export const heldBy = (c: Card) => (c.holds ?? []).reduce((n, h) => n + h.amount, 0);
/** 今のカードと、使える残り。置き場所のお金から、押さえている額を引く。お金が動くと必ず版が変わるので、2 つを読む間に変化がなければ、つじつまが合う */
export async function pocketOf(id: string): Promise<{ card: Card; remaining: number }> {
  for (let before = (await readCard(id))!; ;) {
    const balance = await balanceOf(before.pocketId), card = (await readCard(id))!;
    if (card.rev === before.rev) return { card, remaining: balance - heldBy(card) };
    before = card;
  }
}
export const remainingOf = async (c: { id: string }) => (await pocketOf(c.id)).remaining;

export interface Want { name?: string; total: number; perPayment: number; approveOver?: number; shops: string[]; days: number }
/** 呼び名がなければ、店の名前を使う */
const nameFor = (w: Want) => w.name?.trim() || `${shopNames(w.shops)[0] ?? ''}${w.shops.length > 1 ? 'ほか' : ''}`;
/** 条件に問題があれば、その理由。お金の残高は見ない */
export async function planProblem(userId: string, want: Want[]): Promise<string | undefined> {
  return checkPlan(want.map((w) => ({ ...w, name: nameFor(w) })), (await walletOf(userId)).open, MERCHANTS);
}

/** 1〜5 枚の発行を、1 つの計画として用意する。まだお金は動かない */
export async function preparePlan(userId: string, want: Want[]): Promise<Plan> {
  const a = await accountOf(userId);
  if (!a) throw new CardError('口座がまだありません。');
  const bad = await planProblem(userId, want);
  if (bad) throw new CardError(bad);
  const balance = await balanceOf(a.accountId);
  if (balance < want.reduce((n, w) => n + w.total, 0)) throw new CardError(`残高が足りません。今の残高は ${balance.toLocaleString('ja-JP')}円です。`);
  const today = todayJst();
  const cards = want.map((w): PlannedCard => {
    const { id } = signedPart();
    return { id, name: nameFor(w), pocketId: `card-${id}`, total: w.total, perPayment: w.perPayment, ...(w.approveOver !== undefined && { approveOver: w.approveOver }), shops: w.shops, lastDay: lastDayFor(today, w.days) };
  });
  const plan: Plan = { ...signedPart(), userId, accountId: a.accountId, fromLast4: a.number.slice(-4), fromNumber: a.number, fromBranch: a.branch, cards, status: 'PENDING' };
  await db.send(new TransactWriteCommand({ TransactItems: [
    { Put: { TableName: T(), Item: { ...planKey(plan.id), ...plan }, ConditionExpression: 'attribute_not_exists(pk)' } },
    latestPut(userId, 'card', plan.id),
  ] }));
  return plan;
}
export const totalOf = (p: { cards: { total: number }[] }) => p.cards.reduce((n, c) => n + c.total, 0);

export async function getPlan(id: string): Promise<{ plan: Plan; status: ApprovalStatus } | undefined> {
  const plan = await read<Plan>(planKey(id));
  return plan && { plan, status: plan.status === 'PENDING' ? await pendingStatus(plan) : plan.status };
}

const terms = (t: CardTerms) => [t.total, t.perPayment, t.approveOver ?? null, t.shops, t.lastDay];
/** 署名の対象。手続きの種類と全条件を入れ、別の手続きや、変えた条件には使えなくする */
export const planChallenge = (p: Plan) => hash(p.id, p.userId, 'card-plan', p.accountId, p.cards.map((c) => [c.id, c.name, c.pocketId, ...terms(c)]), p.expiresAt, p.nonce);
export const resumeChallenge = (r: Resume) => hash(r.id, r.userId, 'card-resume', r.cardId, r.name, ...terms(r), r.expiresAt, r.nonce);

async function finish(Key: Record<string, string>, status: 'CANCELLED' | 'FAILED'): Promise<void> {
  try {
    await db.send(new UpdateCommand({
      TableName: T(), Key, UpdateExpression: 'SET #s = :s', ConditionExpression: '#s = :p',
      ExpressionAttributeNames: { '#s': 'status' }, ExpressionAttributeValues: { ':s': status, ':p': 'PENDING' },
    }));
  } catch (e) { if (!conditionFailed(e)) throw e; }
}
/** 発行の承認待ちなら取り消す。発行した後は何もしない */
export const cancelPlan = (id: string) => finish(planKey(id), 'CANCELLED');

/** 全部のカードを同時に発行する。1 枚でも発行できなければ、何も発行しない。必ず、持ち主のパスキーの署名を planChallenge で検証した後に呼ぶ。何度呼んでも、取り分けるのは 1 回だけ */
export async function executePlan(p: Plan): Promise<ApprovalStatus> {
  await Promise.all(p.cards.map(async (c) => {
    try {
      await db.send(new PutCommand({ TableName: T(), Item: { pk: `ACCT#${c.pocketId}`, sk: 'BALANCE', balance: 0, version: 0 }, ConditionExpression: 'attribute_not_exists(pk)' }));
    } catch (e) { if (!conditionFailed(e)) throw e; }
  }));
  const at = nowJst(), many = p.cards.length > 1 ? `（${p.cards.length} 枚）` : '';
  for (let attempt = 0; attempt < 5; attempt++) {
    if ((await getPlan(p.id))?.status !== 'PENDING') break;
    const wallet = await walletOf(p.userId);
    // 用意した後に、別のカードが発行されていれば、決まりを確かめ直す
    if (checkPlan(p.cards.map((c) => ({ ...c, days: 1 })), wallet.open, MERCHANTS)) { await finish(planKey(p.id), 'FAILED'); break; }
    try {
      await post([{
        id: `card-plan-${p.id}`, at, description: `AI 用カードへ取り分け${many}`, category: '振替',
        postings: [{ account: customer(p.accountId), amount: -totalOf(p) }, ...p.cards.map((c) => ({ account: customer(c.pocketId), amount: c.total, description: '普通預金から取り分け' }))],
      }], [
        { Update: {
          TableName: T(), Key: planKey(p.id), UpdateExpression: 'SET #s = :d, doneAt = :at',
          ConditionExpression: '#s = :p AND expiresAt > :n AND nonce = :nonce AND cards = :cards',
          ExpressionAttributeNames: { '#s': 'status' }, ExpressionAttributeValues: { ':d': 'DONE', ':at': at, ':p': 'PENDING', ':n': now(), ':nonce': p.nonce, ':cards': p.cards },
        } },
        latestCheck(p.userId, p.id),
        walletPut(p.userId, wallet, [...wallet.open, ...p.cards.map((c) => ({ cardId: c.id, name: c.name, shops: c.shops, total: c.total }))]),
        ...p.cards.map((c) => ({ Put: {
          TableName: T(), ConditionExpression: 'attribute_not_exists(pk)',
          Item: { ...cardKey(c.id), ...c, userId: p.userId, accountId: p.accountId, fromLast4: p.fromLast4, fromNumber: p.fromNumber, ...(p.fromBranch && { fromBranch: p.fromBranch }), status: 'ACTIVE', rev: 1, issuedAt: at },
        } })),
      ]);
      break;
    } catch (e) {
      if (e instanceof LedgerError && e.code === 'INSUFFICIENT_FUNDS') { await finish(planKey(p.id), 'FAILED'); break; }
      if (!(e instanceof StateChangedError) && !(e instanceof LedgerError && e.code === 'DUPLICATE_MISMATCH')) throw e;
      // カードの一覧が変わっただけなら、読み直してやり直す。手続きの側が変わっていれば、次の回か、下で返す状態に表れる
      await pause(attempt);
    }
  }
  return (await getPlan(p.id))!.status;
}
export const pause = (attempt: number) => new Promise((r) => setTimeout(r, 30 * (attempt + 1) * (0.5 + Math.random())));

/** 解除の承認を待っている間に、そのカードを停止や解約したら、承認は使えなくする */
async function cancelPendingResume(userId: string, cardId: string): Promise<void> {
  const l = await latestOf(userId);
  if (l?.kind === 'resume' && (await getResume(l.id))?.resume.cardId === cardId) await cancelResume(l.id);
}
async function ownOpenCard(userId: string, cardId: string): Promise<OpenCard> {
  const c = await readCard(cardId);
  if (c?.userId !== userId || !isOpen(c)) throw new CardError(c?.userId === userId && c.status === 'CLOSED' ? 'この AI 用カードは、すでに解約されています。' : NO_CARDS);
  return c;
}

/** 停止する。すぐに効き、承認は要らない */
export async function stopCard(userId: string, cardId: string): Promise<OpenCard> {
  const c = await ownOpenCard(userId, cardId);
  await cancelPendingResume(userId, c.id);
  try {
    const r = await db.send(new UpdateCommand({
      TableName: T(), Key: cardKey(c.id), UpdateExpression: 'SET #s = :s, rev = rev + :one', ConditionExpression: '#s IN (:a, :s)',
      ExpressionAttributeNames: { '#s': 'status' }, ExpressionAttributeValues: { ':s': 'STOPPED', ':a': 'ACTIVE', ':one': 1 }, ReturnValues: 'ALL_NEW',
    }));
    return r.Attributes as OpenCard;
  } catch (e) {
    if (conditionFailed(e)) throw new CardError('この AI 用カードは、すでに解約されています。');
    throw e;
  }
}

/** 解約し、残額を普通預金に戻す。承認は要らない。戻した額を返す。押さえている額は、引き落とすか取り消されるまで残す。同時に解約しても、戻すのは 1 回だけ */
export async function closeCard(userId: string, cardId: string): Promise<{ card: Card; returned: number }> {
  await ownOpenCard(userId, cardId);
  for (let attempt = 0; attempt < 12; attempt++) {
    const { card: c, remaining: returned } = await pocketOf(cardId);
    if (c.status === 'CLOSED') return { card: c, returned: await returnedBy(c.id) };
    await cancelPendingResume(userId, c.id);
    const wallet = await walletOf(userId);
    const at = nowJst();
    const together: TransactItems = [
      // カードを読んだ後に支払いや返金があれば、残額が変わっているので、読み直す
      { Update: {
        TableName: T(), Key: cardKey(c.id), UpdateExpression: 'SET #s = :c, closedAt = :at, rev = rev + :one', ConditionExpression: 'rev = :rev AND #s <> :c',
        ExpressionAttributeNames: { '#s': 'status' }, ExpressionAttributeValues: { ':c': 'CLOSED', ':at': at, ':one': 1, ':rev': c.rev },
      } },
      walletPut(userId, wallet, wallet.open.filter((o) => o.cardId !== c.id)),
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
      await pause(attempt);
    }
  }
  throw new Error('取引が混み合っているため、解約できませんでした');
}
async function returnedBy(cardId: string): Promise<number> {
  const j = await read<{ postings: { amount: number }[] }>({ pk: `JOURNAL#card-close-${cardId}`, sk: 'META' });
  return j ? Math.max(...j.postings.map((p) => p.amount)) : 0;
}

/** 停止の解除を用意する。承認されるまで、停止のまま */
export async function prepareResume(userId: string, cardId: string): Promise<Resume> {
  const c = await ownOpenCard(userId, cardId);
  if (c.status !== 'STOPPED') throw new CardError('AI 用カードは停止していません。');
  if (todayJst() > c.lastDay) throw new CardError('期限が過ぎているので、停止を解除しても使えません。解約して作り直してください。');
  const r: Resume = { ...signedPart(), userId, cardId: c.id, name: c.name, total: c.total, perPayment: c.perPayment, ...(c.approveOver !== undefined && { approveOver: c.approveOver }), shops: c.shops, lastDay: c.lastDay, status: 'PENDING' };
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
