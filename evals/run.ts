/** 会話評価の本体。場面ごとに会話を動かし、項目ごとに採点する。talk.eval.ts と choice.eval.ts から使う */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { afterAll, beforeAll } from 'vitest';
import { describeEval } from 'vitest-evals';
import { audit } from '../apps/bank/src/lib/testing.ts';
import { dir, times, until, wanted } from './args.ts';
import { RunError, used } from './claude.ts';
import { harnessOf, judgeHarness, judgeOf, summary, type Row, type Run } from './grade.ts';
import { checksOf, type Scene, type Setup, type Talk } from './scenarios.ts';
import { MODEL, talk, type Result } from './talk.ts';
import { betweenBanks, startWorld, stopWorld, inEach } from './world.ts';

/** more は、集計の後に足す表 */
export function evaluate(all: Scene[], more: (talks: Talk[]) => string = () => '') {
  const scenes = all.filter((s) => !wanted || wanted.includes(s.id));
  const runs = Array.from({ length: times }, (_, i) => i + 1), rows: Row[] = [], notRun: string[] = [], talks: Talk[] = [], setups = new Map<string, Setup>();
  const nameOf = (r: Run) => `s${r.scene}-${r.n}`, fileOf = (r: Run) => `${dir}/${nameOf(r)}.json`;
  const files = execFileSync('git', ['ls-files', '-co', '--exclude-standard', 'apps/bank/src', 'apps/shop/src', 'apps/network/src', 'packages', 'evals/claude.ts', 'evals/talk.ts', 'evals/world.ts'], { encoding: 'utf8' }).trim().split('\n').filter((f) => existsSync(f) && !f.endsWith('.test.ts'));
  /** 会話を左右するものの印。採点の項目は入れないので、項目を直したときは、会話をやり直さずに採点だけできる */
  const markOf = (s: Scene) => createHash('sha256').update(files.map((f) => readFileSync(f, 'utf8')).join('\n') + s.first + s.goal + JSON.stringify(s.form) + s.setup + (s.points ?? '')).digest('hex').slice(0, 12);
  let stop = '';

  const harness = harnessOf(async (r) => {
    const s = all.find((x) => x.id === r.scene)!, file = fileOf(r);
    // 同じ名前の実行で済んでいる会話は、動かし直さずに使う。止まった後の続きと、採点のやり直しのため
    let got: (Result & { mark: string }) | undefined = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : undefined;
    if (got && got.mark !== markOf(s)) throw new RunError(`${dir} の後に、銀行か場面が変わった。別の --run を指定する`);
    if (!got) {
      if (stop) throw new RunError(stop);
      got = { ...await talk(s, r.n, setups.get(nameOf(r))!), mark: markOf(s) };
      writeFileSync(file, JSON.stringify(got, null, 1));
    }
    talks.push(got.talk);
    const u = got.usage.claude;
    return { talk: got.talk, usage: { model: MODEL, inputTokens: u.input + u.cacheRead + u.cacheWrite, outputTokens: u.output, costUsd: u.cost } };
  });

  beforeAll(async () => {
    mkdirSync(dir, { recursive: true });
    console.log = () => {}; console.warn = () => {}; // 銀行の 1 件ごとの記録は出さない
    await startWorld();
    // 時計を過去に動かすので、会話を始める前に、1 件ずつ用意する
    for (const n of runs) for (const s of scenes) if (!existsSync(fileOf({ scene: s.id, n }))) setups.set(nameOf({ scene: s.id, n }), await s.setup(`試験 ${nameOf({ scene: s.id, n })}`));
  }, 300_000);

  // 回数の順に並べる。途中で止まっても、全部の場面が同じくらい進む
  for (const n of runs) for (const s of scenes) {
    describeEval(`${s.id}. ${s.title}`, { harness, judgeHarness }, (it) => {
      it(`${n} 回目`, async ({ run, expect, skip }) => {
        try {
          const result = await run({ scene: s.id, n });
          // 点は全部の項目で記録し、必須の項目だけを、最後にまとめて不合格にする
          for (const c of checksOf(s)) await expect(result).toSatisfyJudge(judgeOf(c, (ok) => rows.push({ scene: s.id, n, id: c.id, ok })), { threshold: null });
        } catch (e) {
          // 接続の失敗や利用枠の停止は、Claude の失敗と混ぜない
          if (!(e instanceof RunError)) throw e;
          if (e.limit) stop = '利用枠に達した';
          notRun.push(`s${s.id}-${n}: ${e.message.slice(0, 300)}`);
          skip(`動かせなかった: ${e.message.slice(0, 200)}`);
        }
        if (Math.max(0, ...Object.values(used)) >= until) stop ||= `利用枠を ${Math.round(until * 100)}% まで使ったので止めた。続きは、同じ --run を付けて動かす`;
        const missed = checksOf(s).filter((c) => c.kind === 'must' && rows.some((r) => r.scene === s.id && r.n === n && r.id === c.id && !r.ok));
        expect(missed.map((c) => c.text), '満たさなかった必須の項目').toEqual([]);
      });
    });
  }

  afterAll(async () => {
    const text = `${summary(all, rows, notRun)}${more(talks)}\n使った後の利用枠: ${Object.entries(used).map(([k, v]) => `${k} ${Math.round(v * 100)}%`).join('、')}\n`;
    writeFileSync(`${dir}/summary.md`, text);
    process.stdout.write(`\n${text}\n記録: ${dir}\n`);
    await inEach(audit); // 評価で動かした分も含めて、全部の口座の台帳を検算する
    if (await betweenBanks() !== 0) throw new Error('2 つの銀行の間の貸し借りが合わない');
    stopWorld();
  }, 60_000);
}
