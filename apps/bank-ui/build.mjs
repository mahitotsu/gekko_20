/** 会話内の画面を 1 つの HTML にまとめ、銀行ページ用のスクリプト、共通の見た目、ロゴも作る */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { build } from 'esbuild';

const root = new URL('../../', import.meta.url).pathname;
const bundle = async (entry) => {
  const r = await build({ entryPoints: [root + entry], bundle: true, minify: true, format: 'iife', target: 'es2022', write: false });
  return r.outputFiles[0].text;
};
await mkdir(`${root}apps/bank-ui/dist`, { recursive: true });
await mkdir(`${root}apps/bank/dist`, { recursive: true });
const js = (await bundle('apps/bank-ui/src/probe.ts')).replaceAll('</script', '<\\/script');
const html = await readFile(`${root}apps/bank-ui/src/probe.html`, 'utf8');
const theme = await readFile(`${root}apps/bank-ui/src/theme.css`, 'utf8');
const logo = await readFile(`${root}apps/bank-ui/src/logo.svg`, 'utf8');
// 会話内の画面では、外の画像を読まずに済むようロゴを埋め込む。色は theme.css の --gecko に任せる
const inlineLogo = logo.replace(/<(title|desc|style)>.*?<\/\1>/gs, '').replace('<svg ', '<svg class="logo" aria-hidden="true" ');
await writeFile(`${root}apps/bank-ui/dist/probe.html`, html
  .replace('/*__THEME__*/', () => theme).replace('<!--__LOGO__-->', () => inlineLogo).replace('/*__SCRIPT__*/', () => js));
await writeFile(`${root}apps/bank/dist/theme.css.txt`, theme);
await writeFile(`${root}apps/bank/dist/logo.svg.txt`, logo);
await writeFile(`${root}apps/bank/dist/webauthn.js.txt`, await bundle('apps/bank/src/auth/webauthn-browser.ts'));
