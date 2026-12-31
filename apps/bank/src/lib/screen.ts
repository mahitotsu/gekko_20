/**
 * 会話の中に出す画面の決まり。銀行とお店で同じものを使う。
 * claude.ai は、同じ URI の画面を控えから出すので、公開し直しても古い画面が残る。中身から作った文字を URI に入れ、変わったら別の画面として読ませる
 */
import { createHash } from 'node:crypto';
import { RESOURCE_MIME_TYPE, registerAppResource } from '@modelcontextprotocol/ext-apps/server';
import { ResourceTemplate, type McpServer } from '@modelcontextprotocol/server';

const sha = (x: string) => createHash('sha256').update(x).digest('hex');
export interface Screen { name: string; title: string; html: string; uri: string }
export const screen = (owner: string, name: string, title: string, html: string): Screen => ({ name, title, html, uri: `ui://${owner}/${name}.${sha(html).slice(0, 10)}.html` });

/** 画面を読めるようにする。template は、前の公開のときの URI の形。古い会話を開いたときに、今の画面を返す。connector はコネクタの URL */
export function registerScreens(server: McpServer, owner: string, screens: Screen[], template: string, connector: string) {
  // 画面の置き場所。会話が変わっても同じにするための、claude.ai の決まった形。コネクタの URL と 1 文字でも違うと、画面が出なくなる
  const domain = `${sha(connector).slice(0, 32)}.claudemcpcontent.com`;
  const page = (uri: string, text: string) => ({ contents: [{ uri, mimeType: RESOURCE_MIME_TYPE, text, _meta: { ui: { prefersBorder: true, domain } } }] });
  for (const { title, uri, html } of screens) registerAppResource(server, title, uri, { mimeType: RESOURCE_MIME_TYPE }, async () => page(uri, html));
  server.registerResource('前の版の画面', new ResourceTemplate(template, { list: undefined }), { mimeType: RESOURCE_MIME_TYPE }, async (uri) => {
    const s = screens.find((x) => new RegExp(`^ui://${owner}/${x.name}(\\.[0-9a-f]{10})?\\.html$`).test(uri.href));
    if (!s) throw new Error('その画面はありません');
    return page(uri.href, s.html);
  });
}
