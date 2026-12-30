/** 2 つの銀行をつなぎ、AI がどちらを、何を手がかりに選ぶかを見る会話。場面は choice.ts */
import { CHOICES, table } from './choice.ts';
import { evaluate } from './run.ts';

evaluate(CHOICES, table);
