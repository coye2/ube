// Introduces the two players of an online game: one room per code. The PC that runs the game holds the room open with a WebSocket; a friend's
// browser sends its WebRTC offer through it and gets the answer back. Picture, sound and controls then go straight between the two.
// Host -> room: "answer <id>\n<sdp|full|error>", "left <id>", "ping". Room -> host: "ready", "offer <id>\n<sdp>", "bye <id>".
// Friend -> room: "offer\n<sdp>". Room -> friend: "ice <json>", "answer\n<sdp|full|error>", "nohost", "left".
import { DurableObject } from 'cloudflare:workers';
export class Room extends DurableObject {
  constructor(ctx, env) { super(ctx, env); ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong')); }
  host() { return this.ctx.getWebSockets('host').find((w) => w.readyState === 1); }
  async ice() {                                                            // a relay for networks that allow no direct way, when the account has one (secrets TURN_ID, TURN_TOKEN)
    const list = [{ urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] }];
    if (this.env.TURN_ID && this.env.TURN_TOKEN) try {
      const r = await fetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${this.env.TURN_ID}/credentials/generate-ice-servers`, { method: 'POST', headers: { authorization: `Bearer ${this.env.TURN_TOKEN}`, 'content-type': 'application/json' }, body: '{"ttl":14400}' });
      if (r.ok) list.push(...[].concat((await r.json()).iceServers));
    } catch {}
    return list;
  }
  async fetch(req) {
    const u = new URL(req.url), key = u.searchParams.get('host'), old = this.host();
    if (key !== null) {
      if (!/^[A-Z2-9]{24}$/.test(key)) return new Response('bad key', { status: 400 });
      if (old && old.deserializeAttachment().key !== key) return new Response('taken', { status: 409 });
      if (old) try { old.close(4000, 'replaced'); } catch {}
      const [a, b] = Object.values(new WebSocketPair()); this.ctx.acceptWebSocket(b, ['host']); b.serializeAttachment({ key }); b.send('ready'); return new Response(null, { status: 101, webSocket: a });
    }
    const [a, b] = Object.values(new WebSocketPair());
    if (!old || this.ctx.getWebSockets('friend').length >= 4) { b.accept(); b.send('nohost'); b.close(1000, 'nohost'); return new Response(null, { status: 101, webSocket: a }); }
    const id = crypto.randomUUID().slice(0, 8); this.ctx.acceptWebSocket(b, ['friend', id]); b.serializeAttachment({ id, offers: 0 }); b.send('ice ' + JSON.stringify(await this.ice())); return new Response(null, { status: 101, webSocket: a });
  }
  webSocketMessage(ws, m) {
    if (typeof m !== 'string' || m.length > 65536) return ws.close(1009, 'too large');
    const at = ws.deserializeAttachment(), nl = m.indexOf('\n'), head = nl < 0 ? m : m.slice(0, nl), rest = nl < 0 ? '' : m.slice(nl + 1);
    if (at.key) {
      const [what, id] = head.split(' '), f = id && this.ctx.getWebSockets(id)[0]; if (!f) return;
      if (what === 'answer') f.send('answer\n' + rest); else if (what === 'left') f.send('left');
    } else if (head === 'offer') {
      if (++at.offers > 10) return ws.close(1008, 'too many'); ws.serializeAttachment(at);
      const h = this.host(); if (h) h.send(`offer ${at.id}\n${rest}`); else ws.send('nohost');
    }
  }
  webSocketClose(ws) {
    const at = ws.deserializeAttachment(); try { ws.close(1000); } catch {}
    if (at?.key) { if (!this.host()) for (const f of this.ctx.getWebSockets('friend')) f.send('left'); } else if (at?.id) this.host()?.send(`bye ${at.id}`);
  }
  webSocketError(ws) { this.webSocketClose(ws); }
}
export function room(req, env, p) {                                        // /magma/room/<code>
  const code = p.slice(12); if (!/^[A-HJKMNP-Z2-9]{6}$/.test(code)) return new Response('bad code', { status: 400 });
  if (req.headers.get('upgrade') !== 'websocket') return new Response('WebSocket only', { status: 426 });
  return env.ROOMS.get(env.ROOMS.idFromName(code)).fetch(req);
}
