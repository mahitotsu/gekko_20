/**
 * 銀行どうしのやり取り。口座の名義の照会と、振込の入金の依頼を、署名付きの文書で直接送り合う。
 * 送り先と、信じる署名の名前は、設定（BANK_PEERS）で決める。間に決済網を挟むときは、両方を決済網のものに替える。
 * 文書には、署名した人とは別に、どの銀行からどの銀行へかを書く。中継が入っても、文書の形は変わらない
 */
import { GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { decodeJwt } from 'jose';
import { LedgerError, customer, nowJst } from '@gekko/core';
import { REFERENCE, UnknownSignerError, deliver, keyring, verify, type BankPaper } from '../../../network/src/papers.ts';
import { branchOr } from './branches.ts';
import { StateChangedError, accountByNumber, post } from './bank.ts';
import { BRANDS, brand, type BankId } from './brand.ts';
import { db, env, setting } from './db.ts';

export interface Peer { /** 文書を送り、署名の公開鍵を読む所 */ origin: string; /** この銀行からの文書に付くはずの、署名の名前 */ signer: string }
const peers = () => JSON.parse(setting('BANK_PEERS') ?? '{}') as Partial<Record<BankId, Peer>>;
export const peerIds = () => Object.keys(peers()) as BankId[];
export const bankName = (id: BankId) => BRANDS[id].name;
/** 銀行の名前から、本当にお金が届く相手の銀行を引く。なければ undefined */
export const peerNamed = (name: string) => peerIds().find((id) => bankName(id) === name);

const ring = keyring(() => env('BANK_TABLE'), () => [brand().id]);
export const bankKeys = () => ring.publicKeys();
async function ask(to: BankId, paper: BankPaper, reference: string, claims: Record<string, unknown>, timeout: number) {
  const peer = peers()[to];
  if (!peer) throw new Error(`${to} の送り先が、設定にありません`);
  const from = brand().id;
  return deliver(new URL(`/interbank/${paper}`, peer.origin), await ring.sign(from, peer.origin, paper, reference, { ...claims, from, to }), timeout);
}

/** 相手の銀行に、口座の名義を聞く。口座がなければ undefined。答えを読めないときは例外にする */
export async function askName(to: BankId, branch: string, number: string): Promise<string | undefined> {
  const { found, name } = await ask(to, 'account', number, { branch }, 4000);
  if (found === false) return undefined;
  if (found !== true || typeof name !== 'string' || !name) throw new Error('名義の答えを読めません');
  return name;
}
export interface Credit { reference: string; branch: string; number: string; name: string; amount: number; fromName: string }
/** 入金したかどうか。断りは、はっきり断られたときだけ返し、読めない答えは例外にする。例外のときは、入金されたかどうか分からない */
export async function askCredit(to: BankId, { reference, ...claims }: Credit): Promise<boolean> {
  const { approved } = await ask(to, 'credit', reference, claims, 5000);
  if (typeof approved !== 'boolean') throw new Error('入金の答えを読めません');
  return approved;
}

/** 相手の銀行が、決められた署名で、この銀行あてに書いた文書だけを通す */
async function open(jws: string, paper: BankPaper) {
  const from = decodeJwt(jws).from as BankId, all = peers(), peer = Object.hasOwn(all, String(from)) ? all[from] : undefined;
  if (!peer) throw new UnknownSignerError();
  const { by, claims } = await verify(jws, paper, peer.origin, env('ISSUER'));
  if (by !== peer.signer || claims.from !== from || claims.to !== brand().id) throw new UnknownSignerError();
  return { from, claims };
}
/** 形の正しくない依頼。入金の断りとは分ける。断りと答えると、送った側がお金を戻すため */
export class BadPaperError extends Error { constructor(message: string) { super(message); this.name = 'BadPaperError'; } }

const BRANCH = /^\d{3}$/;
/** 支店番号のない依頼は、支店ができる前に作られた振込の頼み直しか、まだ新しくなっていない銀行からのもの */
const branchIn = (branch: unknown) => String(branchOr(brand().name, branch as string | undefined));

export async function answerName(jws: string): Promise<{ found: boolean; name?: string }> {
  const { claims } = await open(jws, 'account');
  const branch = branchIn(claims.branch);
  if (!/^\d{7}$/.test(claims.sub) || !BRANCH.test(branch)) throw new BadPaperError('口座番号の形が正しくありません');
  const name = (await accountByNumber(branch, claims.sub))?.person.name;
  return name ? { found: true, name } : { found: false };
}

/** 受けた依頼と、その答え。断った答えも残す。断って相手がお金を戻した後に、遅れて届いた同じ依頼で入金しないため */
interface Received { approved: boolean; branch?: string; number: string; name: string; amount: number; at: string; userId?: string }
const receivedKey = (from: string, reference: string) => ({ pk: `INCOMING#${from}#${reference}`, sk: 'META' });
/** 入金の仕訳の ID。明細から、振込元の銀行を引くのにも使う */
export const incomingFrom = (journalId: string) => { const id = journalId.match(/^incoming-([a-z]+)-/)?.[1]; return id && Object.hasOwn(BRANDS, id) ? bankName(id as BankId) : undefined; };
export const settlement = (id: BankId) => `ext:bank-${id}`;

/** 振込の入金。支店、番号、名義が合う口座があれば入金する。同じ番号の 2 回目からは、最初の答えをそのまま返す */
export async function answerCredit(jws: string): Promise<{ approved: boolean }> {
  const { from, claims } = await open(jws, 'credit');
  const { sub: reference, number, name, amount, fromName } = claims as unknown as Credit & { sub: string }, branch = branchIn(claims.branch);
  if (!REFERENCE.test(reference) || !BRANCH.test(branch) || !/^\d{7}$/.test(number) || typeof name !== 'string' || typeof fromName !== 'string' || !Number.isSafeInteger(amount) || amount < 1) throw new BadPaperError('入金の依頼の形が正しくありません');
  const TableName = env('BANK_TABLE'), Key = receivedKey(from, reference);
  for (let attempt = 0; attempt < 5; attempt++) {
    const old = (await db.send(new GetCommand({ TableName, Key, ConsistentRead: true }))).Item as Received | undefined;
    if (old) {
      if (branchIn(old.branch) !== branch || old.number !== number || old.name !== name || old.amount !== amount) throw new BadPaperError('同じ番号で、中身の違う依頼です');
      return { approved: old.approved };
    }
    const a = await accountByNumber(branch, number), approved = a?.person.name === name, at = nowJst();
    const Put = { TableName, Item: { ...Key, approved, branch, number, name, amount, at, ...(approved && { userId: a!.userId }) }, ConditionExpression: 'attribute_not_exists(pk)' };
    try {
      if (!approved) await db.send(new PutCommand(Put));
      else await post([{
        id: `incoming-${from}-${reference}`, at, description: `振込 ${fromName}`, category: '振込',
        postings: [{ account: customer(a!.accountId), amount }, { account: settlement(from), amount: -amount }],
      }], [{ Put }]);
      return { approved };
    } catch (e) {
      // 同じ依頼が同時に来て、先に済んだ。残った答えを読み直す
      if (!(e instanceof StateChangedError) && !(e instanceof LedgerError && e.code === 'DUPLICATE_MISMATCH') && (e as Error).name !== 'ConditionalCheckFailedException') throw e;
    }
  }
  throw new Error('取引が混み合っているため、入金できませんでした');
}
