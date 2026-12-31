/** 5 分おきに動き、支払いが承認された注文を発送して、代金の引き落としを頼む。発送は模擬で、実際には何も届かない */
import { shipAll } from './orders.ts';

export const handler = (): Promise<void> => shipAll();
