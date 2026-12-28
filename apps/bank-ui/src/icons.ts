/** 分類の絵柄。線だけで描き、色は外側から決める */
const P: Record<string, string> = {
  給与: '<rect x="3" y="7" width="18" height="13"/><path d="M9 7V4h6v3M3 12h18"/>',
  家賃: '<path d="M3 11l9-7 9 7M6 9v11h12V9M10 20v-6h4v6"/>',
  '水道・光熱': '<path d="M13 3L5 14h6l-1 7 8-11h-6z"/>',
  通信: '<rect x="7" y="3" width="10" height="18"/><path d="M11 18h2"/>',
  食費: '<path d="M4 6h16l-2 9H7L5 3H2"/><circle cx="9" cy="19.5" r="1.5"/><circle cx="16" cy="19.5" r="1.5"/>',
  日用品: '<path d="M9 3h6v4H9zM7 7h10v14H7zM7 12h10"/>',
  交通: '<rect x="5" y="3" width="14" height="14"/><path d="M5 11h14M8 17l-2 4M16 17l2 4M8.5 14h.01M15.500 14h.01"/>',
  外食: '<path d="M7 3v18M4 3v5a3 3 0 0 0 6 0V3M17 21V3c-3 1-4 5-4 9h4"/>',
  娯楽: '<path d="M4 4h7a2 2 0 0 1 1 1v15a2 2 0 0 0-1-1H4zM20 4h-7a2 2 0 0 0-1 1v15a2 2 0 0 1 1-1h7z"/>',
  医療: '<path d="M9 3h6v6h6v6h-6v6H9v-6H3V9h6z"/>',
  現金: '<rect x="2" y="6" width="20" height="12"/><circle cx="12" cy="12" r="3"/><path d="M5.500 12h.01M18.500 12h.01"/>',
  振込: '<path d="M3 8h17M16 4l4 4-4 4M21 16H4M8 12l-4 4 4 4"/>',
  振替: '<rect x="3" y="4" width="18" height="7"/><rect x="12" y="15" width="9" height="6"/><path d="M6 11v7h6M9 15.500l3 2.500-3 2.500"/>',
  その他: '<circle cx="12" cy="12" r="9"/><path d="M8 12h.01M12 12h.01M16 12h.01"/>',
};
/** 中身はこのファイルの固定の図だけで、外から来た文字は入らない */
export function icon(name: string): HTMLElement {
  const e = document.createElement('span');
  e.className = 'icon';
  e.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true">${P[name] ?? P['その他']}</svg>`;
  return e;
}
