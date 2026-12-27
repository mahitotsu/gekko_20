import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type Provider from 'oidc-provider';
import { challengeOf, getApproval, markApproved, statusOf } from '../lib/approvals.ts';
import { NameTakenError, accountOf, assertNameFree, openAccount } from '../lib/bank.ts';
import { env, now } from '../lib/db.ts';
import { nodeBridge, type UrlEvent, type UrlResult } from '../lib/lambda-http.ts';
import { parseDeclaration, parseTestName, readIcChip } from '../lib/opening.ts';
import { approvePage, embedPage, loginPage, messagePage, openPage } from '../pages/pages.ts';
import { authenticationOptions, finishRegistration, registrationOptions, verifyPasskey } from './passkey.ts';
import { bankResource, createProvider } from './provider.ts';
import { getOpening, putChallenge, putOpening, takeChallenge } from './store.ts';
import logoSvg from '../../dist/logo.svg.txt';
import webauthnJs from '../../dist/webauthn.js.txt';

class HttpError extends Error { constructor(readonly status: number, message: string) { super(message); } }

const CSP = "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'";
const html = (res: ServerResponse, body: string, status = 200, frame = "'none'") => {
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer',
    'content-security-policy': `${CSP}; frame-ancestors ${frame}`,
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

async function route(provider: Provider, host: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const path = new URL(req.url!, `https://${host}`).pathname;
  const get = req.method === 'GET';
  const post = req.method === 'POST';

  if (get && path === '/assets/webauthn.js') {
    return void res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'public, max-age=3600' }).end(webauthnJs);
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
    const approval = await getApproval(id!);
    if (!approval) throw new HttpError(404, 'この承認は見つかりません。');
    const status = statusOf(approval);
    if (status !== 'PENDING') throw new HttpError(409, status === 'APPROVED' ? 'この振込は承認済みです。' : '期限が切れました。Claude からやり直してください。');
    if (get && !step) return html(res, approvePage(id!, approval.payee, approval.amount, Math.ceil((approval.expiresAt - now()) / 60)));
    if (post && step === 'options') {
      await readJson(req);
      return json(res, await authenticationOptions(host, challengeOf(approval), approval.owner));
    }
    if (post && step === 'verify') {
      const userId = await verifyPasskey(host, challengeOf(approval), await readJson(req));
      if (userId !== approval.owner) throw new HttpError(403, '口座の持ち主のパスキーではありません。');
      if (!(await markApproved(approval))) throw new HttpError(409, 'この承認はもう使えません。');
      return json(res, { ok: true });
    }
  }

  if (get && path === '/embed-probe') return html(res, embedPage(), 200, 'https:');
  if (post && path === '/embed-probe/options') { await readJson(req); return json(res, await authenticationOptions(host)); }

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
        return req.method === 'GET' ? html(res, messagePage('確認できませんでした', text), status) : json(res, { error: text }, status);
      });
    }));
  bridge.catch(() => { bridge = undefined; });
  return (await bridge)(event);
};
