'use strict';
// node test.js [ws://address] : every rule of the room server, without the game. Without an address it starts a server of its own.
const { spawn } = require('child_process');
const http = require('http');
const net = require('net');
const URL_ = process.argv[2] || 'ws://127.0.0.1:28990';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let bad = 0;
const ok = (x, what) => { if (!x) bad++; console.log((x ? 'ok    ' : 'WRONG ') + what); };
class C {
  constructor() { this.words = []; this.data = []; this.closed = false; this.s = new WebSocket(URL_); this.s.binaryType = 'arraybuffer';
    this.s.onmessage = (e) => (typeof e.data === 'string' ? this.words.push(JSON.parse(e.data)) : this.data.push(Buffer.from(e.data)));
    this.s.onclose = () => { this.closed = true; }; this.s.onerror = () => {}; this.up = new Promise((r) => { this.s.onopen = r; setTimeout(r, 70000).unref(); }); }
  say(o) { this.s.send(JSON.stringify(o)); }
  async next(t = 4000) { const end = Date.now() + t; while (!this.words.length && Date.now() < end) await wait(5); return this.words.shift() || {}; }
  pack(mode, to, text) { const b = Buffer.alloc(6 + Buffer.byteLength(text)); b[0] = mode; b.writeInt32LE(to, 2); b.write(text, 6); this.s.send(b); }
}
const A = 'BCDFGHJKMNPQRSTVWXZ23456789';
const code = () => Array.from({ length: 5 }, () => A[Math.floor(Math.random() * A.length)]).join('');
const read = (c) => c.data.map((d) => [d[0], d.readInt32LE(2), d.subarray(6).toString()]);
(async () => {
  const own = process.argv[2] ? null : spawn(process.execPath, [__dirname + '/server.js'], { env: { ...process.env, BIND_HOST: '127.0.0.1', PORT: '28990', RESEND_KEY: 'test-key', FEEDBACK_TO: 'maker@example.test, second@example.test', MAIL_URL: 'http://127.0.0.1:28989/emails' }, stdio: 'inherit' });
  if (own) await wait(600);
  const key = 'k'.repeat(32), G = 'TEST', K = code();
  const h = new C(); await h.up; h.say({ t: 'host', v: 1, game: G, code: K, key, seats: 2 });
  const o = await h.next(); ok(o.t === 'open' && o.code === K, 'a room opens');
  const x = new C(); await x.up; x.say({ t: 'host', v: 1, game: G, code: K, key: 'z'.repeat(32), seats: 2 }); ok((await x.next()).why === 'taken', 'a code belongs to one host');
  x.say({ t: 'join', v: 1, game: 'OTHER', code: K }); ok((await x.next()).why === 'version', 'another version is told so');
  x.say({ t: 'join', v: 1, game: G, code: code() }); ok((await x.next()).why === 'none', 'a wrong code is told so');
  const a = new C(), b = new C(); await a.up; await b.up;
  a.say({ t: 'join', v: 1, game: G, code: K }); const ia = (await a.next()).id; b.say({ t: 'join', v: 1, game: G, code: K }); const ib = (await b.next()).id;
  ok(ia > 1 && ib > 1 && ia !== ib, 'two guests with numbers of their own');
  ok((await h.next()).id === ia && (await h.next()).id === ib, 'the host hears of both');
  x.say({ t: 'join', v: 1, game: G, code: K }); ok((await x.next()).why === 'full', 'a full room is told so');
  h.pack(2, 0, 'all'); h.pack(2, ia, 'a only'); h.pack(2, -ia, 'not a'); a.pack(2, 1, 'from a'); a.pack(2, ib, 'sneaky'); await wait(500);
  ok(JSON.stringify(read(a)) === JSON.stringify([[2, 1, 'all'], [2, 1, 'a only']]), 'packets for a');
  ok(JSON.stringify(read(b)) === JSON.stringify([[2, 1, 'all'], [2, 1, 'not a']]), 'packets for b, and guests cannot reach each other');
  ok(JSON.stringify(read(h)) === JSON.stringify([[2, ia, 'from a'], [2, ia, 'sneaky']]), 'packets for the host carry the sender');
  h.data = []; const big = 'x'.repeat(200000); a.pack(2, 1, big); await wait(1500); ok(h.data.length === 1 && h.data[0].length === 200006, 'a big packet arrives whole');
  h.say({ t: 'kick', id: ia }); await wait(400); ok(a.closed && (await h.next()).t === 'gone', 'kicked, and the host hears it');
  const h2 = new C(); await h2.up; h2.say({ t: 'host', v: 1, game: G, code: K, key, seats: 2 }); ok((await h2.next()).t === 'open' && (await b.next()).t === 'end', 'the same host takes its room back; its old guests are told');
  h2.s.close(); await wait(500); x.say({ t: 'join', v: 1, game: G, code: K }); ok((await x.next()).why === 'none', 'the room goes with its host');
  if (own) { // Feedback, with a stand-in for the mail service.
    const mails = []; let broken = false; let empty = false;
    const post = http.createServer((q, r) => { let t = ''; q.on('data', (d) => { t += d; }); q.on('end', () => { if (!broken) mails.push([q.headers, JSON.parse(t)]); r.writeHead(broken ? 500 : 200); r.end(empty ? '{}' : JSON.stringify({id:'mock-id'})); }); }).listen(28989, '127.0.0.1');
    const send = (o, ip) => fetch('http://127.0.0.1:28990/feedback', { method: 'POST', headers: { 'x-forwarded-for': ip || '1.1.1.1' }, body: typeof o === 'string' ? o : JSON.stringify(o) }).then((q) => q.status, () => 0);
    const one = { id: '0123456789abcdef', kind: 'Bug', stars: 4, text: 'The door\nstays shut \u00e9\u4eba', contact: 'who@example.test', about: { Version: '0.11.1', Bad: 'a\r\nBcc: x@y.z' } };
    ok(await send(one) === 200 && mails.length === 1 && mails[0][1].to[0] === 'maker@example.test' && mails[0][1].bcc[0] === 'second@example.test' && mails[0][1].subject === '[Sixth Shift] Bug 4/5: The door' && mails[0][1].text.includes('stays shut \u00e9\u4eba') && mails[0][1].reply_to === 'who@example.test' && mails[0][0].authorization === 'Bearer test-key', 'feedback becomes an email');
    ok(!/\nBcc/.test(mails[0][1].text), 'nobody writes lines of their own into it');
    ok(await send(one) === 200 && mails.length === 1, 'the same message twice is one email');
    ok(await send({ ...one, id: 'aaaaaaaaaaaaaaaa', text: '', stars: 5, contact: 'Me#1234' }) === 200 && !mails[1][1].reply_to, 'a number alone is enough');
    ok(await send('{') === 400 && await send({ ...one, id: 'x' }) === 400 && await send({ ...one, id: 'bbbbbbbbbbbbbbbb', kind: 'Spam' }) === 400 && await send({ ...one, id: 'cccccccccccccccc', text: 'x'.repeat(20000) }) === 400, 'rubbish is refused');
    broken = true; const late = { ...one, id: 'dddddddddddddddd' }; ok(await send(late) === 502, 'a mail service that fails: try later'); broken = false; ok(await send(late) === 200, 'and later it goes');
    empty = true; ok(await send({...one, id:'123456789abcdef0'}, '3.3.3.3') === 502, 'empty mail receipt cannot discard feedback'); empty = false;
    const before = mails.length; const repeat = () => send({...one, id:'0123012301230123'}, '4.4.4.4'); const both = await Promise.all([repeat(), repeat()]); ok(both.includes(200) && mails.length === before + 1, 'parallel retries dispatch one email');
    let many = 0; for (let i = 0; i < 9; i++) many += await send({ ...one, id: 'e'.repeat(15) + i }, '2.2.2.2') === 429; ok(many === 3, 'one person cannot flood it');
    post.close();
  }
  if (own) {
    let slow = false; for (let i = 0; i < 20 && !slow; i++) { x.say({ t: 'join', v: 1, game: G, code: code() }); slow = (await x.next()).why === 'slow'; } ok(slow, 'guessing codes is stopped');
    for (let i = 0; i < 60; i++) { // Rubbish of every kind must not bring it down.
      const s = net.connect(28990, '127.0.0.1'); s.on('error', () => {});
      s.write('GET / HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: abc\r\n\r\n');
      const r = Buffer.alloc(1 + Math.floor(Math.random() * 3000)); for (let k = 0; k < r.length; k++) r[k] = Math.random() * 256; if (i % 3 === 0) { r[0] = 0x81; r[1] |= 128; } s.write(r); setTimeout(() => s.destroy(), 200);
    }
    for (const t of ['null', '[]', '{"t":5}', '{"t":"host"}', '{"t":"kick","id":{}}', '{']) { const c = new C(); await c.up; c.s.send(t); c.s.send(Buffer.alloc(3)); setTimeout(() => c.s.close(), 200); }
    await wait(900); const r = await fetch('http://127.0.0.1:28990/health').then((q) => q.json()).catch(() => null);
    ok(r && r.service === 'sixth-shift-rooms' && r.rooms === 0, 'still alive after rubbish, no room left over: ' + JSON.stringify(r));
    own.kill();
  }
  console.log(bad ? 'FAILED ' + bad : 'ALL PASSED'); process.exit(bad ? 1 : 0);
})();