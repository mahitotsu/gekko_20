/**
 * ツールの定義を、公開中のものと比べる。
 * claude.ai は前のツールリストを使い続けることがあるので、前の一覧からの呼び出しが動かなくなる変更は、ここで失敗させる
 */
import { readFile, writeFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { createSnapshot, diffSnapshots } from '@mcp-contracts/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { person, rpc, said, shop, start, stop } from './lib/harness.ts';

/** どうしても要る、前の呼び出しを壊す変更。変更の ID と、壊してよい理由。公開したら消す */
const ACCEPTED: Record<string, string> = {};

type Tools = Parameters<typeof createSnapshot>[0]['tools'];
const SERVERS = {
  ゲッコー銀行: { file: '../published-tools.gekko.json', list: async () => (await person('道具')).list() },
  うみねこ銀行: { file: '../published-tools.umineko.json', list: async () => (await person('道具', 5, 'umineko')).list() },
  こかげマーケット: { file: '../../shop/published-tools.json', list: () => rpc(shop, '/mcp', {}, {}, {}, 'tools/list') },
};
/** 画面の URI の、中身の印を除く。公開のたびに変わり、前の版の URI も読めるため */
const plain = (tools: Tools): Tools => JSON.parse(JSON.stringify(tools).replace(/\.[0-9a-f]{10}\.html/g, '.html'));
const snapshot = (tools: Tools) => createSnapshot({
  server: { name: 'x', version: '0' } as never, tools: plain(tools), resources: [], resourceTemplates: [], prompts: [], capture: {} as never,
});
/** 説明文と性質の変更、必須をやめる変更は、呼び出しを壊さない。ほかの「要確認」は、引数が黙って捨てられることがあるので、壊す側に入れる */
const HARMLESS = /^tool\.[^.]+\.(description|annotations)$|\.(descriptionChanged|requiredRemoved)$/;
const compare = (before: Tools, after: Tools) => {
  const { changes } = diffSnapshots(snapshot(before), snapshot(after));
  // 見出し、画面、見える相手の変更は、道具が比べない
  for (const x of plain(after)) {
    const old = plain(before).find((b) => b.name === x.name);
    if (old && !changes.some((c) => c.name === x.name) && !isDeepStrictEqual(old, x)) changes.push({ id: `tool.${x.name}.look`, category: 'tool', name: x.name, severity: 'safe', type: 'modified', message: `${x.name} の見出しか画面が変わった` });
  }
  return { changes, breaking: changes.filter((c) => c.severity === 'breaking' || (c.severity === 'warning' && !HARMLESS.test(c.id))) };
};

beforeAll(start);
afterAll(stop);

describe('公開中のツールとの比較', () => {
  const seen = new Set<string>();
  it.each(Object.entries(SERVERS))('%s', async (name, { file, list }) => {
    const path = new URL(file, import.meta.url), now = plain((await list()).tools);
    if (process.env.SAVE_TOOLS) return writeFile(path, `${JSON.stringify(now, null, 2)}\n`);
    const { changes, breaking } = compare(JSON.parse(await readFile(path, 'utf8')), now);
    console.log(changes.length ? `${name}: ツールの定義が変わる。公開した後に、ツールリストの更新が要る\n${changes.map((c) => `  ${c.severity} ${c.id}`).join('\n')}` : `${name}: ツールの定義は同じ。ツールリストの更新は要らない`);
    // 形は任意でも、中の処理が求めれば壊れる。形の比較では分からない
    if (changes.some((c) => /\.inputSchema\..*\.added$/.test(c.id))) console.log('  任意の引数が増えた。それを付けない前の呼び出しも、同じように動くかを確かめる');
    breaking.forEach((c) => seen.add(c.id));
    expect(breaking.filter((c) => !(c.id in ACCEPTED)).map((c) => `${c.id}: ${c.message}`), '前のツールリストからの呼び出しが動かなくなる').toEqual([]);
  });
  it.skipIf(process.env.SAVE_TOOLS)('壊してよい変更の一覧に、済んだものを残さない', () => {
    expect(Object.keys(ACCEPTED).filter((id) => !seen.has(id))).toEqual([]);
  });
});

describe('比べ方', () => {
  const schema = (properties: object, required: string[] = []) => ({ type: 'object' as const, properties, required });
  const shops = (...names: string[]) => ({ type: 'string', enum: names, description: 'お店' });
  const tool = (inputSchema: object, more: object = {}) => ({ name: 'pay', description: '払う', inputSchema, ...more });
  const before = [tool(schema({ shop: shops('a', 'b'), amount: { type: 'integer', maximum: 100 }, note: { type: 'string' } }, ['shop']))] as unknown as Tools;
  const with_ = (properties: object, required = ['shop'], more: object = {}) => [tool(schema({ ...(before[0]!.inputSchema as any).properties, ...properties }, required), more)] as unknown as Tools;
  const verdict = (after: Tools) => { const { changes, breaking } = compare(before, after); return [changes.length > 0, breaking.length > 0]; };
  it.each<[string, Tools]>([
    ['ツールを消す', []],
    ['必須の引数を足す', with_({ branch: { type: 'string' } }, ['shop', 'branch'])],
    ['任意の引数を必須にする', with_({}, ['shop', 'note'])],
    ['任意の引数を消す', [tool(schema({ shop: shops('a', 'b'), amount: { type: 'integer', maximum: 100 } }, ['shop']))] as unknown as Tools],
    ['選択肢を減らす', with_({ shop: shops('a') })],
    ['上限を下げる', with_({ amount: { type: 'integer', maximum: 50 } })],
    ['型を変える', with_({ note: { type: 'integer' } })],
  ])('壊す: %s', (_, after) => expect(verdict(after)).toEqual([true, true]));
  it.each<[string, Tools]>([
    ['ツールを足す', [...before, { ...before[0]!, name: 'other' }]],
    ['任意の引数を足す', with_({ branch: { type: 'string' } })],
    ['選択肢を増やす', with_({ shop: shops('a', 'b', 'c') })],
    ['上限を上げる', with_({ amount: { type: 'integer', maximum: 200 } })],
    ['ツールの説明を変える', with_({}, ['shop'], { description: '支払う' })],
    ['必須をやめる', with_({}, [])],
    ['引数の説明を変える', with_({ shop: { ...shops('a', 'b'), description: '店' } })],
    ['見出しと画面を変える', with_({}, ['shop'], { title: '支払い', _meta: { ui: { resourceUri: 'ui://x' } } })],
  ])('壊さない: %s', (_, after) => expect(verdict(after)).toEqual([true, false]));
});

describe('前の一覧からの呼び出し', () => {
  it('ないツールと合わない引数には、ツールリストが古い可能性を伝える。正しい呼び出しと、銀行が断る返事には足さない', async () => {
    const a = await person('古'), buy = (name: string, args: object) => rpc(shop, '/mcp', { name, arguments: args });
    expect(await a.call('old_tool')).toMatchObject({ code: -32602, message: expect.stringMatching(/old_tool not found.*今のゲッコー銀行にはありません.*ツールリストを更新/) });
    expect((await (await person('古海', 5, 'umineko')).call('old_tool')).message).toContain('今のうみねこ銀行にはありません');
    expect((await buy('old_tool', {})).message).toContain('今のこかげマーケット（ダミー）にはありません');
    for (const [r, field] of [[await a.call('prepare_transfer', { amount: 'x' }), 'amount'], [await buy('get_product', { id: 'x' }), 'productId']]) {
      expect(r.isError).toBe(true);
      expect(said(r)).toMatch(new RegExp(`${field}[\\s\\S]*ツールリストを使っている可能性もあります`));
    }
    for (const r of [await a.call('get_balance'), await a.call('prepare_transfer', { amount: 1 }), await buy('get_product', { productId: 'none' })]) expect(said(r)).not.toContain('ツールリスト');
  });
  it('呼び出し元、ツールの名前、渡した一覧の印を記録し、引数と利用者は記録しない', async () => {
    const lines: string[] = [], log = console.log;
    console.log = (x: string) => { lines.push(x); };
    try {
      const a = await person('記');
      await a.list(); await a.call('prepare_transfer', { payeeId: 'himitsu', amount: 777 });
      expect(lines.join('\n')).not.toMatch(/himitsu|777|h-記/);
    } finally { console.log = log; }
    const [listed, called] = lines.map((x) => JSON.parse(x));
    expect(listed).toMatchObject({ method: 'tools/list', client: 't', status: 200, tools: expect.stringMatching(/^[0-9a-f]{10}$/) });
    expect(called).toMatchObject({ method: 'tools/call', tool: 'prepare_transfer' });
  });
});
