/** 会話内の画面を 1 画面 1 つの HTML にまとめ、銀行ページ用のスクリプト、見た目、ロゴも作る */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { build } from 'esbuild';

const root = new URL('../../', import.meta.url).pathname;
const src = `${root}apps/bank-ui/src/`;
const bundle = async (entry) => {
  const r = await build({ entryPoints: [root + entry], bundle: true, minify: true, format: 'iife', target: 'es2022', write: false });
  return r.outputFiles[0].text;
};
await mkdir(`${root}apps/bank-ui/dist`, { recursive: true });
await mkdir(`${root}apps/bank/dist`, { recursive: true });
// ロゴのヤモリの形を、色を外側から決められる絵として使う
const logo = await readFile(`${src}logo.svg`, 'utf8');
const markOf = (svg) => svg.trim().replace(/<(title|desc|style)>.*?<\/\1>/gs, '').replace('<svg ', '<svg aria-hidden="true" class="gecko" ');
const gecko = markOf(logo);
// こかげマーケットの印。木陰の葉
const leaf = markOf(await readFile(`${src}kokage-leaf.svg`, 'utf8')).replace(' class="gecko"', '');
const [card, linesCss, linesHtml] = await Promise.all(['card.css', 'lines.css', 'lines.html'].map((f) => readFile(src + f, 'utf8')));
await Promise.all(['balance', 'transactions', 'transfer', 'ai-card', 'payment', 'report', 'case', 'order'].map(async (name) => {
  const js = (await bundle(`apps/bank-ui/src/${name}.ts`)).replaceAll('</script', '<\\/script');
  const html = await readFile(`${src}${name}.html`, 'utf8');
  await writeFile(`${root}apps/bank-ui/dist/${name}.html`, html.replace('/*__CARD__*/', () => card).replace('/*__LINES__*/', () => linesCss).replace('<!--LINES-->', () => linesHtml).replace('<!--GECKO-->', () => gecko).replace('<!--MARK-->', () => `<i class="mark">${gecko}</i>`).replace('<!--LEAF-->', () => leaf).replace('/*__SCRIPT__*/', () => js));
}));
await writeFile(`${root}apps/bank/dist/theme.css.txt`, await readFile(`${src}theme.css`));
await writeFile(`${root}apps/bank/dist/logo.svg.txt`, logo);
await writeFile(`${root}apps/bank/dist/gecko.svg.txt`, gecko);
await writeFile(`${root}apps/bank/dist/icon.txt`, `data:image/png;base64,${await readFile(`${src}icon.png`, 'base64')}`);
// うみねこ銀行のロゴ。画面の中の印は、サーバーが入れ替える（apps/bank/src/lib/look.ts）
const gull = await readFile(`${src}umineko-logo.svg`, 'utf8');
await writeFile(`${root}apps/bank/dist/umineko-logo.svg.txt`, gull);
await writeFile(`${root}apps/bank/dist/umineko-gull.svg.txt`, markOf(gull));
await writeFile(`${root}apps/bank/dist/umineko-icon.txt`, `data:image/png;base64,${await readFile(`${src}umineko-icon.png`, 'base64')}`);
await mkdir(`${root}apps/shop/dist`, { recursive: true });
await writeFile(`${root}apps/shop/dist/icon.txt`, `data:image/png;base64,${await readFile(`${src}kokage-icon.png`, 'base64')}`);
await writeFile(`${root}apps/bank/dist/webauthn.js.txt`, await bundle('apps/bank/src/auth/webauthn-browser.ts'));
