/**
 * 会話内のカードと銀行のページを、手元のブラウザで操作して確かめる。AWS にはつながない。
 * claude.ai の代わりに、公式の AppBridge で作った簡単なホストに載せる。
 *   node scripts/cards.mjs [画像を置くフォルダー] [--part=cards か --part=pages か --part=wait] [--bank=umineko]
 * --bank=umineko を付けると、もう 1 つの銀行の名前、ロゴ、配色で確かめる。
 * part は、会話のカード（cards）と銀行のページ（pages）を、別々に並べて動かすときに使う。なければ両方を動かす。
 * wait は、会話のカードのうち、承認を待つ間の割り込みだけを短く確かめる。cards にも含む
 */
import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import { chromium } from '@playwright/test';
import { build } from 'esbuild';
import { applyTo, sampleJournals } from '@gekko/core';

const root = new URL('../', import.meta.url).pathname;
const shots = process.argv.slice(2).find((a) => !a.startsWith('--'));
const part = process.argv.find((a) => a.startsWith('--part='))?.slice(7);
assert.ok([undefined, 'cards', 'pages', 'wait'].includes(part), `知らない part: ${part}`);
process.env.BANK_ID = process.argv.find((a) => a.startsWith('--bank='))?.slice(7) ?? 'gekko';
if (shots) await mkdir(shots, { recursive: true });
const ok = (name) => console.log(`OK  ${name}`);
const ORIGIN = 'https://bank.test';

// 見本の明細から、サーバーと同じ形の結果を作る
const all = applyTo('demo', 0, sampleJournals('demo', '2026-12-28')).lines.reverse();
const sum = (ls, s) => ls.reduce((n, l) => n + Math.max(l.amount * s, 0), 0);
/** 取り分け、カードでの買い物、戻し、返金があった月の見本。買い物は出金に入り、ほかは合計の外に出る */
const EXTRA = { cardSpent: 1276, setAside: 45000, returned: 4220, refunded: 780 }, NOTHING = { cardSpent: 0, setAside: 0, returned: 0, refunded: 0 };
const months = ['2026-09', '2026-10', '2026-11', '2026-12'];
const linesOf = (month, direction) => {
  const inMonth = all.filter((l) => l.at.startsWith(month));
  const sign = direction === 'in' ? 1 : -1, m = new Map();
  for (const l of inMonth) if (l.amount * sign > 0) m.set(l.category, (m.get(l.category) ?? 0) + Math.abs(l.amount));
  const extra = month === '2026-12' ? EXTRA : NOTHING;
  if (direction !== 'in' && extra.cardSpent) m.set('日用品', (m.get('日用品') ?? 0) + extra.cardSpent);
  return {
    last4: '4821', month, months, direction, ...extra, in: sum(inMonth, 1), out: sum(inMonth, -1) + extra.cardSpent,
    categories: [...m].sort((a, b) => b[1] - a[1]).map(([category, amount]) => ({ category, amount })),
    lines: inMonth.filter((l) => direction === 'all' || l.amount * sign > 0),
  };
};
const days = [];
for (let t = Date.UTC(2026, 10, 28); t <= Date.UTC(2026, 11, 28); t += 86400e3) {
  const day = new Date(t).toISOString().slice(0, 10);
  days.push({ day, balance: all.find((l) => l.at.slice(0, 10) <= day).balance });
}
const month = all.filter((l) => l.at >= '2026-11-28');
const balance = { aiCard: 43270, aiCards: 3, last4: '4821', balance: all[0].balance, asOf: '2026-12-28T10:24:00', from: '2026-11-28', days, topDeposit: { day: '2026-12-25', category: '給与' }, ...EXTRA, in: sum(month, 1), out: sum(month, -1) + EXTRA.cardSpent };
const OWN = { code: '102', name: 'いしがき支店' }, THEIRS = { code: '301', name: 'ほしぞら支店' }, OWN_TEXT = 'いしがき支店（102） 普通預金\u00a03104821';
const transfer = { id: 'x'.repeat(32), name: '星野 太郎', bank: 'みかづき銀行', branch: THEIRS, last4: '1834', fromLast4: '4821', amount: 3000, fee: 0, status: 'PENDING', balanceAfter: all[0].balance - 3000 };
/** 画面だけが読む全桁 */
const numbers = { number: '2051834', fromNumber: '3104821', branch: THEIRS, fromBranch: OWN };

const SHOPS = ['ひだまり日用品店', 'あさつゆ食品', 'つきあかり電器', 'こはる書房', 'あまやどり薬店'];
// 見本の説明文は、サーバーと同じ関数で作る
const viewsJs = await build({ entryPoints: [`${root}apps/bank/src/pages/views.ts`], bundle: true, write: false, format: 'esm', platform: 'node' });
const { noteFor, approveText } = await import(`data:text/javascript;base64,${Buffer.from(viewsJs.outputFiles[0].contents).toString('base64')}`);
const lookJs = await build({ entryPoints: [`${root}apps/bank/src/lib/look.ts`], bundle: true, write: false, format: 'esm', platform: 'node', loader: { '.txt': 'text' } });
const { dress } = await import(`data:text/javascript;base64,${Buffer.from(lookJs.outputFiles[0].contents).toString('base64')}`);
const cardOf = (i, over = {}) => { const c = { id: `card-${i}`, name: ['日用品', '食費', 'つきあかり電器', '本', 'くすり'][i], status: 'PLANNED', total: 10000, perPayment: 3000, shops: [SHOPS[i]], lastDay: '2027-01-05', uses: [], ...over }; return { ...c, approveText: approveText(c.approveOver) }; };
const budget = [cardOf(0), cardOf(1, { total: 30000, perPayment: 10000, approveOver: 3000, shops: [SHOPS[1], SHOPS[4]] }), cardOf(2, { total: 5000, approveOver: 0, perPayment: 5000 })];
const uses = [{ at: '2026-12-29T10:24:00', description: SHOPS[0], amount: -1276, held: true }, { at: '2026-12-29T09:10:00', description: `返金 ${SHOPS[0]}`, amount: 780, held: false }, { at: '2026-12-29T09:00:00', description: SHOPS[0], amount: -780, held: false }];
const viewOf = (phase, cards, over = {}) => ({ id: phase === 'PLAN' ? 'p'.repeat(32) : cards.map((c) => c.id).join(','), phase, ...(phase === 'PLAN' && { status: 'PENDING' }), cards, fromLast4: '4821', note: noteFor(cards.some((c) => c.approveOver !== undefined)), ...over });
const live = (c, over = {}) => ({ ...c, status: 'ACTIVE', remaining: c.total - 1276, held: 1276, uses, ...over });
const BRANCH = process.env.BANK_ID === 'umineko' ? '202' : '102';
const readLines = ({ name, arguments: a }) => ({ content: [], structuredContent: name === 'get_account_number' ? { number: numbers.fromNumber, branch: OWN } : linesOf(a.month ?? '2026-12', a.direction) });

const hostJs = (await build({
  stdin: {
    resolveDir: root, contents: `
import { AppBridge, PostMessageTransport } from '@modelcontextprotocol/ext-apps/app-bridge';
window.boot = async (html, result, { caps, context }) => {
  const f = document.querySelector('iframe');
  f.srcdoc = html;
  const bridge = new AppBridge(null, { name: 'test-host', version: '0' }, caps, { hostContext: context });
  window.log = { said: [], opened: [], context: [], calls: [] };
  bridge.onmessage = async (p) => { log.said.push(p.content[0].text); return window.failSay ? { isError: true } : {}; };
  bridge.onopenlink = async (p) => { log.opened.push(p.url); return {}; };
  bridge.onupdatemodelcontext = async (p) => { log.context.push(p.content[0].text); return {}; };
  bridge.oncalltool = async (p) => { log.calls.push(p); return window.tool(p); };
  bridge.onrequestdisplaymode = async ({ mode }) => { bridge.setHostContext({ ...context, displayMode: mode }); return { mode }; };
  bridge.onsizechange = ({ height }) => { if (height) f.style.height = height + 'px'; };
  const ready = new Promise((r) => { bridge.oninitialized = r; });
  await bridge.connect(new PostMessageTransport(f.contentWindow, f.contentWindow));
  await ready;
  window.mode = (displayMode) => bridge.setHostContext({ ...context, displayMode });
  window.again = () => bridge.sendToolResult(result);
  await bridge.sendToolResult(result);
};`,
  }, bundle: true, format: 'iife', write: false,
})).outputFiles[0].text;

const browser = await chromium.launch();
const problems = [];
const FULL = { serverTools: {}, openLinks: {}, message: { text: {} }, updateModelContext: { text: {} } };
/** カードをホストに載せる。tool は、カードからのツールの呼び出しに答える関数 */
async function card(name, data, { width = 640, dark = false, calm = false, caps = FULL, modes = ['inline', 'fullscreen'], tool, isError } = {}) {
  const page = await browser.newPage({ viewport: { width, height: 900 }, hasTouch: width < 480, colorScheme: dark ? 'dark' : 'light', reducedMotion: calm ? 'reduce' : 'no-preference' });
  page.on('pageerror', (e) => problems.push(`${name}: ${e.message}`));
  page.on('console', (m) => { if (m.type() === 'error') problems.push(`${name}: ${m.text()}`); });
  // 額縁は claude.ai のカードの面に合わせた見当の色
  await page.setContent(`<style>body{margin:0;background:${dark ? '#262624' : '#fff'}}iframe{display:block;width:100%;border:0}</style><iframe sandbox="allow-scripts"></iframe><script>${hostJs.replaceAll('</script', '<\\/script')}</script>`);
  await page.exposeFunction('tool', tool ?? (() => { throw new Error('使わないはず'); }));
  const vars = dark ? { '--color-text-primary': '#faf9f5', '--color-text-secondary': '#c2c0b6', '--color-border-tertiary': '#4a4945' } : { '--color-text-primary': '#141413', '--color-text-secondary': '#5f5e5a', '--color-border-tertiary': '#dedcd4' };
  await page.evaluate(([html, result, options]) => window.boot(html, result, options), [
    dress(await readFile(`${root}apps/bank-ui/dist/${name}.html`, 'utf8')),
    isError ? { isError, content: [{ type: 'text', text: data }] } : { content: [{ type: 'text', text: '-' }], structuredContent: data },
    { caps, context: { theme: dark ? 'dark' : 'light', styles: { variables: vars }, displayMode: 'inline', availableDisplayModes: modes } },
  ]);
  const f = page.frameLocator('iframe');
  if (!isError) await f.locator('#body').waitFor();
  return { page, f, log: () => page.evaluate(() => window.log) };
}
/** はみ出し、押しやすさ、下に並ぶ操作の数を確かめ、画像を残す */
async function inspect(p, label, target = p.frames()[1] ?? p) {
  await p.waitForTimeout(150);
  const r = await target.evaluate(() => {
    // 承認画面の裏に隠れた待ち受けは数えない。通知は、わざと上に重ねる
    const seen = (e) => e.getClientRects().length > 0 && !e.closest('[inert]');
    const outside = [...document.querySelectorAll('body *')].filter((e) => seen(e) && !e.closest('svg,.moon') && (e.getBoundingClientRect().right > innerWidth + 0.5 || e.getBoundingClientRect().left < -0.5));
    return {
      over: document.documentElement.scrollWidth - innerWidth, outside: outside.map((e) => e.outerHTML.slice(0, 80)),
      small: [...document.querySelectorAll('button,a.button')].filter((e) => seen(e) && e.getBoundingClientRect().height < (matchMedia('(pointer:fine)').matches && document.querySelector('.head') ? 36 : 44)).map((e) => e.textContent),
      // 文字、ヤモリ、線の先端が重なっていないか
      touching: (() => {
        const things = [...document.querySelectorAll('.chart span,.chart .gecko,.dot,.way .end,.way span,.sky h1,.sky .n,.moon,.bar span')].filter((e) => seen(e) && getComputedStyle(e).visibility !== 'hidden');
        const box = (e) => e.getBoundingClientRect(), name = (e) => e.id || e.getAttribute('class') || e.tagName;
        return things.flatMap((a, i) => things.slice(i + 1).filter((b) => !a.contains(b) && !b.contains(a) && box(a).left < box(b).right && box(b).left < box(a).right && box(a).top < box(b).bottom && box(b).top < box(a).bottom).map((b) => `${name(a)}/${name(b)}`));
      })(),
      coarse: matchMedia('(pointer:coarse)').matches,
      marks: document.querySelectorAll('.head .mark').length,
      actions: [...document.querySelectorAll('.act button')].filter(seen).length,
    };
  });
  const text = await target.locator('body').innerText();
  assert.doesNotMatch(text, /(…|\.\.\.|末尾)\s*\d/, `${label}: 口座番号を省略しない`);
  assert.doesNotMatch(text, /=>|<\/?[a-z]|\$\{|\[object|undefined|NaN/, `${label}: 画面にコードが出ている`);
  assert.ok(r.over <= 0 && !r.outside.length, `${label}: はみ出し ${JSON.stringify(r)}`);
  assert.deepEqual(r.small, [], `${label}: 低すぎるボタン（指なら 44px、会話のカードをマウスで使うなら 36px）`);
  assert.deepEqual(r.touching, [], `${label}: 重なり`);
  if (target !== p) assert.equal(r.coarse, p.viewportSize().width < 480, `${label}: 指で押す端末の再現`);
  assert.equal(r.marks, target === p ? 0 : 1, `${label}: 銀行の印`);
  assert.ok(r.actions <= 2, `${label}: 下の操作が ${r.actions} 個`);
  if (shots) await p.screenshot({ path: `${shots}/${label}.png`, fullPage: true });
}
const TO = '星野 太郎 さん（みかづき銀行 ほしぞら支店 …1834）';
const VIEWS = [{ width: 640 }, { width: 640, dark: true }, { width: 320 }, { width: 320, dark: true }];
const tag = (v) => `${v.width}${v.dark ? '-dark' : ''}`;

/** 承認を待つ間に、取り消し、失敗、読み直しの失敗が重なる場面。どれも、画面と会話が最後の状態に合うことを確かめる */
async function interruptions() {
  const approveUrl = `${ORIGIN}/approve/x`, plan = viewOf('PLAN', budget.slice(0, 1));
  const pay = { shop: SHOPS[1], amount: 3280, card: '食費', id: 'a'.repeat(32), remaining: 28724 };
  const PAY = 'あさつゆ食品への 3,280円の支払いを承認しました';
  const screens = [
    { name: 'transfer', read: 'get_transfer', press: '修正する', wait: { ...transfer, ...numbers, approveUrl }, cancelled: { ...transfer, ...numbers, status: 'CANCELLED' }, approved: { ...transfer, ...numbers, status: 'DONE', doneAt: '2026-12-28T10:24:00' }, titles: ['取り消しました', '振り込みました'], said: `${TO}への 3,000円の振込を承認し、振り込みました` },
    { name: 'payment', read: 'get_payment_state', press: 'やめる', wait: { ...pay, result: 'NEEDS_APPROVAL', approveUrl }, cancelled: { ...pay, result: 'CANCELLED' }, approved: { ...pay, result: 'APPROVED' }, titles: ['支払いをやめました', '支払いを承認しました'], said: PAY },
    { name: 'ai-card', read: 'get_card_state', press: '修正する', wait: { ...plan, waiting: 'card', approveUrl }, cancelled: { ...plan, status: 'CANCELLED' }, approved: viewOf('LIVE', [live(budget[0])]), titles: ['取り消しました', 'AI 用カード「日用品」'], said: 'AI 用カード「日用品」を承認し、発行しました' },
  ];
  const cases = [];
  // 読み直しの途中でボタンを押す。遅れて届いた古い「承認待ち」で、画面が戻ったり、結果を 2 回送ったりしない
  for (const x of screens) for (const [i, end] of [x.cancelled, x.approved].entries()) cases.push([`${x.name}: 読み直しの途中で${i ? '承認と取り消しが重なる' : '取り消す'}`, async () => {
    let reads = 0, now = x.wait, release;
    const gate = new Promise((r) => { release = r; });
    const c = await card(x.name, x.wait, { calm: true, tool: async ({ name }) => {
      if (name !== x.read) { now = end; return { content: [], structuredContent: now }; }
      if (++reads !== 2) return { content: [], structuredContent: now };
      await gate;
      return { content: [], structuredContent: x.wait };
    } });
    try {
      await c.f.getByRole('button', { name: x.press }).waitFor();
      await c.page.waitForFunction((n) => window.log.calls.filter((y) => y.name === n).length === 2, x.read, { timeout: 8000 });
      await c.f.getByRole('button', { name: x.press }).click();
      const title = c.f.locator('#title', { hasText: x.titles[i] });
      await title.waitFor();
      release();
      await c.page.waitForTimeout(400);
      assert.ok(await title.isVisible(), `古い状態に戻った: ${await c.f.locator('#title').innerText()}`);
      await c.page.waitForTimeout(3600);
      const { said } = await c.log();
      if (i) assert.deepEqual(said, [x.said]); else assert.ok(said.length <= 1 && !said.includes(x.said), said.join());
    } finally { release(); await c.page.close(); }
  }]);
  const failed = { ...pay, result: 'FAILED' }, FAILED = 'あさつゆ食品への 3,280円の支払いを承認しましたが、支払えませんでした', wait = screens[1].wait;
  cases.push(['payment: 承認の後に失敗する', async () => {
    let now = wait;
    const c = await card('payment', wait, { calm: true, tool: () => ({ content: [], structuredContent: now }) });
    await c.f.getByText('承認すると、そのことをこの画面が会話に送り').waitFor();
    now = failed;
    await c.f.getByText('支払えませんでした').waitFor({ timeout: 8000 });
    await c.page.waitForTimeout(500);
    assert.deepEqual((await c.log()).said, [FAILED]);
    await c.page.evaluate(() => window.again());
    await c.page.waitForTimeout(800);
    assert.equal((await c.log()).said.length, 1, '開き直しても、もう一度は送らない');
    await c.page.close();
  }]);
  cases.push(['payment: 読み直しに失敗した後に期限が切れる', async () => {
    let reads = 0;
    const c = await card('payment', wait, { calm: true, tool: () => (++reads === 2 ? { isError: true, content: [{ type: 'text', text: '-' }] } : { content: [], structuredContent: reads === 1 ? wait : { ...pay, result: 'EXPIRED' } }) });
    await c.f.getByText('もう一度試しています').waitFor({ timeout: 8000 });
    await c.f.getByText('期限が切れました').waitFor({ timeout: 10000 });
    await c.page.waitForTimeout(200);
    assert.equal(await c.f.locator('#error').innerText(), '');
    assert.deepEqual((await c.log()).said, []);
    await c.page.close();
  }]);
  const bad = (await Promise.allSettled(cases.map(([, f]) => f()))).flatMap((r, i) => (r.status === 'rejected' ? [`${cases[i][0]}\n    ${r.reason.message.split('\n').slice(0, 14).join('\n    ')}`] : []));
  assert.ok(!bad.length, `承認を待つ間の割り込み ${bad.length}/${cases.length} 件\n${bad.join('\n')}`);
  ok('承認を待つ間に取り消しや失敗が重なっても、画面は最後の状態になり、結果は会話に 1 回だけ送る');
}

try {
  if (part !== 'pages') await interruptions();
  if (part !== 'pages' && part !== 'wait') {
  await Promise.all(VIEWS.map(async (v) => {
    const lines = readLines;
    for (const [name, data, tool] of [['balance', balance, lines], ['transactions', linesOf('2026-12', 'all'), lines]]) {
      const c = await card(name, data, { ...v, tool });
      if (name === 'balance') await c.f.locator('#title', { hasText: OWN_TEXT }).waitFor();
      const OUT = 'うち AI 用カードでの買い物 1,276円\nほかに AI 用カードへ取り分け 45,000円', IN = 'ほかに AI 用カードから戻し 4,220円\nほかに返金 780円';
      assert.deepEqual(name === 'balance' ? [await c.f.locator('#outnote').innerText(), await c.f.locator('#innote').innerText()] : [await c.f.locator('#totalnote').innerText()], name === 'balance' ? [OUT, IN] : [OUT]);
      await inspect(c.page, `${name}-${tag(v)}`);
      if (name === 'balance') {
        await c.f.getByRole('button', { name: '明細を見る' }).click();
        await c.f.locator('#lines h2').first().waitFor();
        assert.equal(await c.f.locator('#title').innerText(), `${OWN_TEXT} の明細`);
        await inspect(c.page, `balance-full-${tag(v)}`);
      }
      if (name === 'transactions') {
        assert.equal(await c.f.locator('#lines li').count(), 5);
        await c.f.locator('#all').click();
        await c.f.locator('#lines h2').first().waitFor();
        assert.equal(await c.f.locator('#lines li').count(), data.lines.length);
        await c.f.locator('#title', { hasText: `${OWN_TEXT} の明細` }).waitFor();
        await inspect(c.page, `transactions-full-${tag(v)}`);
        await c.f.getByRole('button', { name: '2026年11月' }).click();
        await c.f.getByRole('button', { name: '入金' }).click();
        await c.f.locator('#totallabel', { hasText: '入金の合計' }).waitFor();
        assert.equal(await c.f.locator('#totalnote').innerText(), '', '当てはまるお金がない月は、何も添えない');
        const want = linesOf('2026-11', 'in');
        await c.page.waitForFunction((n) => document.querySelector('iframe') && window.log.calls.at(-1).arguments.month === n, '2026-11');
        assert.equal(await c.f.locator('#lines li').count(), want.lines.length);
        assert.match((await c.log()).context.at(-1), /2026-11 の明細/);
        assert.ok(!JSON.stringify([(await c.log()).context, (await c.log()).said]).includes(numbers.fromNumber), '会話には全桁を送らない');
      }
      await c.page.close();
    }
    const pending = { ...transfer, ...numbers, approveUrl: `${ORIGIN}/approve/x` };
    let now = pending;
    const c = await card('transfer', transfer, { ...v, tool: () => ({ content: [], structuredContent: now }) });
    await c.f.getByRole('button', { name: '銀行のページで承認する' }).waitFor();
    assert.deepEqual([await c.f.locator('#title').innerText(), await c.f.locator('#still').isVisible(), await c.f.locator('#first').isVisible()], ['振込の準備ができました', true, false]);
    assert.equal(await c.f.locator('.payee .acct').innerText(), 'みかづき銀行 ほしぞら支店（301） 2051834', '自分で照らし合わせられるように、相手の口座番号は全桁を出す');
    assert.equal(await c.f.locator('#from').innerText(), OWN_TEXT);
    await inspect(c.page, `transfer-1-${tag(v)}`);
    const n = await card('transfer', { ...transfer, first: true }, { ...v, tool: () => ({ content: [], structuredContent: { ...pending, first: true } }) });
    await n.f.getByText('初めての相手です').waitFor();
    await inspect(n.page, `transfer-first-${tag(v)}`);
    await n.page.close();
    await c.f.locator('#main').click();
    await c.f.getByRole('button', { name: 'スマホの画面を開く' }).click();
    assert.deepEqual((await c.log()).opened, [pending.approveUrl, `${ORIGIN}/phone`]);
    now = { ...pending, phone: true };
    await c.f.getByText('スマホの画面に通知しました').waitFor({ timeout: 8000 });
    assert.equal(await c.f.getByRole('button', { name: '別のタブで承認する' }).getAttribute('class'), 'quiet');
    assert.equal(await c.f.locator('#phone').isVisible(), false);
    await inspect(c.page, `transfer-phone-${tag(v)}`);
    now = pending;
    await c.f.getByRole('button', { name: '銀行のページで承認する' }).waitFor({ timeout: 8000 });
    now = { ...transfer, ...numbers, status: 'DONE', doneAt: '2026-12-28T10:24:00' };
    await c.f.getByText('振り込みました').waitFor({ timeout: 8000 });
    await c.page.waitForTimeout(2000);
    await inspect(c.page, `transfer-2-${tag(v)}`);
    const [walker, end] = await Promise.all(['.walker', '.end.to'].map((s) => c.f.locator(s).boundingBox()));
    assert.ok(end.x - (walker.x + walker.width) < 8, 'ヤモリが相手の手前まで進む');
    assert.match((await c.log()).context.at(-1), /振り込みました/);
    assert.deepEqual((await c.log()).said, [`${TO}への 3,000円の振込を承認し、振り込みました`]);
    assert.ok(!JSON.stringify(await c.log()).includes('2051834'), '会話には全桁を送らない');
    await c.page.close();
  }));
  ok('3 種類のカードが、明暗と幅 320 / 640px ではみ出さず、操作は下に 2 つまで');
  ok('明細は 5 件だけを会話に出し、大きな画面で全件、月、入出金を切り替えられる');
  ok('承認されると、カードが自分で「振り込みました」に変わり、ヤモリが相手に届く');

  // 申し出のカード。本人が押すまで受け付けず、押すと受付番号と今の段階に変わる
  await Promise.all(VIEWS.map(async (v) => {
    const base = { id: 'r'.repeat(32), kind: 'unknown_payment', title: '身に覚えのない支払い', status: 'DRAFT', more: 0, history: [], tx: { at: '2026-12-29T03:12:00', name: 'GLB*DIGITALSVC', amount: 29800, where: '普通預金' },
      story: '今朝、明細を見て気付いた。海外の店で買い物をした覚えはなく、カードや口座の情報を人に教えたこともない。', rows: [['家族などの利用', 'ないと確かめた'], ['請求元への問い合わせ', '未確認']],
      notes: ['申し出ると、「GLB*DIGITALSVC」からの新しい引き落としを止めます。', '返金するかどうかは、担当者が調べて決めます。'] };
    const received = { ...base, status: 'RECEIVED', number: 'R04821736', history: [{ at: '2026-12-29T10:24:00', status: 'RECEIVED' }], notes: ['「GLB*DIGITALSVC」からの新しい引き落としを止めました。', base.notes[1]] };
    const refunded = { ...received, status: 'REFUNDED', refund: 29800, notes: [], more: 1, history: [...received.history, { at: '2026-12-29T11:00:00', status: 'INVESTIGATING', message: '調べています。' }, { at: '2026-12-29T15:40:00', status: 'REFUNDED', message: '請求元に確かめ、ご本人の利用ではないと判断しました。全額を普通預金に戻しました。' }] };
    let now = base, fail = false;
    const c = await card('report', base, { ...v, tool: ({ name }) => { if (fail) return { isError: true, content: [{ type: 'text', text: 'すでに申し出を受け付けています。' }] }; if (name === 'submit_report') now = received; return { content: [], structuredContent: now }; } });
    await c.f.getByText('まだ申し出ていません').waitFor();
    assert.equal(await c.f.locator('#title').innerText(), '申し出の内容');
    await inspect(c.page, `report-1-${tag(v)}`);
    fail = true;
    await c.f.getByRole('button', { name: 'この内容で申し出る' }).click();
    await c.f.getByText('すでに申し出を受け付けています。').waitFor();
    fail = false;
    await c.f.getByRole('button', { name: 'この内容で申し出る' }).click();
    await c.f.getByText('申し出を受け付けました').waitFor();
    assert.deepEqual([await c.f.locator('#act').isVisible(), await c.f.locator('.steps .now').innerText(), (await c.log()).calls.filter((x) => x.name === 'submit_report').length], [false, '受付', 2]);
    assert.match((await c.log()).context.at(-1), /受付番号は R04821736/);
    assert.deepEqual((await c.log()).said, ['GLB*DIGITALSVC 29,800円の申し出をしました。受付番号は R04821736 です']);
    await inspect(c.page, `report-2-${tag(v)}`);
    await c.page.close();
    const d = await card('report', refunded, { ...v, tool: () => ({ content: [], structuredContent: { ...refunded, more: 0 } }) });
    await d.f.getByText('全額を普通預金に戻しました').waitFor();
    assert.deepEqual([await d.f.locator('.steps .now').innerText(), await d.f.locator('#more').innerText()], ['結果', 'ほかに 1 件の申し出があります。']);
    await inspect(d.page, `report-3-${tag(v)}`);
    await d.page.close();
    const scam = { ...base, title: '振込の詐欺の被害', tx: { at: '2026-12-29T09:30:00', name: '青葉 りつ', amount: 150000, where: 'よあけ信用金庫への振込' }, story: 'SNS で知り合った人に投資を勧められて振り込んだ。その後、連絡が取れない。', rows: [['相手と知り合った経緯', 'SNS のメッセージ'], ['警察への連絡', 'していない']],
      notes: ['担当者が、振込先の銀行に、相手の口座を止めるよう頼みます。', '戻る額は、相手の口座に残っている額が上限です。引き出されていれば、戻りません。', '警察への届け出は、ご本人がします（緊急は 110、相談は #9110）。'] };
    const e = await card('report', scam, { ...v, tool: ({ name }) => ({ content: [], structuredContent: name === 'cancel_report' ? { ...scam, status: 'CANCELLED', notes: [] } : scam }) });
    await e.f.getByText('まだ申し出ていません').waitFor();
    await inspect(e.page, `report-scam-${tag(v)}`);
    await e.f.getByRole('button', { name: 'やめる' }).click();
    await e.f.getByText('申し出をやめました').waitFor();
    assert.equal(await e.f.locator('#steps').isVisible(), false);
    await e.page.close();
  }));
  ok('申し出のカードは、本人が押すまで受け付けず、押すと受付番号と段階を出し、結果と担当者の連絡を出す');

  // 担当者への引き継ぎのカード。番号と連絡先を見せるだけで、サーバーを呼ばない
  await Promise.all(VIEWS.map(async (v) => {
    const c = await card('case', { number: 'C48201735', subject: '亡くなった父の口座の手続き', story: '父が先月亡くなり、父の口座がこの銀行にある。相続人は母と本人の 2 人。通帳とカードは手元にある。', open: '必要な書類と、手続きの順番を知りたい。', report: 'R04821736', contact: { phone: '0120-XXX-XXX', hours: '24 時間', mail: 'support@gekko-bank.example' } }, v);
    await c.f.getByText('C48201735').waitFor();
    for (const t of ['0120-XXX-XXX', 'support@gekko-bank.example', '必要な書類と、手続きの順番を知りたい。', '連絡先は架空です。実際にはつながりません。']) assert.ok(await c.f.getByText(t).isVisible(), t);
    assert.deepEqual([await c.f.locator('a, button').count(), (await c.log()).calls.length], [0, 0]);
    await inspect(c.page, `case-${tag(v)}`);
    await c.page.close();
  }));
  ok('引き継ぎのカードは、ケース番号、連絡先、伝わった内容を出し、連絡先が架空だと示す');

  await Promise.all(VIEWS.map(async (v) => {
    const approveUrl = `${ORIGIN}/approve/x`, extra = { fromNumber: numbers.fromNumber, fromBranch: OWN };
    const plan = viewOf('PLAN', budget);
    let now = { ...plan, ...extra, waiting: 'card', approveUrl }; const calls = [];
    const set = (id, over) => { now = { ...now, cards: now.cards.map((c) => (id.includes(c.id) ? { ...c, ...over } : c)) }; };
    const tool = ({ name, arguments: a }) => {
      calls.push([name, a]);
      if (name === 'change_card') set(a.cards, a.action === 'stop' ? { status: 'STOPPED' } : { status: 'CLOSED', remaining: 0 });
      if (name === 'prepare_card_resume') now = { ...now, waiting: 'resume', approveUrl };
      return { content: [], structuredContent: now };
    };
    const c = await card('ai-card', plan, { ...v, tool });
    const see = (label) => inspect(c.page, `ai-card-${label}-${tag(v)}`), press = (name, f = c.f) => f.getByRole('button', { name }).click();
    await c.f.getByRole('button', { name: '銀行のページで承認する' }).waitFor();
    assert.match(await c.f.locator('body').innerText(), /準備ができました[\s\S]*まだお金は動いていません[\s\S]*合計（3 枚）[\s\S]*45,000円[\s\S]*日用品[\s\S]*10,000円[\s\S]*ひだまり日用品店[\s\S]*3,000円[\s\S]*求めない[\s\S]*1月5日まで[\s\S]*食費[\s\S]*30,000円[\s\S]*あさつゆ食品、あまやどり薬店[\s\S]*3,000円を超えたら求める[\s\S]*毎回求める[\s\S]*普通預金\s3104821[\s\S]*承認を求める額を超えた支払いのほかは[\s\S]*AI 用カードの支払いだけ/);
    await see('1-plan');
    await press('銀行のページで承認する');
    assert.deepEqual((await c.log()).opened, [approveUrl]);
    now = { ...now, phone: true };
    await c.f.getByText('スマホの画面に通知しました').waitFor({ timeout: 8000 });
    await see('2-phone');
    // 承認されると、同じカードが一覧に変わる
    now = { ...viewOf('LIVE', budget.map((x) => live(x))), ...extra };
    await c.f.getByText('全部の残り（合計 45,000円のうち）').waitFor({ timeout: 8000 });
    assert.match((await c.log()).context.at(-1), /「日用品」は使える、残り 8,724円。「食費」は使える/);
    assert.deepEqual((await c.log()).said, [`AI 用カード${budget.map((x) => `「${x.name}」`).join('')}を承認し、発行しました`]);
    assert.match(await c.f.locator('body').innerText(), /AI 用カード 3 枚[\s\S]*41,172円[\s\S]*日用品[\s\S]*残り 8,724円[\s\S]*ひだまり日用品店[\s\S]*合計 10,000円のうち/);
    assert.equal(await c.f.locator('#act button:visible').count(), 1);
    await see('3-list');
    set(['card-2'], { status: 'CLOSED', remaining: 0 });
    await press('すべて停止する');
    await c.f.getByText('停止中').first().waitFor();
    assert.deepEqual(calls.at(-1)[1], { id: plan.id, cards: ['card-0', 'card-1', 'card-2'], action: 'stop' });
    set(['card-2'], { status: 'CLOSED', remaining: 0 });
    assert.equal(await c.f.locator('#act button:visible').count(), 0);
    await see('4-list-stopped');
    assert.ok(!JSON.stringify(await c.log()).includes(numbers.fromNumber), '会話には全桁を送らない');
    await c.page.close();

    // 1 枚だけの画面。停止、解除、解約ができる
    const single = viewOf('LIVE', [live(budget[1])]);
    now = { ...single, ...extra };
    const o = await card('ai-card', single, { ...v, tool });
    const look = (label) => inspect(o.page, `ai-card-${label}-${tag(v)}`);
    await o.f.getByRole('button', { name: '停止する' }).waitFor();
    assert.match(await o.f.locator('body').innerText(), /AI 用カード「食費」[\s\S]*残り（合計 30,000円のうち）[\s\S]*28,724円[\s\S]*あさつゆ食品、あまやどり薬店[\s\S]*10,000円[\s\S]*3,000円を超えたら求める[\s\S]*10:24・未確定[\s\S]*返金[^・]*09:10\s[\s\S]*09:00・確定[\s\S]*未確定の 1,276円は、お店が発送すると/);
    await look('5-one');
    await press('停止する', o.f);
    await o.f.getByText('AI 用カード「食費」（停止中）').waitFor();
    await look('6-stopped');
    await press('停止を解除する', o.f);
    await o.f.getByText('銀行のページで承認すると、この画面が変わります。').waitFor();
    assert.deepEqual([(await o.log()).opened.length, calls.find(([n]) => n === 'prepare_card_resume')[1].card], [1, 'card-1']);
    await look('7-resume');
    now = { ...single, ...extra };
    await o.f.getByRole('button', { name: '停止する' }).waitFor({ timeout: 8000 });
    assert.deepEqual((await o.log()).said, ['AI 用カード「食費」の停止の解除を承認し、使えるようになりました']);
    // 解約は元に戻せないので、もう一度押して確かめる
    await press('解約して残額を戻す', o.f);
    assert.ok(!calls.some(([, a]) => a.action === 'close'));
    await look('8-closing');
    await press('解約を確定する', o.f);
    await o.f.getByText('AI 用カード「食費」（解約済み）').waitFor();
    assert.equal(await o.f.locator('#act button:visible').count(), 0);
    await look('9-closed');
    await o.page.close();

    // 1 件ごとの承認を待つ支払い
    const wait = { shop: SHOPS[1], amount: 3280, card: '食費', result: 'NEEDS_APPROVAL', id: 'a'.repeat(32), remaining: 28724 };
    let pay = { ...wait, approveUrl, phone: false }; const asked = [];
    const w = await card('payment', wait, { ...v, tool: ({ name, arguments: a }) => { asked.push([name, a.id]); if (name === 'cancel_payment') pay = { ...wait, result: 'CANCELLED' }; return { content: [], structuredContent: pay }; } });
    await press('銀行のページで承認する', w.f);
    assert.deepEqual((await w.log()).opened, [approveUrl]);
    assert.match(await w.f.locator('body').innerText(), /承認が要ります[\s\S]*あさつゆ食品[\s\S]*3,280円[\s\S]*まだお金は動いていません[\s\S]*承認を求める額[\s\S]*食費[\s\S]*28,724円/);
    await inspect(w.page, `payment-approve-${tag(v)}`);
    pay = { ...pay, phone: true };
    await w.f.getByText('スマホの画面に通知しました').waitFor({ timeout: 8000 });
    await inspect(w.page, `payment-approve-phone-${tag(v)}`);
    pay = { ...wait, result: 'APPROVED' };
    await w.f.getByText('この画面から会話に送りました').waitFor({ timeout: 8000 });
    assert.deepEqual((await w.log()).said, ['あさつゆ食品への 3,280円の支払いを承認しました']);
    assert.match((await w.log()).context.at(-1), /支払いを承認しました/);
    await inspect(w.page, `payment-agreed-${tag(v)}`);
    assert.equal(await w.f.locator('button:visible').count(), 0);
    // 承認の結果が出た後は、読み直さない
    const count = asked.length;
    await w.page.waitForTimeout(3500);
    assert.equal(asked.length, count);
    assert.equal((await w.log()).said.length, 1);
    await w.page.close();
    if (v.width === 640) {
      // 会話に送れないホストと、送るのを断られたときは、利用者が伝える
      for (const [caps, fail] of [[{ ...FULL, message: undefined }, false], [FULL, true]]) {
        pay = { ...wait, approveUrl };
        const n = await card('payment', wait, { ...v, caps, tool: () => ({ content: [], structuredContent: pay }) });
        await n.page.evaluate((x) => { window.failSay = x; }, fail);
        await n.f.getByRole('button', { name: '銀行のページで承認する' }).waitFor();
        pay = { ...wait, result: 'APPROVED' };
        await n.f.getByText('承認したことを Claude に伝えると').waitFor({ timeout: 8000 });
        if (fail) await n.f.getByText('「あさつゆ食品への 3,280円の支払いを承認しました」と入力してください').waitFor();
        await n.page.close();
      }
      pay = { ...wait, approveUrl };
      const q = await card('payment', wait, { ...v, tool: ({ name }) => { if (name === 'cancel_payment') pay = { ...wait, result: 'CANCELLED' }; return { content: [], structuredContent: pay }; } });
      await press('やめる', q.f);
      await q.f.getByText('支払いをやめました').waitFor();
      assert.equal(await q.f.locator('button:visible').count(), 0);
      for (const result of ['EXPIRED', 'SUPERSEDED', 'FAILED']) {
        pay = { ...wait, result };
        const e = await card('payment', wait, { ...v, tool: () => ({ content: [], structuredContent: pay }) });
        await e.f.locator('#still', { hasText: /^お金は動いていません$/ }).waitFor();
        assert.equal(await e.f.locator('button:visible').count(), 0);
        await inspect(e.page, `payment-${result}-${tag(v)}`);
        await e.page.close();
      }
      await q.page.close();
    }
    const at = '2026-12-29T10:24:00', shop = SHOPS[0], ids = { number: '7KQ2-M4XR-9TBC', orderId: 'order-Zk3vQ9pLx2TnB7yRw5HcMa1D' };
    for (const [label, data, want] of [
      ['paid', { result: 'PAID', shop, amount: 1276, at, remaining: 3724, card: '日用品', points: 63, ...ids }, /引き落としました[\s\S]*ひだまり日用品店[\s\S]*1,276円[\s\S]*3,724円[\s\S]*7KQ2-M4XR-9TBC[\s\S]*63 ポイント/],
      ['declined', { result: 'DECLINED', shop, amount: 4800, remaining: 3724, orderId: ids.orderId, reason: '1 回の上限 2,000円を超えています。' }, /断りました[\s\S]*4,800円[\s\S]*お金は動いていません[\s\S]*1 回の上限 2,000円[\s\S]*3,724円/],
      ['issued', { result: 'ISSUED', id: 'n'.repeat(32), shop, amount: 1276, remaining: 5000, card: '日用品' }, /お店に渡すカード番号を出しました[\s\S]*まだお金は動いていません[\s\S]*1 回使えます/],
    ]) {
      const p = await card('payment', data, v); // どれも読み直さない
      assert.match(await p.f.locator('body').innerText(), want);
      assert.equal(await p.f.locator('button:visible').count(), 0);
      await inspect(p.page, `payment-${label}-${tag(v)}`);
      await p.page.close();
    }
    // お店の画面。操作はなく、出た時点の記録として残る
    const bought = { shop, items: [{ name: 'トイレットペーパー 12 ロール', price: 598, quantity: 2 }, { name: '業務用キッチンペーパー 48 ロール', price: 4800, quantity: 1 }], amount: 5996, address: '月見市ひだまり町 1-2-3', orderId: ids.orderId };
    for (const [state, want] of [['ACCEPTED', /ご注文ありがとうございます[\s\S]*発送のときに引き落とされます[\s\S]*トイレットペーパー 12 ロール × 2[\s\S]*1,196円[\s\S]*5,996円[\s\S]*月見市[\s\S]*order-/], ['ALREADY', /受け付け済みです/], ['UNKNOWN', /お支払いを確かめています[\s\S]*まだ確定していません/], ['DECLINED', /お支払いできませんでした[\s\S]*お金は動いていません/]]) {
      const p = await card('order', { state, ...bought }, v);
      assert.match(await p.f.locator('body').innerText(), want);
      assert.deepEqual([await p.f.locator('#check').isVisible(), await p.f.locator('button').count()], [state === 'ACCEPTED', 0]);
      await p.page.waitForTimeout(700);
      await inspect(p.page, `order-${state}-${tag(v)}`);
      await p.page.close();
    }
  }));
  ok('AI 用カードは、まとめての発行、一覧、1 枚の停止、解除、解約に合わせて画面が変わる。支払いは、承認を待ってから結果に変わる');
  {
    // 複数枚にする前の会話に残った、1 枚の形の結果も読める。操作は、画面に出ているカードの ID だけを指す
    const calls = [], old = { id: 'c'.repeat(32), status: 'ACTIVE', total: 5000, perPayment: 2000, shops: SHOPS.slice(0, 1), lastDay: '2027-01-05', fromLast4: '4821', remaining: 3724, uses };
    let now = viewOf('LIVE', [live(cardOf(0), { id: old.id })]);
    const c = await card('ai-card', old, { tool: ({ name, arguments: a }) => { calls.push([name, a]); if (name === 'change_card') now = viewOf('LIVE', [{ ...now.cards[0], status: 'STOPPED' }]); return { content: [], structuredContent: now }; } });
    await c.f.getByRole('button', { name: '停止する' }).click();
    await c.f.getByText('（停止中）').waitFor();
    assert.deepEqual(calls.filter(([n]) => n === 'change_card'), [['change_card', { id: old.id, cards: [old.id], action: 'stop' }]]);
    await c.page.close();
    for (const status of ['CANCELLED', 'FAILED', 'EXPIRED', 'SUPERSEDED', 'ENDED']) {
      const data = status === 'ENDED' ? viewOf('LIVE', [live(budget[0], { status })]) : viewOf('PLAN', budget, { status });
      const e = await card('ai-card', status === 'ENDED' ? data : viewOf('PLAN', budget), { calm: true, tool: () => ({ content: [], structuredContent: { ...data, fromNumber: numbers.fromNumber, fromBranch: OWN } }) });
      await e.f.locator('#note', { hasText: 'お金は動いていません' }).or(e.f.locator('#note', { hasText: '残額が普通預金に戻ります' })).waitFor();
      assert.equal(await e.f.getByRole('button', { name: '承認する' }).count(), 0);
      assert.equal(await e.f.locator('#still').isVisible(), false);
      await inspect(e.page, `ai-card-${status}`);
      await e.page.close();
    }
    const one = viewOf('LIVE', [live(budget[0])]);
    const failing = await card('ai-card', one, { tool: ({ name }) => (name === 'change_card' ? { isError: true, content: [{ type: 'text', text: '混み合っています。' }] } : { content: [], structuredContent: one }) });
    await failing.f.getByRole('button', { name: '停止する' }).click();
    await failing.f.getByText('混み合っています。').waitFor();
    assert.equal(await failing.f.getByRole('button', { name: '停止する' }).isEnabled(), true);
    await failing.page.close();
  }
  ok('終わった発行と期限切れに、承認ボタンは出ない。古い画面から別のカードを操作せず、失敗すると理由が出る');

  // 残高の「明細を見る」。会話には何も送らず、同じカードを大きくして見せる
  {
    const lines = readLines;
    const mode = (c, displayMode) => c.page.evaluate((m) => window.mode(m), displayMode);
    const c = await card('balance', balance, { tool: lines });
    for (let i = 0; i < 2; i++) {
      await c.f.getByRole('button', { name: '明細を見る' }).click();
      await c.f.locator('#lines h2').first().waitFor();
      assert.equal(await c.f.locator('#lines li').count(), linesOf('2026-12', 'all').lines.length);
      assert.equal(await c.f.locator('#now').isVisible(), false);
      await c.f.getByRole('button', { name: '2026年11月' }).click();
      await c.f.locator('#lines h2', { hasText: '11月' }).first().waitFor();
      assert.equal(await c.f.locator('#title').innerText(), `${OWN_TEXT} の明細`);
      await mode(c, 'inline');
      await c.f.locator('#now').waitFor();
      assert.deepEqual([await c.f.locator('#title').innerText(), await c.f.locator('#detail').isVisible()], [OWN_TEXT, false]);
      await inspect(c.page, 'balance-back');
    }
    assert.deepEqual((await c.log()).said, []);
    await c.page.close();
    // 読み込みの途中で閉じても、残高の表示に明細が混ざらない
    let release; const gate = new Promise((r) => { release = r; });
    const slow = await card('balance', balance, { tool: async (p) => { await gate; return lines(p); } });
    await slow.f.getByRole('button', { name: '明細を見る' }).click();
    await slow.f.locator('#now').waitFor({ state: 'hidden' });
    await mode(slow, 'inline');
    release();
    await slow.page.waitForTimeout(300);
    assert.deepEqual([await slow.f.locator('#title').innerText(), await slow.f.locator('#detail').isVisible(), await slow.f.locator('#wait').isVisible()], [OWN_TEXT, false, false]);
    await slow.page.close();
    const broken = await card('balance', balance, { tool: () => ({ isError: true, content: [{ type: 'text', text: '調べられませんでした。' }] }) });
    await broken.f.getByRole('button', { name: '明細を見る' }).click();
    await broken.f.getByText('調べられませんでした。').waitFor();
    assert.equal(await broken.f.locator('#title').innerText(), '普通預金\u00a0…4821 の明細', '全桁を読めないときだけ末尾 4 桁');
    await broken.page.close();
  }
  ok('残高のカードを大きく開くと明細になり、閉じると残高に戻る。会話には何も送らない');
  {
    const press = '明細を見る', said = '明細を見せて', inline = { modes: ['inline'] };
    const c = await card('balance', balance, inline);
    await c.f.getByRole('button', { name: press }).click();
    assert.deepEqual((await c.log()).said, [said]);
    await c.page.evaluate(() => { window.failSay = true; });
    await c.f.getByRole('button', { name: press }).click();
    await c.f.getByText(`「${said}」と入力してください`).waitFor();
    await c.page.close();
    const mute = await card('balance', balance, { ...inline, caps: { serverTools: {} } });
    assert.equal(await mute.f.getByRole('button', { name: press }).isVisible(), false);
    await mute.page.close();
  }
  ok('大きく開けない環境では会話に送り、送れないときは入力する文を案内する');

  // 会話を開き直すと、古い結果から描き直される。終わった振込に承認ボタンを出さない
  for (const status of ['DONE', 'CANCELLED', 'FAILED', 'EXPIRED', 'SUPERSEDED', 'SENDING', 'RETURNED']) {
    let release;
    const gate = new Promise((r) => { release = r; });
    const c = await card('transfer', transfer, { calm: true, tool: async () => { await gate; return { content: [], structuredContent: { ...transfer, ...numbers, status, doneAt: status === 'DONE' ? '2026-12-28T10:24:00' : undefined, balanceAfter: status === 'DONE' || status === 'SENDING' ? 1000 : undefined } }; } });
    assert.equal(await c.f.locator('#act button:visible').count(), 0);
    release();
    await c.page.waitForTimeout(300);
    assert.equal(await c.f.getByRole('button', { name: '銀行のページで承認する' }).count(), 0);
    assert.equal(await c.f.locator('#still').isVisible(), false);
    assert.equal(await c.f.locator('#act button:visible').count(), ['DONE', 'SUPERSEDED', 'SENDING'].includes(status) ? 0 : 1);
    if (status === 'SENDING') assert.match(await c.f.locator('#note').innerText(), /残高から引き/);
    if (status === 'RETURNED') assert.match(await c.f.locator('#note').innerText(), /全額を口座に戻しました/);
    await inspect(c.page, `transfer-${status}`);
    await c.page.close();
  }
  ok('終わった振込を開き直しても、承認ボタンは一度も出ない');

  // 承認の結果を会話に送る。届いたかの確認がすぐ済めば 1 回、長引けば途中と結果の 2 回
  await Promise.all([
    [['DONE'], [`${TO}への 3,000円の振込を承認し、振り込みました`]],
    [['SENDING', 'DONE'], [`${TO}への 3,000円の振込を承認し、振り込みました`]],
    [['SENDING', 'SENDING', 'DONE'], [`${TO}への 3,000円の振込を承認しました。相手の銀行に届いたかは、銀行が確かめています`, `${TO}への 3,000円の振込が、相手の銀行に届きました`]],
    [['SENDING', 'RETURNED'], [`${TO}への 3,000円の振込を承認しましたが、届かずに口座へ戻りました`]],
    [['FAILED'], [`${TO}への 3,000円の振込を承認しましたが、振り込めませんでした`]],
    [['CANCELLED'], []], [['EXPIRED'], []],
  ].map(async ([steps, said]) => {
    const queue = ['PENDING', ...steps];
    const c = await card('transfer', transfer, { calm: true, tool: () => ({ content: [], structuredContent: { ...transfer, ...numbers, approveUrl: `${ORIGIN}/approve/x`, status: queue.length > 1 ? queue.shift() : queue[0] } }) });
    await c.f.getByText('承認すると、そのことをこの画面が会話に送ります。').waitFor();
    await c.page.waitForTimeout(3300 * (steps.length + 1));
    assert.deepEqual((await c.log()).said, said, steps.join());
    // 会話を開き直しても、もう一度は送らない
    await c.page.evaluate(() => window.again());
    await c.page.waitForTimeout(800);
    assert.equal((await c.log()).said.length, said.length, `${steps}: 開き直した後`);
    await c.page.close();
  }));
  for (const [caps, fail] of [[{ ...FULL, message: undefined }, false], [FULL, true]]) {
    let status = 'PENDING';
    const c = await card('transfer', transfer, { calm: true, caps, tool: () => ({ content: [], structuredContent: { ...transfer, ...numbers, approveUrl: `${ORIGIN}/approve/x`, status } }) });
    await c.page.evaluate((x) => { window.failSay = x; }, fail);
    await c.f.getByRole('button', { name: '銀行のページで承認する' }).waitFor();
    assert.equal(await c.f.getByText('この画面が会話に送ります').count(), fail ? 1 : 0);
    status = 'DONE';
    await c.f.getByText('振り込みました', { exact: true }).waitFor({ timeout: 8000 });
    if (fail) await c.f.getByText('振り込みました」と入力してください').waitFor();
    await c.page.close();
  }
  ok('振込の承認の結果を会話に 1 回だけ送り、送れないときは入力する文を案内する');
  {
    const calls = [];
    const c = await card('transfer', transfer, { tool: (p) => { calls.push(p.name); return { content: [], structuredContent: p.name === 'cancel_transfer' ? { ...transfer, status: 'CANCELLED', balanceAfter: undefined } : { ...transfer, ...numbers, approveUrl: `${ORIGIN}/approve/x` } }; } });
    await c.f.getByRole('button', { name: '修正する' }).click();
    await c.f.getByText('取り消しました').waitFor();
    assert.deepEqual([calls.at(-1), (await c.log()).said], ['cancel_transfer', [`星野 太郎 さん（みかづき銀行 ほしぞら支店 …1834）への 3,000円 の振込を直したい`]]);
    await c.page.close();
    const e = await card('balance', '口座がまだありません。', { isError: true });
    await e.f.getByText('口座がまだありません。').waitFor();
    await e.page.close();
    const narrow = await card('transactions', linesOf('2026-12', 'all'), { modes: ['inline'] });
    assert.equal(await narrow.f.locator('#all').isVisible(), false);
    await narrow.f.getByText('会話で聞くと答えます').waitFor();
    await narrow.page.close();
  }
  ok('「修正する」は取り消してから会話に送る。エラーと、大きな画面のない環境も案内が出る');

  // 色。文字は 4.5:1、図は面と 3:1、帯の隣どうしは明るさが 1.3 倍以上違う
  for (const dark of [false, true]) {
    const c = await card('transactions', linesOf('2026-12', 'all'), { dark });
    const lum = await c.page.frames()[1].evaluate(() => Object.fromEntries(['ink', 'soft', 'accent', 'on', 'gecko', 'c0', 'c1', 'c2', 'c3', 'c4'].map((k) => {
      const e = document.createElement('i'); e.style.color = `var(--${k})`; document.body.append(e);
      const x = document.createElement('canvas').getContext('2d'); x.fillStyle = getComputedStyle(e).color; x.fillRect(0, 0, 1, 1);
      const [r, g, b] = [...x.getImageData(0, 0, 1, 1).data].map((v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; });
      return [k, 0.2126 * r + 0.7152 * g + 0.0722 * b];
    })));
    lum.bg = dark ? 0.0194 : 1;
    const ratio = (a, b) => (Math.max(lum[a], lum[b]) + 0.05) / (Math.min(lum[a], lum[b]) + 0.05);
    const show = {};
    for (const [a, b, min] of [['ink', 'bg', 4.5], ['soft', 'bg', 4.5], ['accent', 'bg', 4.5], ['on', 'accent', 4.5], ['gecko', 'bg', 3], ['c0', 'c1', 1.3], ['c1', 'c2', 1.3], ['c2', 'c3', 1.3], ['c4', 'bg', 1.9], ['c3', 'bg', 1.9]]) {
      show[`${a}/${b}`] = ratio(a, b).toFixed(2);
      if (ratio(a, b) < min) problems.push(`色 ${dark ? '暗' : '明'} ${a}/${b} ${ratio(a, b).toFixed(2)} < ${min}`);
    }
    console.log(dark ? '暗い面' : '明るい面', JSON.stringify(show));
    await c.page.close();
  }

  }

  if (part !== 'cards' && part !== 'wait') {
  // 銀行のページ
  const bundled = await build({ stdin: { resolveDir: `${root}apps/bank/src/pages`, loader: 'ts', contents: "export * from './pages.ts'; export * from './views.ts';" }, bundle: true, write: false, format: 'esm', platform: 'node', loader: { '.txt': 'text' }, external: ['@aws-sdk/*'] });
  const pages = await import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].contents).toString('base64')}`);
  const now = 1_798_000_000, expiresAt = now + 300, id32 = 'x'.repeat(32);
  const transferOf = (over = {}) => pages.transferView({ id: id32, name: '星野 太郎', bank: 'みかづき銀行', ...numbers, branch: '301', fromBranch: BRANCH, amount: 1000000, expiresAt, ...over }, now);
  const view = transferOf();
  const planOf = (cards) => pages.planView({ id: id32, cards, fromNumber: numbers.fromNumber, fromBranch: BRANCH, expiresAt }, (x) => x, now);
  const issue = planOf([cardOf(0, { name: 'ひだまり日用品店ほか', total: 100000, perPayment: 20000, shops: SHOPS.slice(0, 3) })]), issues = planOf([...budget, cardOf(3)]);
  const lift = pages.resumeView({ ...budget[1], id: id32, expiresAt }, budget[1].shops, 28400, now);
  const pay = pages.paymentView({ id: id32, cardName: '食費', shopName: SHOPS[1], amount: 3280, expiresAt }, 28724, now);
  const bank = { login: pages.loginPage('u', 'Claude'), open: pages.openPage('u', 'Claude', false), approve: pages.approvePage(view), issue: pages.approvePage(issue), issues: pages.approvePage(issues), lift: pages.approvePage(lift), pay: pages.approvePage(pay), start: pages.phoneStartPage(), register: pages.phoneRegisterPage(false), lost: pages.phoneRegisterPage(true), message: pages.messagePage('この手続きは進められません', pages.closedText('transfer', 'DONE')) };
  const bankPages = Promise.all([{ width: 1280 }, { width: 1280, dark: true }, { width: 320 }, { width: 320, dark: true }].map(async (v) => {
    for (const [name, html] of Object.entries(bank)) {
      const page = await browser.newPage({ viewport: { width: v.width, height: v.width === 320 ? 640 : 900 }, colorScheme: v.dark ? 'dark' : 'light', reducedMotion: 'reduce' });
      page.on('pageerror', (e) => problems.push(`${name}: ${e.message}`));
      await page.route(`${ORIGIN}/**`, async (r) => {
        const path = new URL(r.request().url()).pathname;
        if (path === '/') return r.fulfill({ contentType: 'text/html; charset=utf-8', body: html });
        if (path.endsWith('webauthn.js')) return r.fulfill({ contentType: 'text/javascript', body: 'globalThis.gekko={startAuthentication:async()=>({}),startRegistration:async()=>({})}' });
        if (path.endsWith('/declare')) return r.fulfill({ status: 400, json: { error: '取引の目的を選んでください。' } });
        return r.fulfill({ json: path.endsWith('/verify') ? { doneAt: '12月28日 10:24' } : {} });
      });
      await page.goto(ORIGIN);
      await inspect(page, `bank-${name}-${tag(v)}`, page);
      const box = await page.locator('.app').boundingBox();
      assert.equal(Math.round(box.width), v.width === 320 ? 320 : 420);
      if (name === 'open') {
        await page.click('#s1 button');
        await page.getByText('取引の目的を選んでください。').waitFor();
        const gap = await page.evaluate(() => document.querySelector('#s1 button').getBoundingClientRect().top - document.querySelector('#msg').getBoundingClientRect().bottom);
        assert.ok(gap >= 8 && gap <= 20, `知らせとボタンの間 ${gap}px`);
        await inspect(page, `bank-open-msg-${tag(v)}`, page);
      }
      if (['approve', 'issue', 'issues', 'lift', 'pay'].includes(name)) {
        // カードの条件を承認するときは、条件を読み終えた先にボタンが来る
        if (name === 'approve' || (v.width !== 320 && name === 'pay')) assert.ok(await page.locator('#ok').evaluate((e) => e.getBoundingClientRect().bottom <= innerHeight), `${name}: 承認ボタンが最初から見える`);
        const want = {
          issue: /カードを発行しますか[\s\S]*合計\s*100,000[\s\S]*ひだまり日用品店、あさつゆ食品、つきあかり電器[\s\S]*20,000円[\s\S]*1月5日まで[\s\S]*銀行はあなたに承認を求めません[\s\S]*支店（\d{3}） 普通預金\s3104821/,
          issues: /カードを 4 枚発行しますか[\s\S]*合計\s*55,000[\s\S]*日用品[\s\S]*10,000円[\s\S]*食費[\s\S]*30,000円[\s\S]*あさつゆ食品、あまやどり薬店[\s\S]*3,000円を超えたら求める[\s\S]*毎回求める[\s\S]*こはる書房[\s\S]*承認を求める額を超えた支払いのほかは/,
          lift: /残り\s*28,400[\s\S]*食費[\s\S]*10,000円[\s\S]*3,000円を超えたら求める[\s\S]*1月5日まで/,
          pay: /この支払いを承認しますか[\s\S]*3,280[\s\S]*あさつゆ食品[\s\S]*食費[\s\S]*1 回だけ使えるカード番号[\s\S]*28,724円/,
        }[name];
        if (want) assert.match(await page.locator('.app').innerText(), want);
        assert.ok(await page.evaluate(() => document.querySelector('#v').getBoundingClientRect().bottom <= document.querySelector('.dock').getBoundingClientRect().top), '承認に要る情報が、ボタンに隠れない');
        await page.click('#ok');
        await page.getByRole('heading', { name: { approve: '振り込みました', issue: 'AI 用カードを発行しました', issues: 'AI 用カードを 4 枚発行しました', lift: '停止を解除しました', pay: '支払いを承認しました' }[name] }).waitFor();
        assert.equal(await page.locator('.dock button').count(), 1);
        await inspect(page, `bank-${name}-done-${tag(v)}`, page);
      }
      await page.close();
    }
  }));
  const bankOk = () => ok('銀行のページは、広い画面では幅 420px のアプリの形、狭い画面では全面。承認後は同じ画面が結果に変わる');

  // 「スマホ」の小窓。サーバーの答えを差し替えて、登録 → 待ち受け → 通知 → 承認 → 完了 → 作り直し → 取り消し → 登録の失効 を通す
  await Promise.all([bankPages.then(bankOk), ...[{ width: 420 }, { width: 420, dark: true }, { width: 320 }, { width: 320, dark: true }, { width: 420, calm: true }, { width: 1280 }].map(async (v) => {
    const page = await browser.newPage({ viewport: { width: v.width, height: v.width === 320 ? 640 : 800 }, colorScheme: v.dark ? 'dark' : 'light', reducedMotion: v.calm ? 'reduce' : 'no-preference' });
    page.on('pageerror', (e) => problems.push(`小窓: ${e.message}`));
    // パソコンの通知を差し替え、出た通知を記録する。隠れているかと、選ばれているかも、試験から変える
    await page.addInitScript(() => {
      window.toasts = []; window.behind = false; window.asked = 0;
      Object.defineProperty(document, 'hidden', { get: () => window.behind });
      document.hasFocus = () => !window.behind;
      window.focus = () => { window.behind = false; };
      window.Notification = class { static get permission() { return localStorage.perm ?? 'default'; } static async requestPermission() { window.asked++; return this.permission; }
        constructor(title, o) { this.text = `${title} ${o.body}`; window.toasts.push(this); } close() { this.closed = true; } };
    });
    let next = {}, verified = [], fail = false, late = true, registered = false, lost = false;
    await page.route(`${ORIGIN}/**`, async (r) => {
      const path = new URL(r.request().url()).pathname;
      if (path === '/phone/app') return r.fulfill({ contentType: 'text/html; charset=utf-8', body: registered ? pages.phonePage() : pages.phoneRegisterPage(lost) });
      if (path.endsWith('webauthn.js')) return r.fulfill({ contentType: 'text/javascript', body: 'globalThis.gekko={startAuthentication:async()=>({})}' });
      if (path === '/assets/tick.js') return r.fulfill({ contentType: 'text/javascript', body: pages.TICK_JS });
      if (path === '/phone/register/verify') return r.fulfill({ json: { ticket: 't', replaces: true } });
      if (path === '/phone/register/identify') {
        if (late) { late = false; return r.fulfill({ status: 400, json: { error: '時間切れです。' } }); }
        registered = true;
        return r.fulfill({ json: { ok: true } });
      }
      if (path === '/phone/next') return registered ? r.fulfill({ json: next }) : r.fulfill({ status: 401, json: { error: '-' } });
      if (path.endsWith('/verify')) {
        if (fail) return r.fulfill({ status: 400, json: { error: '確かめられませんでした。' } });
        verified.push(path); next = { id: next.id, status: 'DONE' };
        return r.fulfill({ json: { doneAt: '12月28日 10:24' } });
      }
      return r.fulfill({ json: {} });
    });
    const pending = (id, over = {}) => ({ id, status: 'PENDING', view: transferOf({ id, ...over }) });
    const name = (n) => `phone-${n}-${tag(v)}${v.calm ? '-calm' : ''}`;
    const shot = (n) => inspect(page, name(n), page);
    // 通知は見出しにわざと重なるので、重なりは調べず画像だけを残す
    const photo = async (n) => { await page.waitForTimeout(400); if (shots) await page.screenshot({ path: `${shots}/${name(n)}.png` }); };
    const sheet = page.locator('#sheet'), notice = page.locator('#notice');
    await page.goto(`${ORIGIN}/phone/app`);
    await page.click('#register');
    await page.getByRole('heading', { name: '本人確認（模擬）' }).waitFor();
    await page.getByText('前の端末は使えなくなります。').last().waitFor();
    await page.getByText('まだ登録は終わっていません。').waitFor();
    await page.getByText('端末の登録 2 / 2').waitFor();
    await shot('1-identify');
    // 時間切れなら最初に戻り、もう一度登録できる
    await page.click('#ic');
    await page.getByText('時間切れです。').waitFor();
    await page.click('#register'); await page.click('#ic');
    await page.getByText('この端末を登録しました。').waitFor();
    // 登録の直後に許可を求め、見送っても、ボタンでもう一度求められる
    assert.equal(await page.evaluate(() => window.asked), 1);
    await shot('2-waiting');
    await page.evaluate(() => { localStorage.perm = 'denied'; });
    await page.getByText('パソコンの通知が止められている').waitFor();
    await page.evaluate(() => { localStorage.perm = 'default'; });
    await page.locator('#allow').waitFor();
    await page.evaluate(() => { localStorage.perm = 'granted'; });
    await page.click('#allow');
    await page.getByText('パソコンの通知でお知らせします。').waitFor();
    assert.equal(await page.locator('#allow').isVisible(), false);
    await page.reload();
    await page.getByRole('heading', { name: '承認の通知を待っています' }).waitFor();
    next = pending('one');
    await notice.waitFor();
    assert.equal((await notice.innerText()).replace(/\s+/g, ' '), dress('ゲッコー銀行 承認をお願いします'));
    // 自動では開かず、押すまで相手と金額はどこにも出ない
    await page.waitForTimeout(3000);
    assert.equal(await sheet.isVisible(), false);
    assert.doesNotMatch(await page.locator('.app').innerText(), /星野|1,000,000/);
    await photo('3-notice');
    await notice.click();
    if (v.calm) assert.equal(await sheet.evaluate((e) => getComputedStyle(e).transitionDuration), '0s');
    await page.waitForTimeout(600);
    await shot('4-approve');
    assert.equal(await notice.isVisible(), false);
    assert.match(await sheet.innerText(), /1,000,000[\s\S]*星野 太郎[\s\S]*みかづき銀行 ほしぞら支店（301） 2051834[\s\S]*支店（\d{3}） 普通預金\s3104821[\s\S]*あと約5分[\s\S]*承認する/);
    assert.ok(await sheet.locator('#ok').evaluate((e) => e.getBoundingClientRect().bottom <= innerHeight), '承認ボタンが最初から見える');
    // 閉じても通知は残り、押すとまた出る
    await sheet.getByRole('button', { name: '承認せずに閉じる' }).click();
    assert.equal(await sheet.isVisible(), false);
    await notice.click();
    await page.waitForTimeout(600);
    fail = true;
    await sheet.locator('#ok').click();
    await sheet.getByText('確かめられませんでした。').waitFor();
    fail = false;
    await sheet.locator('#ok').click();
    await sheet.getByRole('heading', { name: '振り込みました' }).waitFor();
    await page.waitForTimeout(2300);
    assert.equal(await sheet.isVisible(), true);
    assert.deepEqual(verified, ['/approve/one/verify']);
    await shot('5-done');
    // 完了のまま次が来ると、結果を残して通知を重ねる。押すと新しい内容になる
    next = pending('two', { name: '朝日 ゆう', amount: 500 });
    await notice.waitFor({ timeout: 6000 });
    assert.equal(await sheet.getByRole('heading', { name: '振り込みました' }).isVisible(), true);
    await photo('6-next');
    await notice.click();
    await sheet.getByText('朝日 ゆう').waitFor();
    // 見ている間に作り直されると、古い内容を閉じ、通知からやり直す
    next = pending('three', { name: '朝日 ゆう', amount: 700 });
    await page.getByText('前の内容は承認できなくなりました。').waitFor({ timeout: 6000 });
    assert.equal(await sheet.isVisible(), false);
    await photo('7-remade');
    await notice.click();
    await sheet.getByText('700').waitFor();
    next = { id: 'three', status: 'CANCELLED' };
    await page.getByText('会話で取り消されました。').waitFor();
    assert.equal(await sheet.isVisible(), false);
    assert.equal(await notice.isVisible(), false);
    await shot('8-cancelled');
    // カードの発行も、同じ通知から承認できる。前の振込の内容は残らない
    next = { id: 'card', status: 'PENDING', view: { ...issue, id: 'card' } };
    await notice.click({ timeout: 6000 });
    await sheet.getByRole('heading', { name: 'AI 用カードを発行しますか' }).waitFor();
    await page.waitForTimeout(600);
    await shot('9-card');
    assert.ok(await sheet.evaluate((e) => e.querySelector('#v').getBoundingClientRect().bottom <= e.querySelector('.dock').getBoundingClientRect().top), '条件がボタンに隠れない');
    assert.match(await sheet.innerText(), /合計\s*100,000[\s\S]*ひだまり日用品店、あさつゆ食品、つきあかり電器[\s\S]*20,000円[\s\S]*1月5日まで[\s\S]*銀行はあなたに承認を求めません[\s\S]*支店（\d{3}） 普通預金\s3104821/);
    assert.doesNotMatch(await sheet.innerText(), /朝日|振込/);
    await sheet.locator('#ok').click();
    await sheet.getByRole('heading', { name: 'AI 用カードを発行しました' }).waitFor();
    await shot('10-card-done');
    await sheet.getByRole('button', { name: '閉じる' }).click();
    // 複数枚の発行では、全部の条件の先にボタンが来る。支払いの承認に、前のカードの条件は残らない
    next = { id: 'cards', status: 'PENDING', view: { ...issues, id: 'cards' } };
    await notice.click({ timeout: 6000 });
    await sheet.getByRole('heading', { name: 'AI 用カードを 4 枚発行しますか' }).waitFor();
    await page.waitForTimeout(600);
    assert.equal(await sheet.locator('.card').count(), 4);
    assert.ok(await sheet.evaluate((e) => [...e.querySelectorAll('.card')].at(-1).getBoundingClientRect().bottom <= e.querySelector('.dock').getBoundingClientRect().top), '最後のカードがボタンに隠れない');
    await shot('11-cards');
    next = { id: 'pay', status: 'PENDING', view: { ...pay, id: 'pay' } };
    await page.getByText('前の内容は承認できなくなりました。').waitFor({ timeout: 6000 });
    await notice.click();
    await sheet.getByRole('heading', { name: 'この支払いを承認しますか' }).waitFor();
    await page.waitForTimeout(600);
    assert.equal(await sheet.locator('.card').count(), 0);
    await shot('12-pay');
    await sheet.locator('#ok').click();
    await sheet.getByRole('heading', { name: '支払いを承認しました' }).waitFor();
    await sheet.getByRole('button', { name: '閉じる' }).click();
    // 裏に隠れていても、パソコンの通知が出る。押すと前に出て、承認画面が開く
    const toasts = () => page.evaluate(() => window.toasts.map((t) => [t.text, !!t.closed]));
    assert.deepEqual(await toasts(), []);
    const hide = () => page.evaluate(() => { window.behind = true; document.dispatchEvent(new Event('visibilitychange')); });
    await hide();
    next = pending('four', { name: '朝日 ゆう', amount: 900 });
    await page.waitForFunction(() => window.toasts.length === 1, undefined, { timeout: 12000 });
    assert.deepEqual(await toasts(), [[dress('ゲッコー銀行（ダミー） 承認をお願いします'), false]]);
    await page.evaluate(() => window.toasts[0].onclick());
    await sheet.getByText('900').waitFor();
    assert.deepEqual([await page.evaluate(() => window.behind), (await toasts())[0][1]], [false, true]);
    // 取り消されると、出したままの通知も消える
    await hide();
    next = pending('five');
    await page.waitForFunction(() => window.toasts.length === 2, undefined, { timeout: 12000 });
    next = { id: 'five', status: 'CANCELLED' };
    await page.waitForFunction(() => window.toasts[1].closed, undefined, { timeout: 12000 });
    await page.evaluate(() => { window.behind = false; document.dispatchEvent(new Event('visibilitychange')); });
    registered = false; lost = true;
    await page.getByText('この端末の登録は、使えなくなりました。').waitFor({ timeout: 6000 });
    await page.close();
  })]);
  ok('小窓が裏に隠れていても、パソコンの通知が出る。押すと承認画面が開き、取り消されると消える');
  ok('小窓は、登録すると次から待ち受けで開く。通知は用件だけで、押すと承認画面が開く。閉じる、失敗、完了、作り直し、取り消し、登録の失効に追いつく');
  }
  assert.deepEqual(problems, []);
  console.log('すべて成功');
} finally { await browser.close(); }
