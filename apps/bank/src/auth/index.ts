import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type Provider from 'oidc-provider';
import { NameTakenError, accountOf, assertNameFree, openAccount } from '../lib/bank.ts';
import { brand } from '../lib/brand.ts';
import { env, now, settings } from '../lib/db.ts';
import { bankKeys } from '../lib/interbank.ts';
import { logoSvg } from '../lib/look.ts';
import { nodeBridge, type UrlEvent, type UrlResult } from '../lib/lambda-http.ts';
import { parseDeclaration, parseTestName, readIcChip } from '../lib/opening.ts';
import { closedReason, getApproval, latestApproval } from '../lib/approvals.ts';
import { markPhone } from '../lib/transfers.ts';
import { sendingText } from '../pages/views.ts';
import { TICK_JS, approvePage, loginPage, messagePage, openPage, phonePage, phoneRegisterPage, phoneStartPage } from '../pages/pages.ts';
import { authenticationOptions, finishRegistration, registrationOptions, verifyPasskey } from './passkey.ts';
import { MERCHANT_PATHS, merchantRequest } from './merchant.ts';
import { bankResource, createProvider } from './provider.ts';
import { getOpening, hasPhone, phoneUser, putChallenge, putOpening, registerPhone, takeChallenge } from './store.ts';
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

async function readText(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString();
}
async function readJson(req: IncomingMessage): Promise<any> {
  if (!req.headers['content-type']?.startsWith('application/json')) throw new HttpError(415, 'JSON で送ってください');
  return JSON.parse((await readText(req)) || '{}');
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

// __Host- を付けると、ほかのドメインやパスからは書き換えられない。
// Lax にするのは、会話のリンクから開いても登録済みと分かるようにするため。ほかのサイトからの POST には付かない
const PHONE_COOKIE = '__Host-gekko-device';
// 登録に期限はないが、ブラウザが Cookie を 400 日より長く残さないので、開くたびに延ばす
const phoneCookie = (token: string) => `${PHONE_COOKIE}=${token}; Path=/; Max-Age=${400 * 86400}; Secure; HttpOnly; SameSite=Lax`;

/**
 * 会話の横に置く「スマホ」の小窓。最初の 1 回だけ、パスキー → 本人確認（模擬）の順で端末を登録する。順番はサーバーが守らせる。
 * 登録した端末でできるのは、自分の承認待ちの手続きを見ることだけ。承認には、手続きごとの署名が要る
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
    if (!(await accountOf(userId))) throw new HttpError(403, `口座がまだありません。先に、Claude から${brand().name}に接続して口座を開設してください。`);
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
    const latest = await latestApproval(userId);
    json(res, latest ? { id: latest.id, status: latest.status, view: latest.status === 'PENDING' ? await latest.view() : undefined } : {});
  } else return false;
  return true;
}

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
    return void res.writeHead(200, { 'content-type': 'image/svg+xml', 'cache-control': 'public, max-age=3600' }).end(logoSvg());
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
    const x = await getApproval(id!);
    if (!x) throw new HttpError(404, 'この手続きは見つかりません。');
    if (x.status !== 'PENDING') throw new HttpError(409, closedReason(x));
    if (get && !step) return html(res, approvePage(await x.view()));
    if (post && step === 'options') {
      await readJson(req);
      return json(res, await authenticationOptions(host, x.challenge, x.userId));
    }
    if (post && step === 'verify') {
      const userId = await verifyPasskey(host, x.challenge, await readJson(req));
      if (userId !== x.userId) throw new HttpError(403, '口座の持ち主のパスキーではありません。');
      const result = await x.execute();
      if (result !== 'DONE' && result !== 'SENDING') throw new HttpError(409, closedReason(x, result));
      const at = (await getApproval(x.id))!.doneAt!;
      return json(res, { doneAt: `${Number(at.slice(5, 7))}月${Number(at.slice(8, 10))}日 ${at.slice(11, 16)}`, ...(result === 'SENDING' && sendingText()) });
    }
  }

  // ほかの銀行が、この銀行の署名を確かめるための公開鍵。ログインの鍵（/jwks）とは別
  if (get && path === '/.well-known/jwks.json') {
    return void res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'public, max-age=300' }).end(JSON.stringify(await bankKeys()));
  }

  // お店からの請求と返金、ほかの銀行からの照会と入金の依頼。利用者のブラウザは使わない
  if (post && MERCHANT_PATHS.includes(path)) {
    const r = await merchantRequest(path, await readText(req));
    return json(res, r.body, r.status);
  }

  if (path.startsWith('/phone') && await phone(host, path, req, res)) return;

  await provider.callback()(req, res);
}

/** 公開した環境では 1 つだけ。手元で 2 つの銀行を立てるときは、銀行ごとに作る */
const bridges = new Map<string, Promise<(e: UrlEvent) => Promise<UrlResult>>>();
export const handler = async (event: UrlEvent): Promise<UrlResult> => {
  const host = env('PUBLIC_HOST');
  // ローカルポートを通ると呼び出し元の設定が切れるので、ここで控えておく
  const { id } = brand(), own = settings.getStore() ?? {};
  const bridge = bridges.get(id) ?? createProvider(`https://${host}`).then((provider) =>
    nodeBridge(host, (req, res) => settings.run(own, () => {
      route(provider, host, req, res).catch((e) => {
        if (e instanceof NameTakenError) e = new HttpError(409, e.message);
        const status = e instanceof HttpError ? e.status : 400;
        if (!(e instanceof HttpError)) console.error('request failed', e);
        const text = e instanceof HttpError ? e.message : '処理できませんでした。';
        if (res.headersSent) return void res.end();
        return req.method === 'GET' ? html(res, messagePage(status === 409 ? 'この手続きは進められません' : '確認できませんでした', text), status) : json(res, { error: text }, status);
      });
    })));
  bridges.set(id, bridge);
  bridge.catch(() => { bridges.delete(id); });
  return (await bridge)(event);
};
