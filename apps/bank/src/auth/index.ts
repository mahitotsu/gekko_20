import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type Provider from 'oidc-provider';
import { NameTakenError, accountOf, assertNameFree, openAccount } from '../lib/bank.ts';
import { env, now } from '../lib/db.ts';
import { nodeBridge, type UrlEvent, type UrlResult } from '../lib/lambda-http.ts';
import { parseDeclaration, parseTestName, readIcChip } from '../lib/opening.ts';
import { challengeOf, executeTransfer, getTransfer, latestTransfer, markPhone, type Transfer, type TransferStatus } from '../lib/transfers.ts';
import { TICK_JS, approvePage, loginPage, messagePage, openPage, phonePage, phoneRegisterPage, phoneStartPage } from '../pages/pages.ts';
import { authenticationOptions, finishRegistration, registrationOptions, verifyPasskey } from './passkey.ts';
import { bankResource, createProvider } from './provider.ts';
import { getOpening, hasPhone, phoneUser, putChallenge, putOpening, registerPhone, takeChallenge } from './store.ts';
import logoSvg from '../../dist/logo.svg.txt';
import webauthnJs from '../../dist/webauthn.js.txt';

class HttpError extends Error { constructor(readonly status: number, message: string) { super(message); } }

const CSP = "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'";
const html = (res: ServerResponse, body: string, status = 200) => {
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer',
    'content-security-policy': `${CSP}; frame-ancestors 'none'`,
  }).end(body);
};
const json = (res: ServerResponse, body: unknown, status = 200) =>
  void res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(body));

async function readJson(req: IncomingMessage): Promise<any> {
  if (!req.headers['content-type']?.startsWith('application/json')) throw new HttpError(415, 'JSON で送ってください');
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return JSON.parse(Buffer.concat(chunks).toString() || '{}');
}

async function completeLogin(provider: Provider, req: IncomingMessage, res: ServerResponse, userId: string) {
  const { params } = await provider.interactionDetails(req, res);
  const grant = new provider.Grant({ accountId: userId, clientId: params.client_id as string });
  grant.addOIDCScope('openid offline_access');
  grant.addResourceScope(bankResource, 'bank');
  const grantId = await grant.save();
  return provider.interactionResult(req, res, {
    login: { accountId: userId, amr: ['hwk', 'user'] }, consent: { grantId },
  }, { mergeWithLastSubmission: false });
}

async function login(provider: Provider, host: string, uid: string, step: string, req: IncomingMessage, res: ServerResponse) {
  const body = await readJson(req);
  if (step === 'options') {
    const o = await authenticationOptions(host);
    await putChallenge(`login#${uid}`, { challenge: o.challenge });
    return json(res, o);
  }
  if (step !== 'verify') throw new HttpError(404, 'ページが見つかりません。');
  const c = await takeChallenge(`login#${uid}`);
  if (!c) throw new HttpError(400, '時間切れです。もう一度お試しください。');
  const userId = await verifyPasskey(host, c.challenge, body);
  // パスキーはあるが口座がない人は、そのまま口座開設に進む
  if (!(await accountOf(userId))) {
    await putOpening(uid, { userId, hasPasskey: true });
    return json(res, { next: `/interaction/${uid}/open` });
  }
  return json(res, { next: await completeLogin(provider, req, res, userId) });
}

/** 口座開設。申告 → 本人確認（模擬） → パスキー の順に、サーバーが順番を守らせる */
async function open(provider: Provider, host: string, uid: string, step: string, req: IncomingMessage, res: ServerResponse) {
  const body = await readJson(req);
  const o = await getOpening(uid);
  if (step === 'declare') {
    const name = parseTestName(body?.testName);
    if (typeof name === 'string') throw new HttpError(400, name);
    const declaration = parseDeclaration(body);
    if (typeof declaration === 'string') throw new HttpError(400, declaration);
    const userId = o?.userId ?? randomUUID();
    await assertNameFree(name.testName, userId);
    await putOpening(uid, { userId, hasPasskey: o?.hasPasskey ?? false, declaration, ...name });
    return json(res, name);
  }
  if (!o?.declaration || !o.testName) throw new HttpError(409, '先に、取引の目的とご職業を申告してください。');
  const person = readIcChip(o.userId);
  if (step === 'identify') {
    await putOpening(uid, { ...o, identified: true });
    return json(res, person);
  }
  if (!o.identified) throw new HttpError(409, '先に、本人確認を済ませてください。');
  if (step === 'options') {
    // 申告の後に、ほかの人が同じ名前で開設したときは、パスキーを作る前に止める
    await assertNameFree(o.testName, o.userId);
    // 前の試みで登録まで済んでいれば、登録を省いて開設に進ませる
    if (o.hasPasskey) return json(res, { registered: true });
    const r = await registrationOptions(host, o.userId, `${o.testName}（${person.name}・ダミー）`);
    await putChallenge(`open#${uid}`, { challenge: r.challenge, userId: o.userId });
    return json(res, r);
  }
  if (!o.hasPasskey) {
    const c = await takeChallenge(`open#${uid}`);
    if (!c || c.userId !== o.userId) throw new HttpError(400, '時間切れです。もう一度お試しください。');
    await finishRegistration(host, o.userId, c.challenge, body);
    // この後で止まっても、登録したパスキーで続きから開設できるようにする
    await putOpening(uid, { ...o, hasPasskey: true });
  }
  await openAccount(o.userId, person, o.declaration, o.testName);
  return json(res, { next: await completeLogin(provider, req, res, o.userId) });
}

const viewOf = (t: Transfer) => ({
  id: t.id, name: t.name, bank: t.bank, number: t.number, fromNumber: t.fromNumber ?? `…${t.fromLast4}`, amount: t.amount, minutes: Math.ceil((t.expiresAt - now()) / 60),
});

// __Host- を付けると、ほかのドメインやパスからは書き換えられない。
// Lax にするのは、会話のリンクから開いても登録済みと分かるようにするため。ほかのサイトからの POST には付かない
const PHONE_COOKIE = '__Host-gekko-device';
// 登録に期限はないが、ブラウザが Cookie を 400 日より長く残さないので、開くたびに延ばす
const phoneCookie = (token: string) => `${PHONE_COOKIE}=${token}; Path=/; Max-Age=${400 * 86400}; Secure; HttpOnly; SameSite=Lax`;

/**
 * 会話の横に置く「スマホ」の小窓。最初の 1 回だけ、パスキー → 本人確認（模擬）の順で端末を登録する。順番はサーバーが守らせる。
 * 登録した端末でできるのは、自分の承認待ちの振込を見ることだけ。承認には、振込ごとの署名が要る
 */
async function phone(host: string, path: string, req: IncomingMessage, res: ServerResponse): Promise<boolean> {
  const get = req.method === 'GET', post = req.method === 'POST';
  const token = req.headers.cookie?.split(/; */).find((c) => c.startsWith(`${PHONE_COOKIE}=`))?.slice(PHONE_COOKIE.length + 1);
  const user = async () => (token ? phoneUser(token) : undefined);
  const take = async (kind: string, id: unknown) => {
    const c = typeof id === 'string' && id.length < 200 ? await takeChallenge(`${kind}#${id}`) : undefined;
    if (!c) throw new HttpError(400, '時間切れです。もう一度、登録をやり直してください。');
    return c;
  };
  if (get && path === '/phone') html(res, phoneStartPage());
  else if (get && path === '/phone/app') {
    const known = !!(await user());
    if (known) res.setHeader('set-cookie', phoneCookie(token!));
    html(res, known ? phonePage() : phoneRegisterPage(!!token));
  } else if (post && path === '/phone/register/options') {
    await readJson(req);
    const o = await authenticationOptions(host);
    await putChallenge(`phone#${o.challenge}`, { challenge: o.challenge });
    json(res, o);
  } else if (post && path === '/phone/register/verify') {
    const body = await readJson(req);
    const c = await take('phone', body?.challenge);
    const userId = await verifyPasskey(host, c.challenge, body.response);
    if (!(await accountOf(userId))) throw new HttpError(403, '口座がまだありません。先に、Claude からゲッコー銀行に接続して口座を開設してください。');
    const ticket = randomUUID();
    await putChallenge(`phone-identify#${ticket}`, { challenge: ticket, userId });
    json(res, { ticket, replaces: await hasPhone(userId) });
  } else if (post && path === '/phone/register/identify') {
    const { userId } = await take('phone-identify', (await readJson(req))?.ticket);
    res.setHeader('set-cookie', phoneCookie(await registerPhone(userId!)));
    json(res, { ok: true });
  } else if (post && path === '/phone/next') {
    const body = await readJson(req);
    const userId = await user();
    if (!userId) throw new HttpError(401, 'この端末は登録されていません。');
    if (body?.beat === true) await markPhone(userId);
    const latest = await latestTransfer(userId);
    json(res, latest ? { id: latest.transfer.id, status: latest.status, transfer: latest.status === 'PENDING' ? viewOf(latest.transfer) : undefined } : {});
  } else return false;
  return true;
}

/** 承認待ちでない振込を開いたときの知らせ */
const CLOSED: Record<Exclude<TransferStatus, 'PENDING'>, string> = {
  DONE: 'この振込は、もう済んでいます。', CANCELLED: 'この振込は取り消されています。お金は動いていません。', EXPIRED: '承認の期限が切れました。お金は動いていません。Claude の会話からやり直してください。',
  SUPERSEDED: '新しい振込を用意したため、この振込は承認できません。Claude の会話で、新しいほうの画面から進んでください。', FAILED: '残高が足りないなどの理由で、振り込めませんでした。お金は動いていません。',
};

async function route(provider: Provider, host: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const path = new URL(req.url!, `https://${host}`).pathname;
  const get = req.method === 'GET';
  const post = req.method === 'POST';

  if (get && path === '/assets/webauthn.js') {
    return void res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'public, max-age=3600' }).end(webauthnJs);
  }

  if (get && path === '/assets/tick.js') {
    return void res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'public, max-age=3600' }).end(TICK_JS);
  }

  if (get && path === '/assets/logo.svg') {
    return void res.writeHead(200, { 'content-type': 'image/svg+xml', 'cache-control': 'public, max-age=3600' }).end(logoSvg);
  }

  // 接続の案内（RFC 9728）。authorization_servers は発行者と一致させる
  if (get && path === `/.well-known/oauth-protected-resource${new URL(bankResource).pathname}`) {
    return json(res, { resource: bankResource, authorization_servers: [`https://${host}`], scopes_supported: ['bank'], bearer_methods_supported: ['header'] });
  }

  const i = path.match(/^\/interaction\/([\w-]+)(?:\/(login|open)(?:\/(options|verify|declare|identify))?)?$/);
  if (i) {
    const [, uid, kind, step] = i as unknown as [string, string, string?, string?];
    // Cookie と URL の組が正しいときだけ進む
    const details = await provider.interactionDetails(req, res).catch(() => { throw new HttpError(400, '接続の手続きが期限切れです。Claude からやり直してください。'); });
    if (details.uid !== uid) throw new HttpError(400, '接続の手続きが一致しません。');
    const client = async () => (await provider.Client.find(details.params.client_id as string))?.clientName ?? 'テスト用クライアント';
    if (get && !kind) return html(res, loginPage(uid, await client()));
    if (get && kind === 'open' && !step) return html(res, openPage(uid, await client(), (await getOpening(uid))?.hasPasskey ?? false));
    if (post && kind === 'login' && step) return login(provider, host, uid, step, req, res);
    if (post && kind === 'open' && step) return open(provider, host, uid, step, req, res);
  }

  const a = path.match(/^\/approve\/([\w-]{20,64})(?:\/(options|verify))?$/);
  if (a) {
    const [, id, step] = a;
    const found = await getTransfer(id!);
    if (!found) throw new HttpError(404, 'この振込は見つかりません。');
    const { transfer: t, status } = found;
    if (status !== 'PENDING') throw new HttpError(409, CLOSED[status]);
    if (get && !step) {
      return html(res, approvePage(viewOf(t)));
    }
    if (post && step === 'options') {
      await readJson(req);
      return json(res, await authenticationOptions(host, challengeOf(t), t.userId));
    }
    if (post && step === 'verify') {
      const userId = await verifyPasskey(host, challengeOf(t), await readJson(req));
      if (userId !== t.userId) throw new HttpError(403, '口座の持ち主のパスキーではありません。');
      const result = await executeTransfer(t);
      if (result !== 'DONE') throw new HttpError(409, result === 'PENDING' ? '実行できませんでした。もう一度お試しください。' : CLOSED[result]);
      const at = (await getTransfer(t.id))!.transfer.doneAt!;
      return json(res, { doneAt: `${Number(at.slice(5, 7))}月${Number(at.slice(8, 10))}日 ${at.slice(11, 16)}` });
    }
  }

  if (path.startsWith('/phone') && await phone(host, path, req, res)) return;

  await provider.callback()(req, res);
}

let bridge: Promise<(e: UrlEvent) => Promise<UrlResult>> | undefined;
export const handler = async (event: UrlEvent): Promise<UrlResult> => {
  const host = env('PUBLIC_HOST');
  bridge ??= createProvider(`https://${host}`).then((provider) =>
    nodeBridge(host, (req, res) => {
      route(provider, host, req, res).catch((e) => {
        if (e instanceof NameTakenError) e = new HttpError(409, e.message);
        const status = e instanceof HttpError ? e.status : 400;
        if (!(e instanceof HttpError)) console.error('request failed', e);
        const text = e instanceof HttpError ? e.message : '処理できませんでした。';
        if (res.headersSent) return void res.end();
        return req.method === 'GET' ? html(res, messagePage(status === 409 ? 'この手続きは進められません' : '確認できませんでした', text), status) : json(res, { error: text }, status);
      });
    }));
  bridge.catch(() => { bridge = undefined; });
  return (await bridge)(event);
};
