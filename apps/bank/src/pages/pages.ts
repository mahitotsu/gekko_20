import { OCCUPATIONS, PURPOSES } from '../lib/opening.ts';
import theme from '../../dist/theme.css.txt';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
export const yen = (n: number) => `${n.toLocaleString('ja-JP')}円`;

const layout = (title: string, body: string) => `<!doctype html>
<html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><link rel="icon" type="image/svg+xml" href="/assets/logo.svg"><style>
${theme}
body{background:var(--page)}main{display:flow-root;max-width:32rem;margin:0 auto;background:var(--bg)}
.note{padding:.7rem 1.25rem;background:var(--sand);font-size:.875rem}
section{padding:1.5rem 1.25rem}section+section{border-top:1px solid var(--rule)}
h1{font-size:1.375rem;line-height:1.4;margin:0 0 .75rem}h1:focus{outline:0}p{margin:0 0 1rem}.step{margin:0 0 .25rem;color:var(--soft);font-size:.875rem}
.sum{margin:0 0 1rem;padding:1rem 1.25rem;border:1px solid var(--rule);border-radius:var(--r);background:var(--page)}
.sum .to{font-size:1.25rem;font-weight:700;overflow-wrap:anywhere}.sum .n{font-size:2.25rem;font-weight:700;line-height:1.3;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
dl{display:grid;grid-template-columns:auto 1fr;gap:.5rem 1rem;margin:0 0 1.25rem}dt{color:var(--soft)}dd{margin:0;text-align:right;overflow-wrap:anywhere}
label{display:block;margin:0 0 1.25rem;font-weight:600}label select,label input[type=text]{display:block;width:100%;margin-top:.35rem}label small{display:block;color:var(--soft);font-size:.875rem;font-weight:400}
form+a.button{margin-top:.75rem}
label.check{display:flex;gap:.75rem;align-items:flex-start;font-weight:400}label.check input{flex:none;width:1.5rem;height:1.5rem;margin:0;accent-color:var(--accent)}
section button,section a.button{width:100%;min-height:48px}section button+button{margin-top:.75rem}
#msg{margin:0 1.25rem 1.5rem;padding:.7rem 1rem;border:1px solid var(--warnline);border-radius:var(--r);background:var(--warn)}#msg:empty{display:none}
</style></head><body><header><img class="logo" src="/assets/logo.svg" alt=""><span>ゲッコー銀行</span><span class="demo">ダミー</span></header>
<main><div class="note">ゲッコー銀行は実在しません。技術検証用のダミーです。本物の個人情報は入力しないでください。</div>
${body}</main></body></html>`;

const script = (js: string) => `<script type="module" src="/assets/webauthn.js"></script><script type="module">
const msg=(t)=>{document.querySelector('#msg').textContent=t};
const post=async(u,b)=>{const r=await fetch(u,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(b??{})});const j=await r.json();if(!r.ok)throw new Error(j.error);return j};
const busy=async(f)=>{const bs=[...document.querySelectorAll('button')];bs.forEach(b=>b.disabled=true);try{await f()}catch(e){msg(e.name==='NotAllowedError'?'操作が取り消されました。もう一度お試しください。':e.message);bs.forEach(b=>b.disabled=false)}};
// 閉じるのを許さないブラウザでは、押しても何も起きないように見えるので、手で閉じるよう案内する
document.addEventListener('click',(e)=>{if(!e.target.closest('[data-close]'))return;window.close();setTimeout(()=>msg('このブラウザでは、ボタンからタブを閉じられません。タブの × で閉じて、会話に戻ってください。'),400)});
${js}</script>`;
const closeButton = (label: string) => `<button type="button" class="sub" data-close>${label}</button>`;

export const loginPage = (uid: string, clientName: string) => layout('ゲッコー銀行に接続', `
<section><h1>${esc(clientName)} をゲッコー銀行に接続します</h1>
<p>接続すると、会話の中で残高や明細を見たり、振込の準備をしたりできます。お金を動かすときは、毎回あなたのパスキーで承認します。</p>
<button id="login">パスキーでログインして接続</button></section>
<section><h1>口座をお持ちでない方</h1>
<p>申告、本人確認（模擬）、パスキーの登録を、続けて行います。</p>
<a class="button sub" id="open" href="/interaction/${esc(uid)}/open">口座を開設する</a></section><p id="msg" role="status"></p>${script(`
const base='/interaction/${esc(uid)}/login';
document.querySelector('#login').onclick=()=>busy(async()=>{const o=await post(base+'/options');const r=await gekko.startAuthentication({optionsJSON:o});location.href=(await post(base+'/verify',r)).next});
`)}`);

const options = (xs: string[]) => `<option value="">選んでください</option>${xs.map((x) => `<option>${esc(x)}</option>`).join('')}`;

/** 口座開設。1 画面 1 目的の 3 段階で進む。hasPasskey は、登録済みのパスキーで入った人 */
export const openPage = (uid: string, clientName: string, hasPasskey: boolean) => layout('口座開設', `
<section id="s1"><p class="step">口座開設 1 / 3</p><h1 tabindex="-1">試験用の名前と取引の目的</h1>
<p>取引の目的とご職業は、法令に基づいて銀行が確認する事項です。実際の情報でなくてかまいません。</p>
<form id="f" novalidate><label>試験用の名前<small id="namehelp">あなたの口座を見分けるための、自由に決める名前です。実際の銀行にはない項目です。本名やメールアドレスは入れないでください。</small>
<input type="text" name="testName" maxlength="20" autocomplete="off" autocapitalize="none" spellcheck="false" placeholder="例: test-a" aria-describedby="namehelp"></label>
<label>取引の目的<select name="purpose" required>${options(PURPOSES)}</select></label>
<label>ご職業<select name="occupation" required>${options(OCCUPATIONS)}</select></label>
<label class="check"><input type="checkbox" name="notPep"><span>私と家族は、外国の政府などで重要な公的地位にある者ではなく、過去にもその地位にありませんでした。</span></label>
<button>本人確認へ進む</button></form>
<a class="button sub" href="/interaction/${esc(uid)}">口座をお持ちの方はログインに戻る</a></section>
<section id="s2" hidden><p class="step">口座開設 2 / 3</p><h1 tabindex="-1">本人確認（模擬）</h1>
<p>実際の銀行では、ここで顔を撮影し、本人確認書類の IC チップを読み取ります。このダミー銀行では、撮影も読み取りもせず、架空の人物の情報を使います。</p>
<button id="ic">模擬の読み取りを始める</button></section>
<section id="s3" hidden><p class="step">口座開設 3 / 3</p><h1 tabindex="-1">内容の確認と開設</h1>
<dl><dt>試験用の名前</dt><dd id="testName"></dd><dt>お名前</dt><dd id="name"></dd><dt>生年月日</dt><dd id="birthday"></dd><dt>ご住所</dt><dd id="address"></dd><dt>取引の目的</dt><dd id="purpose"></dd><dt>ご職業</dt><dd id="occupation"></dd></dl>
<p>普通預金の口座を開き、${esc(clientName)} に接続します。架空の 3 か月分の明細が入ります。試験用の名前、氏名、住所は Claude に渡しません。</p>
<button id="finish">${hasPasskey ? '口座を開設して接続' : 'パスキーを登録して口座を開設'}</button></section><p id="msg" role="status"></p>${script(`
const base='/interaction/${esc(uid)}/open',q=(s)=>document.querySelector(s),d={};
const go=(n)=>{for(const k of [1,2,3])q('#s'+k).hidden=k!==n;document.querySelectorAll('button').forEach(b=>b.disabled=false);msg('');scrollTo(0,0);q('#s'+n+' h1').focus()};
q('#f').onsubmit=(e)=>{e.preventDefault();const f=new FormData(e.target);Object.assign(d,{testName:f.get('testName'),purpose:f.get('purpose'),occupation:f.get('occupation'),notPep:f.has('notPep')});busy(async()=>{Object.assign(d,await post(base+'/declare',d));go(2)})};
q('#ic').onclick=()=>busy(async()=>{msg('読み取っています（模擬）');const [p]=await Promise.all([post(base+'/identify'),new Promise(r=>setTimeout(r,900))]);
for(const k of ['name','birthday','address'])q('#'+k).textContent=p[k];for(const k of ['testName','purpose','occupation'])q('#'+k).textContent=d[k];go(3)});
q('#finish').onclick=()=>busy(async()=>{const o=await post(base+'/options');const r=o.registered?{}:await gekko.startRegistration({optionsJSON:o});msg('口座を開設しています');
try{location.href=(await post(base+'/verify',r)).next}catch(e){msg('');throw e}});
`)}`);

export const approvePage = (id: string, payee: string, amount: number, minutes: number) => layout('振込の承認', `
<section><h1>この振込を承認しますか</h1><div class="sum"><div class="to">${esc(payee)}</div><div class="n">${yen(amount)}</div></div>
<dl><dt>承認の期限</dt><dd>あと約${minutes}分</dd></dl>
<button id="ok">パスキーで承認</button>${closeButton('承認せずに閉じる')}</section><p id="msg" role="status"></p>${script(`
document.querySelector('#ok').onclick=()=>busy(async()=>{const o=await post('/approve/${esc(id)}/options');const r=await gekko.startAuthentication({optionsJSON:o});await post('/approve/${esc(id)}/verify',r);document.querySelector('section').innerHTML='<h1>承認しました</h1><p>このタブを閉じて、Claude の会話に戻ってください。会話の中の画面が「承認されました」に変わります。</p>${closeButton('このタブを閉じる')}';msg('');document.querySelector('[data-close]').focus()});
`)}`);

export const messagePage = (title: string, text: string) =>
  layout(title, `<section><h1>${esc(title)}</h1><p>${esc(text)}</p>${closeButton('このタブを閉じる')}</section><p id="msg" role="status"></p>${script('')}`);

/** 会話内に埋め込んだときに、パスキーを使えるかだけを調べるページ */
export const embedPage = () => layout('埋め込みの確認', `
<section><h1>埋め込みの確認</h1><p id="allowed"></p><button id="try">この枠の中でパスキーを試す</button></section><p id="msg" role="status"></p>${script(`
const p=document.permissionsPolicy??document.featurePolicy;
document.querySelector('#allowed').textContent='許可の状態: '+(p?String(p.allowsFeature('publickey-credentials-get')):'判定できないブラウザ');
document.querySelector('#try').onclick=()=>busy(async()=>{const o=await post('/embed-probe/options');await gekko.startAuthentication({optionsJSON:o});msg('この枠の中でパスキーが動きました')});
`)}`);
