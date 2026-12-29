import { mergeConfig } from 'vitest/config';
import base from '../vitest.config.ts';
import { dir } from './args.ts';

export default mergeConfig(base, { test: {
  include: ['evals/*.eval.ts'], testTimeout: 20 * 60_000, disableConsoleIntercept: true,
  // 会話を 4 つずつ同時に進める
  sequence: { concurrent: true }, maxConcurrency: 4,
  reporters: ['vitest-evals/reporter', 'json'], outputFile: { json: `${dir}/report.json` },
} });
