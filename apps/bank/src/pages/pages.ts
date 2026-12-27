import theme from '../../dist/theme.css.txt';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
export const yen = (n: number) => `${n.toLocaleString('ja-JP')}円`;

const layout = (title: string, body: string) => `<!doctype html>
<html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><link rel="icon" type="image/svg+xml" href="/assets/logo.svg"><style>
${theme}
body{background:var(--page)}main{max-width:32rem;margin:0 auto;background:var(--bg)}
.note{padding:.7rem 1.25rem;background:var(--sand);font-size:.875rem}
section{padding:1.25rem}section+section{background:var(--page)}
h1{font-size:1.25rem;line-height:1.4;margin:0 0 .5rem}p{margin:0 0 .75rem}.hero-num{margin:0 0 .75rem}
dl{display:grid;grid-template-columns:auto 1fr;gap:.25rem 1rem;margin:0 0 1rem}dt{color:var(--soft)}dd{margin:0;text-align:right;overflow-wrap:anywhere}
section button{width:100%;min-height:48px}section button+button{margin-top:.75rem}#msg{margin:0;padding:.7rem 1.25rem;background:var(--warn)}#msg:empty{display:none}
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
<p>接続すると、口座の情報を見たり、振込の準備をしたりできます。お金を動かすときは、毎回あなたのパスキーで承認します。</p>
<button id="login">パスキーでログインして接続</button></section>
<section><h1>口座をお持ちでない方</h1>
<p>IC チップの読み取りは模擬です。架空の「月光 花子」として口座を開設します。</p>
<button id="signup" class="sub">本人確認（模擬）をして口座を開設</button></section><p id="msg" role="status"></p>${script(`
const base='/interaction/${esc(uid)}';
document.querySelector('#login').onclick=()=>busy(async()=>{const o=await post(base+'/login/options');const r=await gekko.startAuthentication({optionsJSON:o});location.href=(await post(base+'/login/verify',r)).next});
document.querySelector('#signup').onclick=()=>busy(async()=>{msg('IC チップを読み取っています（模擬）');await new Promise(r=>setTimeout(r,1200));const o=await post(base+'/signup/options');const r=await gekko.startRegistration({optionsJSON:o});location.href=(await post(base+'/signup/verify',r)).next});
`)}`);

export const approvePage = (id: string, payee: string, amount: number, minutes: number) => layout('振込の承認', `
<section><h1>この振込を承認しますか</h1><div class="hero-num"><div class="n">${yen(amount)}</div></div>
<dl><dt>振込先</dt><dd>${esc(payee)}</dd><dt>期限</dt><dd>あと約${minutes}分</dd></dl>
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
