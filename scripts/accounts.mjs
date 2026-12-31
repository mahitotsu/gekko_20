/**
 * 管理用。試験で作った口座の一覧と削除。
 *   node scripts/accounts.mjs                       一覧
 *   node scripts/accounts.mjs delete <名前か末尾4桁>...   対象を表示するだけ。互いに振り込んだ口座は、並べて指定するとまとめて消せる
 *     --bank=umineko   1 つの銀行だけを対象にする。付けなければ、両方の銀行の、当てはまる口座が対象になる
 *     --yes            実際に消す
 *     --passkeys-only  パスキーの登録だけを消し、口座は残す
 */
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { BatchGetCommand, BatchWriteCommand, DynamoDBDocumentClient, GetCommand, paginateQuery, paginateScan } from '@aws-sdk/lib-dynamodb';

const outputs = JSON.parse(await readFile(new URL('../infra/outputs.json', import.meta.url), 'utf8'));
/** 銀行ごとの、名前とテーブル */
export const BANKS = Object.fromEntries([['gekko', 'ゲッコー銀行', outputs.GekkoBank], ['umineko', 'うみねこ銀行', outputs.UminekoBank]].map(([id, name, o]) => [id, { name, BANK: o.BankTableName, AUTH: o.AuthTableName }]));
const client = DynamoDBDocumentClient.from(new DynamoDBClient({ region: 'ap-northeast-1' }));

const collect = async (pages) => { const r = []; for await (const p of pages) r.push(...(p.Items ?? [])); return r; };
const query = (TableName, pk, IndexName) => collect(paginateQuery({ client }, {
  TableName, IndexName, KeyConditionExpression: '#k = :p', ExpressionAttributeNames: { '#k': IndexName ? 'gsi1pk' : 'pk' }, ExpressionAttributeValues: { ':p': pk },
}));
export const passkeysOf = (userId, bank = 'gekko') => query(BANKS[bank].AUTH, `USER#${userId}`, 'gsi1');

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
export const removePasskeys = async (userId, bank) => removeItems(BANKS[bank].AUTH, await passkeysOf(userId, bank));

/** 1 つの銀行で、消す項目を集める */
async function gather(bank, userIds) {
  const { name, BANK } = BANKS[bank];
  // 利用者の ID を持つ項目: 口座、口座番号、試験用の名前、振込、振込先、AI 用カードと発行の手続き、支払いの承認、支払いと返金の記録
  const owned = (await collect(paginateScan({ client }, { TableName: BANK, ConsistentRead: true, FilterExpression: 'attribute_exists(userId)' })))
    .filter((i) => userIds.includes(i.userId));
  if (owned.some((i) => i.pk.startsWith('TRANSFER#') && i.status === 'SENDING')) throw new Error(`${name}に、相手の銀行の答えを待っている振込があるため、消せません`);
  const ids = [...new Set(owned.flatMap((i) => [i.accountId, i.pocketId, ...(Array.isArray(i.cards) ? i.cards.map((c) => c.pocketId) : [])]).filter(Boolean))];
  const rows = (await Promise.all(ids.map((id) => query(BANK, `ACCT#${id}`)))).flat();
  const journalIds = new Set(rows.map((r) => r.journalId).filter(Boolean)), journals = [...journalIds].map((id) => ({ pk: `JOURNAL#${id}`, sk: 'META' }));
  // 他人の口座との取引を消すと、相手の残高と合わなくなる
  for (let i = 0; i < journals.length; i += 100) {
    const r = await client.send(new BatchGetCommand({ RequestItems: { [BANK]: { Keys: journals.slice(i, i + 100) } } }));
    for (const j of r.Responses?.[BANK] ?? []) {
      if (j.postings.some((p) => p.account.startsWith('acct:') && !ids.includes(p.account.slice(5)))) throw new Error('ほかの人の口座との取引があるため、消せません');
    }
  }
  return { bank, userIds, owned, rows, journals, journalIds };
}
/** もう一方の銀行にある、同じ振込の仕訳。片方だけを消すと、2 つの銀行の貸し借りが合わなくなる */
function counterparts({ bank, owned, journalIds }) {
  const sent = owned.filter((i) => i.pk.startsWith('TRANSFER#') && i.peer && i.status === 'DONE').map((t) => ({ bank: t.peer, id: `incoming-${bank}-${t.id}` }));
  const received = [...journalIds].flatMap((id) => { const m = id.match(/^incoming-([a-z]+)-(.+)$/); return m ? [{ bank: m[1], id: `transfer-${m[2]}` }] : []; });
  return [...sent, ...received];
}
/**
 * 指定した人の口座、名前、振込、AI 用カードと取り分けたお金、明細、仕訳、パスキーと「スマホ」の登録を消す。途中で止まっても、もう一度実行すれば続きを消せる。
 * users は、銀行の ID から、利用者の ID の一覧を引く表。銀行の間で振り込んだ口座は、両方の銀行の分を一緒に渡す
 */
export async function removeUsers(users) {
  const all = await Promise.all(Object.entries(users).filter(([, ids]) => ids.length).map(([bank, ids]) => gather(bank, ids)));
  for (const other of all.flatMap(counterparts)) {
    if (all.some((g) => g.bank === other.bank && g.journalIds.has(other.id))) continue;
    const { Item } = await client.send(new GetCommand({ TableName: BANKS[other.bank].BANK, Key: { pk: `JOURNAL#${other.id}`, sk: 'META' }, ConsistentRead: true }));
    if (Item) throw new Error(`${BANKS[other.bank].name}の口座との振込があるため、消せません。相手の口座も一緒に指定してください`);
  }
  const done = { accounts: 0, lines: 0, passkeys: 0 };
  for (const { bank, userIds, owned, rows, journals } of all) {
    const { BANK, AUTH } = BANKS[bank];
    done.passkeys += (await Promise.all(userIds.map((id) => removePasskeys(id, bank)))).reduce((a, b) => a + b, 0);
    await removeItems(AUTH, userIds.map((id) => ({ pk: `USER#${id}`, sk: 'PHONE' })));
    await removeItems(BANK, journals);
    await removeItems(BANK, rows);
    await removeItems(BANK, userIds.map((id) => ({ pk: `USER#${id}`, sk: 'POINTS' })));
    await removeItems(BANK, owned);
    done.accounts += userIds.length; done.lines += journals.length;
  }
  return done;
}

export async function listAccounts(bank) {
  const items = await collect(paginateScan({ client }, { TableName: BANKS[bank].BANK, FilterExpression: 'sk = :a', ExpressionAttributeValues: { ':a': 'ACCOUNT' } }));
  const rows = await Promise.all(items.map(async (a) => ({
    bankId: bank, userId: a.userId, bank: BANKS[bank].name, name: a.testName ?? '(名前なし)', branch: a.branch ?? '1 つ目', last4: a.number.slice(-4), openedAt: a.openedAt, status: a.status,
    passkeys: (await passkeysOf(a.userId, bank)).map((p) => (p.transports ?? []).join('+')).join(', ') || 'なし',
  })));
  return rows.sort((x, y) => (x.openedAt < y.openedAt ? -1 : 1));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const stop = (m) => { console.error(m); process.exit(1); };
  const only = process.argv.find((a) => a.startsWith('--bank='))?.slice(7), [command, ...targets] = process.argv.slice(2).filter((a) => !a.startsWith('--'));
  if (only && !Object.hasOwn(BANKS, only)) stop(`--bank は、${Object.keys(BANKS).join(' か ')} です。`);
  const show = (rows) => console.table(rows.map(({ userId: _, bankId: _b, ...r }) => r));
  const all = (await Promise.all((only ? [only] : Object.keys(BANKS)).map(listAccounts))).flat();
  if (!command) show(all);
  else if (command !== 'delete' || !targets.length) stop('使い方は、このファイルの先頭にあります。');
  else {
    const hits = targets.map((t) => all.filter((a) => a.name === t || a.last4 === t));
    const hit = [...new Set(hits.flat())];
    show(hit);
    // 同じ名前の口座は、銀行ごとに 1 つまで
    const bad = targets.filter((_, i) => !hits[i].length || new Set(hits[i].map((h) => h.bankId)).size !== hits[i].length);
    if (bad.length) stop(`銀行ごとに 1 件に絞れない指定があります: ${bad.join('、')}。名前か末尾 4 桁を確かめてください。`);
    const keysOnly = process.argv.includes('--passkeys-only');
    if (!process.argv.includes('--yes')) console.log(`${keysOnly ? 'パスキーの登録だけ' : '口座、明細、パスキーの登録'}を消します。実行するには --yes を付けてください。`);
    else if (keysOnly) console.log('消しました', { passkeys: (await Promise.all(hit.map((h) => removePasskeys(h.userId, h.bankId)))).reduce((a, b) => a + b, 0) });
    else console.log('消しました', await removeUsers(Object.fromEntries(Object.keys(BANKS).map((b) => [b, hit.filter((h) => h.bankId === b).map((h) => h.userId)]))).catch((e) => stop(e.message)));
  }
}
