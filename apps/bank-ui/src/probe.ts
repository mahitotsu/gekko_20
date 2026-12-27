import { App, applyDocumentTheme, applyHostStyleVariables } from '@modelcontextprotocol/ext-apps';

interface Transfer { id: string; payee: string; amount: number; status: string; user: string; approveUrl: string; embedUrl: string }
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const log = (...a: unknown[]) => { $('log').textContent += a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ') + '\n'; };
const LABEL: Record<string, string> = {
  PENDING: '承認を待っています。まだお金は動いていません。', APPROVED: '✓ 承認されました。手続きは完了です（ダミーなのでお金は動きません）。', EXPIRED: '期限が切れました。もう一度依頼してください。',
};
const app = new App({ name: 'gekko-probe', version: '0.0.1' }, { availableDisplayModes: ['inline'] });
let t: Transfer | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;

const theme = () => {
  const c = app.getHostContext();
  if (c?.theme) applyDocumentTheme(c.theme);
  if (c?.styles?.variables) applyHostStyleVariables(c.styles.variables);
};
function show(status: string) {
  $('status').textContent = LABEL[status] ?? status;
  $('status').className = status === 'APPROVED' ? 'done' : status === 'EXPIRED' ? 'expired' : '';
  // 終わった振込では、押せないボタンを残さずに消す
  $('approve').hidden = status !== 'PENDING';
  $<HTMLButtonElement>('approve').disabled = false;
}
let checking = false;
async function check() {
  clearTimeout(timer);
  if (!t || checking) return;
  checking = true;
  try {
    const r = await app.callServerTool({ name: 'get_transfer_status', arguments: { id: t.id } });
    const s = (r.structuredContent as { status?: string } | undefined)?.status;
    if (r.isError || !s) { log('状態の取得に失敗', r); return; }
    if (s !== t.status) {
      log('状態が変わりました', s);
      t.status = s;
      await app.updateModelContext({ content: [{ type: 'text', text: `${t.payee} への ${t.amount}円の振込: ${LABEL[s] ?? s}` }] }).catch((e) => log('会話への反映に失敗', String(e)));
    }
    show(s);
    if (s === 'PENDING') timer = setTimeout(check, 3000);
  } catch (e) { log('ツールを呼べません', String(e)); } finally { checking = false; }
}
app.addEventListener('toolresult', (r) => {
  log('結果を受信', Object.keys(r));
  t = r.structuredContent as unknown as Transfer | undefined;
  if (!t) { $('payee').textContent = '結果を読み取れませんでした。'; return; }
  $('payee').textContent = `${t.payee} へ振込（利用者 …${t.user}）`;
  $('amount').textContent = `${t.amount.toLocaleString('ja-JP')}円`;
  $<HTMLButtonElement>('embed').disabled = false;
  show(t.status);
  void check();
});
app.addEventListener('hostcontextchanged', theme);
$('approve').onclick = async () => {
  if (!t) return;
  const r = await app.openLink({ url: t.approveUrl }).catch((e) => ({ isError: true, e: String(e) }));
  log('リンクを開く', r);
  void check();
};
$('embed').onclick = () => {
  if (!t) return;
  if ($('frame').firstChild) { $('frame').replaceChildren(); $('embed').textContent = '埋め込みを試す'; return; }
  const f = document.createElement('iframe');
  f.allow = 'publickey-credentials-get *';
  f.src = t.embedUrl;
  $('frame').replaceChildren(f);
  $('embed').textContent = '埋め込みを閉じる';
};
document.addEventListener('securitypolicyviolation', (e) => log('CSP で遮断', e.violatedDirective, e.blockedURI));
document.addEventListener('visibilitychange', () => { if (!document.hidden) void check(); });
app.connect().then(() => {
  theme();
  log('接続先', app.getHostVersion(), app.getHostCapabilities(), { platform: app.getHostContext()?.platform, mode: app.getHostContext()?.displayMode });
}).catch((e) => log('接続に失敗', String(e)));
