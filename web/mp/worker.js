/* Playing together. The app itself is plain files (ASSETS); /mp/ is this: a Desk (one: who may come in, strikes, bans, reports, which rooms there are) and a Room for every hub crowd and every group of friends.
   Hubs are open to all: seeing each other, set phrases, dances, games. Typing and voice exist only in friends' rooms, which one enters with a code. */
import { DurableObject } from 'cloudflare:workers';
import { check, nameOk } from './filter.js';
import { PAGE } from './admin.js';
import { ASK, FILL } from './cards.js';
import { NOW } from './build.js';
const HUBS = ['pier', 'schoolyard', 'splash', 'nightmarket', 'uptown'], CROWD = 24, FRIENDS = 8, H = 3600e3, DAY = 24 * H, json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
const hex = (b) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join(''), same = async (a, b) => { const e = new TextEncoder(), [x, y] = await Promise.all([a, b].map((s) => crypto.subtle.digest('SHA-256', e.encode(s)))); return crypto.subtle.timingSafeEqual(x, y); };
export default {
  async fetch(req, env) {
    const u = new URL(req.url); if (!u.pathname.startsWith('/mp/')) return env.ASSETS.fetch(req); const desk = env.DESK.get(env.DESK.idFromName('desk')), ip = req.headers.get('cf-connecting-ip') || '0';
    if (u.pathname === '/mp/hubs') return new Response(JSON.stringify({ ...await desk.crowds(), ...NOW }), { headers: { 'content-type': 'application/json', 'cache-control': 'no-store', 'access-control-allow-origin': '*' } });
    if (u.pathname === '/mp/note') { if (await desk.knock('note:' + ip, 60, 10 * 60e3)) await desk.jot(String(u.searchParams.get('t') || '').slice(0, 1400)); return new Response(null, { status: 204 }); }
    if (u.pathname === '/mp/notes') return await sha(req.headers.get('x-key') || '') === 'c7a8db87368439d7b324fb0a8b86a01956751aad93b446d92257f15dd7bbea20' ? json(await desk.jots()) : json({ error: 'No.' }, 403);
    if (u.pathname === '/mp/admin') return new Response(PAGE, { headers: { 'content-type': 'text/html;charset=utf-8', 'cache-control': 'no-store', 'x-frame-options': 'DENY', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'" } });
    if (u.pathname === '/mp/admin/do' && req.method === 'POST') { const q = await req.json().catch(() => ({})) || {}, key = req.headers.get('x-key') || ''; if (!await desk.may('admin:' + ip)) return json({ error: 'Too many tries. Wait ten minutes.' }, 429); if (q.do === 'claim') { const k = await desk.claim(String(q.code || ''), req.headers.get('user-agent') || ''); if (!k) { await desk.knock('admin:' + ip, 10, 10 * 60e3); return json({ error: 'This link was used up or is too old.' }, 403); } return json({ key: k }); } if (!await desk.mod(key)) { if (key) await desk.knock('admin:' + ip, 10, 10 * 60e3); return json({ error: 'This device is not signed in. Open your private link.', out: true }, 403); } return json(await desk.admin(q, key)); }
    if (u.pathname === '/mp/play') {
      if (req.headers.get('upgrade') !== 'websocket') return json({ error: 'websocket' }, 426);
      let from = ''; try { from = new URL(req.headers.get('origin') || '').hostname; } catch {} if (from !== u.hostname && !/^(localhost|127\.0\.0\.1|(www\.)?poptropicaislands\.com)$/.test(from)) return json({ error: 'origin' }, 403);
      const go = await desk.enter({ tok: (u.searchParams.get('t') || '').slice(0, 120), ip, want: (u.searchParams.get('w') || '').slice(0, 24) });
      if (!go.ok) { const [a, b] = Object.values(new WebSocketPair()); b.accept(); b.send(JSON.stringify({ k: 'no', ...go })); b.close(4001, 'no'); return new Response(null, { status: 101, webSocket: a }); }
      const h = new Headers(req.headers); h.set('x-pop', JSON.stringify(go)); return env.ROOM.get(env.ROOM.idFromName(go.room)).fetch(new Request(req.url, { headers: h }));
    }
    return json({ error: 'nothing here' }, 404);
  }
};
/* ------------------------------------------------ the desk */
export class Desk extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env); this.s = ctx.storage.sql; this.tries = new Map();
    this.s.exec(`CREATE TABLE IF NOT EXISTS dev(id TEXT PRIMARY KEY, born INTEGER, seen INTEGER, iph TEXT, name TEXT, pts REAL DEFAULT 0, pat INTEGER DEFAULT 0, mute INTEGER DEFAULT 0, ban INTEGER DEFAULT 0, why TEXT DEFAULT '', held INTEGER DEFAULT 0);
      CREATE INDEX IF NOT EXISTS dev_ip ON dev(iph); CREATE TABLE IF NOT EXISTS rep(n INTEGER PRIMARY KEY AUTOINCREMENT, t INTEGER, who TEXT, name TEXT, by TEXT, byip TEXT, why TEXT, log TEXT, done INTEGER DEFAULT 0);
      CREATE TABLE IF NOT EXISTS room(id TEXT PRIMARY KEY, kind TEXT, hub TEXT, n INTEGER, t INTEGER); CREATE TABLE IF NOT EXISTS act(t INTEGER, who TEXT, name TEXT, what TEXT); CREATE TABLE IF NOT EXISTS mod(h TEXT PRIMARY KEY, name TEXT, t INTEGER, seen INTEGER); CREATE TABLE IF NOT EXISTS link(h TEXT PRIMARY KEY, until INTEGER, left INTEGER); CREATE TABLE IF NOT EXISTS jot(t INTEGER, s TEXT); CREATE TABLE IF NOT EXISTS kv(k TEXT PRIMARY KEY, v TEXT);`);
    let k = this.s.exec("SELECT v FROM kv WHERE k='key'").toArray()[0]?.v; if (!k) { k = hex(crypto.getRandomValues(new Uint8Array(32))); this.s.exec("INSERT INTO kv VALUES('key', ?)", k); } this.key = crypto.subtle.importKey('raw', new TextEncoder().encode(k), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  }
  async sign(x, n = 24) { return hex(await crypto.subtle.sign('HMAC', await this.key, new TextEncoder().encode(x))).slice(0, n); }
  may(k) { const t = Date.now(); return (this.tries.get(k) || []).filter((x) => x > t - 10 * 60e3).length < 10; }
  knock(k, max, ms) { const t = Date.now(), l = (this.tries.get(k) || []).filter((x) => x > t - ms); if (l.length >= max) return false; l.push(t); this.tries.set(k, l); if (this.tries.size > 5000) this.tries.clear(); return true; } unknock(k) { this.tries.delete(k); }
  one(q, ...a) { return this.s.exec(q, ...a).toArray()[0]; }
  note(who, name, what) { this.s.exec('INSERT INTO act VALUES(?,?,?,?)', Date.now(), who, name || '', what); }
  tidy() { const t = Date.now(); if (t < (this.tidied || 0) + H) return; this.tidied = t; this.s.exec('DELETE FROM rep WHERE t < ?', t - 30 * DAY); this.s.exec('DELETE FROM act WHERE t < ?', t - 30 * DAY); this.s.exec('DELETE FROM dev WHERE seen < ? AND ban < ?', t - 30 * DAY, t); this.s.exec('DELETE FROM room WHERE t < ?', t - DAY); }
  async enter({ tok, ip, want }) {
    this.tidy(); const t = Date.now(), iph = await this.sign('ip:' + ip, 20); if (!this.knock('in:' + iph, 40, 60e3)) return { ok: false, why: 'busy' };
    let [id, sig] = tok.split('.'); if (!id || !sig || await this.sign('id:' + id) !== sig) { if (!this.knock('new:' + iph, 25, DAY)) return { ok: false, why: 'busy' }; id = hex(crypto.getRandomValues(new Uint8Array(9))); sig = await this.sign('id:' + id); }
    let d = this.one('SELECT * FROM dev WHERE id=?', id); if (!d) { this.s.exec('INSERT INTO dev(id,born,seen,iph) VALUES(?,?,?,?)', id, t, t, iph); d = this.one('SELECT * FROM dev WHERE id=?', id); /* somebody new from where somebody is banned: perhaps the same person, perhaps a brother. Watched, not banned */ const kin = this.one('SELECT id, name FROM dev WHERE iph=? AND ban>? AND id<>?', iph, t, id); if (kin) { d.held = t + 3 * DAY; this.s.exec('UPDATE dev SET held=? WHERE id=?', d.held, id); this.note(id, '', 'New device where ' + (kin.name || kin.id) + ' is banned: restricted for 3 days'); } }
    this.s.exec('UPDATE dev SET seen=?, iph=? WHERE id=?', t, iph, id); const mine = id + '.' + sig; if (d.ban > t) return { ok: false, why: 'ban', until: d.ban, tok: mine, reason: d.why };
    const base = { ok: true, id, tok: mine, held: d.held > t, mute: d.mute > t ? d.mute : 0 };
    if (want.startsWith('hub:')) { const hub = want.slice(4); if (!HUBS.includes(hub)) return { ok: false, why: 'gone' }; const r = this.one("SELECT * FROM room WHERE kind='hub' AND hub=? AND n<? ORDER BY n DESC LIMIT 1", hub, CROWD - 1); let room = r?.id; if (!room) { let k = 1; while (this.one('SELECT id FROM room WHERE id=?', `hub:${hub}:${k}`)?.id && k < 500) k++; room = `hub:${hub}:${k}`; this.s.exec("INSERT OR REPLACE INTO room VALUES(?, 'hub', ?, 0, ?)", room, hub, t); } this.s.exec('UPDATE room SET n=n+1, t=? WHERE id=?', t, room); return { ...base, room, kind: 'hub', hub }; }
    if (want === 'new') { if (!this.knock('mk:' + iph, 12, H)) return { ok: false, why: 'busy' }; const A = 'BCDFGHJKLMNPQRSTVWXZ23456789'; let c; do c = [...crypto.getRandomValues(new Uint8Array(6))].map((x) => A[x % A.length]).join(''); while (this.one('SELECT id FROM room WHERE id=?', 'code:' + c)); this.s.exec("INSERT INTO room VALUES(?, 'friends', '', 1, ?)", 'code:' + c, t); return { ...base, room: 'code:' + c, kind: 'friends', code: c }; }
    const c = want.toUpperCase().replace(/[^A-Z0-9]/g, ''), r = this.one('SELECT * FROM room WHERE id=?', 'code:' + c); if (!r) { if (!this.knock('miss:' + iph, 12, 10 * 60e3)) return { ok: false, why: 'busy' }; return { ok: false, why: 'code', tok: mine }; } if (r.n >= FRIENDS) return { ok: false, why: 'full', tok: mine }; this.s.exec('UPDATE room SET n=n+1, t=? WHERE id=?', t, r.id); return { ...base, room: r.id, kind: 'friends', code: c };
  }
  count(room, n) { this.s.exec('UPDATE room SET n=?, t=? WHERE id=?', n, Date.now(), room); }
  crowds() { const o = Object.fromEntries(HUBS.map((h) => [h, 0])); for (const r of this.s.exec("SELECT hub, SUM(n) AS n FROM room WHERE kind='hub' AND t > ? GROUP BY hub", Date.now() - 2 * H)) o[r.hub] = r.n; return o; }
  named(id, name) { this.s.exec('UPDATE dev SET name=? WHERE id=?', name, id); }
  /* points fade: one every twelve hours. 3: silent for ten minutes. 5: out for a day. 8: out for thirty days. Someone under watch is out at the first */
  strike(id, name, pts, why) {
    const t = Date.now(), d = this.one('SELECT * FROM dev WHERE id=?', id); if (!d) return {}; const p = Math.max(0, d.pts - (t - d.pat) / (12 * H)) + pts, held = d.held > t; this.s.exec('UPDATE dev SET pts=?, pat=? WHERE id=?', p, t, id); this.note(id, name, `${why} (+${pts}, now ${p.toFixed(1)})`);
    if (p >= 8 || held && p >= 2) return this.ban(id, name, 30 * DAY, why); if (p >= 5) return this.ban(id, name, DAY, why); if (p >= 3) { const m = t + 10 * 60e3; this.s.exec('UPDATE dev SET mute=? WHERE id=?', m, id); return { mute: m }; } return {};
  }
  ban(id, name, ms, why) { const u = Date.now() + ms; this.s.exec('UPDATE dev SET ban=?, why=? WHERE id=?', u, why, id); this.note(id, name, `Banned for ${Math.round(ms / H)} hours: ${why}`); return { ban: u, reason: why }; }
  /* three different people, from three different places, within a day: out until somebody has looked, a day at most */
  report(r) {
    const t = Date.now(), byip = this.one('SELECT iph FROM dev WHERE id=?', r.by)?.iph || ''; if (this.one('SELECT COUNT(*) AS n FROM rep WHERE by=? AND t>?', r.by, t - DAY).n >= 8 || this.one('SELECT n FROM rep WHERE by=? AND who=? AND t>?', r.by, r.who, t - H)) return {};
    this.s.exec('INSERT INTO rep(t,who,name,by,byip,why,log) VALUES(?,?,?,?,?,?,?)', t, r.who, r.name, r.by, byip, r.why, JSON.stringify(r.log || [])); const n = this.one('SELECT COUNT(DISTINCT byip) AS n FROM rep WHERE who=? AND t>? AND done=0', r.who, t - DAY).n; return n >= 3 ? this.ban(r.who, r.name, DAY, 'Reported by several players') : {};
  }
  /* notes of the app about itself: hangs and how long an island took. The last 300 */
  jot(s) { this.s.exec('INSERT INTO jot VALUES(?,?)', Date.now(), s); this.s.exec('DELETE FROM jot WHERE rowid <= (SELECT max(rowid) FROM jot) - 300'); }
  jots() { return this.s.exec('SELECT t, s FROM jot ORDER BY rowid DESC LIMIT 120').toArray().map((r) => new Date(r.t).toISOString().slice(5, 19) + '  ' + r.s); }
  /* moderators: a device signs in once with a link and keeps a key of its own; only fingerprints are stored */
  async claim(code, ua) { if (!/^[0-9a-f]{48}$/.test(code)) return ''; const h = await sha(code), t = Date.now(); if (h === FIRST.h) this.s.exec('INSERT OR IGNORE INTO link VALUES(?,?,?)', h, FIRST.until, FIRST.left); const l = this.one('SELECT * FROM link WHERE h=?', h); if (!l || l.until < t || l.left < 1) return ''; this.s.exec('UPDATE link SET left=left-1 WHERE h=?', h); const k = hex(crypto.getRandomValues(new Uint8Array(24))), kh = await sha(k), name = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android' : /Xbox/.test(ua) ? 'Xbox' : /Windows/.test(ua) ? 'Windows PC' : /Mac/.test(ua) ? 'Mac' : 'Device'; this.s.exec('INSERT INTO mod VALUES(?,?,?,?)', kh, name, t, t); this.note('', 'Moderator', name + ' signed in'); return k; }
  async mod(k) { if (!/^[0-9a-f]{48}$/.test(k)) return false; const h = await sha(k); if (!this.one('SELECT h FROM mod WHERE h=?', h)) return false; this.s.exec('UPDATE mod SET seen=? WHERE h=?', Date.now(), h); return true; }
  async admin(q, key) { const mine = await sha(key); let link; if (q.do === 'link') { const c = hex(crypto.getRandomValues(new Uint8Array(24))); this.s.exec('INSERT INTO link VALUES(?,?,1)', await sha(c), Date.now() + H); link = c; } if (q.do === 'unmod') this.s.exec('DELETE FROM mod WHERE h=?', String(q.id)); return { ...await this.list(q), mods: this.s.exec('SELECT h, name, t, seen FROM mod ORDER BY t').toArray().map((m) => ({ id: m.h, name: m.name, t: m.t, seen: m.seen, me: m.h === mine })), link }; }
  async list(q) {
    const t = Date.now(); if (q.do === 'ban') { this.ban(String(q.id), '', Math.min(3650, Math.max(1, +q.days || 1)) * DAY, 'By a moderator'); await this.out(q.id); } if (q.do === 'unban') { this.s.exec("UPDATE dev SET ban=0, held=0, mute=0, pts=0, why='' WHERE id=?", String(q.id)); this.s.exec('UPDATE rep SET done=1 WHERE who=?', String(q.id)); this.note(String(q.id), '', 'Ban lifted'); } if (q.do === 'done') this.s.exec('UPDATE rep SET done=1 WHERE who=?', String(q.id));
    return { reports: this.s.exec('SELECT r.*, d.ban, d.pts FROM rep r LEFT JOIN dev d ON d.id=r.who WHERE done=0 ORDER BY t DESC LIMIT 100').toArray(), bans: this.s.exec('SELECT id,name,ban,why,seen FROM dev WHERE ban>? ORDER BY ban DESC LIMIT 200', t).toArray(), held: this.s.exec('SELECT id,name,held,seen FROM dev WHERE held>? LIMIT 100', t).toArray(), acts: this.s.exec('SELECT * FROM act ORDER BY t DESC LIMIT 120').toArray(), rooms: this.s.exec("SELECT kind, hub, SUM(n) AS n, COUNT(*) AS rooms FROM room WHERE n>0 GROUP BY kind, hub").toArray() };
  }
  async out(id) { for (const r of this.s.exec('SELECT id FROM room WHERE n>0').toArray()) await this.env.ROOM.get(this.env.ROOM.idFromName(r.id)).out(String(id)).catch(() => {}); }
}
/* ------------------------------------------------ a room */
const num = (v, a, b) => Math.max(a, Math.min(b, Math.round((+v || 0) * 10) / 10)), word = (v, n = 24) => typeof v === 'string' && /^\w*$/.test(v) ? v.slice(0, n) : '', LOOK = ['hair', 'marks', 'overshirt', 'pants', 'pack', 'facial', 'item'];
/* The owner's first sign-in link: only its fingerprint is here, so nobody can read the link out of this file. Three devices, one week */
const FIRST = { h: 'f103773e91209bacd3a68bf36ba8e0fe91be91fbb2a71a9dbbbb1b23c25cb44e', until: 1799025277000, left: 3 };
const sha = async (t) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(t)))].map((x) => x.toString(16).padStart(2, '0')).join('');
const look = (l) => { const o = { skin: (+l?.skin || 0) & 0xffffff, hairColor: (+l?.hairColor || 0) & 0xffffff }; for (const k of LOOK) o[k] = l?.[k] === null ? null : word(l?.[k]); return o; }, SAYS = 24, MOVES = ['wave', 'dance', 'spin', 'clap', 'sit', 'cheer'];
export class Room extends DurableObject {
  constructor(ctx, env) { super(ctx, env); ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong')); this.hot = new Map(); this.logs = new Map(); this.games = new Map(); }
  desk() { return this.env.DESK.get(this.env.DESK.idFromName('desk')); }
  all() { return this.ctx.getWebSockets().map((w) => [w, w.deserializeAttachment()]).filter(([, a]) => a && !a.gone); }
  async fetch(req) {
    const go = JSON.parse(req.headers.get('x-pop')), [a, b] = Object.values(new WebSocketPair()); for (const [w, x] of this.all()) if (x.id === go.id) this.leave(w, x, 4002, 'elsewhere'); const used = new Set(this.all().map(([, x]) => x.n)); let n = 1; while (used.has(n)) n++;
    this.ctx.acceptWebSocket(b); b.serializeAttachment({ n, id: go.id, room: go.room, kind: go.kind, hub: go.hub || '', code: go.code || '', held: go.held, mute: go.mute, tok: go.tok, name: '', look: null, at: null }); return new Response(null, { status: 101, webSocket: a });
  }
  tell(o, but, where) { const s = typeof o === 'string' ? o : JSON.stringify(o); for (const [w, a] of this.all()) if (w !== but && a.look && (!where || where === a.at?.r)) try { w.send(s); } catch {} }
  leave(w, a, code = 1000, why = '') { if (a && !a.gone) { a.gone = 1; w.serializeAttachment(a); if (a.look) this.tell({ k: 'bye', n: a.n }, w); } try { w.close(code, why); } catch {} this.hot.delete(a?.id); if (a?.kind === 'friends' && why !== 'elsewhere') this.ctx.waitUntil(this.ctx.storage.delete('loft:' + a.id)); const l = this.all(); for (const [r, g] of this.games) if (g.in.has(a?.n)) this.less(r, g, a.n); if (a?.room) this.ctx.waitUntil(this.desk().count(a.room, l.length)); }
  webSocketClose(w) { this.leave(w, w.deserializeAttachment()); } webSocketError(w) { this.leave(w, w.deserializeAttachment()); }
  out(id) { for (const [w, a] of this.all()) if (a.id === id) { try { w.send(JSON.stringify({ k: 'no', why: 'ban', until: Date.now() + DAY })); } catch {} this.leave(w, a, 4001, 'ban'); } }
  async hit(w, a, pts, why) { const r = await this.desk().strike(a.id, a.name, pts, why); if (r.ban) { try { w.send(JSON.stringify({ k: 'no', why: 'ban', until: r.ban, reason: why })); } catch {} this.leave(w, a, 4001, 'ban'); } else if (r.mute) { a.mute = r.mute; w.serializeAttachment(a); w.send(JSON.stringify({ k: 'mute', until: r.mute })); } }
  async webSocketMessage(w, m) {
    const a = w.deserializeAttachment(), t = Date.now(); if (!a || a.gone) return; let h = this.hot.get(a.id); if (!h) this.hot.set(a.id, h = { n: 40, t, v: 60, last: [], bad: [], say: 0, over: 0 }); h.n = Math.min(40, h.n + (t - h.t) / 1000 * 20); h.v = Math.min(60, h.v + (t - h.t) / 1000 * 22); h.t = t;
    if (typeof m !== 'string') { if (a.kind !== 'friends' || a.held || a.mute > t || !a.look || m.byteLength > 1400 || --h.v < 0) return; const o = new Uint8Array(m.byteLength + 1); o[0] = a.n; o.set(new Uint8Array(m), 1); for (const [x, b] of this.all()) if (x !== w && b.look) try { x.send(o); } catch {} return; }
    if (m.length > 1500) return; if (--h.n < 0) { if (++h.over === 60) await this.hit(w, a, 1, 'Flooding'); return; } let q; try { q = JSON.parse(m); } catch { return; }
    if (q.k === 'hi') { const first = !a.look; a.name = nameOk(q.name) ? q.name : 'Islander'; a.look = look(q.look); w.serializeAttachment(a); if (first) { w.send(JSON.stringify({ k: 'in', n: a.n, tok: a.tok, kind: a.kind, hub: a.hub, code: a.code, held: !!a.held, mute: a.mute, who: this.all().filter(([x, b]) => x !== w && b.look).map(([, b]) => ({ n: b.n, name: b.name, look: b.look, at: b.at })) })); this.ctx.waitUntil(this.desk().named(a.id, a.name)); this.ctx.waitUntil(this.desk().count(a.room, this.all().length)); } this.tell({ k: 'who', n: a.n, name: a.name, look: a.look, at: a.at }, w); return; }
    if (!a.look) return;
    if (q.k === 'at') { const at = { r: word(q.r, 40), x: num(q.x, -500, 20000), y: num(q.y, -4000, 6000), f: q.f < 0 ? -1 : 1, s: num(q.s, .05, 3), m: word(q.m, 8), a: num(q.a, -180, 180), b: word(q.b, 16) }, moved = a.at?.r !== at.r; a.at = at; w.serializeAttachment(a); if (moved) this.tell({ k: 'at', n: a.n, ...at }, w); else this.tell({ k: 'at', n: a.n, ...at }, w, at.r); this.play(a, at); return; }
    /* lofts: only in friends' rooms. The owner hands in the room (numbers only), a friend asks for it by the player's number */
    if (q.k === 'loft') { if (a.kind !== 'friends' || typeof q.d !== 'string' || !/^[\d,;]{1,1200}$/.test(q.d)) return; await this.ctx.storage.put('loft:' + a.id, q.d); this.tell({ k: 'loft', n: a.n, d: q.d }, w, 'Loft__' + a.n); return; }
    if (q.k === 'visit') { if (a.kind !== 'friends') return; const b = this.all().map(([, x]) => x).find((x) => x.n === q.n && x.look); if (!b) return; w.send(JSON.stringify({ k: 'loft', n: b.n, d: await this.ctx.storage.get('loft:' + b.id) || '0' })); return; }
    if (q.k === 'say') { if (t - h.say < 900) return; h.say = t; if (Number.isInteger(q.i) && q.i >= 0 && q.i < SAYS) this.tell({ k: 'say', n: a.n, i: q.i }, w); return; }
    if (q.k === 'do') { if (MOVES.includes(q.m)) this.tell({ k: 'do', n: a.n, m: q.m }, w, a.at?.r); return; }
    if (q.k === 'type') {
      if (a.kind !== 'friends' || a.held) return; const s = String(q.t || '').replace(/[\u0000-\u001f\u007f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 140); if (!s) return; if (a.mute > t) { w.send(JSON.stringify({ k: 'mute', until: a.mute })); if (check(s) >= 3) await this.hit(w, a, 3, 'Hate or luring, while muted'); return; }
      h.last = h.last.filter((x) => t - x.t < 10e3); if (h.last.length >= 6 || h.last.filter((x) => x.s === s).length >= 2) { w.send(JSON.stringify({ k: 'held', why: 'fast' })); if (h.last.length >= 6 && !(h.spam > t - 30e3)) { h.spam = t; await this.hit(w, a, 1, 'Spam'); } return; } h.last.push({ t, s });
      const joined = h.last.slice(-4).map((x) => x.s).join(' '), c = Math.max(check(s), h.last.length > 1 && check(joined) >= 2 ? check(joined) : 0), log = this.logs.get(a.id) || []; log.push({ t, s, c }); this.logs.set(a.id, log.slice(-20));
      if (c) { w.send(JSON.stringify({ k: 'held', why: c === 1 ? 'word' : 'private' })); h.last.length = 0; if (c === 1) { h.bad = h.bad.filter((x) => t - x < 10 * 60e3); h.bad.push(t); if (h.bad.length % 3 === 0) await this.hit(w, a, 1, 'Bad words'); } else await this.hit(w, a, c === 2 ? 1.5 : 3, c === 2 ? 'Private details or contacts' : 'Hate or luring'); return; }
      this.tell({ k: 'type', n: a.n, t: s }, w); w.send(JSON.stringify({ k: 'type', n: a.n, t: s })); return;
    }
    if (q.k === 'report') { const b = this.all().map(([, x]) => x).find((x) => x.n === q.n && x.id !== a.id); if (!b) return; const r = await this.desk().report({ who: b.id, name: b.name, by: a.id, why: ['chat', 'voice', 'name', 'cheat', 'other'].includes(q.why) ? q.why : 'other', log: this.logs.get(b.id) || [] }); w.send(JSON.stringify({ k: 'thanks' })); if (r.ban) this.out(b.id); return; }
    if (q.k === 'game') this.ask(a, word(q.g, 8)); if (q.k === 'pts') this.pts(a, q); if (q.k === 'card') this.card(a, q); if (q.k === 'quit') for (const [r, g] of this.games) if (g.in.has(a.n)) this.less(r, g, a.n);
  }
  /* ------------------------------------------------ games: one at a time in every place. Whoever starts one opens a lobby of ten seconds, others step in, then it runs */
  show(r, g) { const l = [...g.in].map(([n, p]) => [n, p]).sort((x, y) => y[1] - x[1]); this.tell({ k: 'game', r, g: g.g, s: g.s, ms: Math.max(0, g.until - Date.now()), l, it: g.it || 0, it_: g.items || undefined }, null, r); }
  /* one goes: a game with too few left is over, so the next one can start */
  less(r, g, n) { g.in.delete(n); if (g.s === 'on' && g.in.size < (g.g === 'tag' || g.g === 'blanks' ? 2 : 1)) return this.done(r, g); if (g.s === 'wait' && !g.in.size) { this.games.delete(r); return this.tell({ k: 'game', r, g: g.g, s: 'gone' }, null, r); } if (g.it === n) g.it = [...g.in.keys()][0]; this.show(r, g); }
  ask(a, kind) {
    const r = a.at?.r, T = { tag: 60e3, wheels: 60e3, race: 60e3, hoops: 45e3, dance: 45e3, stack: 60e3, blanks: 12 * 60e3 }; if (!r || !T[kind]) return; let g = this.games.get(r); if (g && g.s !== 'end') { if (g.s === 'wait') { g.in.set(a.n, 0); this.show(r, g); } return; }
    g = { g: kind, s: 'wait', until: Date.now() + 10e3, in: new Map([[a.n, 0]]), it: 0, len: T[kind], seed: crypto.getRandomValues(new Uint32Array(1))[0] }; this.games.set(r, g); this.show(r, g); this.tell({ k: 'call', n: a.n, g: kind }, null, r); setTimeout(() => this.begin(r, g), 10e3);
  }
  begin(r, g) { if (this.games.get(r) !== g || !g.in.size) return this.games.delete(r); if (g.g === 'tag' && g.in.size < 2) { g.s = 'end'; g.until = Date.now(); this.tell({ k: 'game', r, g: g.g, s: 'few' }, null, r); this.games.delete(r); return; } g.s = 'on'; g.until = Date.now() + g.len; if (g.g === 'tag') { const k = [...g.in.keys()]; g.it = k[g.seed % k.length]; g.safe = Date.now() + 2500; } if (g.g === 'blanks') { if (g.in.size < 3) { g.s = 'end'; this.tell({ k: 'game', r, g: g.g, s: 'few' }, null, r); this.games.delete(r); return; } const mix = (l) => { l = [...l]; for (let i = l.length - 1; i > 0; i--) { const j = Math.random() * (i + 1) | 0; [l[i], l[j]] = [l[j], l[i]]; } return l; }; g.ask = mix(ASK.keys()); g.pile = mix(FILL.keys()); g.hand = new Map(); g.turn = -1; this.round(r, g); } if (g.g === 'wheels') g.items = Array.from({ length: 5 }, () => this.drop()); this.show(r, g); g.tick = setInterval(() => { if (g.g === 'tag' && g.it) for (const n of g.in.keys()) if (n !== g.it) g.in.set(n, g.in.get(n) + 1); if (Date.now() >= g.until) this.done(r, g); }, 1000); }
  done(r, g) { clearInterval(g.tick); clearTimeout(g.wait); if (g.s !== 'on') return; g.s = 'end'; g.until = Date.now() + 6000; this.show(r, g); setTimeout(() => { if (this.games.get(r) === g) this.games.delete(r); }, 6000); }
  /* Blanks: 35 seconds to put a card down, 30 for the reader to pick, 6 to laugh. First to three */
  round(r, g) { if (g.s !== 'on') return; const l = [...g.in.keys()]; if (l.length < 3) return this.done(r, g); if ([...g.in.values()].some((v) => v >= 3) || !g.ask.length || Date.now() > g.until) return this.done(r, g); g.turn++; g.judge = l[g.turn % l.length]; g.card = g.ask.pop(); g.put = new Map(); g.phase = 'put'; for (const n of l) { const h = g.hand.get(n) || []; while (h.length < 6 && g.pile.length) h.push(g.pile.pop()); g.hand.set(n, h); } this.table(r, g, 35e3, () => this.judge(r, g)); }
  judge(r, g) { if (g.s !== 'on' || g.phase !== 'put') return; if (!g.put.size) return this.round(r, g); g.phase = 'pick'; g.row = [...g.put].sort(() => Math.random() - .5); this.table(r, g, 30e3, () => this.pick(r, g, Math.random() * g.row.length | 0)); }
  pick(r, g, i) { if (g.s !== 'on' || g.phase !== 'pick' || !g.row[i]) return; const [n] = g.row[i]; g.phase = 'won'; g.best = i; if (g.in.has(n)) g.in.set(n, g.in.get(n) + 1); this.table(r, g, 6e3, () => this.round(r, g)); this.show(r, g); }
  table(r, g, ms, next) { clearTimeout(g.wait); g.wait = setTimeout(next, ms); g.due = Date.now() + ms; for (const [w, a] of this.all()) if (g.in.has(a.n)) try { w.send(JSON.stringify({ k: 'table', p: g.phase, ms: Math.max(0, g.due - Date.now()), judge: g.judge, ask: ASK[g.card], hand: (g.hand.get(a.n) || []).map((c) => [c, FILL[c]]), mine: g.put.get(a.n) ?? -1, n: g.put.size, row: g.phase === 'put' ? [] : g.row.map(([n, c]) => [FILL[c], g.phase === 'won' ? n : 0]), best: g.phase === 'won' ? g.best : -1 })); } catch {} }
  card(a, q) { const r = a.at?.r, g = this.games.get(r); if (!g || g.g !== 'blanks' || g.s !== 'on' || !g.in.has(a.n)) return; if (g.phase === 'put' && a.n !== g.judge && !g.put.has(a.n)) { const h = g.hand.get(a.n), i = h.indexOf(q.i); if (i < 0) return; h.splice(i, 1); g.put.set(a.n, q.i); if (g.put.size >= g.in.size - 1) this.judge(r, g); else this.table(r, g, g.due - Date.now(), () => this.judge(r, g)); } else if (g.phase === 'pick' && a.n === g.judge && Number.isInteger(q.i)) this.pick(r, g, q.i); }
  drop() { return [Math.round(200 + Math.random() * 4000), Math.round(40 + Math.random() * 150), (Math.random() * 1e6) | 0]; }     /* how far along, how high over the floor, a number of its own */
  play(a, at) {
    const g = this.games.get(at.r); if (!g || g.s !== 'on' || !g.in.has(a.n)) return; const t = Date.now();
    if (g.g === 'tag' && t > g.safe) { const o = this.all().map(([, x]) => x), it = o.find((x) => x.n === g.it); if (!it || it.at?.r !== at.r) { g.it = a.n; g.safe = t + 2000; return this.show(at.r, g); } for (const x of o) if (x.n !== g.it && g.in.has(x.n) && x.at?.r === at.r && Math.hypot(x.at.x - it.at.x, x.at.y - it.at.y) < 75) { g.it = x.n; g.safe = t + 2500; return this.show(at.r, g); } }
  }
  /* what the players' own screens count: a wheel reached, a basket, a step on the beat, the finish. Believed only as fast as it can be done */
  pts(a, q) {
    const r = a.at?.r, g = this.games.get(r), t = Date.now(); if (!g || g.s !== 'on' || !g.in.has(a.n)) return; g.last ||= new Map(); const since = t - (g.last.get(a.n) || 0);
    if (g.g === 'wheels') { const i = g.items.findIndex((x) => x[2] === q.i); if (i < 0 || since < 250 || Math.abs(a.at.x - g.items[i][0]) > 260) return; g.items[i] = this.drop(); g.in.set(a.n, g.in.get(a.n) + 1); }
    else if (g.g === 'hoops') { if (since < 700) return; g.in.set(a.n, g.in.get(a.n) + (q.i === 3 ? 3 : 2)); } else if (g.g === 'dance') { if (since < 330) return; g.in.set(a.n, g.in.get(a.n) + (q.i === 2 ? 2 : 1)); }
    else if (g.g === 'stack') { if (since < 350) return; g.in.set(a.n, Math.max(g.in.get(a.n), Math.min(60, Math.max(0, q.i | 0)))); } else if (g.g === 'race') { if (g.in.get(a.n) || g.len - (g.until - t) < 7000) return; g.in.set(a.n, Math.round((g.until - t) / 100)); g.last.set(a.n, t); this.show(r, g); if ([...g.in.values()].every((v) => v)) this.done(r, g); return; } else return;
    g.last.set(a.n, t); this.show(r, g);
  }
}
