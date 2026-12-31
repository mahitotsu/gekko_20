/** 公開した環境の通し試験。仮想のパスキーを使い、口座開設 → 残高・明細 → 振込の用意 → 承認 → AI 用カードでの買い物 → 2 つの銀行の間の振込 を実際の AWS に対して通す */
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DeleteCommand, DynamoDBDocumentClient, GetCommand, paginateScan } from '@aws-sdk/lib-dynamodb';
import { chromium } from '@playwright/test';
import { BANKS, passkeysOf, removeUsers } from './accounts.mjs';

const outputs = JSON.parse(await readFile(new URL('../infra/outputs.json', import.meta.url), 'utf8'));
const out = outputs.GekkoBank, SHOP = outputs.KokageMarket.ConnectorUrl;
const { ConnectorUrl: MCP, AuthUrl: AUTH, McpDirectUrl: DIRECT, GatewayDirectUrl: GATEWAY, BankTableName: TABLE, AuthTableName: AUTH_TABLE } = out;
const REDIRECT = 'http://127.0.0.1:8976/callback';
const db = DynamoDBDocumentClient.from(new DynamoDBClient({ region: 'ap-northeast-1' }));
const run = randomBytes(3).toString('hex');
const NAMES = { hanako: `e2e-${run}-h`, taro: `e2e-${run}-t` };
const ok = (name, detail = '') => console.log(`OK  ${name}${detail ? `: ${detail}` : ''}`);

let id = 0;
async function rpc(url, token, method, params = {}, version = '2025-11-25', capabilities = {}) {
  const modern = version === '2026-07-28';
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': version };
  if (token) headers.authorization = `Bearer ${token}`;
  if (modern) {
    headers['mcp-method'] = method;
    const name = params.name ?? params.uri;
    if (name) headers['mcp-name'] = name;
    params = { ...params, _meta: { 'io.modelcontextprotocol/protocolVersion': version, 'io.modelcontextprotocol/clientInfo': { name: 'e2e', version: '0' }, 'io.modelcontextprotocol/clientCapabilities': capabilities } };
  }
  const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) });
  const text = await res.text();
  const data = text.startsWith('{') ? text : text.split('\n').filter((l) => l.startsWith('data:')).at(-1)?.slice(5);
  let body; try { body = JSON.parse(data); } catch { body = text; }
  return { status: res.status, headers: res.headers, body };
}

/** 公開中のツールとして保存した定義と、本当に公開中の定義が同じか。違えば、npm run tools -- --save を忘れている */
const samePublished = async (file, tools) => assert.deepEqual(JSON.parse(JSON.stringify(tools).replace(/\.[0-9a-f]{10}\.html/g, '.html')), JSON.parse(await readFile(new URL(`../apps/${file}`, import.meta.url), 'utf8')), `${file} が公開中の定義と違う`);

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

const GEKKO = { MCP, as }, U = outputs.UminekoBank;
const UMINEKO = { MCP: U.ConnectorUrl, as: await (await fetch(`${U.AuthUrl}/.well-known/oauth-authorization-server`)).json() };
const NETWORK = outputs.TsukikagePay.NetworkUrl;
assert.equal(UMINEKO.as.issuer, U.AuthUrl);

const callback = createServer((_q, r) => r.end('done')).listen(8976, '127.0.0.1');
const browser = await chromium.launch();
/** 仮想のパスキーは窓ごとに要る。from があれば、その窓のパスキーを移す */
const keys = new Map();
async function addKeys(page, from) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
  keys.set(page, { cdp, authenticatorId });
  if (!from) return;
  const old = keys.get(from);
  const { credentials } = await old.cdp.send('WebAuthn.getCredentials', { authenticatorId: old.authenticatorId });
  for (const credential of credentials) await cdp.send('WebAuthn.addCredential', { authenticatorId, credential });
}
async function person() {
  const page = await (await browser.newContext()).newPage();
  await addKeys(page);
  return page;
}
/** 口座開設の 3 段階。順番を飛ばした要求が拒否されることも確かめる */
async function openAccount(page, name, registered = false) {
  const skip = (step) => page.evaluate(async (u) => (await fetch(u, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, `${new URL(page.url()).pathname}/${step}`);
  assert.deepEqual([await skip('identify'), await skip('options'), await skip('verify')], [409, 409, 409]);
  assert.match(await page.locator('.bar').innerText(), /^(ゲッコー|うみねこ)銀行\s+ダミー（実在しません）$/);
  assert.doesNotMatch(await page.locator('body').innerText(), /=>|<\/?[a-z]|\$\{/);
  await page.click('#s1 button');
  await page.getByText('試験用の名前を、半角の').waitFor();
  await page.fill('[name=testName]', name.toUpperCase());
  await page.click('#s1 button');
  await page.getByText('取引の目的を選んでください。').waitFor();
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
async function authorize(page, verifier, { MCP, as } = GEKKO) {
  const q = new URLSearchParams({ client_id: 'gekko-e2e', response_type: 'code', redirect_uri: REDIRECT, scope: 'bank', resource: MCP, state: 's', code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256' });
  await page.goto(`${as.authorization_endpoint}?${q}`);
}
async function connect(page, how, name, bank = GEKKO) {
  const { MCP, as } = bank;
  const verifier = randomBytes(32).toString('base64url');
  await authorize(page, verifier, bank);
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
    if (v === '2026-07-28') await samePublished('bank/published-tools.gekko.json', l.body.result.tools);
    const tools = Object.fromEntries(l.body.result.tools.map((t) => [t.name, t]));
    assert.deepEqual(Object.keys(tools).sort(), ['ask_ai_card', 'ask_transfer', 'cancel_ai_card', 'cancel_payment', 'cancel_report', 'cancel_transfer', 'change_card', 'close_ai_card', 'find_payees', 'get_account_number', 'get_ai_card', 'get_balance', 'get_card_state', 'get_payment_state', 'get_receiving_account', 'get_report_state', 'get_reports', 'get_transfer', 'issue_card_number', 'list_transactions', 'look_up_transaction', 'open_case', 'prepare_ai_card', 'prepare_card_resume', 'prepare_report', 'prepare_transfer', 'read_guide', 'read_transactions', 'stop_ai_card', 'submit_report', 'withdraw_report']);
    for (const n of ['read_guide', 'read_transactions', 'find_payees', 'get_receiving_account', 'ask_transfer', 'ask_ai_card', 'stop_ai_card', 'close_ai_card', 'look_up_transaction', 'withdraw_report']) assert.equal(tools[n]._meta?.ui, undefined);
    for (const n of ['get_transfer', 'cancel_transfer', 'get_account_number', 'get_card_state', 'cancel_ai_card', 'prepare_card_resume', 'change_card', 'get_payment_state', 'cancel_payment', 'get_report_state', 'submit_report', 'cancel_report']) assert.deepEqual(tools[n]._meta.ui.visibility, ['app']);
    assert.equal(tools.prepare_transfer.annotations.readOnlyHint, false);
    assert.match(tools.prepare_transfer.description, /予約や日付の指定はできない/);
    let size = 0;
    for (const [name, file] of [['get_balance', 'balance'], ['list_transactions', 'transactions'], ['prepare_transfer', 'transfer'], ['prepare_ai_card', 'ai-card'], ['issue_card_number', 'payment'], ['prepare_report', 'report'], ['open_case', 'case']]) {
      const uri = tools[name]._meta.ui.resourceUri;
      assert.match(uri, new RegExp(`^ui://gekko/${file}\\.[0-9a-f]{10}\\.html$`));
      const page = (await rpc(MCP, token, 'resources/read', { uri }, v)).body.result?.contents[0];
      assert.equal(page?.mimeType, 'text/html;profile=mcp-app');
      assert.match(page.text, /ゲッコー銀行（ダミー）/);
      assert.equal(page._meta.ui.domain, `${createHash('sha256').update(MCP).digest('hex').slice(0, 32)}.claudemcpcontent.com`);
      // 前の版の URI でも、今の画面を返す
      assert.equal((await rpc(MCP, token, 'resources/read', { uri: `ui://gekko/${file}.html` }, v)).body.result?.contents[0].text, page.text);
      size += page.text.length;
    }
    ok(`MCP ${v}: ツール名、_meta.ui、画面が欠けずに届く`, `画面 7 種類、${size} 文字`);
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
    const own = (await call(t, 'get_account_number', {})).structuredContent; // 画面だけが呼ぶ
    assert.deepEqual([own.number, own.branch.code], [secret.number, secret.branch]); assert.match(own.branch.name, /支店$/);
    assert.equal(a.months.length, 4);
    assert.ok(a.lines.length > 50, `${a.lines.length} 件`);
    assert.equal(a.lines.reduce((s, l) => s + l.amount, 0), a.b.balance);
    assert.equal(a.lines[0].balance, a.b.balance);
    assert.equal(a.b.days.at(-1).balance, a.b.balance);
    assert.ok(a.b.days.length >= 29 && a.b.days.length <= 32);
  }
  assert.notDeepEqual(h.lines, o.lines);
  ok('残高と明細の合計が一致。氏名、住所、口座番号の全桁は、Claude が呼ぶツールからは返らない', `${h.lines.length} 件、末尾 ${h.b.last4} と ${o.b.last4}`);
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

  // 4. 振込。花子から太郎へ
  const numberOf = async (t) => (await db.send(new GetCommand({ TableName: TABLE, Key: { pk: `USER#${sub(t)}`, sk: 'ACCOUNT' } }))).Item;
  const [{ number: numberH, branch: branchH }, { number: numberT, branch: branchT }] = await Promise.all([numberOf(token), numberOf(tokenT)]);
  for (const x of [branchH, branchT]) assert.match(x, /^10[123]$/);
  const [balH, balT] = [h.b.balance, o.b.balance];
  const balanceNow = async (t) => (await call(t, 'get_balance', {})).structuredContent.balance;
  const listed = await call(token, 'find_payees', {});
  assert.match(listed.content[0].text, /payee-[0-9a-f]{16} 星野 太郎（みかづき銀行 ほしぞら支店 末尾 1834）/);
  // 質問フォーム。対応を伝えてこない相手には出さず、文字で聞いてもらう
  const form = { elicitation: { form: {} } };
  const ask = async (args = {}, more = {}, capabilities = form, version = '2026-07-28') => (await rpc(MCP, token, 'tools/call', { name: 'ask_transfer', arguments: args, ...more }, version, capabilities)).body.result;
  const accept = (key, content) => ({ inputResponses: { [key]: { action: 'accept', content } } });
  for (const r of [await ask({}, {}, {}), await ask({}, {}, { elicitation: { url: {} } }), await ask({}, {}, {}, '2025-11-25')]) assert.match(r.content[0].text, /質問フォームを出せない[\s\S]*星野 太郎/);
  const asked = await ask();
  assert.equal(asked.resultType, 'input_required', JSON.stringify(asked));
  const { payee, amount: yenField } = asked.inputRequests.transfer.params.requestedSchema.properties;
  assert.deepEqual([payee.oneOf.length, payee.oneOf.at(-1).title, yenField.type, yenField.maximum], [4, 'ほかの相手（下の欄に銀行、支店番号、口座番号を入力）', 'integer', 1_000_000]);
  assert.equal(payee.oneOf[0].title, '星野 太郎（みかづき銀行 ほしぞら支店（301） 2051834）');
  const hoshino = payee.oneOf[0].const;
  assert.match((await ask({ payeeId: hoshino })).inputRequests.transfer.params.message, /みかづき銀行 ほしぞら支店（301） 2051834/);
  assert.match((await ask({}, accept('transfer', { payee: hoshino, amount: 1200 }))).content[0].text, new RegExp(`${hoshino} 星野 太郎.*1,200円`));
  // 分かっていることは聞き直さない
  const fields = (r) => Object.keys(r.inputRequests.transfer.params.requestedSchema.properties);
  assert.deepEqual([fields(await ask({ payeeId: hoshino })), fields(await ask({ amount: 1200 }))], [['amount'], ['payee', 'bank', 'branch', 'number']]);
  assert.match((await ask({ payeeId: hoshino }, accept('transfer', { amount: 800 }))).content[0].text, /星野 太郎.*800円/);
  assert.match((await ask({ amount: 700 }, accept('transfer', { payee: hoshino }))).content[0].text, /星野 太郎.*700円/);
  assert.match((await ask({ payeeId: hoshino, amount: 600 })).content[0].text, /星野 太郎.*600円/);
  ok('質問フォームが、足りないことだけを聞く。フォームのない相手には、候補を文字で返す');
  const second1 = await ask({}, accept('transfer', { payee: 'other', amount: 900 }));
  assert.deepEqual([second1.resultType, Object.keys(second1.inputRequests.account.params.requestedSchema.properties)], ['input_required', ['bank', 'branch', 'number']]);
  const state2 = { requestState: second1.requestState };
  const entered = await ask({}, { ...state2, ...accept('account', { bank: 'ゲッコー銀行', branch: branchT, number: numberT }) });
  assert.match(entered.content[0].text, /payee-[0-9a-f]{16} .*900円/);
  // 1 つ目のフォームに口座も書いてあれば、聞き直さない
  assert.equal((await ask({ amount: 900 }, accept('transfer', { payee: 'other', bank: 'ゲッコー銀行', branch: branchT, number: numberT }))).content[0].text, entered.content[0].text);
  assert.match((await ask({ amount: 900 }, accept('transfer', { payee: hoshino, number: numberT }))).content[0].text, /どちらに振り込むか/);
  const viaForm = (await call(token, 'prepare_transfer', { payeeId: entered.content[0].text.match(/payee-[0-9a-f]{16}/)[0], amount: 900 })).structuredContent;
  assert.deepEqual([viaForm.last4, viaForm.amount, viaForm.first, viaForm.status], [numberT.slice(-4), 900, true, 'PENDING']);
  ok('「ほかの相手」は、同じフォームか 2 つ目のフォームで口座を聞き、番号の全桁を返さずに、初めての相手として用意できる');
  for (const [r, want] of [
    [await ask({}, accept('transfer', { payee: 'payee-x', amount: 1200 })), /正しくなかった/], [await ask({}, accept('transfer', { payee: hoshino, amount: 1_000_001 })), /正しくなかった/],
    [await ask({}, { requestState: '99999999', ...accept('account', { bank: 'みかづき銀行', branch: '301', number: '1234567' }) }), /正しくなかった/], [await ask({}, accept('account', { bank: 'みかづき銀行', branch: '301', number: '1234567' })), /正しくなかった/],
    [await ask({}, { ...state2, ...accept('account', { bank: 'みかづき銀行', branch: '301', number: '12' }) }), /7 桁/], [await ask({}, { ...state2, ...accept('account', { bank: 'ゲッコー銀行', branch: branchH, number: numberH }) }), /ご自分の口座/],
    [await ask({}, { inputResponses: { transfer: { action: 'decline' } } }), /一度だけ聞く/], [await ask({}, { inputResponses: { transfer: { action: 'cancel' } } }), /答えがないまま閉じた/],
    [await ask({}, { ...state2, inputResponses: { account: { action: 'cancel' } } }), /答えがないまま閉じた/],
  ]) { assert.match(r.content[0].text, want); assert.match(r.content[0].text, /まだ用意していない/); }
  assert.equal(await balanceNow(token), balH);
  ok('正しくない答え、断り、時間切れでは、何も用意せず、残高も変わらない');
  const first1 = await call(token, 'prepare_transfer', { bank: 'ゲッコー銀行', branchCode: branchT, accountNumber: numberT, amount: 5000 });
  const made = await call(token, 'prepare_transfer', { bank: 'ゲッコー銀行', branchCode: branchT, accountNumber: numberT, amount: 3000 });
  // Claude が受け取る文字に、口座番号の全桁と承認の URL を出さない
  for (const r of [listed, entered, first1, made]) for (const x of [numberH, numberT, '/approve/']) assert.ok(!JSON.stringify(r).includes(x), x);
  const tr = made.structuredContent;
  const state = async (id = tr.id, t = token) => (await call(t, 'get_transfer', { id })).structuredContent;
  assert.deepEqual([tr.amount, tr.last4, tr.balanceAfter, tr.first], [3000, numberT.slice(-4), balH - 3000, true]);
  assert.equal((await state()).status, 'PENDING');
  assert.equal((await state(first1.structuredContent.id)).status, 'SUPERSEDED');
  assert.equal(await balanceNow(token), balH);
  ok('振込を用意しても、お金は動かない。作り直すと、前の振込は使えなくなる');
  const { approveUrl, number, fromNumber } = await state();
  assert.deepEqual([number, fromNumber], [numberT, numberH]); // 画面だけが呼ぶツールは、照らし合わせるための全桁を返す
  for (const name of ['get_transfer', 'cancel_transfer']) assert.equal((await call(tokenT, name, { id: tr.id })).isError, true);
  assert.equal((await state()).status, 'PENDING');
  ok('他人の振込は、見ることも取り消すこともできない');
  for (const args of [{ bank: 'ゲッコー銀行', branchCode: branchH, accountNumber: numberH, amount: 1 }, { bank: 'みかづき銀行', branchCode: '301', accountNumber: '1234567', amount: 1_000_001 }, { bank: 'みかづき銀行', amount: 1 }, { payeeId: 'payee-x', amount: 1 }]) {
    const r = await rpc(MCP, token, 'tools/call', { name: 'prepare_transfer', arguments: args });
    assert.ok(r.body.error || r.body.result.isError, JSON.stringify(r.body));
  }
  assert.equal((await state()).status, 'PENDING');
  ok('自分の口座、上限超え、足りない指定、知らない目印は断る');
  const forged = await fetch(`${approveUrl}/verify`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.ok(forged.status >= 400);
  assert.equal((await fetch(`${AUTH}/approve/${first1.structuredContent.id}`)).status, 409);
  // ブラウザ側の絞り込みを外し、別人の署名を実際にサーバーへ送る
  await taro.route('**/approve/*/options', async (r) => {
    const res = await r.fetch(); const o = await res.json(); delete o.allowCredentials;
    await r.fulfill({ response: res, json: o });
  });
  const rejected = taro.waitForResponse((r) => r.url().endsWith('/verify'));
  await taro.goto(approveUrl); await taro.click('#ok');
  assert.equal((await rejected).status(), 403);
  await taro.waitForFunction(() => document.querySelector('#msg').textContent !== '');
  assert.equal((await state()).status, 'PENDING');
  assert.equal(await balanceNow(token), balH);
  ok('署名なし、別人のパスキー、作り直す前の承認ページでは動かない', await taro.locator('#msg').innerText());
  await hanako.goto(approveUrl);
  /** 承認の前と後の画面に、相手と自分の口座番号が全桁で出て、省略がないこと */
  const inFull = async (page, box, amount, label) => {
    const text = await page.locator(box).innerText();
    assert.match(text, new RegExp(`${amount}[\\s\\S]*ゲッコー銀行 .+支店（${branchT}） ${numberT}[\\s\\S]*支店（${branchH}） 普通預金\\s${numberH}`));
    assert.doesNotMatch(text, /(…|末尾)\s*\d/);
    if (process.argv[2]) await page.screenshot({ path: `${process.argv[2]}/live-${label}.png` });
  };
  await inFull(hanako, '.app', '3,000', 'approve');
  const signed = hanako.waitForRequest((r) => r.url().endsWith('/verify'));
  await hanako.click('#ok'); await hanako.getByRole('heading', { name: '振り込みました' }).waitFor();
  await inFull(hanako, '.app', '3,000', 'approve-done');
  const done = await state();
  assert.deepEqual([done.status, done.balanceAfter, done.approveUrl], ['DONE', balH - 3000, undefined]);
  assert.deepEqual([await balanceNow(token), await balanceNow(tokenT)], [balH - 3000, balT + 3000]);
  ok('本人のパスキーで承認すると、花子の残高が減り、太郎の口座に入る', `${balH} → ${balH - 3000}、${balT} → ${balT + 3000}`);
  const top1 = async (t, direction) => (await call(t, 'list_transactions', { direction })).structuredContent.lines[0];
  const [outLine, inLine] = [await top1(token, 'out'), await top1(tokenT, 'in')];
  assert.deepEqual([outLine.amount, outLine.category, inLine.amount, inLine.category], [-3000, '振込', 3000, '振込']);
  assert.match(outLine.description, /^振込 /);
  ok('両者の明細に、相手の名前で載る', `${outLine.description} / ${inLine.description}`);
  const replay = await fetch(`${approveUrl}/verify`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: (await signed).postData() });
  assert.equal(replay.status, 409);
  assert.equal((await hanako.goto(approveUrl)).status(), 409);
  assert.equal((await call(token, 'cancel_transfer', { id: tr.id })).structuredContent.status, 'DONE');
  assert.equal(await balanceNow(token), balH - 3000);
  ok('同じ署名の再送、承認ページの再利用、済んだ振込の取り消しは効かない');
  // 過去の相手を選んでもう一度。claude.ai と同じく、リンクから新しいタブで開いて閉じる
  const again1 = (await call(token, 'find_payees', {})).content[0].text.split('\n').slice(1);
  assert.equal(again1.length, 4);
  assert.ok(again1[0].includes(`末尾 ${numberT.slice(-4)}`), again1[0]);
  const t2 = (await call(token, 'prepare_transfer', { payeeId: again1[0].split(' ')[0], amount: 100 })).structuredContent;
  assert.equal(t2.first, false);
  const opener = await hanako.context().newPage();
  await opener.goto(`${AUTH}/assets/logo.svg`);
  const url2 = (await state(t2.id)).approveUrl;
  const [tab] = await Promise.all([opener.waitForEvent('popup'), opener.evaluate((u) => { window.open(u, '_blank'); }, url2)]);
  const closed = tab.waitForEvent('close');
  // 押した返事より先にタブが閉じることがある。押せたかは、閉じたことで確かめる
  await Promise.all([closed, tab.getByRole('button', { name: '承認せずに閉じる' }).click().catch((e) => { if (!tab.isClosed()) throw e; })]);
  assert.equal((await state(t2.id)).status, 'PENDING');
  assert.equal((await call(token, 'cancel_transfer', { id: t2.id })).structuredContent.status, 'CANCELLED');
  assert.equal((await fetch(url2)).status, 409);
  ok('承認せずに閉じても動かず、取り消すと承認ページも使えなくなる');

  // 5. 会話の横に置く「スマホ」の小窓
  const nextOf = (page) => page.evaluate(async () => { const r = await fetch('/phone/next', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }); return { status: r.status, ...(await r.json()) }; });
  const prepare = async (amount) => (await call(token, 'prepare_transfer', { bank: 'ゲッコー銀行', branchCode: branchT, accountNumber: numberT, amount })).structuredContent;
  await hanako.goto(`${AUTH}/phone`);
  const [phone] = await Promise.all([hanako.waitForEvent('popup'), hanako.click('#start')]);
  await phone.waitForLoadState();
  assert.equal(await phone.evaluate(() => innerWidth), 420);
  assert.equal((await nextOf(phone)).status, 401);
  const waiting = (page) => page.getByRole('heading', { name: '承認の通知を待っています' }).waitFor();
  /** 端末を登録し、Cookie を返す。途中では、まだ登録されていないことも確かめる */
  const register = async (page, replaces) => {
    await page.click('#register');
    await page.getByRole('heading', { name: '本人確認（模擬）' }).waitFor();
    assert.equal(await page.locator('#replaces').isVisible(), replaces);
    await page.click('#ic');
    await page.getByText('この端末を登録しました。').waitFor();
    return (await page.context().cookies(AUTH)).find((c) => c.name === '__Host-gekko-device');
  };
  await addKeys(phone, hanako);
  const skipped = await phone.evaluate(async () => Promise.all(['verify', 'identify'].map(async (s) => (await fetch(`/phone/register/${s}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ challenge: 'x', ticket: 'x' }) })).status)));
  assert.deepEqual(skipped, [400, 400]);
  const cookie = await register(phone, false);
  assert.deepEqual([cookie.httpOnly, cookie.secure, cookie.sameSite], [true, true, 'Lax']);
  assert.ok(cookie.expires > Date.now() / 1000 + 390 * 86400);
  const { Item: device } = await db.send(new GetCommand({ TableName: AUTH_TABLE, Key: { pk: `USER#${sub(token)}`, sk: 'PHONE' } }));
  assert.ok(device && device.ttl === undefined && !JSON.stringify(device).includes(cookie.value.split('.').at(-1)));
  await phone.goto(`${AUTH}/phone/app`);
  await waiting(phone);
  ok('小窓が幅 420px で開き、パスキーと模擬の本人確認で登録できる。次からは待ち受けで開く。登録前は何も見えない');
  const sheet = phone.locator('#sheet.up'), notice = phone.locator('#notice');
  const press = async (amount) => { await notice.click({ timeout: 10000 }); await sheet.getByText(amount, { exact: true }).waitFor(); };
  const before5 = await balanceNow(token);
  const p1 = await prepare(400);
  await notice.waitFor({ timeout: 10000 });
  await phone.waitForTimeout(3000);
  assert.equal(await sheet.isVisible(), false);
  assert.doesNotMatch(await phone.locator('.app').innerText(), /400/);
  assert.equal((await state(p1.id)).phone, true);
  await press('400円');
  const p2 = await prepare(700);
  await phone.getByText('前の内容は承認できなくなりました。').waitFor({ timeout: 10000 });
  await press('700円');
  await inFull(phone, '#sheet', '700', 'phone');
  // 登録の Cookie だけを付けて、署名なしで承認を試みる
  const bare = await phone.evaluate(async (x) => (await fetch(`/approve/${x}/verify`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, p2.id);
  assert.ok(bare >= 400);
  assert.deepEqual([(await state(p2.id)).status, await balanceNow(token)], ['PENDING', before5]);
  // 別人の端末では、花子の振込は見えない
  await taro.goto(`${AUTH}/phone/app`);
  await register(taro, false);
  assert.deepEqual(await nextOf(taro), { status: 200 });
  ok('用意すると用件だけの通知が出て、押すまで開かない。作り直しに追いつく。署名なしでは動かず、別人の小窓には出ない');
  await sheet.locator('#ok').click();
  await sheet.getByRole('heading', { name: '振り込みました' }).waitFor();
  await inFull(phone, '#sheet', '700', 'phone-done');
  assert.deepEqual([(await state(p2.id)).status, await balanceNow(token)], ['DONE', before5 - 700]);
  const p3 = await prepare(900);
  await press('900円');
  await call(token, 'cancel_transfer', { id: p3.id });
  await phone.getByText('会話で取り消されました。').waitFor({ timeout: 10000 });
  assert.equal(await phone.locator('#sheet').isVisible(), false);
  ok('小窓のパスキーで承認すると残高が動く。取り消すと承認画面が閉じる', `${before5} → ${before5 - 700}`);
  // 1 口座 1 台。別の端末で登録すると、前の端末は Cookie が残っていても使えなくなる
  const withCookie = async (value) => (await fetch(`${AUTH}/phone/next`, { method: 'POST', headers: { 'content-type': 'application/json', cookie: `__Host-gekko-device=${value}` }, body: '{}' })).status;
  assert.equal(await withCookie(cookie.value), 200);
  assert.equal(await withCookie(`${sub(token)}.x`), 401);
  const second = await (await browser.newContext()).newPage();
  await second.goto(`${AUTH}/phone/app`);
  await addKeys(second, phone);
  const cookie2 = await register(second, true);
  await phone.getByText('この端末の登録は、使えなくなりました。').waitFor({ timeout: 10000 });
  assert.deepEqual([await withCookie(cookie.value), await withCookie(cookie2.value)], [401, 200]);
  await prepare(50);
  await second.locator('#notice').waitFor({ timeout: 10000 });
  // 複製したパスキーは署名の回数が別々に進み、古いほうは断られる。最後に使った窓のパスキーを、元の窓に引き継ぐ
  const stale = keys.get(hanako);
  await stale.cdp.send('WebAuthn.removeVirtualAuthenticator', { authenticatorId: stale.authenticatorId });
  await addKeys(hanako, second);
  await phone.close(); await second.close();
  ok('別の端末で登録すると、前の端末は使えなくなり、通知は新しい端末に届く');

  // お店の画面が、支払いのツールに付いて届くか
  {
    const tools = (await rpc(SHOP, undefined, 'tools/list')).body.result.tools, uri = tools.find((t) => t.name === 'pay_order')._meta.ui.resourceUri;
    await samePublished('shop/published-tools.json', tools);
    const page = (await rpc(SHOP, undefined, 'resources/read', { uri })).body.result.contents[0];
    assert.match(uri, /^ui:\/\/kokage\/order\.[0-9a-f]{10}\.html$/); assert.match(page.text, /こかげマーケット（ダミー）/);
    assert.equal(page._meta.ui.domain, `${createHash('sha256').update(SHOP).digest('hex').slice(0, 32)}.claudemcpcontent.com`);
    ok('お店の画面が、支払いのツールに付いて届く');
  }
  // 6. AI 用カードでの買い物。承認は、まとめての発行の 1 回と、停止の解除、決めた額を超えた支払いだけ
  const shop = async (name, args) => { const r = await rpc(SHOP, undefined, 'tools/call', { name, arguments: args }); assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body.result.content[0].text; };
  const order = async (productId, quantity = 1) => {
    const text = await shop('create_order', { items: [{ productId, quantity }] });
    return { id: text.match(/order-[\w-]+/)[0], shop: text.match(/お店: (.+)/)[1], amount: Number(text.match(/合計: ([\d,]+)円/)[1].replaceAll(',', '')) };
  };
  /** Claude の代わりに、銀行で番号をもらい、お店に渡す。番号が出なければ、銀行の返事だけを返す */
  const payWith = async (use, o) => {
    const r = await use('issue_card_number', { shop: o.shop, amount: o.amount }), cardNumber = r.content[0].text.match(/\d{16}/)?.[0];
    if (!cardNumber) return r.structuredContent;
    assert.ok(!JSON.stringify(r.structuredContent).includes(cardNumber)); // 画面には番号を渡さない
    const text = await shop('pay_order', { orderId: o.id, cardNumber });
    return { ...(await use('get_payment_state', { id: r.structuredContent.id })).structuredContent, text, cardNumber };
  };
  // お店の発送は 5 分おきなので、この試験の注文だけを先に発送する。予定どおりに動くかは、最後の 1 件で確かめる
  process.env.SHOP_TABLE = outputs.KokageMarket.ShopTableName; process.env.NETWORK_ORIGIN = outputs.TsukikagePay.NetworkUrl; process.env.AWS_REGION = 'ap-northeast-1';
  const { shipOrder, getOrder } = await import('../apps/shop/src/orders.ts');
  const shipNow = async (...orders) => { for (const o of orders) { await shipOrder(o.id); assert.equal((await getOrder(o.id)).status, 'PAID'); } };
  const pay = (o, t = token) => payWith((name, args) => call(t, name, args), o);
  const before6 = await balanceNow(token);
  const askCard = async (more = {}) => (await rpc(MCP, token, 'tools/call', { name: 'ask_ai_card', arguments: {}, ...more }, '2026-07-28', form)).body.result;
  const cardFields = (await askCard()).inputRequests.card.params.requestedSchema.properties;
  assert.deepEqual(Object.keys(cardFields), ['hidamari', 'asatsuyu', 'tsukiakari', 'koharu', 'amayadori', 'perPayment', 'approveOver', 'days']);
  assert.match((await askCard(accept('card', { hidamari: '5000', asatsuyu: '10000', tsukiakari: 'none', koharu: 'none', amayadori: 'none', perPayment: '2000', approveOver: 'none', days: '7' }))).content[0].text, /"total":5000[\s\S]*ひだまり日用品店[\s\S]*"total":10000[\s\S]*あさつゆ食品/);
  ok('AI 用カードの条件は、お店ごとの予算、1 回の上限、1 件ごとの承認、日数を選択肢で聞く');
  const cardMade = await call(token, 'prepare_ai_card', { cards: [
    { name: '日用品', total: 5000, perPayment: 2000, shops: ['ひだまり日用品店'], days: 7 }, { name: '食費', total: 10000, perPayment: 5000, approveOver: 1000, shops: ['あさつゆ食品'], days: 30 }, { total: 3000, perPayment: 3000, shops: ['こはる書房', 'あまやどり薬店'], days: 7 },
  ] });
  const planId = cardMade.structuredContent.id;
  for (const x of [numberH, '/approve/']) assert.ok(!JSON.stringify(cardMade).includes(x), x);
  const cardState = async (t = token) => (await call(t, 'get_card_state', { id: planId })).structuredContent;
  const remaining = async () => (await cardState()).cards.map((c) => c.remaining);
  assert.equal(await cardState(tokenT), undefined);
  const approveAt = async (url, heading, label) => {
    await hanako.goto(url);
    if (process.argv[2]) await hanako.screenshot({ path: `${process.argv[2]}/live-${label}.png`, fullPage: true });
    await hanako.click('#ok'); await hanako.getByRole('heading', { name: heading }).waitFor();
  };
  assert.equal(await balanceNow(token), before6);
  await approveAt((await cardState()).approveUrl, 'AI 用カードを 3 枚発行しました', 'card');
  const b6 = (await call(token, 'get_balance', {})).structuredContent;
  assert.deepEqual([b6.balance, b6.aiCard, b6.aiCards, await remaining()], [before6 - 18000, 18000, 3, [5000, 10000, 3000]]);
  ok('3 枚の AI 用カードを、パスキー 1 回でまとめて発行し、合計と同じ額が普通預金から取り分けられる');
  const o1 = await order('hidamari-detergent');
  assert.match(await shop('get_order', { orderId: o1.id }), /未払い/);
  const paid = await pay(o1);
  assert.deepEqual([paid.result, paid.card, paid.shop, paid.amount, paid.remaining], ['HELD', '日用品', 'ひだまり日用品店', 780, 4220], JSON.stringify(paid));
  assert.match(paid.number, /^\w{4}-\w{4}-\w{4}$/);
  const kept = await shop('get_order', { orderId: o1.id });
  assert.match(kept, /注文受付/); assert.ok(kept.includes(paid.number), kept);
  const twice = await pay(o1);
  assert.match(twice.text, /2 重には支払っていません/); assert.equal(twice.result, 'ISSUED');
  assert.ok((await shop('get_order', { orderId: o1.id })).includes(paid.number));
  assert.match(await shop('pay_order', { orderId: (await order('hidamari-detergent')).id, cardNumber: paid.cardNumber }), /支払えませんでした/); // 使い終わった番号
  const puzzle = await order('koharu-puzzle'), jam = await order('asatsuyu-jam');
  assert.deepEqual([(await pay(puzzle)).remaining, await remaining(), await balanceNow(token)], [2120, [4220, 10000, 2120], before6 - 18000]);
  ok('範囲の中なら、銀行のページに出ずに、1 回限りの番号をお店に渡して払える。同じ注文は 2 重に払わず、使った番号はもう使えない');
  const rice = await order('asatsuyu-rice'), wait = await pay(rice);
  assert.deepEqual([wait.result, wait.card, await remaining()], ['NEEDS_APPROVAL', '食費', [4220, 10000, 2120]], JSON.stringify(wait));
  const payState = async (t = token) => (await call(t, 'get_payment_state', { id: wait.id })).structuredContent;
  assert.equal(await payState(tokenT), undefined);
  await approveAt((await payState()).approveUrl, '支払いを承認しました', 'pay');
  assert.deepEqual([(await payState()).result, await remaining()], ['APPROVED', [4220, 10000, 2120]]);
  const settled = await pay(rice);
  assert.deepEqual([settled.result, settled.remaining, (await payState()).result], ['HELD', 6720, 'USED'], JSON.stringify(settled));
  assert.ok((await shop('get_order', { orderId: rice.id })).includes(settled.number));
  assert.equal((await pay(jam)).result, 'HELD');
  ok('決めた額を超える支払いだけ、銀行のページで承認した後に番号が出て、支払える');
  const cheap = await order('hidamari-soap');
  for (const [id6, why, t] of [[await order('hidamari-towel'), /1 回の上限/, token], [await order('tsukiakari-battery'), /このお店を使える/, token], [cheap, /カードがありません/, tokenT]]) {
    const r = await pay(id6, t);
    assert.equal(r.result, 'DECLINED'); assert.match(r.reason, why);
  }
  for (const path of ['charge', 'void', 'capture', 'release', 'refund']) assert.equal((await fetch(`${AUTH}/card/${path}`, { method: 'POST', headers: { 'content-type': 'application/jose' }, body: 'x.y.z' })).status, 401);
  assert.deepEqual(await remaining(), [4220, 6180, 2120]);
  await call(token, 'stop_ai_card', { card: '日用品' });
  assert.match((await pay(cheap)).reason, /停止中/);
  const [daily] = (await cardState()).cards;
  const lift = (await call(token, 'prepare_card_resume', { id: daily.id, card: daily.id })).structuredContent;
  assert.deepEqual([lift.waiting, lift.cards[0].status], ['resume', 'STOPPED']);
  await approveAt(lift.approveUrl, '停止を解除しました', 'resume');
  assert.equal((await pay(cheap)).result, 'HELD');
  ok('上限超え、カードのない店、他人、署名のない請求、停止中は断る。停止の解除には承認が要る');
  // 承認では残りから押さえるだけで、使った額には、発送して引き落とした分だけが入る。発送の前なら、引き落とさずに取り消せる
  const gone = await order('hidamari-tissue'), spentNow = async () => (await call(token, 'get_balance', {})).structuredContent.cardSpent;
  assert.equal((await pay(gone)).remaining, 4220 - 248 - 398);
  assert.match(await shop('return_order', { orderId: gone.id }), /取り消し済み。代金は引き落とされていない/);
  assert.match((await call(token, 'get_ai_card', { card: '日用品' })).content[0].text, /うち未確定 1,028円[\s\S]*780円（未確定）/);
  assert.equal(await spentNow(), 0);
  await shipNow(o1, puzzle, rice, jam, cheap);
  assert.deepEqual([await spentNow(), await remaining()], [780 + 880 + 3280 + 540 + 248, [4220 - 248, 6180, 2120]]);
  assert.match((await call(token, 'get_ai_card', { card: '日用品' })).content[0].text, /780円（確定）/);
  assert.ok((await shop('get_order', { orderId: o1.id })).includes(paid.number));
  ok('承認の間は未確定で、発送すると確定し、使った額に入る。発送の前の取り消しは、引き落とさずに残りへ戻る');
  assert.match(await shop('return_order', { orderId: o1.id }), /返品済み/);
  assert.deepEqual(await remaining(), [5000 - 248, 6180, 2120]);
  assert.match((await call(token, 'close_ai_card', {})).content[0].text, /3 枚あります/);
  assert.match((await call(token, 'close_ai_card', { card: '日用品' })).content[0].text, /4,752円/);
  for (const card of ['食費', 'こはる書房']) await call(token, 'close_ai_card', { card });
  const spent = 880 + 3280 + 540;
  assert.equal(await balanceNow(token), before6 - 248 - spent);
  assert.match(await shop('return_order', { orderId: cheap.id }), /返品済み/);
  assert.equal(await balanceNow(token), before6 - spent);
  assert.deepEqual((await cardState()).cards.map((c) => c.status), ['CLOSED', 'CLOSED', 'CLOSED']);
  ok('返品はカードに戻り、解約すると残額が普通預金に戻る。解約した後の返品は普通預金に戻る');
  // 解約したカードの買い物も数え、取り分けと戻しは数えない
  const sum6 = (await call(token, 'get_balance', {})).structuredContent;
  assert.deepEqual([sum6.cardSpent, sum6.refunded, sum6.setAside, sum6.returned], [spent + 780 + 248, 780 + 248, 18000, 4752 + 6180 + 2120]);
  assert.match((await call(token, 'read_guide', {})).content[0].text, /ai_card: AI 用カード/);
  assert.match((await call(token, 'read_guide', { topic: 'ai_card' })).content[0].text, /最大 5 枚/);
  ok('使った額は、解約したカードの買い物を含み、取り分けと戻しを含まない。使い方の説明が返る');

  // 困ったときの申し出。調べる → 用意 → 画面で確定 → 担当者の対応 → 結果
  process.env.BANK_TABLE = TABLE; process.env.AWS_REGION = 'ap-northeast-1';
  const { answerReport, debitBy } = await import('../apps/bank/src/lib/reports.ts');
  const BILLER = 'GLB*DIGITALSVC', me = sub(token);
  assert.equal(await debitBy(me, BILLER, 29800, 'その他'), true);
  const found = (await call(token, 'look_up_transaction', { amount: 29800 })).content[0].text;
  assert.match(found, /銀行に登録されていない/);
  const drafted = await call(token, 'prepare_report', { transactionId: found.match(/tx-\w+/)[0], kind: 'unknown_payment', story: 'e2e の申し出' });
  assert.equal(drafted.structuredContent.status, 'DRAFT', JSON.stringify(drafted));
  const reportId = { id: drafted.structuredContent.id };
  assert.equal((await call(tokenT, 'submit_report', reportId)).isError, true);
  const filed = (await call(token, 'submit_report', reportId)).structuredContent;
  assert.match(filed.number, /^R\d{8}$/);
  assert.equal(await debitBy(me, BILLER, 100, 'その他'), false);
  const poor = (await call(token, 'get_balance', {})).structuredContent.balance;
  await answerReport(filed.number, 'INVESTIGATING', '調べています。');
  await answerReport(filed.number, 'REFUNDED', '返金しました。');
  const answered = await call(token, 'get_reports', {});
  assert.match(answered.content[0].text, /返金しました。/);
  assert.equal(answered.structuredContent.status, 'REFUNDED');
  const rich = await call(token, 'get_balance', {});
  assert.equal(rich.structuredContent.balance, poor + 29800);
  assert.match(rich.content[0].text, new RegExp(`受付番号 ${filed.number}.*結果が出ている`));
  const handed = await call(token, 'open_case', { subject: 'e2e の引き継ぎ', story: 'e2e の話', open: 'e2e の残り', reportNumber: filed.number });
  assert.match(handed.structuredContent.number, /^C\d{8}$/, JSON.stringify(handed));
  assert.equal(handed.structuredContent.report, filed.number);
  assert.equal((await call(tokenT, 'open_case', { subject: 'x', story: 'x', open: 'x', reportNumber: filed.number })).isError, true);
  ok('申し出: 本人が画面で確定するまで受け付けず、請求元を止め、担当者の返金と連絡が会話に届く。引き継ぎは、ケース番号と連絡先を返す');

  // 7. もう 1 つの銀行。口座、パスキー、カードは別々で、お金は銀行の間で本当に動く
  const tokenU = await connect(hanako, 'open', NAMES.hanako, UMINEKO);
  const callU = async (name, args) => (await rpc(UMINEKO.MCP, tokenU, 'tools/call', { name, arguments: args })).body.result;
  const balanceU = async () => (await callU('get_balance', {})).structuredContent.balance;
  const toolsU = (await rpc(UMINEKO.MCP, tokenU, 'tools/list')).body.result.tools;
  await samePublished('bank/published-tools.umineko.json', toolsU);
  const pageU = (await rpc(UMINEKO.MCP, tokenU, 'resources/read', { uri: toolsU.find((t) => t.name === 'get_balance')._meta.ui.resourceUri })).body.result.contents[0];
  assert.match(pageU.text, /うみねこ銀行（ダミー）/); assert.doesNotMatch(pageU.text, /ゲッコー銀行/);
  assert.equal(pageU._meta.ui.domain, `${createHash('sha256').update(UMINEKO.MCP).digest('hex').slice(0, 32)}.claudemcpcontent.com`);
  assert.deepEqual([(await rpc(UMINEKO.MCP, token, 'tools/list')).status, (await rpc(MCP, tokenU, 'tools/list')).status, (await rpc(U.McpDirectUrl + 'mcp', token, 'tools/list')).status], [403, 403, 401]); // Gateway は 403、銀行は 401 で断る
  ok('うみねこ銀行でも口座を開ける。名前と見た目が替わり、もう一方の銀行のトークンは使えない');
  const { Item: { number: numberU, branch: branchU } } = await db.send(new GetCommand({ TableName: U.BankTableName, Key: { pk: `USER#${sub(tokenU)}`, sk: 'ACCOUNT' } }));
  assert.match((await callU('get_receiving_account', {})).content[0].text, new RegExp(`銀行名: うみねこ銀行、支店名: .+支店、支店番号: ${branchU}、.*口座番号: ${numberU}、名義: `));
  assert.match((await call(token, 'prepare_transfer', { bank: 'うみねこ銀行', branchCode: branchU, accountNumber: '0000000', amount: 1 })).content[0].text, /うみねこ銀行にありません/);
  for (const [use, bank, branchCode, number, amount, label] of [[(n, a) => call(token, n, a), 'うみねこ銀行', branchU, numberU, 3000, 'to-umineko'], [callU, 'ゲッコー銀行', branchH, numberH, 1100, 'to-gekko']]) {
    const was = [await balanceNow(token), await balanceU()], sign = bank === 'うみねこ銀行' ? 1 : -1;
    const made7 = await use('prepare_transfer', { bank, branchCode, accountNumber: number, amount });
    assert.ok(!JSON.stringify(made7).includes(number), '全桁を Claude に渡さない');
    const id7 = { id: made7.structuredContent.id };
    assert.deepEqual([await balanceNow(token), await balanceU()], was);
    await approveAt((await use('get_transfer', id7)).structuredContent.approveUrl, '振り込みました', label);
    assert.equal((await use('get_transfer', id7)).structuredContent.status, 'DONE');
    assert.deepEqual([await balanceNow(token), await balanceU()], [was[0] - sign * amount, was[1] + sign * amount]);
    ok(`${bank}への振込で、片方が ${amount} 円減り、もう片方が同じ額だけ増える`);
  }
  for (const url of [...[AUTH, U.AuthUrl].flatMap((o) => [`${o}/interbank/account`, `${o}/interbank/credit`, `${o}/card/charge`]), ...['charge', 'void', 'capture', 'release', 'refund'].map((x) => `${NETWORK}/${x}`)]) {
    assert.equal((await fetch(url, { method: 'POST', headers: { 'content-type': 'application/jose' }, body: 'x.y.z' })).status, 401, url);
  }
  ok('署名のない照会、入金の依頼、請求は、2 つの銀行と決済会社のどれも断る');
  const planU = (await callU('prepare_ai_card', { cards: [{ total: 5000, perPayment: 2000, shops: ['ひだまり日用品店'], days: 7 }] })).structuredContent.id;
  await approveAt((await callU('get_card_state', { id: planU })).structuredContent.approveUrl, /AI 用カードを.*発行しました/, 'card-umineko');
  const oU = await order('hidamari-detergent'), paidU = await payWith(callU, oU);
  assert.deepEqual([paidU.result, paidU.remaining, paidU.points, paidU.cardNumber.slice(0, 6)], ['HELD', 4220, undefined, '990002'], JSON.stringify(paidU));
  // お店の予定した発送を、手を出さずに待つ
  const from = Date.now();
  while ((await getOrder(oU.id)).status !== 'PAID') { assert.ok(Date.now() - from < 9 * 60e3, '9 分待っても発送されない'); await new Promise((r) => setTimeout(r, 5000)); }
  ok('お店は、数分後に自分で発送し、引き落としまで進める', `${Math.round((Date.now() - from) / 1000)} 秒`);
  assert.match((await callU('get_ai_card', {})).content[0].text, /ポイント: 39 ポイント/);
  assert.match(await shop('return_order', { orderId: oU.id }), /返品済み/);
  const afterU = (await callU('get_ai_card', {}));
  assert.equal(afterU.structuredContent.cards[0].remaining, 5000); assert.doesNotMatch(afterU.content[0].text, /たまっているポイント/);
  ok('うみねこ銀行のカードでも払える。ポイントが付き、返品すると、お金とポイントが戻る');
  const owed = async (bank) => { let n = 0; for await (const p of paginateScan({ client: db }, { TableName: BANKS[bank].BANK, ConsistentRead: true, FilterExpression: 'begins_with(pk, :j)', ExpressionAttributeValues: { ':j': 'JOURNAL#' } })) for (const j of p.Items) for (const x of j.postings) if (x.account.startsWith('ext:bank-')) n += x.amount; return n; };
  const owes = [await owed('gekko'), await owed('umineko')];
  assert.equal(owes[0] + owes[1], 0, String(owes));
  ok('2 つの銀行の貸し借りは、合わせると 0', owes.join(' と '));

  // 8. 段階 0 でパスキーだけを登録した人。この試験で作った口座の記録を消して、同じ状態を作る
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
  // この試験で作った口座だけを、名前から引いて消す。互いに振り込んでいるので、まとめて消す
  const mine = Object.fromEntries(await Promise.all(Object.entries(BANKS).map(async ([bank, { BANK }]) => [bank, (await Promise.all(Object.values(NAMES)
    .map((name) => db.send(new GetCommand({ TableName: BANK, Key: { pk: `TESTNAME#${name}`, sk: 'META' }, ConsistentRead: true }))))).flatMap(({ Item }) => (Item ? [Item.userId] : []))])));
  if (Object.values(mine).flat().length) console.log('後片付け', Object.values(NAMES).join('、'), JSON.stringify(await removeUsers(mine)));
}
