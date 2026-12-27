/* The old site's few programs, and the list of islands, out of the pack's own files. Shared by the PC's server and the phone's service worker. */
globalThis.PopSite = (() => {
  const esc = (t) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'), form = (o) => encodeURIComponent(JSON.stringify(o)).replace(/%20/g, '+'), HTML = 'text/html; charset=utf-8', TEXT = 'text/plain';
  const names = (t) => Object.fromEntries([...t.replace(/^\s*\/\/.*$/gm, '').matchAll(/'(\w+)' => '((?:[^'\\]|\\.)*)'/g)].map((m) => [m[1], m[2].replace(/\\'/g, "'")]));
  function program(name, text, q, post) {
    if (name === 'base.php' || name === 'save_image.php') { text = text.replace(/<\?php[\s\S]*?\?>/, () => esc(JSON.stringify(post || (name === 'base.php' ? q : {})))); return { type: HTML, text: name === 'base.php' ? text.replace(/<embed ([^>]*)>/, '<pop-movie $1></pop-movie>').replace('<head>', '<head><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover,user-scalable=no"><script src="/app/saves.js"></script><script src="/app/game.js"></script><script src="/app/pad.js"></script><script src="/app/fight.js"></script><script src="/app/music.js"></script><script src="/app/wear.js"></script><script src="/app/ruffle/ruffle.js"></script><style>html,body{margin:0;height:100%;overflow:hidden;touch-action:none;-webkit-user-select:none;user-select:none;-webkit-touch-callout:none}</style>') : text }; }
    if (name === 'time.php') return { type: TEXT, text: String(Math.floor(Date.now() / 1000)) };
    if (name === 'get_inventory_menu.php') return { type: TEXT, text: 'answer=ok&json=' + form({ ...names(text), LastShow: 'The Last Show Island', Deadfall: 'Deadfall Island' }) };
    if (name === 'list_redeemable_items.php') { const cards = [...text.matchAll(/'id' => '(\d+)'[^\n]*\n\s*'price' => '(\d+)'/g)].map((m) => ({ id: m[1], price: m[2] })), o = {}; for (const c of String((post || q).cats || '').split('|')) o[encodeURIComponent(c)] = c === '2001' ? cards : []; return { type: TEXT, text: 'items_info=' + JSON.stringify(o) }; }
    return { type: TEXT, text };
  }
  const TYPE = { swf: 'application/x-shockwave-flash', html: HTML, js: 'text/javascript', wasm: 'application/wasm', xml: 'text/xml', txt: TEXT, php: TEXT, mp3: 'audio/mpeg', png: 'image/png', webp: 'image/webp', jpg: 'image/jpeg', gif: 'image/gif', svg: 'image/svg+xml', flv: 'video/x-flv', json: 'application/json', css: 'text/css', ico: 'image/x-icon', ttf: 'font/ttf', webmanifest: 'application/manifest+json' };
  /* new clothes and hair (parts/) and our own island (island/): the game asks for them like for its old ones */
  const own = (n) => { const m = /^avatarparts\/(\w+)\/(avatar_\1_pi_\w+\.swf)$/.exec(n); if (m) return `parts/${m[1]}/${m[2]}`; const s = /^scenes\/island(lastshow|deadfall)\/(scene\w+\.swf)$/.exec(n); return s && `island/${s[1]}/${s[2]}`; };
  return { program, own, type: (n) => TYPE[/\.(\w+)$/.exec(n)?.[1].toLowerCase()] || 'application/octet-stream', nameOf: (p) => decodeURIComponent(p).replace(/\/{2,}/g, '/').slice(1).toLowerCase(), ROOT: 'www.poptropica.com/' };
})();
