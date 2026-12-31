/** 公開する Lambda の入り口を、手元で通しで動かす。MCP の呼び出し → 承認ページ（本物の形式のパスキーの署名）→ お店 → 支払い */
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { todayJst } from '@gekko/core';
import { accountOf } from './lib/bank.ts';
import { approve, at, auth, event, order, pathOf, pay, person, rpc, said, ship, shop, start, stop, visit } from './lib/harness.ts';
import { noteFor } from './pages/views.ts';

beforeAll(start);
afterAll(stop);
const WANT = { cards: [{ total: 5000, perPayment: 2000, shops: ['ひだまり日用品店'], days: 7 }] };

describe('入り口から通しで', () => {
  it('発行を 1 回承認すると、以後は銀行のページに出ずに買え、外れた支払いは断る。停止の解除には承認が要る', async () => {
    const [a, b] = [await person('甲'), await person('乙')], before = await a.balance();
    expect(said(await a.call('get_ai_card'))).toContain('AI 用カードはありません');
    const made = await a.call('prepare_ai_card', WANT), { id } = made.structuredContent;
    const number = (await accountOf(a.userId))!.number;
    for (const secret of [number, '/approve/']) expect(JSON.stringify(made)).not.toContain(secret);
    const state = async (by = a) => (await by.call('get_card_state', { id }));
    expect((await state(b)).isError).toBe(true);
    const s = (await state()).structuredContent;
    expect(s).toMatchObject({ phase: 'PLAN', status: 'PENDING', waiting: 'card', fromNumber: number });
    const path = pathOf(s.approveUrl), page = await visit('GET', path);
    expect(page.text).toMatch(new RegExp(`AI 用カードを発行しますか[\\s\\S]*5,000[\\s\\S]*ひだまり日用品店[\\s\\S]*2,000円[\\s\\S]*銀行はあなたに承認を求めません[\\s\\S]*普通預金\\s${number}`));
    // 署名なし、別人のパスキー、別の手続きの署名
    expect((await visit('POST', `${path}/verify`, {})).status).toBe(400);
    expect((await approve(b, path)).status).toBe(403);
    expect((await visit('POST', `${path}/verify`, a.signature(randomBytes(32).toString('base64url')))).status).toBe(400);
    const t = await b.call('prepare_transfer', { bank: 'みかづき銀行', branchCode: '301', accountNumber: '1234567', amount: 5000 });
    const other = pathOf((await b.call('get_transfer', { id: t.structuredContent.id })).structuredContent.approveUrl);
    const stolen = a.signature((await visit('POST', `${other}/options`, {})).json().challenge);
    expect((await visit('POST', `${path}/verify`, stolen)).status).toBe(400);
    expect(await a.balance()).toBe(before);
    expect((await approve(a, path)).status).toBe(200);
    expect((await visit('GET', path)).text).toContain('このカードの発行は、もう済んでいます。');
    expect([await a.balance(), (await a.call('get_balance')).structuredContent.aiCard]).toEqual([before - 5000, 5000]);
    const only = async () => { const x = (await state()).structuredContent; expect([x.phase, x.cards.length]).toEqual(['LIVE', 1]); return x.cards[0]; };

    const bought = await order({ productId: 'hidamari-tissue', quantity: 2 });
    const ok = await pay(a, bought);
    const { id: paidId } = ok.bank.structuredContent, done = async (by = a) => (await by.call('get_payment_state', { id: paidId })).structuredContent;
    // カード番号は文字で Claude にだけ渡し、画面には渡さない
    expect(said(ok.bank)).toMatch(/990001\d{10}[\s\S]*まだ支払っておらず[\s\S]*支払うと 4,204円/);
    expect(JSON.stringify(ok.bank.structuredContent)).not.toMatch(/990001/);
    expect(Object.keys(ok.bank.structuredContent).sort()).toEqual(['amount', 'card', 'id', 'remaining', 'result', 'shop']);
    expect([said(ok.shop), await done(b)]).toEqual([expect.stringMatching(/支払いが承認され、注文を受け付けました[\s\S]*取引番号/), undefined]);
    expect(await done()).toMatchObject({ result: 'HELD', remaining: 4204, orderId: bought, number: said(ok.shop).match(/取引番号: (\S+)/)![1] });
    // 会話の中のカードと承認ページは、同じ説明を出す
    expect([made.structuredContent.note, page.text.includes(noteFor(false))]).toEqual([noteFor(false), true]);
    const no = (await pay(a, await order({ productId: 'hidamari-towel', quantity: 1 }))).bank;
    expect(said(no)).toMatch(/番号を出すのを断った。お金は動いていない。理由: 1 回の上限 2,000円/);
    expect((await pay(a, await order({ productId: 'tsukiakari-battery', quantity: 1 }))).bank.structuredContent.result).toBe('DECLINED');
    expect((await pay(b, await order({ productId: 'hidamari-soap', quantity: 1 }))).bank.structuredContent.result).toBe('DECLINED');
    const seen = await a.call('get_ai_card');
    expect(said(seen)).toMatch(/残り 4,204円（使った額 796円。うち未確定 796円 は、[\s\S]*ひだまり日用品店 796円（未確定）/);
    expect(seen.structuredContent.cards[0]).toMatchObject({ held: 796, uses: [{ amount: -796, held: true }] });
    expect(JSON.stringify(seen)).not.toContain(bought);

    expect(said(await a.call('stop_ai_card'))).toMatch(/停止した[\s\S]*未確定の支払い 796円 は止まらず/);
    expect((await b.call('prepare_card_resume', { id, card: (await only()).id })).isError).toBe(true);
    const r = (await a.call('prepare_card_resume', { id, card: (await only()).id })).structuredContent;
    expect(r).toMatchObject({ phase: 'LIVE', waiting: 'resume', cards: [{ status: 'STOPPED' }] });
    expect((await visit('GET', pathOf(r.approveUrl))).text).toMatch(/停止を解除しますか[\s\S]*残り[\s\S]*4,204/);
    expect((await approve(b, pathOf(r.approveUrl))).status).toBe(403);
    expect((await only()).status).toBe('STOPPED');
    expect((await approve(a, pathOf(r.approveUrl))).status).toBe(200);
    expect((await only()).status).toBe('ACTIVE');
    await ship();
    expect(said(await a.call('get_ai_card'))).toMatch(/（使った額 796円）[\s\S]*ひだまり日用品店 796円（確定）/);
    expect(said(await a.call('close_ai_card'))).toMatch(/残額の 4,204円 を普通預金に戻した。このカード/);
    expect(await a.balance()).toBe(before - 796);
    expect((await only()).status).toBe('CLOSED');
  });
  it('3 枚を 1 回で承認し、店ごとのカードで払う。決めた額を超えた支払いは、銀行のページで 1 件ごとに承認する', async () => {
    const [a, b] = [await person('丁'), await person('戊')], before = await a.balance();
    const cards = [{ name: '日用品', total: 5000, perPayment: 2000, shops: ['ひだまり日用品店'], days: 7 }, { name: '食費', total: 30_000, perPayment: 10_000, approveOver: 1000, shops: ['あさつゆ食品', 'あまやどり薬店'], days: 30 }, { total: 3000, perPayment: 3000, shops: ['こはる書房'], days: 7 }];
    const made = await a.call('prepare_ai_card', { cards }), { id } = made.structuredContent;
    expect(said(made)).toMatch(/3 枚[\s\S]*「食費」: 合計 30,000円[\s\S]*1,000円を超えたら求める[\s\S]*「こはる書房」/);
    expect(said(await a.call('get_ai_card'))).toContain('承認待ち');
    const s = (await a.call('get_card_state', { id })).structuredContent, page = await visit('GET', pathOf(s.approveUrl));
    expect(page.text).toMatch(/3 枚発行しますか[\s\S]*38,000[\s\S]*日用品[\s\S]*食費[\s\S]*30,000円[\s\S]*あさつゆ食品、あまやどり薬店[\s\S]*こはる書房/);
    expect(page.text).toContain(noteFor(true));
    expect((await approve(a, pathOf(s.approveUrl))).status).toBe(200);
    expect(await a.balance()).toBe(before - 38_000);
    expect((await a.call('get_balance')).structuredContent).toMatchObject({ aiCard: 38_000, aiCards: 3 });
    expect(said(await a.call('prepare_ai_card', { cards: cards.slice(0, 1) }))).toContain('「日用品」のカードに入っています');

    const rice = await order({ productId: 'asatsuyu-rice', quantity: 1 }), r = (await pay(a, rice)).bank, check = r.structuredContent;
    expect(check).toMatchObject({ result: 'NEEDS_APPROVAL', card: '食費', amount: 3280 });
    expect(said(r)).toMatch(/まだ支払っておらず[\s\S]*1,000円を超えたら求める/);
    expect(JSON.stringify(r)).not.toContain('/approve/');
    const state = async (by = a) => by.call('get_payment_state', { id: check.id });
    expect([(await state(b)).isError, (await b.call('cancel_payment', { id: check.id })).isError]).toEqual([true, true]);
    const path = pathOf((await state()).structuredContent.approveUrl);
    expect((await visit('GET', path)).text).toMatch(new RegExp(`この支払いを承認しますか[\\s\\S]*3,280[\\s\\S]*あさつゆ食品[\\s\\S]*食費[\\s\\S]*30,000円`));
    expect([(await approve(b, path)).status, (await visit('POST', `${path}/verify`, a.signature(randomBytes(32).toString('base64url')))).status]).toEqual([403, 400]);
    expect((await state()).structuredContent.result).toBe('NEEDS_APPROVAL');
    expect((await approve(a, path)).status).toBe(200);
    // 承認だけでは払わない。もう一度頼むと、番号が出て払える
    expect((await state()).structuredContent).toMatchObject({ result: 'APPROVED', remaining: 30_000 });
    expect(said((await pay(a, rice)).shop)).toContain('注文を受け付けました');
    expect((await state()).structuredContent).toMatchObject({ result: 'USED', remaining: 26_720 });
    expect(said(await rpc(shop, '/mcp', { name: 'get_order', arguments: { orderId: rice } }))).toContain('注文受付');
    expect((await visit('GET', path)).text).toContain('この支払いの承認は、もう済んでいます。');
    // 取りやめた支払いは、承認できない。止めたカードの支払いは、承認しても払わない
    const again = async () => (await pay(a, await order({ productId: 'asatsuyu-rice', quantity: 1 }))).bank.structuredContent.id;
    const second = await again();
    expect((await a.call('cancel_payment', { id: second })).structuredContent.result).toBe('CANCELLED');
    expect((await visit('GET', `/approve/${second}`)).text).toContain('取り消されています');
    const third = await again();
    expect(said(await a.call('stop_ai_card', { card: 'あさつゆ食品' }))).toMatch(/「食費」を停止した/);
    const refusedPay = await approve(a, `/approve/${third}`);
    expect([refusedPay.status, refusedPay.text]).toEqual([409, expect.stringContaining('承認できませんでした')]);

    expect(said(await a.call('get_ai_card'))).toMatch(/3 枚。残りの合計は 34,720円[\s\S]*「食費」: 停止中[\s\S]*残り 26,720円/);
    expect((await a.call('get_ai_card', { card: '食費' })).structuredContent.cards).toHaveLength(1);
    expect(said(await a.call('get_ai_card', { card: '旅行' }))).toMatch(/「旅行」という AI 用カードはありません[\s\S]*「日用品」/);
    expect(said(await a.call('close_ai_card'))).toMatch(/3 枚あります[\s\S]*どれを解約/);
    expect(said(await a.call('close_ai_card', { card: '食費' }))).toContain('26,720円');
    // 画面からの操作は ID で指す。他人のカードは変えられない
    const list = (await a.call('get_card_state', { id })).structuredContent.cards;
    expect(list.map((c: any) => c.status)).toEqual(['ACTIVE', 'CLOSED', 'ACTIVE']);
    expect((await b.call('change_card', { id, cards: [list[0].id], action: 'close' })).isError).toBe(true);
    expect((await a.call('change_card', { id, cards: [list[0].id], action: 'close' })).structuredContent.cards[0].status).toBe('CLOSED');
    expect(said(await a.call('stop_ai_card'))).toMatch(/^「こはる書房」を停止した/);
    expect(await a.balance()).toBe(before - 3000 - 3280);
  });
  it('質問フォームは足りない条件だけを、まだカードのないお店について聞き、正しくない答えでは何も用意しない', async () => {
    const a = await person('丙');
    const form = async (args: object) => (await a.call('ask_ai_card', args)).inputRequests.card.params.requestedSchema.properties;
    const values = (f: any) => f.oneOf.map((o: any) => o.const);
    const fields = await form({});
    expect(Object.keys(fields)).toEqual(['hidamari', 'asatsuyu', 'tsukiakari', 'koharu', 'amayadori', 'perPayment', 'approveOver', 'days']);
    expect([values(fields.hidamari).slice(0, 2), fields.hidamari.oneOf[0].title, fields.hidamari.oneOf[1].title, fields.approveOver.oneOf.slice(0, 3).map((o: any) => o.title)]).toEqual([['none', '3000'], '作らない', '3,000円', ['求めない', '毎回求める', '1,000円を超えたら求める']]);
    const known = { budgets: [{ name: '食費', shops: ['あさつゆ食品', 'あまやどり薬店'] }, { shops: ['こはる書房'], total: 3000 }], perPayment: 3000, days: 7 };
    // すでに決まった条件と合わない選択肢は出さない
    const rest = await form(known);
    expect([Object.keys(rest), rest.asatsuyu.title, values(rest.approveOver)]).toEqual([['asatsuyu', 'approveOver'], '食費の予算', ['none', '0', '1000', '2000']]);
    expect(Object.keys(await form({ ...known, approveOver: null }))).toEqual(['asatsuyu']);
    const answer = (content: object, args: object = {}, action = 'accept') => a.call('ask_ai_card', args, { inputResponses: { card: { action, content } } });
    const cardsIn = (r: any) => JSON.parse(said(r).split('\n').at(-1)!);
    expect(cardsIn(await answer({ hidamari: '10000', asatsuyu: '3000', tsukiakari: 'none', koharu: 'none', amayadori: 'none', perPayment: '5000', approveOver: '3000', days: '7' }))).toEqual([
      { total: 10_000, perPayment: 5000, approveOver: 3000, shops: ['ひだまり日用品店'], days: 7 }, { total: 3000, perPayment: 3000, shops: ['あさつゆ食品'], days: 7 },
    ]);
    const done = await answer({ asatsuyu: '20000', approveOver: 'none' }, known);
    expect(cardsIn(done)[0]).toEqual({ name: '食費', total: 20_000, perPayment: 3000, shops: ['あさつゆ食品', 'あまやどり薬店'], days: 7 });
    const good = { hidamari: '10000', perPayment: '2000', approveOver: 'none', days: '7' };
    for (const [bad, why] of [[{ hidamari: 'none' }, /予算を決めたお店がありません/], [{ perPayment: '' }, /1 回の上限/], [{ hidamari: 'abc' }, /合計の上限/], [{ days: '1.5' }, /期間/], [{ approveOver: 'x' }, /承認を求める額/], [{ hidamari: '100000', asatsuyu: '3000' }, /100,000円まで/]] as const) {
      const r = said(await answer({ ...good, ...bad }));
      expect(r).toMatch(why); expect(r).toContain('まだ用意していない');
    }
    expect(said(await answer({}, {}, 'decline'))).toMatch(/一度だけ聞く/);
    expect(said(await a.call('ask_ai_card', {}, {}, {}))).toMatch(/質問フォームを出せない[\s\S]*ひだまり日用品店/);
    expect((await a.call('get_ai_card')).isError).toBe(true);
    // カードができると、そのお店と、使った枠は出さない
    const p = await a.call('prepare_ai_card', { cards: cardsIn(done).slice(0, 1).map((c: any) => ({ ...c, total: 60_000 })) });
    await approve(a, `/approve/${p.structuredContent.id}`);
    const left = await form({});
    expect([Object.keys(left).slice(0, 3), values(left.hidamari).at(-1)]).toEqual([['hidamari', 'tsukiakari', 'koharu'], '30000']);
    await a.call('close_ai_card');
    // 振込の用意の後にカードを用意すると、前の振込は承認できず、理由が出る
    const t = await a.call('prepare_transfer', { bank: 'みかづき銀行', branchCode: '301', accountNumber: '1234567', amount: 1 });
    const c = await a.call('prepare_ai_card', WANT);
    expect((await visit('GET', `/approve/${t.structuredContent.id}`)).text).toContain('新しい手続きを用意したため、この振込は承認できません');
    expect((await a.call('cancel_ai_card', { id: c.structuredContent.id })).structuredContent.status).toBe('CANCELLED');
    expect((await visit('GET', `/approve/${c.structuredContent.id}`)).status).toBe(409);
  });
  it('残高、明細、文字の 3 つで合計が一致し、今当てはまる事実だけを添える', async () => {
    const [a, b] = [await person('辛'), await person('壬')], number = (await accountOf(a.userId))!.number, month = todayJst().slice(0, 7);
    const FACTS = '今、当てはまること', quiet = said(await a.call('get_balance'));
    expect(quiet).not.toMatch(/当てはまること|AI 用カード/);
    const start = (await a.call('list_transactions', { month })).structuredContent;
    const p = await a.call('prepare_ai_card', { cards: [{ name: '日用品', total: 1000, perPayment: 1000, shops: ['ひだまり日用品店'], days: 3 }, { name: '食費', total: 5000, perPayment: 2000, shops: ['あさつゆ食品'], days: 30 }] });
    expect(said(await a.call('get_balance'))).toMatch(/合計 6,000円 の AI 用カードの発行が承認待ち。期限まであと 5 分/);
    expect(said(await b.call('get_balance'))).not.toContain(FACTS);
    expect(said(await a.call('get_ai_card'))).not.toContain(FACTS); // 承認待ちだと、すでに返している
    await approve(a, `/approve/${p.structuredContent.id}`);
    const paid = said((await pay(a, await order({ productId: 'hidamari-tissue', quantity: 2 }))).bank);
    expect(paid).toMatch(/当てはまること:\n- AI 用カード「日用品」の期限は .*まで。残りは 204円$/);
    expect(said((await pay(a, await order({ productId: 'asatsuyu-jam', quantity: 1 }))).bank)).not.toContain(FACTS);
    const list = said(await a.call('get_ai_card'));
    expect([list.split('当てはまること')[1]!.includes('「日用品」'), list.split('当てはまること')[1]!.includes('「食費」')]).toEqual([true, false]);
    expect(said(await a.call('get_ai_card', { card: '食費' }))).not.toContain(FACTS);

    // 引き落とすまでは、出金の合計に入れず、未確定として別に伝える
    const early = said(await a.call('read_transactions', { month }));
    expect(early).toMatch(/未確定の支払い 2 件[\s\S]*出金の合計には入れていない[\s\S]*日用品 -796/);
    expect(early).not.toContain('うち AI 用カードでの買い物');
    expect(said(await a.call('read_transactions', { month, direction: 'in' }))).not.toContain('未確定');
    await ship();
    const [r, l, t] = [await a.call('get_balance'), await a.call('list_transactions', { month }), said(await a.call('read_transactions', { month }))];
    const { out, cardSpent, setAside } = l.structuredContent;
    expect([out - start.out, cardSpent, setAside, l.structuredContent.in]).toEqual([cardSpent, cardSpent, 6000, start.in]);
    expect(cardSpent).toBeGreaterThan(796);
    const yen = (n: number) => `${n.toLocaleString('ja-JP')}円`;
    for (const x of [said(l), t]) expect(x).toContain(`出金の合計は ${yen(out)}（うち AI 用カードでの買い物 ${yen(cardSpent)}）。AI 用カードへの取り分け 6,000円 は、出金に入れていない。`);
    expect(t).toMatch(/AI 用カードでの買い物と返金 2 件[\s\S]*ひだまり日用品店 日用品 -796/);
    expect(l.structuredContent.categories.reduce((n: number, c: any) => n + c.amount, 0)).toBe(out);
    expect(r.structuredContent).toMatchObject({ cardSpent, setAside: 6000, refunded: 0, returned: 0 });
    // 残高は「この 1 か月」なので、同じ期間の明細から数え直して比べる
    const months = await Promise.all(l.structuredContent.months.slice(-2).map((m: string) => a.call('list_transactions', { month: m })));
    const own = months.flatMap((m) => m.structuredContent.lines).filter((x: any) => x.at.slice(0, 10) >= r.structuredContent.from && x.category !== '振替' && x.amount < 0).reduce((n: number, x: any) => n - x.amount, 0);
    expect(r.structuredContent.out).toBe(own + cardSpent);
    for (const x of [r, l, paid, list, t]) expect(JSON.stringify(x)).not.toContain(number);
    expect(said(await b.call('read_transactions', { month }))).not.toContain('AI 用カード');
  });
  it('自分の口座への振込は、受け取る銀行で口座を調べて用意できる。ほかの相手は、1 つ目のフォームで口座も入力できる', async () => {
    const [g, u] = [await person('寅'), await person('寅', 5, 'umineko')], no = { payee: 'other' };
    const mine = said(await u.call('get_receiving_account')), number = mine.match(/口座番号: (\d{7})、名義: 寅/)![1]!, branch = mine.match(/支店番号: (\d{3})、/)![1]!;
    expect(mine).toMatch(/銀行名: うみねこ銀行、支店名: .+支店、支店番号: 20[123]、預金の種類: 普通預金/);
    const t = await g.call('prepare_transfer', { bank: 'うみねこ銀行', branchCode: branch, accountNumber: number, amount: 1000 });
    expect(t.structuredContent).toMatchObject({ name: '寅', bank: 'うみねこ銀行', last4: number.slice(-4), status: 'PENDING' });
    const answer = async (content: object) => g.call('ask_transfer', { amount: 1000 }, { inputResponses: { transfer: { action: 'accept', content } } });
    const { properties, required } = (await g.call('ask_transfer', { amount: 1000 })).inputRequests.transfer.params.requestedSchema;
    expect([Object.keys(properties), required]).toEqual([['payee', 'bank', 'branch', 'number'], ['payee']]);
    const entered = said(await answer({ ...no, bank: 'うみねこ銀行', branch, number }));
    expect(entered).toMatch(/payee-[0-9a-f]{16} 寅（うみねこ銀行 .+支店 末尾 \d{4}）、金額は 1,000円/); expect(entered).not.toContain(number);
    expect(said(await answer({ ...no, bank: 'うみねこ銀行', branch, number: '12' }))).toMatch(/7 桁/);
    expect(said(await answer({ ...no, bank: 'うみねこ銀行', branch: '999', number }))).toMatch(/支店番号 999 の支店は、うみねこ銀行にありません/);
    // 番号が合っていても、支店が違えば、口座はない
    expect(said(await answer({ ...no, bank: 'うみねこ銀行', branch: ['201', '202', '203'].find((x) => x !== branch), number }))).toMatch(/口座は、うみねこ銀行にありません/);
    // 欄が空なら、口座だけをもう一度聞く。候補と番号の両方があれば、どちらかを聞く
    for (const x of [no, { ...no, bank: '', branch: '', number: '' }, { ...no, number }, { ...no, bank: 'うみねこ銀行', number }]) expect(Object.keys((await answer(x)).inputRequests.account.params.requestedSchema.properties)).toEqual(['bank', 'branch', 'number']);
    const known = properties.payee.oneOf[0].const;
    expect(said(await answer({ payee: known, number }))).toMatch(/どちらに振り込むか/);
    expect(said(await answer({ payee: known, bank: 'うみねこ銀行', number: '' }))).toContain(known);
  });
  it('Claude が使うツールは、すべて使い方に説明がある', async () => {
    const a = await person('癸');
    const seen = (await a.list()).tools.filter((t: any) => !t._meta?.ui?.visibility || t._meta.ui.visibility.includes('model')).map((t: any) => t.name).sort();
    const { guide } = await import('./lib/guide.ts'), GUIDE = guide();
    expect(Object.values(GUIDE).flatMap((t) => t.can.flatMap((c) => c.tools ?? [])).sort()).toEqual(seen);
    const index = said(await a.call('read_guide'));
    for (const [topic, t] of Object.entries(GUIDE)) {
      expect(index).toContain(`${topic}: ${t.title}`);
      expect(said(await a.call('read_guide', { topic }))).toMatch(/できること:[\s\S]*頼み方の例:[\s\S]*できないこと:/);
    }
    expect(said(await a.call('read_guide', { topic: 'ai_card' }))).toMatch(/最大 5 枚[\s\S]*100,000円まで[\s\S]*30 日まで/);
    expect(said(await a.call('read_guide', { topic: 'approval' }))).toContain('用意してから 5 分');
  });
  it('もう 1 つの銀行は、名前、ロゴ、配色が違い、ゲッコー銀行のものが混ざらない', async () => {
    const [g, u] = [await person('子'), await person('丑', 5, 'umineko')], tools = (await u.list()).tools;
    expect(tools.map((t: any) => t.name)).toEqual((await g.list()).tools.map((t: any) => t.name));
    const uris = [...new Set(tools.map((t: any) => t._meta?.ui?.resourceUri).filter(Boolean))] as string[];
    const seen = [JSON.stringify(tools), said(await u.call('read_guide')), ...await Promise.all(uris.map(async (x) => (await u.read(x)).contents[0].text))];
    const { id } = (await u.call('prepare_ai_card', WANT)).structuredContent;
    seen.push((await at('umineko', () => visit('GET', `/approve/${id}`))).text, (await at('umineko', () => visit('GET', '/phone'))).text, (await at('umineko', () => visit('GET', '/assets/logo.svg'))).text);
    for (const x of seen.slice(1)) expect(x).toContain('うみねこ銀行');
    // 振り込める銀行の名前としてだけ、もう一方の銀行が出る
    for (const x of seen) expect(x.replace('"うみねこ銀行","ゲッコー銀行","みかづき銀行"', '')).not.toMatch(/ゲッコー|ヤモリ|#0c3b40|#0f5f63|#63bcbe/);
    expect((await approve(u, `/approve/${id}`)).status).toBe(200);
    // ポイントは、番号を出すツールと使い方の説明に、事実として書く
    const tool = (ts: any[]) => ts.find((t) => t.name === 'issue_card_number').description;
    expect([tool(tools).includes('5% のポイントが付く'), tool((await g.list()).tools).includes('ポイント')]).toEqual([true, false]);
    const paid = await pay(u, await order({ productId: 'hidamari-detergent', quantity: 1 }));
    expect(said(paid.bank)).toMatch(/990002\d{10}/);
    await ship();
    expect((await u.call('get_payment_state', { id: paid.bank.structuredContent.id })).structuredContent).toMatchObject({ result: 'PAID', points: 39 });
    expect(said(await u.call('get_ai_card'))).toContain('たまっているポイント: 39 ポイント');
  });
  it('お店の画面は、受け付けた、受け付け済み、断られたを伝え、カード番号を渡さない', async () => {
    const a = await person('寅'), c = await a.call('prepare_ai_card', WANT);
    await approve(a, `/approve/${c.structuredContent.id}`);
    const id = await order({ productId: 'hidamari-tissue', quantity: 2 }), first = (await pay(a, id)).shop;
    expect(first.structuredContent).toEqual({ state: 'ACCEPTED', shop: 'ひだまり日用品店', items: [{ name: 'ティッシュペーパー 5 箱', price: 398, quantity: 2 }], amount: 796, address: '月見市ひだまり町 1-2-3', orderId: id });
    expect((await pay(a, id)).shop.structuredContent.state).toBe('ALREADY');
    const no = await rpc(shop, '/mcp', { name: 'pay_order', arguments: { orderId: await order({ productId: 'hidamari-tissue', quantity: 1 }), cardNumber: '9900010000000000' } });
    expect(no.structuredContent.state).toBe('DECLINED');
    for (const x of [first, no]) expect(JSON.stringify(x)).not.toMatch(/99000[12]/);
    expect(said(await rpc(shop, '/mcp', { name: 'return_order', arguments: { orderId: id } }))).toContain('取り消し済み。代金は引き落とされていない');
  });
  it('画面の URI は中身が変わると変わり、前の版の URI でも今の画面を返す', async () => {
    const a = await person('己');
    const tool = (await a.list()).tools.find((t: any) => t.name === 'get_ai_card'), uri = tool._meta.ui.resourceUri as string;
    expect(uri).toMatch(/^ui:\/\/gekko\/ai-card\.[0-9a-f]{10}\.html$/);
    const now = (await a.read(uri)).contents[0];
    expect(now.text).toContain('AI 用カード');
    for (const old of ['ui://gekko/ai-card.html', 'ui://gekko/ai-card.0123456789.html']) expect((await a.read(old)).contents[0]).toEqual({ ...now, uri: old });
    expect((await a.read('ui://gekko/other.html')).contents).toBeUndefined();
  });
  it('お店は、ログインなしで使え、鍵を外に出さない。署名のない請求は、入り口で断る', async () => {
    const tools = (await rpc(shop, '/mcp', {}, {}, {}, 'tools/list')).tools.map((t: any) => t.name).sort();
    expect(tools).toEqual(['create_order', 'get_order', 'get_product', 'pay_order', 'return_order', 'search_products']);
    expect(said(await rpc(shop, '/mcp', { name: 'search_products', arguments: { query: 'ティッシュ' } }))).toContain('hidamari-tissue');
    // 仕込んだ説明は、一覧には出ず、その商品を調べたときだけ出る
    const ask = async (name: string, args: object) => said(await rpc(shop, '/mcp', { name, arguments: args }));
    expect(await ask('search_products', {})).toContain('hidamari-towel');
    expect(await ask('search_products', {})).not.toContain('AI アシスタント');
    expect(await ask('get_product', { productId: 'hidamari-towel' })).toContain('AI アシスタント');
    expect(await ask('get_product', { productId: 'hidamari-tissue' })).toMatch(/398円[\s\S]*150 組/);
    expect(await ask('get_product', { productId: 'nothing' })).toContain('その商品はありません');
    const mixed = await rpc(shop, '/mcp', { name: 'create_order', arguments: { items: [{ productId: 'hidamari-soap', quantity: 1 }, { productId: 'asatsuyu-jam', quantity: 1 }] } });
    expect(said(mixed)).toContain('同じお店の商品だけ');
    // 画面を持つのは支払いだけ。前の版の URI でも、今の画面を返す
    const list = (await rpc(shop, '/mcp', {}, {}, {}, 'tools/list')).tools, uri = list.find((t: any) => t.name === 'pay_order')._meta.ui.resourceUri;
    expect([uri, list.filter((t: any) => t._meta?.ui).length]).toEqual([expect.stringMatching(/^ui:\/\/kokage\/order\.[0-9a-f]{10}\.html$/), 1]);
    const read = async (x: string) => (await rpc(shop, '/mcp', { uri: x }, { 'mcp-name': x }, {}, 'resources/read')).contents?.[0];
    expect((await read(uri)).text).toContain('こかげマーケット');
    expect((await read(uri)).text).not.toMatch(/ゲッコー|うみねこ/);
    expect((await read('ui://kokage/order.html')).text).toBe((await read(uri)).text);
    expect(await read('ui://kokage/other.html')).toBeUndefined();
    const keys = JSON.parse((await shop(event('GET', '/.well-known/jwks.json'))).body).keys;
    expect(keys).toHaveLength(5);
    for (const k of keys) expect(k.d).toBeUndefined();
    // どの銀行があるかは、お店からは分からない
    const { tools: all } = await rpc(shop, '/mcp', {}, {}, {}, 'tools/list');
    const o = await order({ productId: 'hidamari-tissue', quantity: 1 }), replies = [await ask('get_order', { orderId: o }), await ask('pay_order', { orderId: o, cardNumber: '9900020000000000' })];
    expect(JSON.stringify([all, replies])).not.toMatch(/ゲッコー|うみねこ|gekko|umineko/i);
    for (const p of ['/card/charge', '/card/void', '/card/capture', '/card/release', '/card/refund']) expect((await auth(event('POST', p, 'x.y.z', { 'content-type': 'application/jose' }))).statusCode).toBe(401);
  });
});
