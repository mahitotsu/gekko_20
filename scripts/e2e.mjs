/** 公開した環境の通し試験。仮想のパスキーを使い、口座開設 → 残高・明細 → 振込の準備 → 承認 を実際の AWS に対して通す */
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DeleteCommand, DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';
import { chromium } from '@playwright/test';
import { passkeysOf, removeUser } from './accounts.mjs';

const out = JSON.parse(await readFile(new URL('../infra/outputs.json', import.meta.url), 'utf8')).GekkoBank;
const { ConnectorUrl: MCP, AuthUrl: AUTH, McpDirectUrl: DIRECT, GatewayDirectUrl: GATEWAY, BankTableName: TABLE } = out;
const REDIRECT = 'http://127.0.0.1:8976/callback';
const db = DynamoDBDocumentClient.from(new DynamoDBClient({ region: 'ap-northeast-1' }));
const run = randomBytes(3).toString('hex');
const NAMES = { hanako: `e2e-${run}-h`, taro: `e2e-${run}-t` };
const ok = (name, detail = '') => console.log(`OK  ${name}${detail ? `: ${detail}` : ''}`);

let id = 0;
async function rpc(url, token, method, params = {}, version = '2025-11-25') {
  const modern = version === '2026-07-28';
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': version };
  if (token) headers.authorization = `Bearer ${token}`;
  if (modern) {
    headers['mcp-method'] = method;
    const name = params.name ?? params.uri;
    if (name) headers['mcp-name'] = name;
    params = { ...params, _meta: { 'io.modelcontextprotocol/protocolVersion': version, 'io.modelcontextprotocol/clientInfo': { name: 'e2e', version: '0' }, 'io.modelcontextprotocol/clientCapabilities': {} } };
  }
  const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) });
  const text = await res.text();
  const data = text.startsWith('{') ? text : text.split('\n').filter((l) => l.startsWith('data:')).at(-1)?.slice(5);
  let body; try { body = JSON.parse(data); } catch { body = text; }
  return { status: res.status, headers: res.headers, body };
}

// 1. 未ログインの応答と、認証サーバーの案内
const anon = await rpc(MCP, undefined, 'tools/list');
assert.equal(anon.status, 401);
const prmUrl = anon.headers.get('www-authenticate').match(/resource_metadata="([^"]+)"/)[1];
const prm = await (await fetch(prmUrl)).json();
assert.equal(prm.resource, MCP);
assert.deepEqual(prm.authorization_servers, [AUTH]);
ok('未ログインは 401、案内先を取得', JSON.stringify(prm));
const as = await (await fetch(`${prm.authorization_servers[0].replace(/\/$/, '')}/.well-known/oauth-authorization-server`)).json();
assert.equal(as.issuer, AUTH);
assert.equal(as.client_id_metadata_document_supported, true);
assert.ok(as.token_endpoint_auth_methods_supported.includes('none'));
assert.ok(as.code_challenge_methods_supported.includes('S256'));
ok('認証サーバーが Claude の接続条件を満たす');
assert.equal((await rpc(DIRECT + 'mcp', undefined, 'tools/list')).status, 401);
ok('Gateway を通さない直接の呼び出しも、トークンなしなら拒否');
assert.equal((await rpc(GATEWAY, undefined, 'tools/list')).status, 401);
ok('独自ドメインを通さない Gateway の呼び出しも、トークンなしなら拒否');

const callback = createServer((_q, r) => r.end('done')).listen(8976, '127.0.0.1');
const browser = await chromium.launch();
async function person() {
  const context = await browser.newContext();
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  await cdp.send('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
  return page;
}
/** 口座開設の 3 段階。順番を飛ばした要求が拒否されることも確かめる */
async function openAccount(page, name, registered = false) {
  const skip = (step) => page.evaluate(async (u) => (await fetch(u, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, `${new URL(page.url()).pathname}/${step}`);
  assert.deepEqual([await skip('identify'), await skip('options'), await skip('verify')], [409, 409, 409]);
  await page.click('#s1 button');
  await page.getByText('試験用の名前を、半角の').waitFor();
  await page.fill('[name=testName]', name.toUpperCase());
  await page.click('#s1 button');
  await page.getByText('取引の目的を選んでください。').waitFor();
  const gap = await page.evaluate(() => document.querySelector('main').getBoundingClientRect().bottom - document.querySelector('#msg').getBoundingClientRect().bottom);
  assert.ok(gap >= 16, `知らせの枠の下の余白 ${gap}px`);
  await page.selectOption('[name=purpose]', '生計費の決済');
  await page.selectOption('[name=occupation]', '会社員・団体職員');
  await page.check('[name=notPep]');
  await page.click('#s1 button');
  await page.locator('#s2').waitFor();
  assert.deepEqual([await skip('options'), await skip('verify')], [409, 409]);
  await page.click('#ic');
  await page.locator('#s3').waitFor();
  assert.equal(await page.locator('#testName').innerText(), name);
  assert.equal(await page.locator('#finish').innerText(), registered ? '口座を開設して接続' : 'パスキーを登録して口座を開設');
  await page.click('#finish');
}
async function authorize(page, verifier) {
  const q = new URLSearchParams({ client_id: 'gekko-e2e', response_type: 'code', redirect_uri: REDIRECT, scope: 'bank', resource: MCP, state: 's', code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256' });
  await page.goto(`${as.authorization_endpoint}?${q}`);
}
async function connect(page, how, name) {
  const verifier = randomBytes(32).toString('base64url');
  await authorize(page, verifier);
  if (how === 'open') { await page.click('#open'); await page.waitForURL('**/open'); await openAccount(page, name); }
  else await page.click('#login');
  if (how === 'login-open') { await page.waitForURL('**/open'); await openAccount(page, name, true); }
  try { await page.waitForURL(`${REDIRECT}*`, { timeout: 15000 }); }
  catch (e) { console.error('画面:', page.url(), await page.locator('body').innerText()); throw e; }
  const cb = new URL(page.url()).searchParams;
  assert.ok(cb.get('code'), cb.toString());
  const token = async (body) => {
    const r = await fetch(as.token_endpoint, { method: 'POST', body: new URLSearchParams({ client_id: 'gekko-e2e', ...body }) });
    const j = await r.json(); assert.equal(r.status, 200, JSON.stringify(j)); return j;
  };
  const t = await token({ grant_type: 'authorization_code', code: cb.get('code'), redirect_uri: REDIRECT, code_verifier: verifier, resource: MCP });
  assert.ok(t.refresh_token);
  return (await token({ grant_type: 'refresh_token', refresh_token: t.refresh_token, resource: MCP })).access_token;
}
try {
  const [hanako, taro] = await Promise.all([person(), person()]);
  const [first, tokenT] = await Promise.all([connect(hanako, 'open', NAMES.hanako), connect(taro, 'open', NAMES.taro)]);
  ok('口座開設（申告、模擬の本人確認、パスキー）、接続、トークンの更新。順番を飛ばすと拒否');
  await hanako.context().clearCookies();
  const token = await connect(hanako, 'login');
  const sub = (t) => JSON.parse(Buffer.from(t.split('.')[1], 'base64url')).sub;
  assert.equal(sub(token), sub(first));
  ok('2 回目は同じパスキーでログイン');
  // 同じ名前での二重の開設。パスキーを作る前に止まり、案内からログインできる
  await hanako.context().clearCookies();
  await authorize(hanako, 'x'.repeat(43));
  await hanako.click('#open'); await hanako.waitForURL('**/open');
  await hanako.fill('[name=testName]', NAMES.hanako);
  await hanako.selectOption('[name=purpose]', '生計費の決済'); await hanako.selectOption('[name=occupation]', '会社員・団体職員'); await hanako.check('[name=notPep]');
  await hanako.click('#s1 button');
  await hanako.getByText('の口座はすでにあります').waitFor();
  assert.equal(await hanako.locator('#s2').isVisible(), false);
  assert.equal((await passkeysOf(sub(first))).length, 1);
  await hanako.getByText('ログインに戻る', { exact: false }).first().waitFor();
  await hanako.click('#s1 a.button'); await hanako.click('#login'); await hanako.waitForURL(`${REDIRECT}*`);
  ok('同じ名前の二重の開設は、パスキーを作る前に止まり、ログインに戻れる');

  // 2. 画面のメタデータが Gateway を通って届くか
  for (const v of ['2025-11-25', '2026-07-28']) {
    const l = await rpc(MCP, token, 'tools/list', {}, v);
    assert.equal(l.status, 200, JSON.stringify(l.body));
    const tools = Object.fromEntries(l.body.result.tools.map((t) => [t.name, t]));
    assert.deepEqual(Object.keys(tools).sort(), ['get_balance', 'get_transfer_status', 'list_transactions', 'prepare_transfer', 'read_transactions']);
    assert.equal(tools.read_transactions._meta?.ui, undefined);
    for (const [name, uri] of [['get_balance', 'ui://gekko/balance.html'], ['list_transactions', 'ui://gekko/transactions.html']]) {
      assert.equal(tools[name]._meta.ui.resourceUri, uri);
      assert.equal(tools[name].annotations.readOnlyHint, true);
      const page = (await rpc(MCP, token, 'resources/read', { uri }, v)).body.result?.contents[0];
      assert.equal(page?.mimeType, 'text/html;profile=mcp-app');
      assert.match(page.text, /ゲッコー銀行（ダミー）/);
    }
    assert.equal(tools.prepare_transfer._meta.ui.resourceUri, 'ui://gekko/probe.html');
    assert.deepEqual(tools.get_transfer_status._meta.ui.visibility, ['app']);
    const r = await rpc(MCP, token, 'resources/read', { uri: 'ui://gekko/probe.html' }, v);
    const c = r.body.result?.contents[0];
    assert.equal(c?.mimeType, 'text/html;profile=mcp-app', JSON.stringify(r.body).slice(0, 400));
    assert.deepEqual(c._meta.ui.csp.frameDomains, [AUTH]);
    ok(`MCP ${v}: ツール名、_meta.ui、画面が欠けずに届く`, `${c.text.length} 文字`);
  }
  const d = await rpc(MCP, token, 'server/discover', {}, '2026-07-28');
  assert.ok(d.body.result?.supportedVersions.includes('2026-07-28'), JSON.stringify(d.body));
  assert.equal(d.body.result.capabilities.tools.listChanged, false);
  const listen = await rpc(MCP, token, 'subscriptions/listen', { notifications: { toolsListChanged: true } }, '2026-07-28');
  assert.equal(listen.status, 200, JSON.stringify(listen.body));
  assert.match(listen.body.error?.message ?? '', /limit/i);
  ok('server/discover。購読は、待たせずに断る', d.body.result.supportedVersions.join(', '));

  // 3. 残高と明細
  const call = async (t, name, args) => (await rpc(MCP, t, 'tools/call', { name, arguments: args })).body.result;
  const account = async (t) => {
    const b = await call(t, 'get_balance', {});
    const newest = await call(t, 'list_transactions', {});
    const months = newest.structuredContent.months;
    const all = await Promise.all(months.map((month) => call(t, 'list_transactions', { month })));
    return { b: b.structuredContent, text: JSON.stringify([b, newest, all]), months, lines: all.reverse().flatMap((x) => x.structuredContent.lines) };
  };
  const [h, o] = await Promise.all([account(token), account(tokenT)]);
  for (const [a, t] of [[h, token], [o, tokenT]]) {
    const { Item: secret } = await db.send(new GetCommand({ TableName: TABLE, Key: { pk: `USER#${sub(t)}`, sk: 'ACCOUNT' } }));
    for (const x of [secret.number, secret.accountId, secret.person.name, secret.person.address]) assert.ok(x && !a.text.includes(x), x);
    assert.equal(a.b.last4, secret.number.slice(-4));
    assert.equal(a.months.length, 4);
    assert.ok(a.lines.length > 50, `${a.lines.length} 件`);
    assert.equal(a.lines.reduce((s, l) => s + l.amount, 0), a.b.balance);
    assert.equal(a.lines[0].balance, a.b.balance);
  }
  assert.notDeepEqual(h.lines, o.lines);
  ok('残高と明細の合計が一致。氏名、住所、口座番号の全桁は返らない', `${h.lines.length} 件、末尾 ${h.b.last4} と ${o.b.last4}`);
  const out1 = (await call(token, 'list_transactions', { month: h.months[1], direction: 'out' })).structuredContent.lines;
  assert.ok(out1.length && out1.every((l) => l.amount < 0));
  assert.equal((await call(token, 'list_transactions', { month: '2020-01' })).isError, true);
  ok('出金だけの絞り込みと、範囲外の月の拒否');
  const read = await call(token, 'read_transactions', { month: h.months[1], direction: 'out' });
  const top = {};
  for (const l of out1) top[l.category] = (top[l.category] ?? 0) - l.amount;
  const [category, most] = Object.entries(top).sort((x, y) => y[1] - x[1])[0];
  assert.ok(read.content[0].text.includes(`（多い順）: ${category} ${most.toLocaleString('ja-JP')}円`), read.content[0].text.slice(0, 300));
  assert.equal(read.structuredContent, undefined);
  ok('画面を出さずに、分類ごとの合計を文字で返す', `${category} ${most}円`);

  // 4. 承認
  const tr = (await call(token, 'prepare_transfer', { payee: '星野 太郎', amount: 3000 })).structuredContent;
  const status = async () => (await call(token, 'get_transfer_status', { id: tr.id })).structuredContent.status;
  assert.equal(await status(), 'PENDING');
  assert.equal((await call(tokenT, 'get_transfer_status', { id: tr.id })).isError, true);
  ok('他人の振込は見えない');
  const forged = await fetch(`${tr.approveUrl}/verify`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.ok(forged.status >= 400);
  // ブラウザ側の絞り込みを外し、別人の署名を実際にサーバーへ送る
  await taro.route('**/approve/*/options', async (r) => {
    const res = await r.fetch(); const o = await res.json(); delete o.allowCredentials;
    await r.fulfill({ response: res, json: o });
  });
  const rejected = taro.waitForResponse((r) => r.url().endsWith('/verify'));
  await taro.goto(tr.approveUrl); await taro.click('#ok');
  assert.equal((await rejected).status(), 403);
  await taro.waitForFunction(() => document.querySelector('#msg').textContent !== '');
  assert.equal(await status(), 'PENDING');
  ok('署名なし、別人のパスキーでは承認されない', await taro.locator('#msg').innerText());
  await hanako.goto(tr.approveUrl);
  assert.match(await hanako.locator('section').innerText(), /星野 太郎[\s\S]*3,000円/);
  await hanako.click('#ok'); await hanako.getByText('承認しました').waitFor();
  assert.equal(await status(), 'APPROVED');
  assert.ok(await hanako.getByRole('button', { name: 'このタブを閉じる' }).isVisible());
  assert.equal((await hanako.goto(tr.approveUrl)).status(), 409);
  ok('本人のパスキーで承認され、2 回目は使えない');
  // claude.ai と同じく、リンクから新しいタブで開いて閉じる
  const t2 = (await call(token, 'prepare_transfer', { payee: '星野 太郎', amount: 100 })).structuredContent;
  const opener = await hanako.context().newPage();
  await opener.goto(`${AUTH}/embed-probe`);
  const [tab] = await Promise.all([opener.waitForEvent('popup'), opener.evaluate((u) => { window.open(u, '_blank'); }, t2.approveUrl)]);
  const closed = tab.waitForEvent('close');
  await tab.getByRole('button', { name: '承認せずに閉じる' }).click();
  await closed;
  assert.equal((await call(token, 'get_transfer_status', { id: t2.id })).structuredContent.status, 'PENDING');
  ok('承認せずに閉じられ、振込は承認待ちのまま');

  // 5. 段階 0 でパスキーだけを登録した人。この試験で作った口座の記録を消して、同じ状態を作る
  await db.send(new DeleteCommand({ TableName: TABLE, Key: { pk: `USER#${sub(tokenT)}`, sk: 'ACCOUNT' } }));
  const none = await call(tokenT, 'get_balance', {});
  assert.equal(none.isError, true);
  assert.match(none.content[0].text, /もう一度接続/);
  await taro.context().clearCookies();
  const again = await connect(taro, 'login-open', NAMES.taro);
  assert.equal(sub(again), sub(tokenT));
  assert.ok((await call(again, 'get_balance', {})).structuredContent.balance > 0);
  ok('口座のない登録済みの人は、案内に従ってつなぎ直すと口座を開設できる');
  console.log('すべて成功');
} finally {
  await browser.close(); callback.close();
  // この試験で作った口座だけを、名前から引いて消す
  for (const name of Object.values(NAMES)) {
    const { Item } = await db.send(new GetCommand({ TableName: TABLE, Key: { pk: `TESTNAME#${name}`, sk: 'META' }, ConsistentRead: true }));
    if (Item) console.log('後片付け', name, JSON.stringify(await removeUser(Item.userId)));
  }
}
