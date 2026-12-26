'use strict';

// Notifications on the phone: encrypted for one browser, sent to those who want them, given up when the phone did.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const W = require('../server/web-push');
const { createPhonePush, noteFor } = require('../server/phone-push');

const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'takt-push-')), 'remote-push.json');
const b64u = (s) => Buffer.from(s, 'base64url');

function browser(endpoint = 'https://web.push.apple.com/abc') {
  const dh = crypto.createECDH('prime256v1');
  dh.generateKeys();
  const auth = crypto.randomBytes(16);
  return { dh, auth, subscription: { endpoint, keys: { p256dh: dh.getPublicKey('base64url'), auth: auth.toString('base64url') } } };
}

test('encrypt: the example of RFC 8291', () => {
  const body = W.encrypt('When I grow up, I want to be a watermelon', {
    p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
    auth: 'BTBZMqHH6r4Tts7J_aSIgg',
  }, { salt: b64u('DGv6ra1nlYgDCS1FRnbzlw'), privateKey: b64u('yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw') });
  assert.equal(body.toString('base64url'), 'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN');
});

test('the signature names the push service and this computer and checks out', () => {
  const keys = W.newVapidKeys();
  const h = W.vapidHeader({ keys, endpoint: 'https://fcm.googleapis.com/fcm/send/x', subject: 'https://takt.example.com', now: 1e12 });
  const [, head, body, sig, k] = /^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/.exec(h);
  assert.deepEqual(JSON.parse(b64u(body)), { aud: 'https://fcm.googleapis.com', exp: 1e9 + 12 * 3600, sub: 'https://takt.example.com' });
  const pub = b64u(k);
  const key = crypto.createPublicKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', x: pub.subarray(1, 33).toString('base64url'), y: pub.subarray(33).toString('base64url') } });
  assert.ok(crypto.verify('sha256', Buffer.from(`${head}.${body}`), { key, dsaEncoding: 'ieee-p1363' }, b64u(sig)));
});

test('only the push services of browsers are ever called', () => {
  const ok = (endpoint) => Boolean(W.cleanSubscription({ ...browser().subscription, endpoint }));
  for (const u of ['https://web.push.apple.com/x', 'https://fcm.googleapis.com/fcm/send/x', 'https://updates.push.services.mozilla.com/wpush/v2/x', 'https://wns2-par02p.notify.windows.com/w/?token=x']) assert.ok(ok(u), u);
  for (const u of ['http://web.push.apple.com/x', 'https://web.push.apple.com:8443/x', 'https://127.0.0.1/x', 'https://push.apple.com.evil.example/x', 'https://evilpush.apple.com/x', 'https://a@web.push.apple.com/x', 'nonsense']) assert.ok(!ok(u), u);
  const s = browser().subscription;
  assert.equal(W.cleanSubscription({ ...s, keys: { ...s.keys, auth: 'AAAA' } }), null);
  assert.equal(W.cleanSubscription({ ...s, keys: { ...s.keys, p256dh: Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 7)]).toString('base64url') } }), null);
  assert.equal(W.cleanSubscription(null), null);
});

test('each phone gets what it asked for; kept in a private file; gone, busy and removed phones', async () => {
  const file = tmp();
  const sent = [];
  const answers = [];
  let list = [{ id: 'a' }, { id: 'b' }];
  const make = () => createPhonePush({ file, host: 'takt.example.com', devices: () => list, retryMs: [1, 1], log() {}, send: async (o) => { sent.push(o); return answers.shift() || { ok: true, status: 201 }; } });
  const push = make();
  assert.equal(push.get('a').on, false);
  assert.equal(push.set('a', { subscription: { endpoint: 'https://127.0.0.1/x', keys: {} } }), null);
  assert.deepEqual(push.set('a', { subscription: browser('https://web.push.apple.com/a').subscription, done: false }).done, false);
  push.set('b', { subscription: browser('https://fcm.googleapis.com/b').subscription });
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(make().get('a').publicKey, push.get('a').publicKey); // survives a restart

  const events = [
    { key: 'n/1', kind: 'done', title: 'Build', nodeBadge: 'KR-1', said: 'All green.' },
    { key: 'n/2', kind: 'asking', title: 'Deploy', nodeBadge: 'KR-1', question: 'Proceed?' },
  ];
  await push.onNote({ events, needsYou: 2 });
  assert.deepEqual(sent.map((o) => [o.subscription.endpoint.slice(-1), o.payload.key, o.urgent]), [['a', 'n/2', true], ['b', 'n/2', true], ['b', 'n/1', false]]);
  assert.deepEqual(sent[0].payload, { title: 'Deploy', body: '等你确认 · KR-1\nProceed?', tag: 'n/2', key: 'n/2', badge: 2 });
  assert.equal(noteFor({ ...events[0], said: 'x'.repeat(500) }, 0).body.length, '已完成 · KR-1\n'.length + 160);

  sent.length = 0;
  answers.push({ ok: false, status: 503 }, { ok: false, status: 0 });
  assert.equal(await push.test('b'), false); // a test does not wait for a second try
  await push.onNote({ events: events.slice(1) });
  assert.ok(sent.length >= 3);
  sent.length = 0;
  answers.length = 0;
  answers.push({ ok: false, status: 410, gone: true });
  await push.test('b');
  assert.equal(push.get('b').on, false);
  list = [];
  await push.onNote({ events });
  assert.equal(push.get('a').on, false); // no longer paired
  assert.equal(sent.length, 1);
});

test('sendPush: what arrives can be read by that browser only', async () => {
  const b = browser();
  let got;
  const request = (url, opts, cb) => {
    got = { url, opts };
    const res = { statusCode: 201, resume() {}, on(ev, fn) { if (ev === 'end') setImmediate(fn); } };
    return { on() {}, end(body) { got.body = body; cb(res); } };
  };
  const r = await W.sendPush({ subscription: W.cleanSubscription(b.subscription), payload: { title: '你好' }, keys: W.newVapidKeys(), subject: 'https://takt.example.com', topic: 'n/takt_x', request });
  assert.deepEqual(r, { ok: true, status: 201, gone: false });
  assert.match(got.opts.headers.Topic, /^[\w-]{32}$/);
  assert.equal(got.opts.headers['Content-Length'], got.body.length);
  assert.ok(!got.body.includes('title'));
  const salt = got.body.subarray(0, 16);
  const theirs = got.body.subarray(21, 86);
  const hk = (ikm, s, info, n) => Buffer.from(crypto.hkdfSync('sha256', ikm, s, info, n));
  const ikm = hk(b.dh.computeSecret(theirs), b.auth, Buffer.concat([Buffer.from('WebPush: info\0'), b.dh.getPublicKey(), theirs]), 32);
  const d = crypto.createDecipheriv('aes-128-gcm', hk(ikm, salt, 'Content-Encoding: aes128gcm\0', 16), hk(ikm, salt, 'Content-Encoding: nonce\0', 12));
  const text = got.body.subarray(86);
  d.setAuthTag(text.subarray(-16));
  const plain = Buffer.concat([d.update(text.subarray(0, -16)), d.final()]);
  assert.equal(plain.at(-1), 2);
  assert.deepEqual(JSON.parse(plain.subarray(0, -1)), { title: '你好' });
});

test('follow: listens to the workbench, also after it was restarted', async (t) => {
  const file = tmp();
  const got = [];
  let conns = 0;
  const srv = http.createServer((req, res) => {
    conns += 1;
    assert.equal(req.url, '/api/session-state/stream');
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('event: snapshot\ndata: {}\n\n');
    const text = `event: note\ndata: ${JSON.stringify({ events: [{ key: `n/${conns}`, kind: 'asking', title: '标题' }], needsYou: 1 })}\n\n`;
    res.write(text.slice(0, 30));
    setTimeout(() => { res.write(text.slice(30)); if (conns === 1) setTimeout(() => res.destroy(), 20); }, 10);
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const done = new Promise((r) => {
    const push = createPhonePush({ file, host: 'takt.example.com', devices: () => [{ id: 'a' }], log() {}, send: async (o) => { got.push(o.payload.key); if (got.length === 2) r(); return { ok: true, status: 201 }; } });
    push.set('a', { subscription: browser().subscription });
    const stop = push.follow({ port: srv.address().port, retry: 10 });
    t.after(() => { stop(); srv.close(); srv.closeAllConnections(); });
  });
  await done;
  assert.deepEqual(got, ['n/1', 'n/2']);
});
