/**
 * デモ用。申し出を受けた担当者の役と、相談の題材になる取引の追加。公開した環境の口座に書き込む。
 *   node scripts/reports.mjs                                      申し出の一覧
 *   node scripts/reports.mjs investigate <受付番号> "連絡の文"      調査を始める
 *   node scripts/reports.mjs refund <受付番号> "連絡の文" [額]      返金する。額がなければ全額
 *   node scripts/reports.mjs close <受付番号> "連絡の文"            返金せずに終える
 *   node scripts/reports.mjs demo <試験用の名前> <unclear|unknown> [額]   取引を 1 件入れる
 *       unclear は、名義が分かりにくいだけの正しい支払い。unknown は、本当に不審な支払い
 *   --bank=umineko を付けると、うみねこ銀行が対象になる。付けなければゲッコー銀行
 *   書き込むのは --yes を付けたときだけ。付けなければ、することを表示して終わる
 */
import { readFile } from 'node:fs/promises';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, paginateScan } from '@aws-sdk/lib-dynamodb';

const BANK = process.argv.find((a) => a.startsWith('--bank='))?.slice(7) ?? 'gekko';
const out = JSON.parse(await readFile(new URL('../infra/outputs.json', import.meta.url), 'utf8'))[{ gekko: 'GekkoBank', umineko: 'UminekoBank' }[BANK]];
if (!out) { console.error('--bank は、gekko か umineko です。'); process.exit(1); }
process.env.BANK_ID = BANK;
process.env.BANK_TABLE = out.BankTableName;
process.env.AWS_REGION = 'ap-northeast-1';
// 銀行と同じ処理を使い、残高、仕訳、申し出の決まりを守る
const { answerReport, debitBy, reportNumbered } = await import('../apps/bank/src/lib/reports.ts');
const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));

const DEMO = { unclear: ['カ）ホシカワケッサイ', 1980, '娯楽'], unknown: ['GLB*DIGITALSVC', 29800, 'その他'] };
const TO = { investigate: 'INVESTIGATING', refund: 'REFUNDED', close: 'CLOSED' };
const yen = (n) => `${n.toLocaleString('ja-JP')}円`;
const yes = process.argv.includes('--yes');
const [command, target, text, extra] = process.argv.slice(2).filter((a) => a !== '--yes' && !a.startsWith('--bank='));
const stop = (m) => { console.error(m); process.exit(1); };
const amountOf = (s) => { const n = Number(s); if (!Number.isSafeInteger(n) || n < 1) stop('額は、1 以上の整数で指定してください。'); return n; };
const show = (r) => ({ 受付番号: r.number, 状態: r.status, 種類: r.kind, 取引: `${r.tx.at.slice(0, 16)} ${r.tx.name}`, 額: r.tx.amount });

if (!command) {
  const rows = [];
  for await (const p of paginateScan({ client: db }, { TableName: out.BankTableName, FilterExpression: 'begins_with(pk, :p) AND attribute_exists(#n)', ExpressionAttributeNames: { '#n': 'number' }, ExpressionAttributeValues: { ':p': 'REPORT#' } })) rows.push(...(p.Items ?? []));
  rows.sort((a, b) => (a.history[0].at < b.history[0].at ? 1 : -1));
  console.table(rows.map(show));
  for (const r of rows) console.log(`${r.number}: ${r.heard.story}`);
} else if (command === 'demo') {
  const [biller, usual, category] = DEMO[text] ?? stop('unclear か unknown を指定してください。');
  const amount = extra ? amountOf(extra) : usual;
  const { Item } = await db.send(new GetCommand({ TableName: out.BankTableName, Key: { pk: `TESTNAME#${target}`, sk: 'META' } }));
  if (!Item) stop(`「${target}」の口座はありません。npm run accounts で確かめてください。`);
  if (!yes) console.log(`「${target}」の普通預金から、${biller} として ${yen(amount)} を引き落とします。残高が減ります。実行するには --yes を付けてください。`);
  else console.log(await debitBy(Item.userId, biller, amount, category) ? `引き落としました: ${biller} ${yen(amount)}` : `申し出により止めている請求元なので、引き落としませんでした: ${biller}`);
} else if (TO[command]) {
  const r = target && await reportNumbered(target);
  if (!r) stop('その受付番号の申し出はありません。');
  if (!text) stop('利用者に見せる連絡の文を指定してください。');
  const amount = command === 'refund' ? (extra ? amountOf(extra) : r.tx.amount) : undefined;
  console.table([show(r)]);
  if (!yes) console.log(`${{ investigate: '調査中にします', refund: `普通預金に ${yen(amount ?? 0)} を返金します`, close: '返金せずに終えます' }[command]}。連絡の文は「${text}」。実行するには --yes を付けてください。`);
  else console.table([show(await answerReport(target, TO[command], text, amount).catch((e) => stop(e.message)))]);
} else stop('使い方は、このファイルの先頭にあります。');
