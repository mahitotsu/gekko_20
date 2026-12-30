/** Agent SDK で Claude と何往復も会話する。利用者の設定、記憶、ほかの接続先は読み込ませない */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { query, type EffortLevel, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';

/** 接続の失敗や利用枠の停止など、Claude の答えの良し悪しではない失敗。limit は、利用枠に達したので全体を止める合図 */
export class RunError extends Error { constructor(message: string, readonly limit = false) { super(message); this.name = 'RunError'; } }
export interface ToolCall { id: string; /** つなぎ先の名前 */ server?: string; name: string; input: any; text?: string; isError?: boolean }
/** 1 往復の中で起きたこと。順番どおり */
export type Step = { say: string } | { call: ToolCall };
export interface Turn { steps: Step[]; structured?: any }
export interface Options {
  model: string; system: string; effort?: EffortLevel; schema?: Record<string, unknown>;
  /** 名前と、つなぎ先 */
  servers?: Record<string, { url: string; headers?: Record<string, string> }>;
  /** 質問フォームに答える。undefined を返すと、答えのないまま閉じる */
  form?: (fields: string[]) => Record<string, string | number> | undefined;
}
export interface Usage { cost: number; input: number; cacheRead: number; cacheWrite: number; output: number }

const TIMEOUT = 180_000;
const LIMIT = /(hit|reached) your .{0,30}limit|usage limit|rate.?limit/i;
/** 利用枠をどこまで使ったか（0〜1）。最後に知らされた値。5 時間の枠と週の枠 */
export const used: Record<string, number> = {};
const textOf = (c: unknown): string => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((x: any) => x.text ?? '').join('\n') : '');

export async function open(o: Options) {
  const cwd = await mkdtemp(join(tmpdir(), 'gekko-eval-')), names = Object.keys(o.servers ?? {}).sort(), abort = new AbortController();
  // 渡す環境変数を選ぶ。API キーが混ざると、サブスクリプションではなく従量課金になる
  const env: Record<string, string> = { ENABLE_TOOL_SEARCH: 'false', CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' };
  for (const k of ['HOME', 'PATH', 'LANG', 'USER', 'TZ']) if (process.env[k]) env[k] = process.env[k]!;

  const waiting: SDKUserMessage[] = [];
  let wake = () => {}, closed = false;
  async function* prompts() {
    for (;;) {
      while (waiting.length) yield waiting.shift()!;
      if (closed) return;
      await new Promise<void>((r) => { wake = r; });
    }
  }
  let busy: { resolve: (t: Turn) => void; reject: (e: Error) => void } | undefined, dead: Error | undefined, steps: Step[] = [], err = '';
  const models = new Set<string>(), tools: string[] = [], calls = new Map<string, ToolCall>(), usage: Usage = { cost: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
  const fail = (e: Error) => { dead ??= e; busy?.reject(dead); busy = undefined; };
  const stop = (why: string) => { fail(new RunError(why)); abort.abort(); };

  const q = query({ prompt: prompts(), options: {
    model: o.model, systemPrompt: o.system, ...(o.effort && { effort: o.effort }), cwd, env, abortController: abort, persistSession: false,
    settingSources: [], strictMcpConfig: true, tools: [], allowedTools: names.map((n) => `mcp__${n}`),
    mcpServers: Object.fromEntries(Object.entries(o.servers ?? {}).map(([k, v]) => [k, { type: 'http' as const, ...v }])),
    ...(o.schema && { outputFormat: { type: 'json_schema' as const, schema: o.schema } }),
    onElicitation: async (r) => {
      const content = o.form?.(Object.keys((r.requestedSchema as any)?.properties ?? {}));
      return content ? { action: 'accept', content } : { action: 'cancel' };
    },
    stderr: (s) => { err += s; },
  } });
  void (async () => {
    for await (const m of q as AsyncIterable<any>) {
      if (m.type === 'system' && m.subtype === 'init') {
        // 本物の銀行のコネクタなどが混ざったら、会話を始める前に止める
        const at = m.mcp_servers.filter((s: any) => s.status === 'connected').map((s: any) => s.name).sort();
        if (m.mcp_servers.length !== names.length || at.join() !== names.join()) return stop(`つながった先が違う: ${JSON.stringify(m.mcp_servers)}`);
        const other = m.tools.filter((t: string) => t !== 'StructuredOutput' && !names.some((n) => t.startsWith(`mcp__${n}__`)));
        if (other.length) return stop(`余計なツールがある: ${other.join(', ')}`);
        // Claude に渡った順。並び順の影響を見るために残す
        tools.splice(0, tools.length, ...m.tools);
        if (m.apiKeySource && m.apiKeySource !== 'none') return stop(`サブスクリプションではないログイン: ${m.apiKeySource}`);
      } else if (m.type === 'rate_limit_event') {
        for (const [k, w] of Object.entries<any>(m.rate_limit_info.unifiedWindows ?? {})) if (typeof w.utilization === 'number') used[k] = w.utilization;
        if (m.rate_limit_info.isUsingOverage) { fail(new RunError('追加利用に入った', true)); return abort.abort(); }
      } else if (m.type === 'assistant') {
        if (m.message.model !== '<synthetic>') models.add(m.message.model);
        for (const c of m.message.content) {
          if (c.type === 'text' && c.text.trim()) steps.push({ say: c.text });
          if (c.type === 'tool_use' && c.name !== 'StructuredOutput') {
            const [, server, name] = c.name.match(/^mcp__(.+?)__(.+)$/) ?? [, undefined, c.name];
            const call: ToolCall = { id: c.id, server, name, input: c.input };
            calls.set(c.id, call); steps.push({ call });
          }
        }
      } else if (m.type === 'user' && Array.isArray(m.message.content)) {
        for (const c of m.message.content) { const call = calls.get(c.tool_use_id); if (call) Object.assign(call, { text: textOf(c.content), isError: !!c.is_error }); }
      } else if (m.type === 'result') {
        const u = m.usage ?? {};
        usage.cost = m.total_cost_usd ?? usage.cost;
        usage.input += u.input_tokens ?? 0; usage.cacheRead += u.cache_read_input_tokens ?? 0; usage.cacheWrite += u.cache_creation_input_tokens ?? 0; usage.output += u.output_tokens ?? 0;
        // 利用枠の停止などでも subtype は success になるので、is_error を見る
        if (m.is_error || m.subtype !== 'success') { const why = String(m.result ?? m.errors ?? m.subtype); return fail(new RunError(why, LIMIT.test(why))); }
        const turn = { steps, structured: m.structured_output };
        steps = []; busy?.resolve(turn); busy = undefined;
      }
    }
    fail(new RunError(`会話が終わった: ${err.slice(-500)}`));
  })().catch((e) => fail(new RunError(`${e.message} ${err.slice(-500)}`, LIMIT.test(`${e.message} ${err}`))));

  return {
    models, tools, usage,
    send: (text: string) => new Promise<Turn>((resolve, reject) => {
      if (dead) return reject(dead);
      const timer = setTimeout(() => stop('時間切れ'), TIMEOUT);
      busy = { resolve: (t) => { clearTimeout(timer); resolve(t); }, reject: (e) => { clearTimeout(timer); reject(e); } };
      waiting.push({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null });
      wake();
    }),
    close: async () => { closed = true; wake(); q.close(); await rm(cwd, { recursive: true, force: true }); },
  };
}
