/** 会話の画面を表示する側（ホスト）とのやり取りで、各画面に共通する部分 */
import { App, applyDocumentTheme, applyHostStyleVariables } from '@modelcontextprotocol/ext-apps';

export const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const yen = (n: number) => n.toLocaleString('ja-JP');
export const money = (n: number) => `${yen(n)}円`;
/** 入出金は、色に頼らず符号で見分けられるようにする */
export const signed = (n: number) => (n ? `${n < 0 ? '−' : '+'}${yen(Math.abs(n))}円` : '0円');
export const monthLabel = (m: string) => `${Number(m.slice(5, 7))}月`;
export const dayLabel = (at: string) => `${monthLabel(at)}${Number(at.slice(8, 10))}日`;
export function el(tag: string, cls = '', text = ''): HTMLElement {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
}
/** 画面でいちばん大きく見せる金額 */
export function bigMoney(e: HTMLElement, n: number) { e.replaceChildren(yen(n), el('small', '', '円')); }

function followTheme(app: App) {
  const apply = () => {
    const c = app.getHostContext();
    if (c?.theme) applyDocumentTheme(c.theme);
    if (c?.styles?.variables) applyHostStyleVariables(c.styles.variables);
  };
  app.addEventListener('hostcontextchanged', apply);
  return apply;
}

type Result = { isError?: boolean; structuredContent?: unknown; content?: { type: string; text?: string }[] };
export const errorText = (r: Result) => r.content?.find((c) => c.type === 'text')?.text ?? '表示できませんでした。もう一度お試しください。';

/** ツールの結果を受け取って描く画面を始める */
export function start<T>(name: string, render: (data: T, app: App) => void, modes: ('inline' | 'fullscreen')[] = ['inline']): App {
  const app = new App({ name, version: '0.2.0' }, { availableDisplayModes: modes });
  const theme = followTheme(app);
  app.addEventListener('toolresult', (r) => {
    $('wait').hidden = true;
    if (r.isError || !r.structuredContent) { $('error').textContent = errorText(r as Result); return; }
    render(r.structuredContent as T, app);
    $('body').hidden = false;
  });
  app.connect().then(theme).catch(() => { $('wait').hidden = true; $('error').textContent = '画面をつなげませんでした。もう一度依頼してください。'; });
  return app;
}

/** 自分の口座の呼び名。口座番号の全桁は、画面だけが呼ぶツールで読み、会話には送らない。届くまでは番号を出さず、読めないときだけ末尾 4 桁にする */
export function accountName(app: App, changed: () => void) {
  let number: string | undefined, branch: Branch | undefined, tried = false;
  return {
    async load() {
      if (number) return;
      if (app.getHostCapabilities()?.serverTools) {
        const r = await app.callServerTool({ name: 'get_account_number', arguments: {} }).catch(() => undefined);
        if (!r?.isError) ({ number, branch } = (r?.structuredContent ?? {}) as { number?: string; branch?: Branch });
      }
      tried = true;
      changed();
    },
    text: (last4: string) => (number ? `${place(branch)}普通預金\u00a0${number}` : tried ? `普通預金\u00a0…${last4}` : '普通預金'),
  };
}

/** 支店。支店ができる前の会話の画面には届かない */
export interface Branch { code: string; name: string }
export const place = (b?: Branch) => (b ? `${b.name}（${b.code}） ` : '');

/** 銀行の承認のページを、別のタブで開く */
export async function openApproval(app: App, url: string) {
  const r = await app.openLink({ url }).catch(() => ({ isError: true }));
  $('note').textContent = r.isError ? '銀行のページを開きませんでした。もう一度押すと開けます。' : '銀行のページで承認すると、この画面が変わります。';
}
/** 状態を読めない間だけ、案内を出す。ほかの理由で出ている文は消さない */
export const trouble = (text: string) => (on: boolean) => { if (on) $('error').textContent = text; else if ($('error').textContent === text) $('error').textContent = ''; };
/** 会話に送れる環境でだけ、送る関数を返す */
export const sayer = (app: App) => (canSay(app) ? (text: string) => say(app, text) : undefined);

export const canSay = (app: App) => !!app.getHostCapabilities()?.message;
/** 利用者の発言として会話に送る。送れなければ、手で入力してもらう文を出す */
export async function say(app: App, text: string): Promise<boolean> {
  const buttons = [...document.querySelectorAll('button')].filter((b) => !b.disabled);
  for (const b of buttons) b.disabled = true;
  const r = await app.sendMessage({ role: 'user', content: [{ type: 'text', text }] }).catch(() => ({ isError: true }));
  for (const b of buttons) b.disabled = false;
  $('error').textContent = r.isError ? `会話に送れませんでした。「${text}」と入力してください。` : '';
  return !r.isError;
}
