/** 会話の画面を表示する側（ホスト）とのやり取りで、各画面に共通する部分 */
import { App, applyDocumentTheme, applyHostStyleVariables } from '@modelcontextprotocol/ext-apps';

export const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const yen = (n: number) => n.toLocaleString('ja-JP');
export const money = (n: number) => `${yen(n)}円`;
/** 入出金は、色に頼らず符号で見分けられるようにする */
export const signed = (n: number) => `${n < 0 ? '−' : '+'}${yen(Math.abs(n))}円`;
export const monthLabel = (m: string) => `${Number(m.slice(5))}月`;

export function followTheme(app: App) {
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

/** ツールの結果を受け取って描く、読み取り専用の画面を始める */
export function start<T>(name: string, render: (data: T, app: App) => void): App {
  const app = new App({ name, version: '0.1.0' }, { availableDisplayModes: ['inline'] });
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
