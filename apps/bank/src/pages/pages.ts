import { brand } from '../lib/brand.ts';
import { OCCUPATIONS, PURPOSES } from '../lib/opening.ts';
import { dress } from '../lib/look.ts';
import gecko from '../../dist/gecko.svg.txt';
import theme from '../../dist/theme.css.txt';
import type { ApproveView } from './views.ts';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const DEMO = 'ダミー（実在しません）';
const bar = () => `<div class="bar"><span>${brand().name}</span><span>${DEMO}</span></div>`;
const moon = () => `<div class="moon">${dress(gecko)}</div>`;
/** 夜空に用件を大きく出す見出し。amount があれば、金額を主役にする。prefix は、何の金額かを添える語 */
const sky = (heading: string, amount?: number, id = 'heading', prefix = '') => `<header class="sky${amount === undefined ? '' : ' pay'}">${bar()}${moon()}<div><h1 tabindex="-1" id="${id}">${esc(heading)}</h1>${
  amount === undefined ? '' : `<div class="n"><span id="prefix">${esc(prefix)}</span><span id="amount">${amount.toLocaleString('ja-JP')}</span><small>円</small></div>`}</div></header>`;

/** スマートフォンアプリの形。後でホーム画面に追加して使うときも、同じ URL と同じ画面を使う */
const layout = (title: string, header: string, body: string, over = '') => `<!doctype html>
<html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} - ${brand().name}（ダミー）</title><link rel="icon" type="image/svg+xml" href="/assets/logo.svg"><style>
${dress(theme)}
</style></head><body><div class="app">${header}<main>${body}</main>${over}</div></body></html>`;
const MSG = '<p id="msg" role="status"></p>';

const script = (js: string) => `<script type="module" src="/assets/webauthn.js"></script><script type="module">
// 知らせは、今見えているボタンのすぐ上に出す
// root は、いま操作している画面。小窓では、開いた承認画面に切り替わる
let root=document;
const msg=(t)=>{const m=root.querySelector('#msg');root.querySelector('section:not([hidden]) .dock')?.prepend(m);m.textContent=t};
const post=async(u,b)=>{const r=await fetch(u,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(b??{})});const j=await r.json();if(!r.ok)throw new Error(j.error);return j};
const busy=async(f)=>{const bs=[...document.querySelectorAll('button')];bs.forEach(b=>b.disabled=true);try{await f()}catch(e){msg(e.name==='NotAllowedError'?'操作が取り消されました。もう一度お試しください。':e.message);bs.forEach(b=>b.disabled=false)}};
// 閉じるのを許さないブラウザでは、押しても何も起きないように見えるので、手で閉じるよう案内する
document.addEventListener('click',(e)=>{if(!e.target.closest('[data-close]'))return;window.close();setTimeout(()=>msg('このブラウザでは、ボタンからタブを閉じられません。タブの × で閉じて、会話に戻ってください。'),400)});
${js}</script>`;
const closeButton = (label: string) => `<button type="button" class="sub" data-close>${label}</button>`;

export const loginPage = (uid: string, clientName: string) => layout('接続', sky(`${clientName} を${brand().name}に接続します`), `
<section><p>接続すると、会話の中で残高や明細を見たり、振込や AI 用カードを用意したりできます。振込は毎回、AI 用カードは発行するときと、決めた額を超えて払うときに、あなたのパスキーで承認します。</p>
<p class="fine">技術検証用のダミーです。本物の個人情報は入力しないでください。初めての方は、口座の開設（申告、模擬の本人確認、パスキーの登録）に進んでください。</p>
<div class="dock">${MSG}<button id="login">パスキーでログインして接続</button>
<a class="button sub" id="open" href="/interaction/${esc(uid)}/open">口座を開設する</a></div></section>${script(`
const base='/interaction/${esc(uid)}/login';
document.querySelector('#login').onclick=()=>busy(async()=>{const o=await post(base+'/options');const r=await gekko.startAuthentication({optionsJSON:o});location.href=(await post(base+'/verify',r)).next});
`)}`);

const options = (xs: string[]) => `<option value="">選んでください</option>${xs.map((x) => `<option>${esc(x)}</option>`).join('')}`;

const steps = (label: string, n: number, of: number) => `<p class="step">${label} ${n} / ${of}</p><div class="steps" aria-hidden="true">${Array.from({ length: of }, (_, i) => i + 1).map((i) => `<i${i <= n ? ' class="on"' : ''}></i>`).join('')}</div>`;

/** 口座開設。1 画面 1 目的の 3 段階で進む。hasPasskey は、登録済みのパスキーで入った人 */
export const openPage = (uid: string, clientName: string, hasPasskey: boolean) => layout('口座開設', `<header>${bar()}</header>`, `
<section id="s1">${steps('口座開設', 1, 3)}<h1 tabindex="-1">試験用の名前と取引の目的</h1>
<p>取引の目的とご職業は、法令に基づいて銀行が確認する事項です。実際の情報でなくてかまいません。</p>
<form id="f" novalidate><label>試験用の名前<small id="namehelp">あなたの口座を見分けるための、自由に決める名前です。実際の銀行にはない項目です。本名やメールアドレスは入れないでください。</small>
<input type="text" name="testName" maxlength="20" autocomplete="off" autocapitalize="none" spellcheck="false" placeholder="例: test-a" aria-describedby="namehelp"></label>
<label>取引の目的<select name="purpose" required>${options(PURPOSES)}</select></label>
<label>ご職業<select name="occupation" required>${options(OCCUPATIONS)}</select></label>
<label class="check"><input type="checkbox" name="notPep"><span>私と家族は、外国の政府などで重要な公的地位にある者ではなく、過去にもその地位にありませんでした。</span></label>
<div class="dock">${MSG}<button>本人確認へ進む</button>
<a class="button sub" href="/interaction/${esc(uid)}">口座をお持ちの方はログインに戻る</a></div></form></section>
<section id="s2" hidden>${steps('口座開設', 2, 3)}<h1 tabindex="-1">本人確認（模擬）</h1>
<p>実際の銀行では、ここで顔を撮影し、本人確認書類の IC チップを読み取ります。このダミー銀行では、撮影も読み取りもせず、架空の人物の情報を使います。</p>
<div class="dock"><button id="ic">模擬の読み取りを始める</button></div></section>
<section id="s3" hidden>${steps('口座開設', 3, 3)}<h1 tabindex="-1">内容の確認と開設</h1>
<dl><dt>試験用の名前</dt><dd id="testName"></dd><dt>お名前</dt><dd id="name"></dd><dt>生年月日</dt><dd id="birthday"></dd><dt>ご住所</dt><dd id="address"></dd><dt>取引の目的</dt><dd id="purpose"></dd><dt>ご職業</dt><dd id="occupation"></dd></dl>
<p>普通預金の口座を開き、${esc(clientName)} に接続します。架空の 3 か月分の明細が入ります。試験用の名前と住所は Claude に渡しません。お名前は、振込の相手にだけ伝わります。</p>
<div class="dock"><button id="finish">${hasPasskey ? '口座を開設して接続' : 'パスキーを登録して口座を開設'}</button></div></section>${script(`
const base='/interaction/${esc(uid)}/open',q=(s)=>document.querySelector(s),d={};
const go=(n)=>{for(const k of [1,2,3])q('#s'+k).hidden=k!==n;document.querySelectorAll('button').forEach(b=>b.disabled=false);msg('');scrollTo(0,0);q('#s'+n+' h1').focus()};
q('#f').onsubmit=(e)=>{e.preventDefault();const f=new FormData(e.target);Object.assign(d,{testName:f.get('testName'),purpose:f.get('purpose'),occupation:f.get('occupation'),notPep:f.has('notPep')});busy(async()=>{Object.assign(d,await post(base+'/declare',d));go(2)})};
q('#ic').onclick=()=>busy(async()=>{msg('読み取っています（模擬）');const [p]=await Promise.all([post(base+'/identify'),new Promise(r=>setTimeout(r,900))]);
for(const k of ['name','birthday','address'])q('#'+k).textContent=p[k];for(const k of ['testName','purpose','occupation'])q('#'+k).textContent=d[k];go(3)});
q('#finish').onclick=()=>busy(async()=>{const o=await post(base+'/options');const r=o.registered?{}:await gekko.startRegistration({optionsJSON:o});msg('口座を開設しています');
try{location.href=(await post(base+'/verify',r)).next}catch(e){msg('');throw e}});
`)}`);

const factsHtml = (v: ApproveView) => v.facts.map((f) => `<div class="fact"><span>${esc(f.label)}</span><b>${esc(f.name)}</b>${f.number ? `<div><span>${esc(f.detail ?? '')}</span> <b>${esc(f.number)}</b></div>` : ''}</div>`).join('');
const cardsHtml = (v: ApproveView) => (v.cards ?? []).map((c) => `<div class="card"><div class="top"><b>${esc(c.name)}</b><b>${c.amount.toLocaleString('ja-JP')}円</b></div><div class="shops"><span>使えるお店</span><b>${esc(c.shops)}</b></div><dl>${c.rows.map(([k, x]) => `<dt>${esc(k)}</dt><dd>${esc(x)}</dd>`).join('')}</dl></div>`).join('');
const rowsHtml = (v: ApproveView) => v.rows.map(([k, x]) => `<dt>${esc(k)}</dt><dd>${esc(x)}</dd>`).join('');
/** 承認の中身。タブで開くページと、「スマホ」の小窓で共通に使う */
const approval = (v: ApproveView, ok: string, close: string) => ({
  header: sky(v.heading, v.amount, 'heading', v.prefix),
  body: `<section><div id="facts" class="facts${v.facts.length > 1 || v.cards ? ' many' : ''}">${factsHtml(v)}${cardsHtml(v)}</div>
<p id="limit" class="limit"${v.note ? '' : ' hidden'}>${esc(v.note ?? '')}</p>
<dl><div id="rows">${rowsHtml(v)}</div><dt id="k">承認の期限</dt><dd id="v">あと約${v.minutes}分</dd></dl>
<p id="after" hidden></p><div class="dock">${MSG}<button id="ok">${ok}</button>${close}</div></section>`,
});
/** パスキーで署名し、済んだら同じ画面を結果に変える */
const APPROVE_JS = `const q=(s)=>root.querySelector(s);
const approve=async(id,done,after,label)=>{const o=await post('/approve/'+id+'/options');const r=await gekko.startAuthentication({optionsJSON:o});const d=await post('/approve/'+id+'/verify',r);
msg('');q('#heading').textContent=document.title=d.done??done;if(!d.done)q('header').classList.add('paid');q('#ok').remove();q('#after').hidden=false;q('#after').textContent=d.after??after;q('#k').textContent='日時';q('#v').textContent=d.doneAt;
const c=q('.dock button');c.textContent=label;document.querySelectorAll('button').forEach(b=>b.disabled=false);q('#heading').focus()};`;

export const approvePage = (v: ApproveView) => {
  const a = approval(v, 'パスキーで承認', closeButton('承認せずに閉じる'));
  return layout(v.title, a.header, a.body + script(`${APPROVE_JS}
q('#ok').onclick=()=>busy(()=>approve('${esc(v.id)}','${esc(v.done)}','このタブを閉じて、Claude の会話に戻ってください。${esc(v.after)}','このタブを閉じる'));
`));
};

/** 「スマホ」の小窓を開くページ。小窓を開けないブラウザでは、同じ画面をこのタブで開く */
export const phoneStartPage = () => layout('スマホの画面', sky('会話の横に、スマホの画面を置きます'), `
<section><p>振込や AI 用カードを用意すると、スマホの画面に通知が届き、押すと承認に進めます。最初の 1 回だけ、端末の登録があります。技術検証用に、スマホアプリの動きをパソコンの小窓で再現したものです。</p>
<p>claude.ai の窓を少し狭めて、横に並べてください。最大化すると、小窓が裏に隠れます。</p>
<div class="dock">${MSG}<button id="start">スマホの画面を開く</button></div></section>${script(`
document.querySelector('#start').onclick=()=>{const h=Math.min(820,screen.availHeight-80);
const w=window.open('/phone/app','gekko-phone','popup,width=420,height='+h+',left='+Math.max(screen.availWidth-440,0)+',top=40');
if(w){w.focus();msg('スマホの画面を開きました。このタブは閉じてかまいません。')}else location.href='/phone/app'};
`)}`);

/** 端末の登録。lost は、前に登録したが、いまは使えない端末 */
export const phoneRegisterPage = (lost: boolean) => layout('端末の登録', sky('この端末を、承認用に登録します'), `
<section id="r1">${steps('端末の登録', 1, 2)}${lost ? '<p id="lost"><strong>この端末の登録は、使えなくなりました。</strong>別の端末を登録すると、前の端末は使えなくなります。心当たりがないときは、この端末を登録し直してください。</p>' : '<p>最初の 1 回だけ行います。次からは、開くだけで承認の通知を待ちます。</p><p>登録できるのは、1 つの口座に 1 台です。登録しただけでは、お金は動きません。承認のたびに、パスキーを使います。</p>'}
<div class="dock">${MSG}<button id="register">この端末の登録を始める</button></div></section>
<section id="r2" hidden>${steps('端末の登録', 2, 2)}<p><strong>まだ登録は終わっていません。</strong>下のボタンを押すと終わります。</p>
<p>実際の銀行では、ここで顔を撮影し、本人確認書類の IC チップを読み取ります。このダミー銀行では、撮影も読み取りもしません。</p>
<p id="replaces" hidden>この口座には、登録済みの端末があります。登録を終えると、前の端末は使えなくなります。</p>
<div class="dock"><button id="ic">模擬の読み取りを始める</button></div></section>${script(`
const $=(s)=>document.querySelector(s),first=$('#heading').textContent;let ticket;
const go=(n)=>{$('#r1').hidden=n!==1;$('#r2').hidden=n!==2;$('#heading').textContent=n===1?first:'本人確認（模擬）';document.querySelectorAll('button').forEach(b=>b.disabled=false);msg('');$('#heading').focus()};
$('#register').onclick=()=>busy(async()=>{const o=await post('/phone/register/options');const response=await gekko.startAuthentication({optionsJSON:o});const r=await post('/phone/register/verify',{challenge:o.challenge,response});ticket=r.ticket;$('#replaces').hidden=!r.replaces;go(2)});
$('#ic').onclick=()=>busy(async()=>{msg('読み取っています（模擬）');await new Promise(r=>setTimeout(r,900));
try{await post('/phone/register/identify',{ticket})}catch(e){go(1);throw e}
history.replaceState(null,'','#registered');location.reload()});
`)}`);

/** 裏に隠れた窓では、ブラウザがタイマーを最長 1 分おきに遅らせる。遅らせられない Worker に時間を計らせる */
export const TICK_JS = 'let t;onmessage=(e)=>{clearTimeout(t);t=setTimeout(()=>postMessage(0),e.data)};';

/** 待ち受けの画面。通知は用件だけを出し、押すと承認の画面が開く。自動では開かない */
export const phonePage = () => {
  const a = approval({ id: '', title: '', heading: '', prefix: '', amount: 0, facts: [], rows: [], minutes: 0, done: '', after: '' }, '承認する', '<button type="button" class="sub" id="later">承認せずに閉じる</button>');
  return layout('スマホ', sky('承認の通知を待っています', undefined, 'waiting'), `
<section id="standby"><p>Claude の会話で振込や AI 用カードを用意すると、ここに通知が届きます。</p><p id="news" role="status"></p><p id="ring" class="fine"></p>
<div class="dock"><button type="button" id="allow" hidden>パソコンの通知を許可する</button></div></section>`,
  `<button type="button" id="notice" hidden><b>${brand().name}</b><span>承認をお願いします</span></button><div id="sheet" role="dialog" aria-labelledby="heading" hidden></div>
<template id="approval">${a.header}<main>${a.body}</main></template>${script(`${APPROVE_JS}
const $=(s)=>document.querySelector(s),sheet=$('#sheet'),notice=$('#notice'),behind=[$('.app>header'),$('.app>main')];
const CALL='通知が届いています。押すと、内容を確かめて承認できます。';
const WHY={CANCELLED:'会話で取り消されました。お金は動いていません。',EXPIRED:'承認の期限が切れました。お金は動いていません。',FAILED:'実行できませんでした。お金は動いていません。',DONE:'ほかの画面で承認されました。',SENDING:'ほかの画面で承認されました。相手の銀行に届いたかを確かめています。',RETURNED:'相手の銀行で入金できなかったため、お金は口座に戻しました。'};
// now は承認待ちの手続き。paid は、済んだ結果を見せている間
let now,done,open=false,paid=false,working=false,beat=0,failed=0,toast;
const title=(t)=>{document.title=t+' - ${brand().name}（ダミー）'},news=(t)=>{$('#news').textContent=t};
// 小窓が裏に隠れていても気づけるように、パソコンの通知も出す
const RING={granted:'小窓がほかの窓の裏にあっても、パソコンの通知でお知らせします。小窓を閉じている間は届きません。',default:'いまは、小窓が見えている間しか届きません。パソコンの通知を許可すると、ほかの窓の裏にあっても届きます。',
denied:'パソコンの通知が止められているため、小窓が見えている間しか届きません。アドレス欄の左の印から、通知を許可してください。'};
const allowed=()=>globalThis.Notification?.permission??'denied';
const ring=()=>{const p=allowed();$('#allow').hidden=p!=='default';if($('#ring').textContent!==RING[p])$('#ring').textContent=RING[p]};
const ask=()=>globalThis.Notification?.requestPermission().then(ring,()=>{});
const hush=()=>{toast?.close();toast=undefined};
const call=()=>{hush();if(allowed()!=='granted'||document.hasFocus())return;try{toast=new Notification('${brand().name}（ダミー）',{body:'承認をお願いします',tag:'gekko-approval',renotify:true,requireInteraction:true,icon:'/assets/logo.svg'});toast.onclick=()=>{window.focus();up()}}catch{}};
addEventListener('pagehide',hush);
$('#allow').onclick=ask;ring();
if(location.hash==='#registered'){news('この端末を登録しました。');history.replaceState(null,'',location.pathname);if(allowed()==='default')ask()}
const make=(tag,text,...inner)=>{const e=document.createElement(tag);e.append(text??'',...inner);return e};
const down=(why)=>{const had=open;open=paid=false;root=document;sheet.classList.remove('up');sheet.hidden=true;behind.forEach(e=>e.inert=false);news(why??'');title('スマホ');if(had)$('#waiting').focus()};
const up=()=>{hush();if(!now||open&&!paid)return;const t=now;open=true;paid=false;notice.hidden=true;sheet.replaceChildren($('#approval').content.cloneNode(true));root=sheet;sheet.scrollTop=0;
q('#heading').textContent=t.heading;q('#prefix').textContent=t.prefix;q('#amount').textContent=t.amount.toLocaleString('ja-JP');
q('#facts').classList.toggle('many',t.facts.length>1||!!t.cards);q('#facts').replaceChildren(...t.facts.map(f=>{const d=make('div','',make('span',f.label),make('b',f.name));d.className='fact';if(f.number)d.append(make('div','',make('span',f.detail),' ',make('b',f.number)));return d}),...(t.cards??[]).map(c=>{
const box=(cls,...inner)=>{const d=make('div','',...inner);d.className=cls;return d};
return box('card',box('top',make('b',c.name),make('b',c.amount.toLocaleString('ja-JP')+'円')),box('shops',make('span','使えるお店'),make('b',c.shops)),make('dl','',...c.rows.flatMap(([k,v])=>[make('dt',k),make('dd',v)])))}));
q('#limit').hidden=!t.note;q('#limit').textContent=t.note??'';q('#rows').replaceChildren(...t.rows.flatMap(([k,v])=>[make('dt',k),make('dd',v)]));q('#v').textContent='あと約'+t.minutes+'分';
q('#ok').onclick=()=>{working=true;busy(async()=>{await approve(t.id,t.done,t.after,'閉じる');paid=true;done=t.id;now=undefined}).finally(()=>{working=false})};
q('#later').onclick=()=>{down(now?CALL:'');notice.hidden=!now};
behind.forEach(e=>e.inert=true);sheet.hidden=false;sheet.offsetHeight;sheet.classList.add('up');title(t.title);q('#heading').focus()};
notice.onclick=up;
// 済んだ結果を見ている間に次が来たら、結果は残して通知だけを重ねる
const arrive=(t)=>{const old=open&&!paid;now=t;if(!paid)down((old?'会話で新しい手続きが用意され、前の内容は承認できなくなりました。':'')+CALL);notice.hidden=false;call()};
// 裏に隠れていて、パソコンの通知も出せない間は止める。届かないのに、会話のカードが「通知しました」と出すのを防ぐ
const clock=new Worker('/assets/tick.js'),later=(ms)=>clock.postMessage(ms);
const poll=async()=>{ring();if(document.hidden&&allowed()!=='granted')return;
try{const r=await fetch('/phone/next',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({beat:Date.now()-beat>=15000})});
// 別の端末が登録された。承認の途中と結果の表示中は、終わるまで待つ
if(r.status===401){if(!working&&!paid)return location.reload()}
else{if(!r.ok)throw new Error();if(Date.now()-beat>=15000)beat=Date.now();if(failed>=3)news(now?CALL:'');failed=0;const n=await r.json();
if(!working){if(n.view&&n.id!==done){if(n.id!==now?.id)arrive(n.view);else{now=n.view;if(open&&!paid)q('#v').textContent='あと約'+now.minutes+'分'}}else if(now){now=undefined;hush();notice.hidden=true;if(!paid)down(WHY[n.status])}}}
}catch{if(++failed===3)news('銀行につながりません。もう一度試しています。')}
later(failed||document.hidden?5000:2000)};
clock.onmessage=poll;
document.addEventListener('visibilitychange',poll);
poll();
`)}`);
};

export const messagePage = (title: string, text: string) =>
  layout(title, sky(title), `<section><p>${esc(text)}</p><div class="dock">${MSG}${closeButton('このタブを閉じる')}</div></section>${script('')}`);
