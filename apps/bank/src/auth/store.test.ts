/** 「スマホ」の小窓の登録の試験。DynamoDB の公式ローカル版に対して動かす */
import { GetCommand } from '@aws-sdk/lib-dynamodb';
import { beforeAll, expect, it } from 'vitest';
import { db } from '../lib/db.ts';
import { createTestTable } from '../lib/testing.ts';
import { hasPhone, phoneUser, registerPhone } from './store.ts';

beforeAll(async () => { await createTestTable(); process.env.AUTH_TABLE = process.env.BANK_TABLE; });

it('端末は 1 口座に 1 台。別の端末を登録すると、前の端末だけが使えなくなる', async () => {
  expect(await hasPhone('a')).toBe(false);
  const [old, other] = [await registerPhone('a'), await registerPhone('b')];
  expect([await hasPhone('a'), await phoneUser(old)]).toEqual([true, 'a']);
  const fresh = await registerPhone('a');
  expect([await phoneUser(old), await phoneUser(fresh), await phoneUser(other)]).toEqual([undefined, 'a', 'b']);
});
it('作り物の目印や、ほかの人の名前に付け替えた目印は通らない', async () => {
  const secret = (await registerPhone('c')).split('.')[1];
  await registerPhone('d');
  for (const x of ['', '.', 'c', 'c.', 'c.undefined', `d.${secret}`, `.${secret}`, `nobody.${secret}`]) expect(await phoneUser(x)).toBeUndefined();
});
it('登録に期限はなく、目印そのものは保存しない', async () => {
  const token = await registerPhone('e');
  const { Item } = await db.send(new GetCommand({ TableName: process.env.AUTH_TABLE, Key: { pk: 'USER#e', sk: 'PHONE' } }));
  expect(Item!.ttl).toBeUndefined();
  expect(JSON.stringify(Item)).not.toContain(token.split('.')[1]);
});
