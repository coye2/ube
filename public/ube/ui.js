// Small shared UI helpers: icons, toasts, bottom sheets, escaping.
const svg = (d, extra = '') => `<svg class="i" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"${extra}>${d}</svg>`;
export const I = {
  library: svg('<path d="M4 5h6v6H4zM14 5h6v6h-6zM4 13h6v6H4zM14 13h6v6h-6z"/>'),
  saves: svg('<path d="M6 3h9l3 3v15H6z"/><path d="M9 3v5h6V3"/>'),
  controls: svg('<rect x="2.5" y="7" width="19" height="10" rx="5"/><path d="M7 10v4M5 12h4"/><circle cx="16" cy="11" r=".9" fill="currentColor"/><circle cx="18" cy="13.5" r=".9" fill="currentColor"/>'),
  settings: svg('<circle cx="12" cy="12" r="3.2"/><path d="M12 2.5v3M12 18.5v3M2.5 12h3M18.5 12h3M5.3 5.3l2.1 2.1M16.6 16.6l2.1 2.1M5.3 18.7l2.1-2.1M16.6 7.4l2.1-2.1"/>'),
  search: svg('<circle cx="10.5" cy="10.5" r="6.5"/><path d="M15.5 15.5 21 21"/>'),
  add: svg('<path d="M12 5v14M5 12h14"/>', ' stroke-width="2.4"'),
  play: svg('<path d="M8 5.5v13l11-6.5z" fill="currentColor" stroke="none"/>'),
  more: svg('<circle cx="12" cy="5.5" r="1.3" fill="currentColor"/><circle cx="12" cy="12" r="1.3" fill="currentColor"/><circle cx="12" cy="18.5" r="1.3" fill="currentColor"/>'),
  back: svg('<path d="M15 5l-7 7 7 7"/>', ' stroke-width="2.3"'),
  pause: svg('<path d="M9 6v12M15 6v12"/>', ' stroke-width="2.6"'),
  disc: '<svg class="disc" viewBox="0 0 24 24" fill="none" stroke="#ebdcff" stroke-width="1.5" aria-hidden="true"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="2.4"/></svg>',
  trash: svg('<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/>'),
  upload: svg('<path d="M12 16V4M7 9l5-5 5 5M5 20h14"/>'),
  download: svg('<path d="M12 4v12M7 11l5 5 5-5M5 20h14"/>'),
  sound: svg('<path d="M5 10v4h3l5 4V6L8 10z"/><path d="M16.5 9a4 4 0 0 1 0 6"/>'),
  mute: svg('<path d="M5 10v4h3l5 4V6L8 10z"/><path d="M17 10l4 4M21 10l-4 4"/>'),
};

export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

let toastTimer = 0;
export function toast(text, ms = 2600) {
  let el = document.querySelector('.toast');
  if (!el) { el = document.createElement('div'); el.className = 'toast'; el.setAttribute('role', 'status'); document.body.append(el); }
  el.textContent = text; el.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { el.hidden = true; }, ms);
}

/** Opens a bottom sheet; returns {el, close}. Tapping outside closes it. */
export function sheet(html, { onClose } = {}) {
  const scrim = document.createElement('div');
  scrim.className = 'scrim';
  scrim.innerHTML = `<div class="sheet" role="dialog" aria-modal="true">${html}</div>`;
  const close = () => { scrim.remove(); onClose?.(); };
  scrim.addEventListener('pointerdown', (e) => { if (e.target === scrim) close(); });
  document.body.append(scrim);
  return { el: scrim.querySelector('.sheet'), close };
}

export function coverHtml(game, colors, extra = '') {
  const [a, b] = colors;
  return `<div class="cover-art" style="background:linear-gradient(135deg,${a},${b})">${I.disc}${game.gameId ? `<span class="code">${esc(game.gameId)}</span>` : ''}${extra}</div>`;
}

export function switchHtml(id, checked) {
  return `<label class="switch"><input type="checkbox" id="${id}"${checked ? ' checked' : ''}><span></span></label>`;
}
