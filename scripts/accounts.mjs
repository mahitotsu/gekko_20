/**
 * 管理用。試験で作った口座の一覧と削除。
 *   node scripts/accounts.mjs                       一覧
 *   node scripts/accounts.mjs delete <名前か末尾4桁>...   対象を表示するだけ。互いに振り込んだ口座は、並べて指定するとまとめて消せる
 *     --yes            実際に消す
 *     --passkeys-only  パスキーの登録だけを消し、口座は残す
 */
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { BatchGetCommand, BatchWriteCommand, DynamoDBDocumentClient, paginateQuery, paginateScan } from '@aws-sdk/lib-dynamodb';

const out = JSON.parse(await readFile(new URL('../infra/outputs.json', import.meta.url), 'utf8')).GekkoBank;
const { BankTableName: BANK, AuthTableName: AUTH } = out;
const client = DynamoDBDocumentClient.from(new DynamoDBClient({ region: 'ap-northeast-1' }));

const collect = async (pages) => { const r = []; for await (const p of pages) r.push(...(p.Items ?? [])); return r; };
const query = (TableName, pk, IndexName) => collect(paginateQuery({ client }, {
  TableName, IndexName, KeyConditionExpression: '#k = :p', ExpressionAttributeNames: { '#k': IndexName ? 'gsi1pk' : 'pk' }, ExpressionAttributeValues: { ':p': pk },
}));
export const passkeysOf = (userId) => query(AUTH, `USER#${userId}`, 'gsi1');

async function removeItems(table, items) {
  const keys = [...new Map(items.map(({ pk, sk }) => [`${pk}\n${sk}`, { pk, sk }])).values()];
  for (let i = 0; i < keys.length; i += 25) {
    let left = { [table]: keys.slice(i, i + 25).map((Key) => ({ DeleteRequest: { Key } })) };
    for (let n = 0; Object.keys(left).length; n++) {
      if (n > 8) throw new Error('消し残しがあります。もう一度実行してください');
      if (n) await new Promise((r) => setTimeout(r, 50 * 2 ** n));
      left = (await client.send(new BatchWriteCommand({ RequestItems: left }))).UnprocessedItems ?? {};
    }
  }
  return keys.length;
}

/** パスキーの登録だけを消す */
export const removePasskeys = async (userId) => removeItems(AUTH, await passkeysOf(userId));

/** 指定した人の口座、名前、振込、AI 用カードと取り分けたお金、明細、仕訳、パスキーと「スマホ」の登録を消す。途中で止まっても、もう一度実行すれば続きを消せる */
export async function removeUsers(userIds) {
  // 利用者の ID を持つ項目: 口座、口座番号、試験用の名前、振込、振込先、AI 用カードと発行の手続き、支払いの承認、支払いと返金の記録
  const owned = (await collect(paginateScan({ client }, { TableName: BANK, ConsistentRead: true, FilterExpression: 'attribute_exists(userId)' })))
    .filter((i) => userIds.includes(i.userId));
  const ids = [...new Set(owned.flatMap((i) => [i.accountId, i.pocketId, ...(Array.isArray(i.cards) ? i.cards.map((c) => c.pocketId) : [])]).filter(Boolean))];
  const rows = (await Promise.all(ids.map((id) => query(BANK, `ACCT#${id}`)))).flat();
  const journals = [...new Set(rows.map((r) => r.journalId).filter(Boolean))].map((id) => ({ pk: `JOURNAL#${id}`, sk: 'META' }));
  // 他人の口座との取引を消すと、相手の残高と合わなくなる
  for (let i = 0; i < journals.length; i += 100) {
    const r = await client.send(new BatchGetCommand({ RequestItems: { [BANK]: { Keys: journals.slice(i, i + 100) } } }));
    for (const j of r.Responses?.[BANK] ?? []) {
      if (j.postings.some((p) => p.account.startsWith('acct:') && !ids.includes(p.account.slice(5)))) throw new Error('ほかの人の口座との取引があるため、消せません');
    }
  }
  const passkeys = (await Promise.all(userIds.map(removePasskeys))).reduce((a, b) => a + b, 0);
  await removeItems(AUTH, userIds.map((id) => ({ pk: `USER#${id}`, sk: 'PHONE' })));
  await removeItems(BANK, journals);
  await removeItems(BANK, rows);
  await removeItems(BANK, owned);
  return { accounts: userIds.length, lines: journals.length, passkeys };
}

export async function listAccounts() {
  const items = await collect(paginateScan({ client }, { TableName: BANK, FilterExpression: 'sk = :a', ExpressionAttributeValues: { ':a': 'ACCOUNT' } }));
  const rows = await Promise.all(items.map(async (a) => ({
    userId: a.userId, name: a.testName ?? '(名前なし)', last4: a.number.slice(-4), openedAt: a.openedAt, status: a.status,
    passkeys: (await passkeysOf(a.userId)).map((p) => (p.transports ?? []).join('+')).join(', ') || 'なし',
  })));
  return rows.sort((x, y) => (x.openedAt < y.openedAt ? -1 : 1));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [command, ...targets] = process.argv.slice(2).filter((a) => !a.startsWith('--'));
  const show = (rows) => console.table(rows.map(({ userId: _, ...r }) => r));
  const all = await listAccounts();
  if (!command) show(all);
  else if (command !== 'delete' || !targets.length) { console.error('使い方: node scripts/accounts.mjs [delete <名前か末尾4桁>... [--passkeys-only] [--yes]]'); process.exit(1); }
  else {
    const hits = targets.map((t) => all.filter((a) => a.name === t || a.last4 === t));
    const hit = [...new Set(hits.flat())];
    show(hit);
    const bad = targets.filter((_, i) => hits[i].length !== 1);
    if (bad.length) { console.error(`1 件に絞れない指定があります: ${bad.join('、')}。名前か末尾 4 桁を確かめてください。`); process.exit(1); }
    const only = process.argv.includes('--passkeys-only');
    if (!process.argv.includes('--yes')) console.log(`${only ? 'パスキーの登録だけ' : '口座、明細、パスキーの登録'}を消します。実行するには --yes を付けてください。`);
    else console.log('消しました', only ? { passkeys: (await Promise.all(hit.map((h) => removePasskeys(h.userId)))).reduce((a, b) => a + b, 0) } : await removeUsers(hit.map((h) => h.userId)));
  }
}
