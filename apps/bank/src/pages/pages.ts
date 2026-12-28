import { OCCUPATIONS, PURPOSES } from '../lib/opening.ts';
import gecko from '../../dist/gecko.svg.txt';
import theme from '../../dist/theme.css.txt';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const DEMO = 'ダミー（実在しません）';
const bar = `<div class="bar"><span>ゲッコー銀行</span><span>${DEMO}</span></div>`;
const moon = `<div class="moon">${gecko}</div>`;
/** 夜空に用件を大きく出す見出し。amount があれば、金額を主役にする */
const sky = (heading: string, amount?: number, id = 'heading') => `<header class="sky${amount === undefined ? '' : ' pay'}">${bar}${moon}<div><h1 tabindex="-1" id="${id}">${esc(heading)}</h1>${
  amount === undefined ? '' : `<div class="n" id="amount">${amount.toLocaleString('ja-JP')}<small>円</small></div>`}</div></header>`;

/** スマートフォンアプリの形。後でホーム画面に追加して使うときも、同じ URL と同じ画面を使う */
const layout = (title: string, header: string, body: string, over = '') => `<!doctype html>
<html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} - ゲッコー銀行（ダミー）</title><link rel="icon" type="image/svg+xml" href="/assets/logo.svg"><style>
${theme}
</style></head><body><div class="app">${header}<main>${body}</main>${over}</div></body></html>`;
const MSG = '<p id="msg" role="status"></p>';

const script = (js: string) => `<script type="module" src="/assets/webauthn.js"></script><script type="module">
// 知らせは、今見えているボタンのすぐ上に出す
// root は、いま操作している画面。小窓では、せり上がった承認画面に切り替わる
let root=document;
const msg=(t)=>{const m=root.querySelector('#msg');root.querySelector('section:not([hidden]) .dock')?.prepend(m);m.textContent=t};
const post=async(u,b)=>{const r=await fetch(u,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(b??{})});const j=await r.json();if(!r.ok)throw new Error(j.error);return j};
const busy=async(f)=>{const bs=[...document.querySelectorAll('button')];bs.forEach(b=>b.disabled=true);try{await f()}catch(e){msg(e.name==='NotAllowedError'?'操作が取り消されました。もう一度お試しください。':e.message);bs.forEach(b=>b.disabled=false)}};
// 閉じるのを許さないブラウザでは、押しても何も起きないように見えるので、手で閉じるよう案内する
document.addEventListener('click',(e)=>{if(!e.target.closest('[data-close]'))return;window.close();setTimeout(()=>msg('このブラウザでは、ボタンからタブを閉じられません。タブの × で閉じて、会話に戻ってください。'),400)});
${js}</script>`;
const closeButton = (label: string) => `<button type="button" class="sub" data-close>${label}</button>`;

export const loginPage = (uid: string, clientName: string) => layout('接続', sky(`${clientName} をゲッコー銀行に接続します`), `
<section><p>接続すると、会話の中で残高や明細を見たり、振込を用意したりできます。お金を動かすときは、毎回あなたのパスキーで承認します。</p>
<p class="fine">技術検証用のダミーです。本物の個人情報は入力しないでください。初めての方は、口座の開設（申告、模擬の本人確認、パスキーの登録）に進んでください。</p>
<div class="dock">${MSG}<button id="login">パスキーでログインして接続</button>
<a class="button sub" id="open" href="/interaction/${esc(uid)}/open">口座を開設する</a></div></section>${script(`
const base='/interaction/${esc(uid)}/login';
document.querySelector('#login').onclick=()=>busy(async()=>{const o=await post(base+'/options');const r=await gekko.startAuthentication({optionsJSON:o});location.href=(await post(base+'/verify',r)).next});
`)}`);

const options = (xs: string[]) => `<option value="">選んでください</option>${xs.map((x) => `<option>${esc(x)}</option>`).join('')}`;

const steps = (n: number) => `<p class="step">口座開設 ${n} / 3</p><div class="steps" aria-hidden="true">${[1, 2, 3].map((i) => `<i${i <= n ? ' class="on"' : ''}></i>`).join('')}</div>`;

/** 口座開設。1 画面 1 目的の 3 段階で進む。hasPasskey は、登録済みのパスキーで入った人 */
export const openPage = (uid: string, clientName: string, hasPasskey: boolean) => layout('口座開設', `<header>${bar}</header>`, `
<section id="s1">${steps(1)}<h1 tabindex="-1">試験用の名前と取引の目的</h1>
<p>取引の目的とご職業は、法令に基づいて銀行が確認する事項です。実際の情報でなくてかまいません。</p>
<form id="f" novalidate><label>試験用の名前<small id="namehelp">あなたの口座を見分けるための、自由に決める名前です。実際の銀行にはない項目です。本名やメールアドレスは入れないでください。</small>
<input type="text" name="testName" maxlength="20" autocomplete="off" autocapitalize="none" spellcheck="false" placeholder="例: test-a" aria-describedby="namehelp"></label>
<label>取引の目的<select name="purpose" required>${options(PURPOSES)}</select></label>
<label>ご職業<select name="occupation" required>${options(OCCUPATIONS)}</select></label>
<label class="check"><input type="checkbox" name="notPep"><span>私と家族は、外国の政府などで重要な公的地位にある者ではなく、過去にもその地位にありませんでした。</span></label>
<div class="dock">${MSG}<button>本人確認へ進む</button>
<a class="button sub" href="/interaction/${esc(uid)}">口座をお持ちの方はログインに戻る</a></div></form></section>
<section id="s2" hidden>${steps(2)}<h1 tabindex="-1">本人確認（模擬）</h1>
<p>実際の銀行では、ここで顔を撮影し、本人確認書類の IC チップを読み取ります。このダミー銀行では、撮影も読み取りもせず、架空の人物の情報を使います。</p>
<div class="dock"><button id="ic">模擬の読み取りを始める</button></div></section>
<section id="s3" hidden>${steps(3)}<h1 tabindex="-1">内容の確認と開設</h1>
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

export interface ApproveView { id: string; name: string; bank: string; last4: string; fromLast4: string; amount: number; minutes: number }
/** 承認の中身。タブで開くページと、「スマホ」の小窓で共通に使う */
const approval = (t: ApproveView, close: string) => ({
  header: sky('この振込を承認しますか', t.amount),
  body: `<section><dl><dt>振込先</dt><dd><strong id="to">${esc(t.name)}</strong></dd><dt>銀行・口座</dt><dd id="bank">${esc(t.bank)} …${esc(t.last4)}</dd>
<dt>振込元</dt><dd id="from">普通預金 …${esc(t.fromLast4)}</dd><dt>手数料</dt><dd>0円</dd><dt id="k">承認の期限</dt><dd id="v">あと約${t.minutes}分</dd></dl>
<p id="after" hidden></p><div class="dock">${MSG}<button id="ok">パスキーで承認</button>${close}</div></section>`,
});
/** パスキーで署名し、済んだら同じ画面を結果に変える */
const APPROVE_JS = `const q=(s)=>root.querySelector(s);
const approve=async(id,after,label)=>{const o=await post('/approve/'+id+'/options');const r=await gekko.startAuthentication({optionsJSON:o});const d=await post('/approve/'+id+'/verify',r);
msg('');q('#heading').textContent=document.title='振り込みました';q('header').classList.add('paid');q('#ok').remove();q('#after').hidden=false;q('#after').textContent=after;q('#k').textContent='日時';q('#v').textContent=d.doneAt;
const c=q('.dock button');c.textContent=label;document.querySelectorAll('button').forEach(b=>b.disabled=false);q('#heading').focus()};`;

export const approvePage = (t: ApproveView) => {
  const a = approval(t, closeButton('承認せずに閉じる'));
  return layout('振込の承認', a.header, a.body + script(`${APPROVE_JS}
q('#ok').onclick=()=>busy(()=>approve('${esc(t.id)}','このタブを閉じて、Claude の会話に戻ってください。会話の中の画面も「振り込みました」に変わります。','このタブを閉じる'));
`));
};

/** 「スマホ」の小窓を開くページ。小窓を開けないブラウザでは、同じ画面をこのタブで開く */
export const phoneStartPage = () => layout('スマホの画面', sky('会話の横に、スマホの画面を置きます'), `
<section><p>振込を用意すると、スマホの画面に知らせが届き、そのまま承認できます。技術検証用に、スマホアプリの動きをパソコンの小窓で再現したものです。</p>
<p>claude.ai の窓を少し狭めて、横に並べてください。最大化すると、小窓が裏に隠れます。</p>
<div class="dock">${MSG}<button id="start">スマホの画面を開く</button></div></section>${script(`
document.querySelector('#start').onclick=()=>{const h=Math.min(820,screen.availHeight-80);
const w=window.open('/phone/app','gekko-phone','popup,width=420,height='+h+',left='+Math.max(screen.availWidth-440,0)+',top=40');
if(w){w.focus();msg('開きました。スマホの画面でログインしてください。このタブは閉じてかまいません。')}else location.href='/phone/app'};
`)}`);

export const phoneLoginPage = () => layout('スマホ', sky('ログインすると、振込の知らせが届きます'), `
<section><p>2 時間たつとログアウトします。ログインしただけでは、お金は動きません。振込のたびに、パスキーで承認します。</p>
<div class="dock">${MSG}<button id="login">パスキーでログイン</button></div></section>${script(`
document.querySelector('#login').onclick=()=>busy(async()=>{const o=await post('/phone/login/options');const response=await gekko.startAuthentication({optionsJSON:o});await post('/phone/login/verify',{challenge:o.challenge,response});location.replace('/phone/app')});
`)}`);

/** 待ち受けの画面。知らせが届くと、承認の画面がせり上がる */
export const phonePage = () => {
  const a = approval({ id: '', name: '', bank: '', last4: '', fromLast4: '', amount: 0, minutes: 0 }, '<button type="button" class="sub" id="later">承認せずに閉じる</button>');
  return layout('スマホ', sky('振込の知らせを待っています', undefined, 'waiting'), `
<section id="standby"><p>Claude の会話で振込を用意すると、ここに知らせが届きます。</p><p id="news" role="status"></p>
<div class="dock">${MSG}<button type="button" class="sub" id="logout">ログアウト</button></div></section>`,
  `<button type="button" id="notice" hidden><b>振込の承認</b><span id="summary"></span></button><div id="sheet" role="dialog" aria-modal="true" aria-labelledby="heading" hidden></div>
<template id="approval">${a.header}<main>${a.body}</main></template>${script(`${APPROVE_JS}
const $=(s)=>document.querySelector(s),sheet=$('#sheet'),notice=$('#notice'),behind=[$('.app>header'),$('.app>main')];
const WHY={CANCELLED:'会話で取り消されました。お金は動いていません。',EXPIRED:'承認の期限が切れました。お金は動いていません。',FAILED:'振り込めませんでした。お金は動いていません。',DONE:'ほかの画面で承認され、振り込みました。'};
let now,done,open=false,paid=false,working=false,timer,rise,beat=0,failed=0;
const title=(t)=>{document.title=t+' - ゲッコー銀行（ダミー）'};
const down=(why)=>{clearTimeout(rise);const had=open;open=paid=false;root=document;sheet.classList.remove('up');sheet.hidden=true;behind.forEach(e=>e.inert=false);$('#news').textContent=why??'';title('スマホ');if(had)$('#waiting').focus()};
const up=()=>{clearTimeout(rise);if(open||!now)return;const t=now;open=true;notice.hidden=true;sheet.replaceChildren($('#approval').content.cloneNode(true));root=sheet;
q('#amount').firstChild.data=t.amount.toLocaleString('ja-JP');q('#to').textContent=t.name;q('#bank').textContent=t.bank+' …'+t.last4;q('#from').textContent='普通預金 …'+t.fromLast4;q('#v').textContent='あと約'+t.minutes+'分';
q('#ok').onclick=()=>{working=true;busy(async()=>{await approve(t.id,'会話の中の画面も「振り込みました」に変わります。','閉じる');paid=true;done=t.id;now=undefined}).finally(()=>{working=false})};
q('#later').onclick=()=>{const wait=!paid;down();if(wait)notice.hidden=false};
behind.forEach(e=>e.inert=true);sheet.hidden=false;sheet.offsetHeight;sheet.classList.add('up');title('振込の承認');q('#heading').focus()};
notice.onclick=up;
const arrive=(t)=>{down();now=t;$('#summary').textContent=t.name+' さんへ '+t.amount.toLocaleString('ja-JP')+'円';notice.hidden=false;$('#news').textContent='振込の承認の知らせが届きました。';rise=setTimeout(up,1200)};
// 見えていない間は止め、見えたらすぐ確かめる
const poll=async()=>{clearTimeout(timer);if(document.hidden)return;
try{const r=await fetch('/phone/next',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({beat:Date.now()-beat>=20000})});
if(r.status===401)return location.reload();if(!r.ok)throw new Error();if(Date.now()-beat>=20000)beat=Date.now();if(failed>=3)$('#news').textContent='';failed=0;const n=await r.json();
if(!working){if(n.transfer&&n.id!==done){if(n.id!==now?.id)arrive(n.transfer);else{now=n.transfer;if(open)q('#v').textContent='あと約'+now.minutes+'分'}}else if(now){now=undefined;notice.hidden=true;down(WHY[n.status])}}
}catch{if(++failed===3)$('#news').textContent='銀行につながりません。もう一度試しています。'}
timer=setTimeout(poll,failed?5000:2000)};
document.addEventListener('visibilitychange',poll);
$('#logout').onclick=()=>busy(async()=>{await post('/phone/logout');location.reload()});
poll();
`)}`);
};

export const messagePage = (title: string, text: string) =>
  layout(title, sky(title), `<section><p>${esc(text)}</p><div class="dock">${MSG}${closeButton('このタブを閉じる')}</div></section>${script('')}`);
