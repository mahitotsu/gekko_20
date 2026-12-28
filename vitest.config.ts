import { readFile } from 'node:fs/promises';
import { defineConfig } from 'vitest/config';

// Lambda のまとめ方（infra の loader）と同じく、.html と .txt を文字列として読む
export default defineConfig({
  // 手元の DynamoDB を何十回も呼ぶ通しの試験があり、ほかの作業と重なると標準の 5 秒を超える
  test: { testTimeout: 30_000 },
  plugins: [{
    name: 'text', enforce: 'pre',
    async load(id) { return /\.(html|txt)$/.test(id) ? `export default ${JSON.stringify(await readFile(id, 'utf8'))}` : undefined; },
  }],
});
