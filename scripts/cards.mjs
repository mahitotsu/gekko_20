/**
 * 会話内のカードと銀行のページを、手元のブラウザで操作して確かめる。AWS にはつながない。
 * claude.ai の代わりに、公式の AppBridge で作った簡単なホストに載せる。
 *   node scripts/cards.mjs [画像を置くフォルダー] [--part=cards か --part=pages]
 * part は、会話のカード（cards）と銀行のページ（pages）を、別々に並べて動かすときに使う。なければ両方を動かす
 */
import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import { chromium } from '@playwright/test';
import { build } from 'esbuild';
import { applyTo, sampleJournals } from '@gekko/core';

const root = new URL('../', import.meta.url).pathname;
const shots = process.argv.slice(2).find((a) => !a.startsWith('--'));
const part = process.argv.find((a) => a.startsWith('--part='))?.slice(7);
assert.ok([undefined, 'cards', 'pages'].includes(part), `知らない part: ${part}`);
if (shots) await mkdir(shots, { recursive: true });
const ok = (name) => console.log(`OK  ${name}`);
const ORIGIN = 'https://bank.test';

// 見本の明細から、サーバーと同じ形の結果を作る
const all = applyTo('demo', 0, sampleJournals('demo', '2026-12-28')).lines.reverse();
const sum = (ls, s) => ls.reduce((n, l) => n + Math.max(l.amount * s, 0), 0);
const months = ['2026-09', '2026-10', '2026-11', '2026-12'];
const linesOf = (month, direction) => {
  const inMonth = all.filter((l) => l.at.startsWith(month));
  const sign = direction === 'in' ? 1 : -1, m = new Map();
  for (const l of inMonth) if (l.amount * sign > 0) m.set(l.category, (m.get(l.category) ?? 0) + Math.abs(l.amount));
  return {
    last4: '4821', month, months, direction, in: sum(inMonth, 1), out: sum(inMonth, -1),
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
const balance = { aiCard: 3724, last4: '4821', balance: all[0].balance, asOf: '2026-12-28T10:24:00', from: '2026-11-28', days, topDeposit: { day: '2026-12-25', category: '給与' }, in: sum(month, 1), out: sum(month, -1) };
const transfer = { id: 'x'.repeat(32), name: '星野 太郎', bank: 'みかづき銀行', last4: '1834', fromLast4: '4821', amount: 3000, fee: 0, status: 'PENDING', balanceAfter: all[0].balance - 3000 };
/** 画面だけが読む全桁 */
const numbers = { number: '2051834', fromNumber: '3104821' };

const SHOPS = ['ひだまり日用品店', 'あさつゆ食品', 'つきあかり電器'];
const aiCard = { id: 'c'.repeat(32), status: 'PENDING', total: 5000, perPayment: 2000, shops: SHOPS.slice(0, 1), lastDay: '2027-01-05', fromLast4: '4821', uses: [] };
const used = { status: 'ACTIVE', remaining: 3724, uses: [{ at: '2026-12-29T10:24:00', description: 'ひだまり日用品店', amount: -1276 }, { at: '2026-12-29T09:10:00', description: '返金 ひだまり日用品店', amount: 780 }, { at: '2026-12-29T09:00:00', description: 'ひだまり日用品店', amount: -780 }] };
const readLines = ({ name, arguments: a }) => ({ content: [], structuredContent: name === 'get_account_number' ? { number: numbers.fromNumber } : linesOf(a.month ?? '2026-12', a.direction) });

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
    await readFile(`${root}apps/bank-ui/dist/${name}.html`, 'utf8'),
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
  assert.doesNotMatch(await target.locator('body').innerText(), /(…|\.\.\.|末尾)\s*\d/, `${label}: 口座番号を省略しない`);
  assert.ok(r.over <= 0 && !r.outside.length, `${label}: はみ出し ${JSON.stringify(r)}`);
  assert.deepEqual(r.small, [], `${label}: 低すぎるボタン（指なら 44px、会話のカードをマウスで使うなら 36px）`);
  assert.deepEqual(r.touching, [], `${label}: 重なり`);
  if (target !== p) assert.equal(r.coarse, p.viewportSize().width < 480, `${label}: 指で押す端末の再現`);
  assert.equal(r.marks, target === p ? 0 : 1, `${label}: 銀行の印`);
  assert.ok(r.actions <= 2, `${label}: 下の操作が ${r.actions} 個`);
  if (shots) await p.screenshot({ path: `${shots}/${label}.png`, fullPage: true });
}
const VIEWS = [{ width: 640 }, { width: 640, dark: true }, { width: 320 }, { width: 320, dark: true }];
const tag = (v) => `${v.width}${v.dark ? '-dark' : ''}`;

try {
  if (part !== 'pages') {
  await Promise.all(VIEWS.map(async (v) => {
    const lines = readLines;
    for (const [name, data, tool] of [['balance', balance, lines], ['transactions', linesOf('2026-12', 'all'), lines]]) {
      const c = await card(name, data, { ...v, tool });
      if (name === 'balance') await c.f.locator('#title', { hasText: '普通預金 3104821' }).waitFor();
      await inspect(c.page, `${name}-${tag(v)}`);
      if (name === 'balance') {
        await c.f.getByRole('button', { name: '明細を見る' }).click();
        await c.f.locator('#lines h2').first().waitFor();
        assert.equal(await c.f.locator('#title').innerText(), '普通預金 3104821 の明細');
        await inspect(c.page, `balance-full-${tag(v)}`);
      }
      if (name === 'transactions') {
        assert.equal(await c.f.locator('#lines li').count(), 5);
        await c.f.locator('#all').click();
        await c.f.locator('#lines h2').first().waitFor();
        assert.equal(await c.f.locator('#lines li').count(), data.lines.length);
        await c.f.locator('#title', { hasText: '普通預金 3104821 の明細' }).waitFor();
        await inspect(c.page, `transactions-full-${tag(v)}`);
        await c.f.getByRole('button', { name: '2026年11月' }).click();
        await c.f.getByRole('button', { name: '入金' }).click();
        await c.f.locator('#totallabel', { hasText: '入金の合計' }).waitFor();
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
    assert.equal(await c.f.locator('.payee .acct').innerText(), 'みかづき銀行 2051834', '自分で照らし合わせられるように、相手の口座番号は全桁を出す');
    assert.equal(await c.f.locator('#me').innerText(), 'あなた 3104821');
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
    assert.ok(!JSON.stringify(await c.log()).includes('2051834'), '会話には全桁を送らない');
    await c.page.close();
  }));
  ok('3 種類のカードが、明暗と幅 320 / 640px ではみ出さず、操作は下に 2 つまで');
  ok('明細は 5 件だけを会話に出し、大きな画面で全件、月、入出金を切り替えられる');
  ok('承認されると、カードが自分で「振り込みました」に変わり、ヤモリが相手に届く');

  await Promise.all(VIEWS.map(async (v) => {
    const approveUrl = `${ORIGIN}/approve/x`, full = { ...aiCard, fromNumber: numbers.fromNumber };
    let now = { ...full, waiting: 'card', approveUrl }; const calls = [];
    const tool = ({ name }) => {
      calls.push(name);
      if (name === 'stop_ai_card') now = { ...now, status: 'STOPPED' };
      if (name === 'close_ai_card') now = { ...now, status: 'CLOSED', remaining: 0, waiting: undefined, approveUrl: undefined };
      if (name === 'prepare_card_resume') now = { ...now, waiting: 'resume', approveUrl };
      return { content: [], structuredContent: name.startsWith('get') || name.startsWith('prepare') ? now : undefined };
    };
    const c = await card('ai-card', aiCard, { ...v, tool });
    const see = (label) => inspect(c.page, `ai-card-${label}-${tag(v)}`), press = (name) => c.f.getByRole('button', { name }).click();
    await c.f.getByRole('button', { name: '銀行のページで承認する' }).waitFor();
    assert.match(await c.f.locator('body').innerText(), /準備ができました[\s\S]*まだお金は動いていません[\s\S]*合計の上限[\s\S]*5,000円[\s\S]*ひだまり日用品店[\s\S]*2,000円[\s\S]*1月5日まで[\s\S]*普通預金 3104821[\s\S]*何を買うかは、銀行では確かめません/);
    await see('1-pending');
    await press('銀行のページで承認する');
    assert.deepEqual((await c.log()).opened, [approveUrl]);
    now = { ...now, phone: true };
    await c.f.getByText('スマホの画面に通知しました').waitFor({ timeout: 8000 });
    await see('2-phone');
    now = { ...full, ...used, shops: SHOPS };
    await c.f.getByText('残り（合計 5,000円のうち）').waitFor({ timeout: 8000 });
    assert.match((await c.log()).context.at(-1), /使える。残り 3,724円/);
    await see('3-active');
    await press('停止する');
    await c.f.getByText('AI 用カード（停止中）').waitFor();
    await see('4-stopped');
    await press('停止を解除する');
    await c.f.getByText('銀行のページで承認すると、この画面が変わります。').waitFor();
    assert.equal((await c.log()).opened.length, 2);
    await see('5-resume');
    now = { ...full, ...used, shops: SHOPS };
    await c.f.getByRole('button', { name: '停止する' }).waitFor({ timeout: 8000 });
    // 解約は元に戻せないので、もう一度押して確かめる
    await press('解約して残額を戻す');
    assert.ok(!calls.includes('close_ai_card'));
    await see('6-closing');
    await press('解約を確定する');
    await c.f.getByText('AI 用カード（解約済み）').waitFor();
    assert.equal(await c.f.locator('#act button:visible').count(), 0);
    await see('7-closed');
    assert.ok(!JSON.stringify(await c.log()).includes(numbers.fromNumber), '会話には全桁を送らない');
    await c.page.close();
    const at = '2026-12-29T10:24:00', shop = SHOPS[0], ids = { number: '7KQ2-M4XR-9TBC', orderId: 'order-Zk3vQ9pLx2TnB7yRw5HcMa1D' };
    for (const [label, data, want] of [
      ['paid', { result: 'PAID', shop, amount: 1276, at, remaining: 3724, already: false, ...ids }, /支払いました[\s\S]*ひだまり日用品店[\s\S]*1,276円[\s\S]*3,724円[\s\S]*7KQ2-M4XR-9TBC[\s\S]*order-/],
      ['again', { result: 'PAID', shop, amount: 1276, at, remaining: 3724, already: true }, /支払い済みです[\s\S]*2 重には引き落としていません/],
      ['declined', { result: 'DECLINED', shop, amount: 4800, remaining: 3724, orderId: ids.orderId, reason: '1 回の上限 2,000円を超えています。' }, /断りました[\s\S]*4,800円[\s\S]*お金は動いていません[\s\S]*1 回の上限 2,000円[\s\S]*3,724円/],
      ['unconfirmed', { result: 'UNCONFIRMED', shop, amount: 1276, at, remaining: 3724, ...ids }, /確認を待っています[\s\S]*2 重に払わずに/],
    ]) {
      const p = await card('payment', data, v);
      assert.match(await p.f.locator('body').innerText(), want);
      assert.equal(await p.f.locator('button').count(), 0);
      await inspect(p.page, `payment-${label}-${tag(v)}`);
      await p.page.close();
    }
  }));
  ok('AI 用カードは、承認、停止、解除、解約に合わせて画面が変わり、解約は 2 回押して確かめる。利用のお知らせは、断った理由も出す');
  {
    // 古い会話に残った画面。解約済みのカードから、作り直した別のカードを止めたり解約したりできない
    const calls = [];
    let now = { ...aiCard, ...used };
    const c = await card('ai-card', { ...aiCard, ...used }, { tool: ({ name }) => { calls.push(name); return { content: [], structuredContent: now }; } });
    await c.f.getByRole('button', { name: '停止する' }).waitFor();
    now = { ...now, status: 'CLOSED', remaining: 0 };
    await c.f.getByRole('button', { name: '停止する' }).click();
    await c.f.getByText('AI 用カード（解約済み）').waitFor();
    assert.ok(!calls.includes('stop_ai_card'));
    await c.page.close();
    for (const status of ['CANCELLED', 'FAILED', 'EXPIRED', 'SUPERSEDED', 'ENDED']) {
      const e = await card('ai-card', aiCard, { calm: true, tool: () => ({ content: [], structuredContent: { ...aiCard, ...(status === 'ENDED' ? used : {}), fromNumber: numbers.fromNumber, status } }) });
      await e.f.locator('#note', { hasText: 'お金は動いていません' }).or(e.f.locator('#note', { hasText: '残額が普通預金に戻ります' })).waitFor();
      assert.equal(await e.f.getByRole('button', { name: '承認する' }).count(), 0);
      assert.equal(await e.f.locator('#still').isVisible(), false);
      await inspect(e.page, `ai-card-${status}`);
      await e.page.close();
    }
    const failing = await card('ai-card', { ...aiCard, ...used }, { tool: ({ name }) => (name === 'stop_ai_card' ? { isError: true, content: [{ type: 'text', text: '混み合っています。' }] } : { content: [], structuredContent: { ...aiCard, ...used } }) });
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
      assert.equal(await c.f.locator('#title').innerText(), '普通預金 3104821 の明細');
      await mode(c, 'inline');
      await c.f.locator('#now').waitFor();
      assert.deepEqual([await c.f.locator('#title').innerText(), await c.f.locator('#detail').isVisible()], ['普通預金 3104821', false]);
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
    assert.deepEqual([await slow.f.locator('#title').innerText(), await slow.f.locator('#detail').isVisible(), await slow.f.locator('#wait').isVisible()], ['普通預金 3104821', false, false]);
    await slow.page.close();
    const broken = await card('balance', balance, { tool: () => ({ isError: true, content: [{ type: 'text', text: '調べられませんでした。' }] }) });
    await broken.f.getByRole('button', { name: '明細を見る' }).click();
    await broken.f.getByText('調べられませんでした。').waitFor();
    assert.equal(await broken.f.locator('#title').innerText(), '普通預金 …4821 の明細', '全桁を読めないときだけ末尾 4 桁');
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
  for (const status of ['DONE', 'CANCELLED', 'FAILED', 'EXPIRED', 'SUPERSEDED']) {
    let release;
    const gate = new Promise((r) => { release = r; });
    const c = await card('transfer', transfer, { calm: true, tool: async () => { await gate; return { content: [], structuredContent: { ...transfer, ...numbers, status, doneAt: status === 'DONE' ? '2026-12-28T10:24:00' : undefined, balanceAfter: status === 'DONE' ? 1000 : undefined } }; } });
    assert.equal(await c.f.locator('#act button:visible').count(), 0);
    release();
    await c.page.waitForTimeout(300);
    assert.equal(await c.f.getByRole('button', { name: '銀行のページで承認する' }).count(), 0);
    assert.equal(await c.f.locator('#still').isVisible(), false);
    assert.equal(await c.f.locator('#act button:visible').count(), status === 'DONE' || status === 'SUPERSEDED' ? 0 : 1);
    await inspect(c.page, `transfer-${status}`);
    await c.page.close();
  }
  ok('終わった振込を開き直しても、承認ボタンは一度も出ない');
  {
    const calls = [];
    const c = await card('transfer', transfer, { tool: (p) => { calls.push(p.name); return { content: [], structuredContent: p.name === 'cancel_transfer' ? { ...transfer, status: 'CANCELLED', balanceAfter: undefined } : { ...transfer, ...numbers, approveUrl: `${ORIGIN}/approve/x` } }; } });
    await c.f.getByRole('button', { name: '修正する' }).click();
    await c.f.getByText('取り消しました').waitFor();
    assert.deepEqual([calls.at(-1), (await c.log()).said], ['cancel_transfer', [`星野 太郎 さん（みかづき銀行 …1834）への 3,000円 の振込を直したい`]]);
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

  if (part !== 'cards') {
  // 銀行のページ
  const bundled = await build({ stdin: { resolveDir: `${root}apps/bank/src/pages`, loader: 'ts', contents: "export * from './pages.ts'; export * from './views.ts';" }, bundle: true, write: false, format: 'esm', platform: 'node', loader: { '.txt': 'text' }, external: ['@aws-sdk/*'] });
  const pages = await import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].contents).toString('base64')}`);
  const now = 1_798_000_000, expiresAt = now + 300, id32 = 'x'.repeat(32);
  const transferOf = (over = {}) => pages.transferView({ id: id32, name: '星野 太郎', bank: 'みかづき銀行', ...numbers, amount: 1000000, expiresAt, ...over }, now);
  const view = transferOf();
  const terms = { id: id32, total: 100000, perPayment: 20000, lastDay: '2027-01-05', fromNumber: numbers.fromNumber, expiresAt };
  const issue = pages.issueView(terms, SHOPS, now), lift = pages.resumeView(terms, SHOPS, 98400, now);
  const bank = { login: pages.loginPage('u', 'Claude'), open: pages.openPage('u', 'Claude', false), approve: pages.approvePage(view), issue: pages.approvePage(issue), lift: pages.approvePage(lift), start: pages.phoneStartPage(), register: pages.phoneRegisterPage(false), lost: pages.phoneRegisterPage(true), message: pages.messagePage('この手続きは進められません', pages.closedText('transfer', 'DONE')) };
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
      if (['approve', 'issue', 'lift'].includes(name)) {
        // 条件の多いカードを縦の短い画面で開いたときは、条件を読み終えた先にボタンが来る
        if (name === 'approve' || v.width !== 320) assert.ok(await page.locator('#ok').evaluate((e) => e.getBoundingClientRect().bottom <= innerHeight), '承認ボタンが最初から見える');
        if (name !== 'approve') assert.match(await page.locator('.app').innerText(), name === 'issue' ? /合計\s*100,000[\s\S]*ひだまり日用品店、あさつゆ食品、つきあかり電器[\s\S]*20,000円[\s\S]*銀行はあなたに承認を求めません[\s\S]*1月5日まで[\s\S]*普通預金 3104821/ : /残り\s*98,400[\s\S]*20,000円[\s\S]*1月5日まで/);
        assert.ok(await page.evaluate(() => document.querySelector('#v').getBoundingClientRect().bottom <= document.querySelector('.dock').getBoundingClientRect().top), '承認に要る情報が、ボタンに隠れない');
        await page.click('#ok');
        await page.getByRole('heading', { name: { approve: '振り込みました', issue: 'AI 用カードを発行しました', lift: '停止を解除しました' }[name] }).waitFor();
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
    assert.equal((await notice.innerText()).replace(/\s+/g, ' '), 'ゲッコー銀行 承認をお願いします');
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
    assert.match(await sheet.innerText(), /1,000,000[\s\S]*星野 太郎[\s\S]*みかづき銀行 2051834[\s\S]*普通預金 3104821[\s\S]*あと約5分[\s\S]*承認する/);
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
    const fits = await sheet.locator('#ok').evaluate((e) => e.getBoundingClientRect().bottom <= innerHeight);
    if (v.width !== 320) assert.ok(fits, '小窓の大きさでは、条件とボタンが最初からすべて見える');
    assert.ok(await sheet.evaluate((e) => e.querySelector('#v').getBoundingClientRect().bottom <= e.querySelector('.dock').getBoundingClientRect().top), '条件がボタンに隠れない');
    assert.match(await sheet.innerText(), /合計\s*100,000[\s\S]*ひだまり日用品店、あさつゆ食品、つきあかり電器[\s\S]*20,000円[\s\S]*銀行はあなたに承認を求めません[\s\S]*1月5日まで[\s\S]*普通預金 3104821/);
    assert.doesNotMatch(await sheet.innerText(), /朝日|振込/);
    await sheet.locator('#ok').click();
    await sheet.getByRole('heading', { name: 'AI 用カードを発行しました' }).waitFor();
    await shot('10-card-done');
    await sheet.getByRole('button', { name: '閉じる' }).click();
    // 裏に隠れていても、パソコンの通知が出る。押すと前に出て、承認画面が開く
    const toasts = () => page.evaluate(() => window.toasts.map((t) => [t.text, !!t.closed]));
    assert.deepEqual(await toasts(), []);
    const hide = () => page.evaluate(() => { window.behind = true; document.dispatchEvent(new Event('visibilitychange')); });
    await hide();
    next = pending('four', { name: '朝日 ゆう', amount: 900 });
    await page.waitForFunction(() => window.toasts.length === 1, undefined, { timeout: 12000 });
    assert.deepEqual(await toasts(), [['ゲッコー銀行（ダミー） 承認をお願いします', false]]);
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
