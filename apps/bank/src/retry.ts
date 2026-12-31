/**
 * 5 分おきに動く。持ち主が画面を見ていない間も、途中のお金の行き先を決めるため。
 * 結果の分からない振込を、相手の銀行に頼み直す。お店が期限までに確定しなかったカードの支払いは、取り消す
 */
import { expireHolds } from './lib/payments.ts';
import { settleAll } from './lib/transfers.ts';

export const handler = async (): Promise<void> => { await Promise.all([settleAll(), expireHolds()]); };
