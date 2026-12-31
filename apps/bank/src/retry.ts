/** 5 分おきに動き、結果の分からない振込を、相手の銀行に頼み直す。持ち主が画面を見ていない間も、届いたか戻ったかを決めるため */
import { settleAll } from './lib/transfers.ts';

export const handler = (): Promise<void> => settleAll();
