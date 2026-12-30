'use strict';

// The phone page's door: what gets through, for whom, and how a phone is added and removed.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { WebSocket, WebSocketServer } = require('ws');
const { createRemoteAuth } = require('../server/remote-auth');
const { createGateway, createAdmin, allowedApi, fileHeaders } = require('../server/remote-gateway');

const HOST = 'takt.example.com';
const ORIGIN = `https://${HOST}`;
const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'takt-remote-')), 'devices.json');
const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r(s.address().port)));

function call(port, method, url, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, method, path: url, headers: { host: HOST, ...headers } }, (res) => {
      const parts = [];
      res.on('data', (d) => { parts.push(d); });
      res.on('end', () => {
        const raw = Buffer.concat(parts);
        const enc = res.headers['content-encoding'];
        const buf = enc === 'br' ? zlib.brotliDecompressSync(raw) : enc === 'gzip' ? zlib.gunzipSync(raw) : raw;
        resolve({ status: res.statusCode, headers: res.headers, body: buf.toString('utf8'), size: raw.length });
      });
    });
    r.on('error', reject);
    r.end(body);
  });
}

async function setup(t) {
  const seen = [];
  const upstream = http.createServer((req, res) => {
    seen.push({ method: req.method, url: req.url, headers: req.headers });
    if (req.url.startsWith('/api/session-state/stream')) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('event: snapshot\ndata: {}\n\n');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json', 'Set-Cookie': 'x=1', 'Access-Control-Allow-Origin': '*' });
    res.end(req.url.startsWith('/api/tree') ? JSON.stringify({ ok: true, pad: 'x'.repeat(20000) }) : '{"ok":true}');
  });
  const wss = new WebSocketServer({ server: upstream });
  const chats = [];
  wss.on('connection', (ws, req) => {
    chats.push({ url: req.url, headers: req.headers });
    ws.send('hello');
    ws.on('message', (d) => ws.send('echo ' + d));
  });
  const upstreamPort = await listen(upstream);
  const auth = createRemoteAuth({ file: tmp() });
  const gw = createGateway({ host: HOST, auth, upstreamPort, log() {} });
  const port = await listen(gw.server);
  t.after(() => {
    for (const c of wss.clients) c.terminate();
    for (const s of [upstream, gw.server]) { s.close(); s.closeAllConnections(); }
  });
  const cookie = `__Host-takt=${auth.pair(auth.newCode().code, { name: 'test' })}`;
  return { port, auth, gw, seen, chats, cookie };
}

function chat(port, headers, query = 'tabId=a&sshHost=evil') {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/chat?${query}`, { headers: { host: HOST, ...headers } });
    ws.on('message', (d) => resolve({ ws, first: String(d) }));
    ws.on('unexpected-response', (_q, res) => { resolve({ status: res.statusCode }); ws.terminate(); });
    ws.on('error', () => {});
  });
}

test('codes: one use, short life, few tries; only hashes on disk; a removed or long unused phone is out', () => {
  let t = 1e12;
  const file = tmp();
  const auth = createRemoteAuth({ file, now: () => t });
  assert.equal(auth.pair('AAAA-AAAA-AAAA'), null); // no code open
  const { code } = auth.newCode();
  assert.match(code, /^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  const value = auth.pair(` ${code.toLowerCase().replace(/-/g, ' ')} `, { name: 'iPhone' });
  assert.ok(value);
  assert.equal(auth.pair(code), null);
  const raw = fs.readFileSync(file, 'utf8');
  assert.ok(!raw.includes(value.split('.')[1]));
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(createRemoteAuth({ file, now: () => t }).check(value).name, 'iPhone'); // survives a restart
  assert.equal(auth.check(value.slice(0, -1)), null);
  assert.equal(auth.check(''), null);
  assert.ok(!JSON.stringify(auth.list()).includes('secret'));

  const late = auth.newCode().code;
  t += 5 * 60 * 1000 + 1;
  assert.equal(auth.pair(late), null);
  const guessed = auth.newCode().code;
  for (let i = 0; i < 8; i++) assert.equal(auth.pair('WRONG'), null);
  assert.equal(auth.pair(guessed), null);

  t += 89 * 24 * 3600 * 1000;
  assert.ok(auth.check(value)); // counts as use
  t += 89 * 24 * 3600 * 1000;
  assert.ok(auth.check(value));
  t += 91 * 24 * 3600 * 1000;
  assert.equal(auth.check(value), null);
  assert.equal(auth.list().length, 0);
});

test('without pairing nothing but the pairing page answers', async (t) => {
  const { port, seen, chats } = await setup(t);
  assert.match((await call(port, 'GET', '/')).body, /pair\.js/);
  assert.equal((await call(port, 'GET', '/m/pair.js')).status, 200);
  for (const url of ['/api/session-state', '/api/session-state/stream', '/m/m.js', '/m/admin.html', '/chat/conversation.js', '/api/nodes', '/ws/chat']) {
    assert.equal((await call(port, 'GET', url)).status, 401, url);
  }
  assert.equal((await call(port, 'POST', '/api/chat-upload', { headers: { origin: ORIGIN }, body: 'x' })).status, 401);
  assert.equal((await chat(port, { origin: ORIGIN })).status, 401);
  assert.equal((await chat(port, { origin: ORIGIN, cookie: '__Host-takt=a.b' })).status, 401);
  assert.equal(seen.length + chats.length, 0);
});

test('a paired phone reaches the listed addresses only, and the workbench sees a plain local request', async (t) => {
  const { port, seen, cookie } = await setup(t);
  const home = await call(port, 'GET', '/', { headers: { cookie } });
  assert.match(home.body, /<script src="\/m\/app\.[0-9a-f]{12}\.js" defer>/);
  assert.equal(home.headers['x-takt-page'], 'app');
  assert.match(home.headers['set-cookie'][0], /Secure; HttpOnly; SameSite=Lax/);
  assert.match(home.headers['content-security-policy'], /script-src 'self'/);
  const ok = await call(port, 'GET', '/api/session-state', { headers: { cookie, 'x-forwarded-for': '1.2.3.4', origin: ORIGIN } });
  assert.equal(ok.status, 200);
  assert.equal(ok.headers['set-cookie'], undefined);
  assert.equal(ok.headers['access-control-allow-origin'], undefined);
  const got = seen.pop();
  assert.match(got.headers.host, /^127\.0\.0\.1:/);
  for (const h of ['cookie', 'origin', 'x-forwarded-for']) assert.equal(got.headers[h], undefined, h);
  for (const url of ['/api/nodes', '/api/routes', '/api/sessions', '/api/local-file?path=/etc/passwd', '/api/raw-file?path=../../x.txt&cwd=/root/work', '/api/file-content?path=a&cwd=/root/work/../..',
    '/api/session-state/settings', '/m/admin.html', '/m/..%2f..%2fserver.js', '/chat/..%2findex.html', '/index.html', '/vendor/qrcode.js', '/api/session-state/../nodes', '/api/nodes/n1', '/api/nodes/n1/conversations/open']) {
    assert.equal((await call(port, 'GET', url, { headers: { cookie } })).status, 404, url);
  }
  assert.equal((await call(port, 'POST', '/api/session-state/settings', { headers: { cookie, origin: ORIGIN }, body: '{}' })).status, 404);
  for (const [method, url] of [['DELETE', '/api/sessions'], ['DELETE', '/api/tabs'], ['POST', '/api/nodes'], ['DELETE', '/api/nodes'], ['POST', '/api/files/move'], ['POST', '/api/open-local'],
    ['POST', '/api/open-system-terminal'], ['POST', '/api/remote-desktop'], ['POST', '/api/transfer'], ['POST', '/api/routes'], ['POST', '/api/usage/config'], ['POST', '/api/nodes/n1/conversations/launch']]) {
    assert.equal((await call(port, method, url, { headers: { cookie, origin: ORIGIN } })).status, 404, `${method} ${url}`);
  }
  assert.equal(seen.length, 0);
  for (const [method, url] of [['GET', '/api/raw-file?path=/a/x.PNG'], ['GET', '/api/tree'], ['GET', '/api/file-content?path=a..b.txt'], ['POST', '/api/nodes/n1/sessions/close'], ['PUT', '/api/project-tag']]) {
    assert.ok(allowedApi(method, new URL(url, 'http://x')), url);
  }
  // marks its requests, so that the workbench keeps this computer's own files back; the phone cannot unmark them
  await call(port, 'GET', '/api/tree', { headers: { cookie, 'x-takt-remote': '' } });
  assert.equal(seen.pop().headers['x-takt-remote'], '1');
});

test('the page is one compressed bundle under a name of its own, kept by the phone; answers are compressed too', async (t) => {
  const { port, cookie } = await setup(t);
  const headers = { cookie, 'accept-encoding': 'gzip, br' };
  const home = await call(port, 'GET', '/', { headers });
  assert.equal(home.headers['content-encoding'], 'br');
  assert.match(home.headers['cache-control'], /no-store/);
  const names = Array.from(new Set(home.body.match(/\/m\/app\.[0-9a-f]{12}\.(?:js|css)/g)));
  assert.equal(names.length, 2);
  assert.doesNotMatch(home.body, /src="\/chat\//);
  for (const n of names) {
    const r = await call(port, 'GET', n, { headers: { 'accept-encoding': 'gzip' } });
    assert.equal(r.status, 200);
    assert.match(r.headers['cache-control'], /immutable/);
    assert.ok(r.size < r.body.length / 3, `${n}: ${r.size} of ${r.body.length}`);
  }
  const js = await call(port, 'GET', names.find((n) => n.endsWith('.js')));
  assert.match(js.body, /TaktChat = createController[\s\S]*TaktPhone\.start\(\)/); // in the order of the page
  assert.equal((await call(port, 'GET', '/m/app.000000000000.js', { headers })).status, 404);
  const tree = await call(port, 'GET', '/api/tree', { headers });
  assert.equal(tree.headers['content-encoding'], 'br');
  assert.equal(JSON.parse(tree.body).pad.length, 20000);
  const sw = await call(port, 'GET', '/sw.js');
  assert.deepEqual([sw.status, sw.headers['cache-control']], [200, 'no-cache, no-transform']);
});

test('notifications: every phone sets its own, and a removed phone gets none', async (t) => {
  const { createPhonePush } = require('../server/phone-push');
  const dh = require('node:crypto').createECDH('prime256v1');
  dh.generateKeys();
  const subscription = { endpoint: 'https://web.push.apple.com/x', keys: { p256dh: dh.getPublicKey('base64url'), auth: Buffer.alloc(16, 1).toString('base64url') } };
  const auth = createRemoteAuth({ file: tmp() });
  const sent = [];
  const push = createPhonePush({ file: tmp(), host: HOST, devices: auth.list, log() {}, send: async (o) => { sent.push(o.payload); return { ok: true, status: 201 }; } });
  const gw = createGateway({ host: HOST, auth, upstreamPort: 1, push, log() {} });
  const port = await listen(gw.server);
  t.after(() => { gw.server.close(); gw.server.closeAllConnections(); });
  const cookie = `__Host-takt=${auth.pair(auth.newCode().code, { name: 'a' })}`;
  const post = (body, headers = { cookie, origin: ORIGIN }) => call(port, 'POST', '/push', { headers, body: JSON.stringify(body) });
  assert.equal((await call(port, 'GET', '/push')).status, 401);
  assert.equal((await post({ subscription }, { cookie, origin: 'https://evil.example' })).status, 403);
  assert.equal((await post({ subscription: { endpoint: 'https://127.0.0.1/x' } })).status, 400);
  const r = JSON.parse((await post({ subscription, done: false, test: true })).body);
  assert.deepEqual([r.on, r.asking, r.done, r.sent, sent.length], [true, true, false, true, 1]);
  assert.equal(JSON.parse((await call(port, 'GET', '/push', { headers: { cookie } })).body).on, true);
  const id = auth.list()[0].id;
  gw.dropDevice(id);
  assert.equal(push.get(id).on, false);
});

test('files of the work folders never run as part of the phone page', () => {
  const at = (p) => new URL(`http://x/api/raw-file?path=${p}`);
  assert.match(fileHeaders('text/html; charset=utf-8', at('/a/x.html'))['content-security-policy'], /^sandbox allow-scripts/);
  assert.match(fileHeaders('image/svg+xml', at('/a/x.svg'))['content-security-policy'], /^sandbox/);
  assert.equal(fileHeaders('text/javascript', at('/a/x.js'))['content-type'], 'text/plain; charset=utf-8');
  assert.deepEqual(fileHeaders('image/png', at('/a/x.png')), {});
  assert.match(fileHeaders('application/zip', at('/a/%E5%9B%BE.zip&dl=1'))['content-disposition'], /^attachment; filename\*=UTF-8''%E5%9B%BE\.zip$/);
});

test('a connection made ahead of time goes where its first message says, terminals leave with the phone', async (t) => {
  const { port, cookie, chats } = await setup(t);
  const open = () => new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/ready`, { headers: { host: HOST, cookie, origin: ORIGIN } });
    ws.on('open', () => resolve(ws));
    ws.on('error', () => {});
  });
  const ws = await open();
  assert.equal(chats.length, 0);
  const first = new Promise((r) => ws.once('message', (d) => r(String(d))));
  ws.send('/ws/term?tabId=a&sshHost=evil');
  assert.equal(await first, 'hello');
  assert.equal(chats[0].url, '/ws/term?tabId=a&passing=1');
  ws.terminate();
  for (const bad of ['/ws/ready', '/api/nodes', 'https://evil.example/ws/chat', '{"type":"focus"}']) {
    const w = await open();
    const closed = new Promise((r) => w.once('close', r));
    w.send(bad);
    await closed;
  }
  assert.equal(chats.length, 1);
});

test('other host names and other sites are refused', async (t) => {
  const { port, seen, chats, cookie } = await setup(t);
  const plain = await call(port, 'GET', '/', { headers: { cookie, 'x-forwarded-proto': 'http' } });
  assert.deepEqual([plain.status, plain.headers.location], [301, ORIGIN + '/']);
  assert.equal((await call(port, 'GET', '/api/session-state', { headers: { cookie, host: '127.0.0.1' } })).status, 421);
  assert.equal((await call(port, 'POST', '/api/ui/focus', { headers: { cookie }, body: '{}' })).status, 403);
  assert.equal((await call(port, 'POST', '/api/ui/focus', { headers: { cookie, origin: 'https://evil.example' }, body: '{}' })).status, 403);
  assert.equal((await call(port, 'POST', '/pair', { headers: { origin: 'null' }, body: '{}' })).status, 403);
  assert.equal((await chat(port, { cookie, origin: 'https://evil.example' })).status, 403);
  assert.equal((await chat(port, { cookie })).status, 403);
  assert.equal(seen.length + chats.length, 0);
});

test('pairing over HTTP, the conversation connection, and removing a device while it is connected', async (t) => {
  const { port, auth, gw, chats } = await setup(t);
  const bad = await call(port, 'POST', '/pair', { headers: { origin: ORIGIN }, body: '{"code":"NOPE"}' });
  assert.equal(bad.status, 403);
  const r = await call(port, 'POST', '/pair', { headers: { origin: ORIGIN, 'user-agent': 'Mozilla/5.0 (iPhone) Version/19 Safari/604.1' }, body: JSON.stringify({ code: auth.newCode().code }) });
  assert.equal(r.status, 200);
  const cookie = r.headers['set-cookie'][0].split(';')[0];
  const dev = auth.list().find((d) => d.name === 'iPhone · Safari');
  assert.ok(dev);

  const c = await chat(port, { cookie, origin: ORIGIN });
  assert.equal(c.first, 'hello');
  assert.equal(chats[0].url, '/ws/chat?tabId=a');
  assert.equal(chats[0].headers.cookie, undefined);
  const echoed = new Promise((res) => c.ws.once('message', (d) => res(String(d))));
  c.ws.send('ping');
  assert.equal(await echoed, 'echo ping');

  const closed = new Promise((res) => c.ws.once('close', res));
  assert.equal(gw.dropDevice(dev.id), true);
  await closed;
  assert.equal((await chat(port, { cookie, origin: ORIGIN })).status, 401);
});

test('the pairing page answers this computer only', async (t) => {
  const auth = createRemoteAuth({ file: tmp() });
  const probe = http.createServer();
  const port = await listen(probe);
  await new Promise((r) => probe.close(r));
  const admin = createAdmin({ host: HOST, auth, dropDevice: auth.revoke, port });
  await new Promise((r) => admin.listen(port, '127.0.0.1', r));
  t.after(() => { admin.close(); admin.closeAllConnections(); });
  const local = { host: `127.0.0.1:${port}` };
  assert.equal((await call(port, 'GET', '/state', { headers: local })).status, 200);
  assert.equal((await call(port, 'GET', '/state')).status, 403);
  assert.equal((await call(port, 'GET', '/state', { headers: { ...local, 'cf-ray': '1' } })).status, 403);
  assert.equal((await call(port, 'POST', '/code', { headers: local })).status, 403);
  assert.equal((await call(port, 'POST', '/code', { headers: { ...local, origin: 'https://evil.example' } })).status, 403);
  assert.equal(auth.codeOpen(), false);
  const code = JSON.parse((await call(port, 'POST', '/code', { headers: { ...local, origin: `http://127.0.0.1:${port}` } })).body).code;
  assert.ok(auth.pair(code));
});

test('a paired phone can let another device in; nobody else can', async (t) => {
  const { port, auth, cookie } = await setup(t);
  const ask = (headers) => call(port, 'POST', '/pair-code', { headers });
  assert.equal((await ask({ origin: ORIGIN })).status, 401);
  assert.equal((await ask({ cookie, origin: 'https://evil.example' })).status, 403);
  assert.equal((await call(port, 'GET', '/pair-code', { headers: { cookie } })).status, 404);
  assert.equal(auth.codeOpen(), false);
  const r = JSON.parse((await ask({ cookie, origin: ORIGIN })).body);
  assert.equal(r.host, HOST);
  const paired = await call(port, 'POST', '/pair', { headers: { origin: ORIGIN, 'user-agent': 'iPhone Safari/1' }, body: JSON.stringify({ code: r.code }) });
  assert.equal(paired.status, 200);
  assert.deepEqual(auth.list().map((d) => [d.name, d.by]), [['test', undefined], ['iPhone · Safari', 'test']]);
});
