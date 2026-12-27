'use strict';
// Sixth Shift room server. It pairs a host with guests by a short code and passes their packets on. No packages needed: node server.js (Node 18 or newer).
// It keeps nothing: a room lives in memory as long as its host is connected.
//
// Text messages (JSON) manage a room:
//   host  -> {t:"host", v:1, game, code, key, seats}   <- {t:"open", code} | {t:"no", why:"taken"|"busy"|"version"|"bad"}
//   guest -> {t:"join", v:1, game, code}               <- {t:"in", id}     | {t:"no", why:"none"|"full"|"version"|"slow"|"bad"}
//   to the host: {t:"came", id}, {t:"gone", id}; from the host: {t:"kick", id}; to guests: {t:"end"}
// Binary messages are the game's: [mode u8][channel u8][peer i32 LE][payload]. Peer: whom it is for (0 all, below 0 all but one), and on arrival whom it is from.
//
// POST /feedback (JSON: id, kind, stars, text, contact, about) sends what a player wrote as an email. Whom to and the key of the mail service are
// settings of the server (FEEDBACK_TO, RESEND_KEY): the game holds neither. 200 = the mail service has it, 400 = never try again, anything else = later.
// Mode 2 is reliable. The others may be lost, so they are thrown away first when somebody's line is too slow: old positions would only pile up.
const http = require('http');
const https = require('https');
const crypto = require('crypto');

const V = 1;
const env = (k, d) => Number(process.env[k] || d);
const PORT = env('PORT', 8080);
const MAX_ROOMS = env('MAX_ROOMS', 200);
const MAX_SOCKETS = env('MAX_SOCKETS', 1200);
const MAX_SEATS = 9; // Guests in a room.
const MAX_MESSAGE = 256 * 1024;
const LAG = 48 * 1024; // More than this waiting for somebody: what may be lost is lost.
const STUCK = 4 * 1024 * 1024; // More than this: they are gone.
const RATE = env('RATE', 1536 * 1024); // Bytes a second one line may send, over some seconds.
const MISSES = 15; // Wrong codes a minute from one address.
const CODE = /^[BCDFGHJKMNPQRSTVWXZ23456789]{5}$/;

const rooms = new Map(); // code -> {host, key, game, seats, guests: Map(id -> Peer)}
const peers = new Set();
let passed = 0; // Bytes sent on since the start: what the hoster counts.
const wrong = new Map(); // address -> wrong codes in this minute
setInterval(() => wrong.clear(), 60000).unref();

const MAIL_KEY = (process.env.RESEND_KEY || '').trim();
const MAIL_TO = [...new Set((process.env.FEEDBACK_TO || '').split(',').map(x => x.trim()).filter(Boolean))];
const MAIL_URL = process.env.MAIL_URL || 'https://api.resend.com/emails'; // Mail ports are closed on free Render services, an ordinary web call is not.
const MAIL_FROM = process.env.FEEDBACK_FROM || 'Sixth Shift <onboarding@resend.dev>';
const MAILS_A_DAY = env('MAILS_A_DAY', 90); // The free plan of the mail service allows 100.
const KINDS = ['Bug', 'Idea', 'Balance', 'Controls', 'Performance', 'Other'];
let mailed = { day: '', n: 0 };
const writers = new Map(); // address -> messages in this quarter of an hour
setInterval(() => writers.clear(), 900000).unref();
const pending = new Set();
const done = new Set(); // Numbers of messages already sent: an answer that got lost must not make two emails.

function feedback(req, res) {
  let over = false;
  const say = (code, why) => {
    if (over) return;
    over = true;
    res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store', connection: 'close' });
    res.end(JSON.stringify({ ok: code === 200, why }));
  };
  const parts = [];
  let n = 0;
  req.setTimeout(15000, () => req.destroy());
  req.on('error', () => { over = true; });
  req.on('data', (d) => { n += d.length; if (n > 12000) { say(400, 'long'); req.resume(); } else parts.push(d); });
  req.on('end', () => {
    if (over) return;
    let m;
    try { m = JSON.parse(Buffer.concat(parts).toString('utf8')); } catch (e) { return say(400, 'bad'); }
    const line = (x, k) => String(typeof x === 'string' || typeof x === 'number' ? x : '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, k);
    const text = String(m && typeof m.text === 'string' ? m.text : '').replace(/\r/g, '').replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, ' ').trim().slice(0, 2000);
    const stars = m && Number.isInteger(m.stars) && m.stars >= 1 && m.stars <= 5 ? m.stars : 0;
    if (!m || !/^[0-9a-f]{16}$/.test(m.id) || !KINDS.includes(m.kind) || (!text && !stars)) return say(400, 'bad');
    if (pending.has(m.id)) return say(503, 'in progress');
    if (done.has(m.id)) return say(200, 'again');
    if (!MAIL_KEY || !MAIL_TO.length) return say(503, 'mail is not set up');
    const from = req.headers['cf-connecting-ip'] || String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress;
    const day = new Date().toISOString().slice(0, 10);
    if (mailed.day !== day) mailed = { day, n: 0 };
    if ((writers.get(from) || 0) >= 6 || mailed.n >= MAILS_A_DAY) return say(429, 'later');
    writers.set(from, (writers.get(from) || 0) + 1);
    mailed.n++;
    pending.add(m.id);
    const contact = line(m.contact, 100);
    const about = m.about && typeof m.about === 'object' ? Object.entries(m.about).slice(0, 16).map(([k, v]) => line(k, 24) + ': ' + line(v, 120)) : [];
    const first = text.split('\n')[0];
    const mail = {
      from: MAIL_FROM,
      to: [MAIL_TO[0]],
      ...(MAIL_TO.length > 1 ? { bcc: MAIL_TO.slice(1) } : {}),
      subject: '[Sixth Shift] ' + m.kind + (stars ? ' ' + stars + '/5' : '') + (first ? ': ' + first.slice(0, 60) + (first.length > 60 ? '...' : '') : ''),
      text: (text || '(no words, only a number)') + '\n\nCategory: ' + m.kind + '\nHow it is so far: ' + (stars ? stars + ' of 5' : 'not said') + '\nAnswer to: ' + (contact || 'not given') + '\n\n' + about.join('\n') + '\n\nMessage ' + m.id,
    };
    if (/^[^\s@<>,;"]+@[^\s@<>,;"]+\.[a-z]{2,}$/i.test(contact)) mail.reply_to = contact; // Answering the email then answers the player.
    const fail = (why) => { if (!pending.delete(m.id)) return; if (mailed.day === day) mailed.n--; console.log('feedback ' + m.id + ' not sent: ' + why); say(502, 'mail'); }; // The game keeps it and tries again.
    const body = Buffer.from(JSON.stringify(mail));
    const call = (MAIL_URL.startsWith('https') ? https : http).request(MAIL_URL, { method: 'POST', timeout: 15000, headers: { authorization: 'Bearer ' + MAIL_KEY, 'content-type': 'application/json', 'content-length': body.length, 'idempotency-key': m.id } }, (r) => {
      const got = [];
      r.on('data', (d) => got.push(d));
      r.on('error', () => { fail('broken off'); });
      r.on('end', () => {
        if (r.statusCode < 200 || r.statusCode >= 300) return fail('HTTP ' + r.statusCode);
        let receipt;
        try { receipt = JSON.parse(Buffer.concat(got).toString()); } catch { return fail('invalid receipt'); }
        if (typeof receipt?.id !== 'string' || !receipt.id.trim()) return fail('missing mail id');
        pending.delete(m.id);
        done.add(m.id);
        if (done.size > 2000) done.delete(done.values().next().value);
        say(200, 'sent');
      });
    });
    call.on('timeout', () => call.destroy(new Error('no answer')));
    call.on('error', (e) => { if (!over) fail(e.code || e.message); });
    call.end(body);
  });
}

const server = http.createServer((req, res) => { // For the health check, and for whoever opens the address in a browser.
  if (req.method === 'POST' && req.url === '/feedback') return feedback(req, res);
  res.writeHead(req.url === '/' || req.url === '/health' ? 200 : 404, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify({ service: 'sixth-shift-rooms', v: V, rooms: rooms.size, players: peers.size, sent_mb: Math.round(passed / 1e4) / 100, feedback: !!(MAIL_KEY && MAIL_TO.length) }));
});

server.on('upgrade', (req, sock, head) => {
  const key = req.headers['sec-websocket-key'];
  if (!key || String(req.headers.upgrade).toLowerCase() !== 'websocket' || peers.size >= MAX_SOCKETS) {
    sock.end('HTTP/1.1 ' + (key ? '503 Service Unavailable' : '400 Bad Request') + '\r\nConnection: close\r\n\r\n');
    return;
  }
  const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  sock.setTimeout(0);
  sock.setNoDelay(true);
  const from = req.headers['cf-connecting-ip'] || String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || sock.remoteAddress;
  new Peer(sock, from, head);
});

class Peer {
  constructor(sock, from, head) {
    this.sock = sock;
    this.from = from;
    this.buf = Buffer.alloc(0);
    this.parts = [];
    this.partsLen = 0;
    this.kind = 0;
    this.heard = Date.now();
    this.born = Date.now();
    this.room = null;
    this.id = 0; // 1: the host.
    this.credit = RATE * 4;
    this.at = Date.now();
    this.dead = false;
    peers.add(this);
    sock.on('data', (d) => this.take(d));
    sock.on('close', () => this.gone());
    sock.on('error', () => this.gone());
    if (head && head.length) this.take(head);
  }

  frame(op, data) {
    const n = data.length;
    const h = Buffer.alloc(n < 126 ? 2 : n < 65536 ? 4 : 10);
    h[0] = 0x80 | op;
    if (n < 126) h[1] = n;
    else if (n < 65536) { h[1] = 126; h.writeUInt16BE(n, 2); } else { h[1] = 127; h.writeUInt32BE(n, 6); }
    if (this.dead || this.sock.destroyed) return;
    passed += h.length + n;
    this.sock.cork();
    this.sock.write(h);
    this.sock.write(data);
    this.sock.uncork();
    if (this.sock.writableLength > STUCK) this.sock.destroy();
  }

  tell(o) { this.frame(1, Buffer.from(JSON.stringify(o))); }

  pass(data, mode) {
    if (mode !== 2 && this.sock.writableLength > LAG) return;
    this.frame(2, data);
  }

  end(code) {
    if (this.dead) return;
    const b = Buffer.alloc(2);
    b.writeUInt16BE(code || 1000, 0);
    this.frame(8, b);
    this.sock.end();
    setTimeout(() => this.sock.destroy(), 2000).unref();
    this.gone();
  }

  take(d) {
    if (this.dead) return;
    const now = Date.now();
    this.heard = now;
    this.credit = Math.min(RATE * 4, this.credit + (now - this.at) / 1000 * RATE) - d.length;
    this.at = now;
    if (this.credit < 0) return this.end(1008);
    this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d;
    while (!this.dead) {
      const b = this.buf;
      if (b.length < 2) return;
      const op = b[0] & 15;
      let n = b[1] & 127;
      let o = 2;
      if (!(b[1] & 128) || (b[0] & 0x70)) return this.end(1002); // A client always masks, and nothing extra was agreed on.
      if (op >= 8 && (n > 125 || !(b[0] & 128))) return this.end(1002);
      if (n === 126) { if (b.length < 4) return; n = b.readUInt16BE(2); o = 4; } else if (n === 127) {
        if (b.length < 10) return;
        if (b.readUInt32BE(2)) return this.end(1009);
        n = b.readUInt32BE(6);
        o = 10;
      }
      if (n + this.partsLen > MAX_MESSAGE) return this.end(1009);
      if (b.length < o + 4 + n) return;
      const data = Buffer.from(b.subarray(o + 4, o + 4 + n));
      for (let i = 0; i < n; i++) data[i] ^= b[o + (i & 3)];
      this.buf = b.subarray(o + 4 + n);
      if (op === 8) return this.end(1000);
      if (op === 9) { this.frame(10, data); continue; }
      if (op === 10) continue;
      if (op > 2 || (op === 0) !== this.parts.length > 0) return this.end(1002);
      if (op) this.kind = op;
      if (!(b[0] & 128) || op === 0) {
        this.parts.push(data);
        this.partsLen += n;
        if (this.parts.length > 256) return this.end(1008);
        if (!(b[0] & 128)) continue;
      }
      const whole = this.parts.length ? Buffer.concat(this.parts) : data;
      this.parts = [];
      this.partsLen = 0;
      if (this.kind === 1) this.word(whole); else this.packet(whole);
    }
  }

  word(raw) {
    let m;
    try { m = JSON.parse(raw.toString('utf8')); } catch (e) { return this.end(1007); }
    if (!m || typeof m !== 'object') return this.end(1007);
    if (m.t === 'host' && !this.room) return this.host(m);
    if (m.t === 'join' && !this.room) return this.join(m);
    if (m.t === 'kick' && this.room && this.id === 1) {
      const g = this.room.guests.get(m.id);
      if (g) { g.tell({ t: 'end' }); g.end(1000); }
    }
  }

  host(m) {
    if (m.v !== V) return this.tell({ t: 'no', why: 'version' });
    if (!CODE.test(m.code) || typeof m.key !== 'string' || m.key.length < 16 || m.key.length > 64 || typeof m.game !== 'string' || m.game.length > 40) return this.tell({ t: 'no', why: 'bad' });
    const old = rooms.get(m.code);
    if (old && old.key !== m.key) return this.tell({ t: 'no', why: 'taken' });
    if (old) old.host.end(1000); // The same host after its line broke: we had not noticed yet.
    let mine = 0;
    for (const r of rooms.values()) mine += r.host.from === this.from;
    if (rooms.size >= MAX_ROOMS || mine >= 6) return this.tell({ t: 'no', why: 'busy' });
    this.id = 1;
    this.room = { code: m.code, key: m.key, game: m.game, host: this, seats: Math.max(1, Math.min(MAX_SEATS, m.seats | 0)), guests: new Map() };
    rooms.set(m.code, this.room);
    this.tell({ t: 'open', code: m.code });
  }

  join(m) {
    const n = wrong.get(this.from) || 0;
    if (n >= MISSES) return this.tell({ t: 'no', why: 'slow' });
    if (m.v !== V) return this.tell({ t: 'no', why: 'version' });
    const r = typeof m.code === 'string' && CODE.test(m.code) ? rooms.get(m.code) : null;
    if (!r) {
      wrong.set(this.from, n + 1);
      return this.tell({ t: 'no', why: 'none' });
    }
    if (r.game !== m.game) return this.tell({ t: 'no', why: 'version' });
    if (r.guests.size >= r.seats) return this.tell({ t: 'no', why: 'full' });
    do { this.id = crypto.randomInt(2, 0x7fffffff); } while (r.guests.has(this.id));
    this.room = r;
    r.guests.set(this.id, this);
    this.tell({ t: 'in', id: this.id });
    r.host.tell({ t: 'came', id: this.id });
  }

  packet(d) {
    if (!this.room || d.length < 6) return;
    const to = d.readInt32LE(2);
    d.writeInt32LE(this.id, 2);
    if (this.id !== 1) return this.room.host.pass(d, d[0]); // Guests speak to the host alone.
    if (to > 0) {
      const g = this.room.guests.get(to);
      if (g) g.pass(d, d[0]);
    } else for (const g of this.room.guests.values()) if (g.id !== -to) g.pass(d, d[0]);
  }

  gone() {
    if (this.dead) return;
    this.dead = true;
    peers.delete(this);
    const r = this.room;
    if (!r) return;
    if (this.id === 1) {
      if (rooms.get(r.code) === r) rooms.delete(r.code);
      for (const g of [...r.guests.values()]) { g.tell({ t: 'end' }); g.end(1000); }
    } else if (r.guests.delete(this.id)) r.host.tell({ t: 'gone', id: this.id });
  }
}

setInterval(() => { // Whoever says nothing for 40 s is gone; whoever only holds a line without a room as well.
  const now = Date.now();
  for (const p of [...peers]) {
    if (now - p.heard > 40000 || (!p.room && now - p.born > 60000)) p.end(1001);
    else p.frame(9, Buffer.alloc(0));
  }
}, 10000).unref();

process.on('SIGTERM', () => { // Render replaces the server: everybody is told.
  for (const p of [...peers]) p.end(1001);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
});

server.listen(PORT, process.env.BIND_HOST || '0.0.0.0', () => console.log('rooms on ' + server.address().port));