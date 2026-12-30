/** お店ごとの署名鍵。請求と返金は、その店の鍵で署名して決済会社に送る */
import { env } from '../../bank/src/lib/db.ts';
import { keyring, type Paper } from '../../network/src/papers.ts';
import { SHOPS } from './catalog.ts';

const ring = keyring(() => env('SHOP_TABLE'), SHOPS.map((s) => s.id));
export const { publicKeys } = ring;
export const sign = (shop: string, paper: Paper, orderId: string, claims: Record<string, unknown>) => ring.sign(shop, env('NETWORK_ORIGIN'), paper, orderId, claims);
