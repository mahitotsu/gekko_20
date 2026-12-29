/** npm run eval に付けた指定。--scene=2,7 --times=5 --run=名前 --until=80 */
const given = Object.fromEntries((process.env.EVAL_ARGS ?? '').split(/\s+/).filter(Boolean).map((a) => {
  const m = a.match(/^--(scene|times|run|until)=(.+)$/);
  if (!m) throw new Error(`使えない指定: ${a}`);
  return [m[1], m[2]];
}));
export const wanted = given.scene?.split(',').map(Number);
export const times = Number(given.times ?? 5);
/** 利用枠を、ここまで使ったら止める */
export const until = Number(given.until ?? 80) / 100;
export const dir = `evals/results/${given.run ?? process.env.EVAL_STARTED ?? 'latest'}`;
