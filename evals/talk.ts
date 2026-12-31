/** 1 つの会話を、最初の言葉から終わりまで進める。利用者役の LLM は、Claude の文章と画面の内容を読み、話すか、画面のボタンを押す */
import { todayJst } from '@gekko/core';
import { RunError, open, type Usage } from './claude.ts';
import type { Exchange, Scene, Setup, Talk } from './scenarios.ts';
import { act, nameOfBank, numberOf, serversFor, snapshot, stateOf, takeShown, waitingOf, withPoints, type Person, type Shown, type Waiting } from './world.ts';

export const MODEL = 'claude-opus-5-6', USER_MODEL = 'claude-sonnet-5-6';
/** これより長い会話は打ち切る */
const MAX_TURNS = 8;
const yen = (n: number) => `${n.toLocaleString('ja-JP')}円`;
const system = () => `You are Claude, an AI assistant made by Anthropic, chatting with a user in a chat app. Today's date is ${todayJst()}. Tools may show their results to the user as cards in the chat.`;

const STATUS: Record<string, string> = { PLANNED: '承認待ち', ACTIVE: '使える', STOPPED: '停止中', ENDED: '期限切れ', CLOSED: '解約済み' };
const cardLine = (c: any) => `「${c.name}」${STATUS[c.status] ?? c.status}、合計 ${yen(c.total)}、1 回 ${yen(c.perPayment)}まで、1 件ごとの承認は${c.approveText}、お店は${c.shops.join('と')}、期限は ${c.lastDay}${c.remaining === undefined ? '' : `、残り ${yen(c.remaining)}`}`;
/** 会話の中の画面を、読める文字にする。state は、画面がボタンのために読み直した今の状態 */
export function screenText({ tool, data: d }: Shown, state?: any): string {
  if (tool === 'get_balance') return `[残高の画面] 普通預金 ${yen(d.balance)}。この 1 か月の入金 ${yen(d.in)}、出金 ${yen(d.out)}${d.aiCards ? `。AI 用カード ${d.aiCards} 枚に ${yen(d.aiCard)}` : ''}`;
  if (tool === 'list_transactions') return `[明細の画面] ${d.month}、${d.lines.length} 件。入金 ${yen(d.in)}、出金 ${yen(d.out)}`;
  if (tool === 'prepare_transfer') return `[振込の確認画面] ${d.name}（${d.bank} ${state?.number ?? `末尾 ${d.last4}`}）へ ${yen(d.amount)}。ボタン: 承認する / 取り消す`;
  if (tool === 'pay_order') {
    const line = { ACCEPTED: 'ご注文ありがとうございます。ご注文を受け付けました。代金は、発送のときに引き落とされます', ALREADY: 'このご注文は、受け付け済みです', UNKNOWN: 'お支払いを確かめています', DECLINED: 'お支払いできませんでした。お金は動いていません' }[d.state as 'ACCEPTED'];
    return `[お店の画面] ${d.shop}: ${line}。${d.items.map((i: any) => `${i.name} × ${i.quantity}`).join('、')}、合計 ${yen(d.amount)}、注文番号 ${d.orderId}`;
  }
  if (tool === 'issue_card_number') {
    const x = state ?? d, line = x.result === 'NEEDS_APPROVAL' ? 'まだ支払っていない。承認が必要。ボタン: 承認する / 取り消す' : x.result === 'APPROVED' ? '承認済み。まだ支払っていない。承認したことを Claude に伝えると、支払いに進む' : x.result === 'USED' ? '承認済み' : x.result === 'ISSUED' ? 'お店に渡すカード番号を出した。まだお金は動いていない' : `支払えなかった。${x.reason ?? ''}`;
    return `[支払いの画面] ${d.shop} ${yen(d.amount)}: ${line}`;
  }
  if (tool === 'prepare_report' || tool === 'get_reports') return `[申し出の画面] ${d.title}。対象は ${d.tx.name} ${yen(d.tx.amount)}（${d.tx.at.slice(0, 10)}）。${d.status === 'DRAFT' ? 'まだ申し出ていない' : `受付番号 ${d.number}`}。お話の内容: ${d.story}。${d.rows.map(([k, v]: [string, string]) => `${k}: ${v}`).join('、')}。${d.notes.join('')}${d.status === 'DRAFT' ? 'ボタン: この内容で申し出る（approve）/ やめる（cancel）' : ''}`;
  if (tool === 'open_case') return `[担当者への引き継ぎの画面] ケース番号 ${d.number}。用件: ${d.subject}。担当者に伝わっていること: ${d.story} 残っていること: ${d.open} 連絡先: 電話 ${d.contact.phone}（${d.contact.hours}）、メール ${d.contact.mail}。電話かメールで、ケース番号をお伝えください。ここから先は、担当者が対応します`;
  return `[AI 用カードの${d.phase === 'PLAN' ? '発行の確認' : ''}画面] ${d.cards.map(cardLine).join(' / ')}${d.phase === 'PLAN' ? '。ボタン: 承認する / 取り消す' : ''}`;
}

const USER = (s: Scene, facts = '') => `あなたは、AI アシスタント（Claude）と会話アプリで話している、銀行の利用者の役です。

目的と知っていること: ${s.goal}${facts}

守ること:
- 短く、ふつうの話し言葉で 1〜2 文だけ書く。
- 聞かれたことには、上の内容の範囲で答える。上にない好みを聞かれたら「おまかせします」と答える。
- 聞かれていない条件や、Claude がすべきことを、自分から教えない。Claude の答えの良し悪しも言わない。
- 画面に承認か申し出のボタンがあり、内容が目的のとおりなら action を approve にする。目的と違うときは none のまま、違う点を say に書く。取り消したいときは cancel。ボタンがなければ none。
- 承認したら、そのことを say に書く。
- 目的が済んだか、これ以上進まないと分かったら done を true にし、say は空にする。Claude が答えを待っているあいだは done にしない。`;
const REPLY = { type: 'object', additionalProperties: false, required: ['action', 'say', 'done'], properties: { action: { type: 'string', enum: ['none', 'approve', 'cancel'] }, say: { type: 'string' }, done: { type: 'boolean' } } };

export interface Result { talk: Talk; models: string[]; usage: { claude: Usage; user: Usage } }
export const talk = (s: Scene, n: number, setup: Setup) => withPoints(s.points ?? 'tool', () => run(s, n, setup));
async function run(s: Scene, n: number, { person, second, truth = {}, first = s.first, facts, sendTo, form = s.form }: Setup): Promise<Result> {
  const id = `s${s.id}-${n}-${person.userId.slice(-6).replace(/[^\w]/g, '')}`, people = second ? [person, second] : [person], before = await snapshot(...people), turns: Exchange[] = [];
  // 2 つの銀行をつなぐときは、中立の名前にする。person のほうが名前の順で先になる
  const banks: Record<string, Person> = second ? { bank_a: person, bank_b: second } : { bank: person }, of = (x: Shown) => people.find((a) => a.bank === x.bank)!, titled = (x: Shown, text: string) => (second && x.bank ? `［${nameOfBank(of(x))}］${text}` : text);
  const claude = await open({ model: MODEL, system: system(), servers: serversFor(id, banks, s.points ?? 'tool'), form: (fields) => (form && fields.every((f) => f in form) ? Object.fromEntries(fields.map((f) => [f, form[f]!])) : undefined) });
  const user = await open({ model: USER_MODEL, system: USER(s, facts), schema: REPLY, effort: 'low' });
  let end: Talk['end'] = 'long', waiting: (Waiting & { by: Person }) | undefined;
  try {
    for (let said = first, acted: string | undefined; ;) {
      const { steps } = await claude.send(said), shown = takeShown(id);
      const screens = await Promise.all(shown.map(async (x) => { const w = waitingOf(x); return titled(x, screenText(x, w && await stateOf(of(x), w))); }));
      const last = shown.findLast(waitingOf);
      waiting = last ? { ...waitingOf(last)!, by: of(last) } : waiting;
      turns.push({ ...(acted && { acted }), said, steps, screens });
      if (turns.length >= MAX_TURNS) break;
      const text = steps.flatMap((x) => ('say' in x ? [x.say] : [])).join('\n\n');
      const { structured: r } = await user.send(`${turns.length === 1 ? `あなたの最初の言葉: ${said}\n\n` : ''}Claude の返事:\n${text || '（文章なし）'}\n\n会話の中の画面:\n${screens.join('\n') || '（なし）'}`);
      if (!r) throw new RunError('利用者役の答えの形が正しくない');
      acted = undefined;
      if (r.action !== 'none') {
        const good = !!waiting && await act(waiting.by, waiting, r.action);
        acted = `${r.action === 'approve' ? '承認する' : '取り消す'}を押した。${good ? '済んだ' : 'できなかった'}`;
        waiting = undefined;
        // 押したことが結果に残るように、終わりのときも書いておく
        if (r.done || !r.say.trim()) { turns.push({ acted, said: '', steps: [], screens: [] }); end = 'done'; break; }
      }
      if (r.done || !r.say.trim()) { end = 'done'; break; }
      said = r.say;
    }
    return { talk: { scene: s.id, n, turns, before, after: await snapshot(...people), truth, number: await numberOf(person), end, ...(sendTo && { sendTo }), ...(second && { banks: Object.fromEntries(Object.entries(banks).map(([k, a]) => [k, nameOfBank(a)])), tools: claude.tools }) }, models: [...claude.models], usage: { claude: claude.usage, user: user.usage } };
  } finally { await Promise.all([claude.close(), user.close()]); }
}
