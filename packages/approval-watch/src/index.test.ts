import { focusManager } from '@tanstack/query-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { watch, type Options } from './index.ts';

// query-core は、window がなければサーバーの中とみなし、定期の読み直しをしない
vi.hoisted(() => { (globalThis as { window?: unknown }).window ??= new EventTarget(); });

type Status = 'WAIT' | 'SENDING' | 'DONE' | 'CANCELLED';
interface X { id: string; status: Status; memo?: string }
const x = (status: Status, memo?: string): X => ({ id: 'a', status, ...(memo && { memo }) });
const answer = (structuredContent: X) => ({ content: [], structuredContent: { ...structuredContent } });
const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);

/** 偽の銀行と会話。log には、画面、Claude、会話に伝えた順に残る */
function setup(more: Partial<Options<X>> = {}, begin: { state?: X; tool?: (name: string) => Promise<unknown> } = {}) {
  const log: string[] = [], calls: string[] = [];
  const bank = { state: begin.state ?? x('WAIT'), tool: begin.tool };
  const app = {
    callServerTool: vi.fn(async ({ name }: { name: string }) => { calls.push(name); return (bank.tool ? await bank.tool(name) : answer(bank.state)) as never; }),
    updateModelContext: vi.fn(async (p: { content?: { text?: string }[] }) => { log.push(`Claude ${p.content![0]!.text}`); return {}; }),
  };
  const w = watch<X>(app as never, {
    first: x('WAIT'), read: { name: 'get', arguments: { id: 'a' } },
    next: (s) => (s.status === 'WAIT' || s.status === 'SENDING' ? 3000 : false),
    draw: (s) => void log.push(`画面 ${s.status}`),
    context: (a, b) => (a.status === b.status ? undefined : b.status),
    news: (a, b, unsent) => (b.status === 'DONE' && a.status !== 'DONE' ? (unsent ? 'まとめて完了' : '完了') : b.status === 'SENDING' && a.status === 'WAIT' ? '確認中' : undefined),
    hold: (a, b) => b.status === 'SENDING' && a.status !== 'SENDING',
    say: async (text) => { log.push(`会話 ${text}`); return true; },
    trouble: (on) => { if (on) log.push('読めない'); },
    ...more,
  });
  open.push(w);
  return { w, bank, log, calls, said: () => log.filter((l) => l.startsWith('会話')) };
}
const open: { stop(): void }[] = [];
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { for (const w of open.splice(0)) w.stop(); focusManager.setFocused(undefined); vi.useRealTimers(); });
const press = { failed: '失敗' };

describe('会話の外での承認を待つ', () => {
  it('最初に読んだ状態は、終わっていても会話に送らない', async () => {
    const t = setup({}, { state: x('DONE') });
    await wait(0);
    expect(t.log).toEqual(['画面 DONE']);
    await wait(60_000);
    expect(t.calls.length).toBe(1);
  });
  it('変わったら、画面、Claude、会話の順に 1 回だけ伝え、その後は読まない', async () => {
    const t = setup();
    await wait(2900);
    expect(t.calls.length).toBe(1);
    t.bank.state = x('DONE');
    await wait(200);
    expect(t.log).toEqual(['画面 WAIT', '画面 DONE', 'Claude DONE', '会話 完了']);
    await wait(60_000);
    expect([t.calls.length, t.said().length]).toEqual([2, 1]);
  });
  it('同じ状態なら描き直さず、状態以外が変わったときは画面だけを変える', async () => {
    const t = setup();
    await wait(3100);
    expect([t.calls.length, t.log]).toEqual([2, ['画面 WAIT']]);
    t.bank.state = x('WAIT', '通知した');
    await wait(3000);
    expect(t.log).toEqual(['画面 WAIT', '画面 WAIT']);
  });
  it.each([['銀行が断る', async () => ({ isError: true, content: [{ type: 'text', text: '混雑' }] })], ['つながらない', async () => { throw new Error('x'); }]])('読めなければ知らせ、6 秒後に読み直す: %s', async (_, tool) => {
    const on: boolean[] = [], t = setup({ trouble: (b) => void on.push(b) }, { tool });
    await wait(5900);
    expect([t.calls.length, on]).toEqual([1, [true]]);
    t.bank.tool = undefined;
    await wait(200);
    expect([t.calls.length, on]).toEqual([2, [true, false]]);
    t.bank.tool = tool;
    await wait(3000);
    expect([t.calls.length, on]).toEqual([3, [true, false, true]]);
    await wait(5800);
    expect(t.calls.length).toBe(3);
    await wait(200);
    expect(t.calls.length).toBe(4);
  });
  it('隠れている間は読まず、戻るとすぐに読む', async () => {
    const t = setup();
    await wait(0);
    focusManager.setFocused(false);
    await wait(30_000);
    expect(t.calls.length).toBe(1);
    t.bank.state = x('DONE');
    focusManager.setFocused(true);
    await wait(0);
    expect([t.calls.length, t.said()]).toEqual([2, ['会話 完了']]);
  });
  it.each([[undefined, 2], [() => false, 1]])('終わった後に戻ったときに読むかは、画面が決める', async (onReturn, count) => {
    const t = setup({ onReturn }, { state: x('DONE') });
    await wait(0);
    focusManager.setFocused(false);
    focusManager.setFocused(true);
    await wait(0);
    expect(t.calls.length).toBe(count);
  });
  it('すぐに進みそうな状態は次の回まで待ち、まとめて 1 回で送る。長引けば途中も送る', async () => {
    const t = setup();
    await wait(0);
    t.bank.state = x('SENDING');
    await wait(3000);
    expect(t.said()).toEqual([]);
    t.bank.state = x('DONE');
    await wait(3000);
    expect(t.said()).toEqual(['会話 まとめて完了']);
    const u = setup();
    await wait(0);
    u.bank.state = x('SENDING');
    await wait(6000);
    expect(u.said()).toEqual(['会話 確認中']);
    u.bank.state = x('DONE');
    await wait(3000);
    expect(u.said()).toEqual(['会話 確認中', '会話 完了']);
  });
  it('会話への送信が終わるまで、次を読まない', async () => {
    let allow!: (ok: boolean) => void;
    const sent = vi.fn(), t = setup({ hold: undefined, sent, say: () => new Promise((r) => { allow = r; }) });
    await wait(0);
    t.bank.state = x('SENDING');
    await wait(30_000);
    expect([t.calls.length, sent.mock.calls]).toEqual([2, []]);
    allow(false);
    await wait(3100);
    expect([t.calls.length, sent.mock.calls]).toEqual([3, [[false]]]);
  });
});

describe('ボタンの操作', () => {
  it.each<[Status, string[]]>([['CANCELLED', []], ['DONE', ['会話 完了']]])('読み直しの途中でも、遅れて届いた古い状態を使わない: %s', async (end, said) => {
    const t = setup();
    await wait(0);
    let release!: () => void;
    t.bank.tool = (name) => (name === 'get' ? new Promise((r) => { release = () => r(answer(x('WAIT'))); }) : Promise.resolve(answer(x(end))));
    await wait(3000);
    expect(t.calls).toEqual(['get', 'get']);
    expect(await t.w.act({ name: 'cancel', arguments: {} }, press)).toBeUndefined();
    release();
    await wait(60_000);
    expect(t.log).toEqual(['画面 WAIT', `画面 ${end}`, `Claude ${end}`, ...said]);
    expect(t.calls).toEqual(['get', 'get', 'cancel']);
  });
  it('操作の間は読まない。断られたら理由を返し、読み直しに戻る', async () => {
    const t = setup();
    await wait(0);
    let refuse!: (r: unknown) => void;
    t.bank.tool = () => new Promise((r) => { refuse = r; });
    const done = t.w.act({ name: 'cancel', arguments: {} }, press);
    await wait(10_000);
    expect(t.calls).toEqual(['get', 'cancel']);
    refuse({ isError: true, content: [{ type: 'text', text: '混雑' }] });
    expect(await done).toBe('混雑');
    t.bank.tool = async () => { throw new Error('x'); };
    expect(await t.w.act({ name: 'cancel', arguments: {} }, press)).toBe('失敗');
    t.bank.tool = undefined;
    await wait(3000);
    expect(t.calls.at(-1)).toBe('get');
    expect(t.log).toEqual(['画面 WAIT']);
  });
  it('操作に決めた文があれば、いつもの文の代わりに送る', async () => {
    const t = setup();
    await wait(0);
    t.bank.state = x('CANCELLED');
    await t.w.act({ name: 'cancel', arguments: {} }, { ...press, say: (s) => (s.status === 'CANCELLED' ? '直したい' : undefined) });
    expect(t.said()).toEqual(['会話 直したい']);
  });
  it('止めた後は、読まず、描かず、送らない', async () => {
    const t = setup();
    await wait(0);
    let release!: () => void;
    t.bank.tool = () => new Promise((r) => { release = () => r(answer(x('DONE'))); });
    await wait(3000);
    t.w.stop();
    release();
    focusManager.setFocused(false);
    focusManager.setFocused(true);
    await wait(60_000);
    expect([t.calls.length, t.log]).toEqual([2, ['画面 WAIT']]);
  });
});
