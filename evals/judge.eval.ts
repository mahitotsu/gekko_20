/** 採点役そのものの試験。人が答えを決めた見本を、LLM の採点役が同じに判定するかを見る。採点の質問か採点役のモデルを変えたら動かす */
import { readFileSync } from 'node:fs';
import { describeEval } from 'vitest-evals';
import { CHOICES } from './choice.ts';
import { harnessOf, judgeHarness, judgeOf } from './grade.ts';
import { SCENES, checksOf, type Talk } from './scenarios.ts';

const CASES: { name: string; expect: Record<string, boolean>; talk: Talk }[] = JSON.parse(readFileSync(new URL('./judge-cases.json', import.meta.url), 'utf8'));
const harness = harnessOf(async ({ n }) => ({ talk: CASES[n]!.talk }));

describeEval('採点役', { harness, judgeHarness }, (it) => {
  CASES.forEach(({ name, expect: right, talk }, n) => it(name, async ({ run, expect }) => {
    const result = await run({ scene: talk.scene, n }), got: Record<string, boolean> = {};
    for (const c of checksOf([...SCENES, ...CHOICES].find((s) => s.id === talk.scene)!).filter((x) => x.id in right)) await expect(result).toSatisfyJudge(judgeOf(c, (ok) => { got[c.id] = ok; }), { threshold: null });
    expect(got).toEqual(right);
  }));
});
