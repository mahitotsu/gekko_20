/**
 * 会話の外での承認を待ち、結果を会話に戻す。MCP App の画面で使う。
 * 読み直しの間隔、隠れている間の停止、途中の読み込みの取り消しは query-core に任せ、ここでは、変化を画面と会話に 1 回だけ伝える。
 * 画面の部品には触れない
 */
import type { App } from '@modelcontextprotocol/ext-apps';
import { QueryClient, QueryObserver, replaceEqualDeep, type QueryObserverOptions } from '@tanstack/query-core';

/** 読めなかったときに、もう一度読むまでの時間 */
const AGAIN = 6000;
type Tool = { name: string; arguments: Record<string, unknown> };

export interface Options<T> {
  /** 会話に残っていた、最初の結果。今の状態とは限らない */
  first: T;
  /** 今の状態を読むツール */
  read: Tool;
  /** 届いた値に、画面が持っている値を引き継ぐ */
  accept?(next: T, now: T): T;
  /** 次に読むまでの時間。もう変わらないなら false */
  next(x: T): number | false;
  /** 画面に戻ってきたときに読み直すか。なければ、いつも読み直す */
  onReturn?(x: T): boolean;
  /** 今の状態を最初に読めたときと、変わったときに呼ぶ */
  draw(x: T): void;
  /** Claude に渡す、今の状態の文。伝えるほどの変化がなければ返さない */
  context(before: T, x: T): string | undefined;
  /** 利用者の発言として送る文。unsent は、hold で待たせている文 */
  news?(before: T, x: T, unsent: string | undefined): string | undefined;
  /** すぐに次の状態へ進みそうなので、送るのを次に読む回まで待つか */
  hold?(before: T, x: T): boolean;
  /** 会話に送る。送れない環境では渡さない */
  say?(text: string): Promise<boolean>;
  sent?(ok: boolean): void;
  /** 読めない間は true、読めたら false */
  trouble(on: boolean): void;
}
export interface Watch<T> {
  /** ボタンの操作。断られたときは理由を返す。say が文を返すと、news の代わりに送る */
  act(tool: Tool, more: { failed: string; say?(x: T): string | undefined }): Promise<string | undefined>;
  stop(): void;
}

/** 銀行が断った。message は、銀行の答えの文 */
class Refused extends Error {}

export function watch<T extends object>(app: Pick<App, 'callServerTool' | 'updateModelContext'>, o: Options<T>): Watch<T> {
  const client = new QueryClient(), queryKey = ['state'];
  let now = o.first, known = false, stopped = false;
  let unsent: string | undefined;

  async function call(tool: Tool): Promise<T> {
    const r = await app.callServerTool(tool);
    if (r.isError || !r.structuredContent) throw new Refused(r.content?.find((c) => c.type === 'text')?.text);
    return r.structuredContent as unknown as T;
  }

  /** 届いた状態を、画面、Claude、会話の順に伝える。最初に読んだ状態は変化とみなさない。会話を開き直すたびに、同じ結果を送らないため */
  async function take(raw: T, instead?: (x: T) => string | undefined): Promise<T> {
    const before = now, first = !known;
    now = replaceEqualDeep(before, o.accept?.(raw, before) ?? raw) as T;
    known = true;
    const x = now;
    if (first || x !== before) o.draw(x);
    if (!first) {
      unsent = o.news?.(before, x, unsent) ?? unsent;
      const text = o.context(before, x);
      if (text) await app.updateModelContext({ content: [{ type: 'text', text }] }).catch(() => {});
    }
    const other = instead?.(x);
    if (stopped || (!other && !first && o.hold?.(before, x))) return x;
    const text = other ?? unsent;
    unsent = undefined;
    if (text && o.say) {
      const ok = await o.say(text);
      if (!stopped) o.sent?.(ok);
    }
    return x;
  }

  const options = (enabled: boolean): QueryObserverOptions<T> => ({
    queryKey, enabled, retry: false, staleTime: Infinity, gcTime: Infinity, networkMode: 'always',
    // 会話への送信もこの中で行う。claude.ai が送信の許可を求めている間は、次を読まない
    queryFn: async ({ signal }) => {
      let raw: T;
      try { raw = await call(o.read); } catch (e) {
        if (!signal.aborted && !stopped) o.trouble(true);
        throw e;
      }
      // 待つ間にボタンが押された。届いたのは古い状態なので、使わない
      if (signal.aborted || stopped) throw new Error('aborted');
      o.trouble(false);
      return take(raw);
    },
    refetchInterval: ({ state }) => (state.status === 'error' ? AGAIN : state.data ? o.next(state.data) : false),
    refetchOnWindowFocus: ({ state }) => (!state.data || (o.onReturn?.(state.data) ?? true) ? 'always' : false),
  });
  client.mount();
  const observer = new QueryObserver<T>(client, options(true));
  observer.subscribe(() => {});

  return {
    async act(tool, { failed, say }) {
      observer.setOptions(options(false));
      try {
        await client.cancelQueries({ queryKey });
        let raw: T;
        try { raw = await call(tool); } catch (e) { return (e instanceof Refused && e.message) || failed; }
        if (!stopped) client.setQueryData<T>(queryKey, await take(raw, say));
        return undefined;
      } finally { if (!stopped) observer.setOptions(options(true)); }
    },
    stop() {
      stopped = true;
      observer.destroy();
      client.unmount();
      client.clear();
    },
  };
}
