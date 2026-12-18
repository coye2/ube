// The gesture-mapping editor, shared by the Controls tab and each game's pause menu.
import * as S from './store.js';
import { esc } from './ui.js';

export function profileEditor(container, gameKey, onChange) {
  const p = S.getProfile(gameKey);
  const opts = (list, val) => list.map(([v, l]) => `<option value="${v}"${v === val ? ' selected' : ''}>${esc(l)}</option>`).join('');
  container.innerHTML = `<div class="list">${S.GESTURES.map(([k, label]) => {
    const list = k === 'twoFinger' ? S.TWO_FINGER : (k === 'swipeUp' || k === 'swipeDown') ? [['same', 'Same as swipe'], ...S.ACTIONS] : S.ACTIONS;
    return `<label class="row"><span class="tx"><b>${esc(label)}</b></span><select data-g="${k}">${opts(list, p[k])}</select></label>`;
  }).join('')}</div>`;
  for (const sel of container.querySelectorAll('select')) sel.onchange = () => {
    const next = { ...S.getProfile(gameKey) };
    for (const s of container.querySelectorAll('select')) next[s.dataset.g] = s.value;
    S.saveProfile(gameKey, next); onChange?.(next);
  };
}
