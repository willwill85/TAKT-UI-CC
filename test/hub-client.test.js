'use strict';

// TAKT on a computer whose workbench runs on a server: the door, and what the computer adds.

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const { WebSocket, WebSocketServer } = require('ws');
const { createComputers } = require('../server/computers');
const { createDoor, keepLine, localCopy, mergeNodes } = require('../server/hub-client');

const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r(s.address().port)));
const tmpDir = (t) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'takt-hub-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
};

function call(port, method, url, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, method, path: url, headers }, (res) => {
      let s = '';
      res.setEncoding('utf8');
      res.on('data', (d) => { s += d; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: s }));
    });
    r.on('error', reject);
    r.end(body);
  });
}

async function setup(t, opts = {}) {
  const seen = [];
  const hub = http.createServer((req, res) => {
    let s = '';
    req.on('data', (d) => { s += d; });
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body: s });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"from":"hub"}');
    });
  });
  const wss = new WebSocketServer({ server: hub });
  wss.on('connection', (ws, req) => {
    seen.push({ ws: req.url, headers: req.headers });
    ws.on('message', (d) => ws.send(`echo ${d}`));
  });
  const hubPort = await listen(hub);
  let port = 0;
  const door = createDoor({ port: () => port, dial: { host: '127.0.0.1', port: hubPort }, hubPort: 3080, hubName: 'cloud-1', ...opts });
  port = await listen(door);
  t.after(() => {
    for (const c of wss.clients) c.terminate();
    for (const s of [hub, door]) { s.close(); s.closeAllConnections(); }
  });
  return { port, seen, hub };
}

test('the page and its calls come from the server, which sees a plain local request', async (t) => {
  const { port, seen } = await setup(t);
  const r = await call(port, 'POST', '/api/prefs?x=1', { headers: { host: `127.0.0.1:${port}`, origin: `http://127.0.0.1:${port}`, 'content-type': 'application/json' }, body: '{"a":1}' });
  assert.equal(r.body, '{"from":"hub"}');
  assert.deepEqual([seen[0].method, seen[0].url, seen[0].body, seen[0].headers.host, seen[0].headers.origin], ['POST', '/api/prefs?x=1', '{"a":1}', '127.0.0.1:3080', 'http://127.0.0.1:3080']);
});

test('other web pages and other host names get nothing', async (t) => {
  const { port, seen } = await setup(t);
  assert.equal((await call(port, 'GET', '/api/nodes', { headers: { host: 'evil.example' } })).status, 403);
  assert.equal((await call(port, 'POST', '/api/open-local', { headers: { origin: 'https://evil.example' }, body: '{}' })).status, 403);
  assert.equal((await call(port, 'POST', '/api/open-local', { headers: { origin: `http://127.0.0.1:${port + 1}` }, body: '{}' })).status, 403);
  const refused = await new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/term`, { headers: { origin: 'https://evil.example' } });
    ws.on('open', () => resolve(false));
    ws.on('error', () => resolve(true));
  });
  assert.equal(refused, true);
  assert.equal(seen.length, 0);
});

test('terminals and conversations go through, both ways', async (t) => {
  const { port, seen } = await setup(t);
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/term?tabId=a`, { headers: { origin: `http://127.0.0.1:${port}` } });
  const got = await new Promise((resolve, reject) => {
    ws.on('open', () => ws.send('ls'));
    ws.on('message', (d) => resolve(String(d)));
    ws.on('error', reject);
  });
  ws.terminate();
  assert.equal(got, 'echo ls');
  assert.deepEqual([seen[0].ws, seen[0].headers.host, seen[0].headers.origin], ['/ws/term?tabId=a', '127.0.0.1:3080', 'http://127.0.0.1:3080']);
});

test('what only this computer can do stays here; the aliases are fetched before the page hears back', async (t) => {
  const order = [];
  const { port, seen } = await setup(t, {
    local: { 'POST /api/open-local': (req, res) => { req.resume(); res.end('mine'); } },
    afterCall: async (p) => { await new Promise((r) => setTimeout(r, 30)); order.push(p); },
  });
  assert.equal((await call(port, 'POST', '/api/open-local', { body: '{}' })).body, 'mine');
  assert.equal(seen.length, 0);
  await call(port, 'POST', '/api/nodes/n1/conversations/open', { body: '{}' });
  assert.deepEqual(order, ['/api/nodes/n1/conversations/open']);
});

test('while the server is away: a page that tries again, and an error the page understands', async (t) => {
  const { port, hub } = await setup(t, { lastError: () => 'ssh: <timed out>' });
  await new Promise((r) => { hub.close(r); hub.closeAllConnections(); });
  const page = await call(port, 'GET', '/', { headers: { accept: 'text/html' } });
  assert.equal(page.status, 503);
  assert.match(page.body, /http-equiv="refresh"/);
  assert.match(page.body, /cloud-1/);
  assert.doesNotMatch(page.body, /<timed out>/);
  const api = await call(port, 'GET', '/api/status');
  assert.equal(api.status, 502);
  assert.equal(JSON.parse(api.body).ok, false);
});

test('the line is started again when it ends, and says why it ended', async () => {
  const started = [];
  const line = keepLine({
    args: () => ['-N', 'cloud-1'],
    log() {},
    spawnFn: (cmd, args) => {
      const c = new EventEmitter();
      c.stderr = new PassThrough();
      c.kill = () => {};
      started.push({ cmd, args, c });
      return c;
    },
  });
  started[0].c.stderr.write('Connection refused\n');
  await new Promise((r) => setTimeout(r, 20));
  started[0].c.emit('close', 255);
  assert.equal(line.lastError(), 'Connection refused');
  for (let i = 0; i < 40 && started.length < 2; i++) await new Promise((r) => setTimeout(r, 100));
  line.stop();
  assert.equal(started.length, 2);
  assert.deepEqual(started[1].args, ['-N', 'cloud-1']);
});

test('machines come from the server, their folders on this computer stay', () => {
  const mine = [{ id: 'a', name: 'old', sshHost: 'a', localWorkDir: '/Users/you/.takt-ai/work', localWorkAlias: 'work', syncthingFolderId: 'f', routeMode: 'direct' }, { id: 'gone', sshHost: 'x' }];
  const hub = [{ id: 'a', name: 'New name', sshHost: 'a', localWorkDir: '', localWorkAlias: 'work', routeMode: 'tailscale', remoteWorkDir: '/w' }, { id: 'b', sshHost: 'b', localWorkDir: '', localWorkAlias: 'work2' }, { id: 'c', sshHost: '-oProxyCommand=x' }];
  const out = mergeNodes(hub, mine, '/Users/you/.takt-ai');
  assert.deepEqual(out.map((n) => n.id), ['a', 'b']);
  assert.deepEqual(out[0], { id: 'a', name: 'New name', sshHost: 'a', remoteWorkDir: '/w', localWorkDir: '/Users/you/.takt-ai/work', localWorkAlias: 'work', syncthingFolderId: 'f', routeMode: 'direct' });
  assert.equal(out[1].localWorkDir, '/Users/you/.takt-ai/work2');
});

test('a file is opened from the synced copy when there is one', (t) => {
  const d = tmpDir(t);
  fs.mkdirSync(path.join(d, 'work', 'p'), { recursive: true });
  fs.writeFileSync(path.join(d, 'work', 'p', 'a.md'), 'x');
  fs.writeFileSync(path.join(d, 'secret.txt'), 'x');
  const nodes = [{ id: 'a', remoteWorkDir: '/home/dev/work', localWorkDir: path.join(d, 'work') }];
  const at = (p, cwd = '/home/dev/work') => localCopy(nodes, { path: p, cwd, nodeId: 'a' });
  const copy = path.join(d, 'work', 'p', 'a.md');
  assert.equal(at('/home/dev/work/p/a.md'), copy);
  assert.equal(at('p/a.md:12'), copy);
  assert.equal(at('a.md', '/home/dev/work/p'), copy);
  assert.equal(at(copy), copy);
  for (const p of ['p/none.md', '/etc/hosts', '../secret.txt', path.join(d, 'work', '..', 'secret.txt'), '']) assert.equal(at(p), '', p);
});

test('computers: on while they report, listed when off, told once what to repair', (t) => {
  const file = path.join(tmpDir(t), 'computers.json');
  let now = 1e12;
  const c = createComputers({ file, now: () => now });
  assert.equal(c.status(), null);
  assert.equal(c.askHeal(['a']), false);
  assert.deepEqual(c.report({ id: 'm1', name: 'Desk', platform: 'darwin', status: { nodesStatus: {} } }), { ok: true, heal: [] });
  assert.deepEqual(c.list().map((x) => [x.name, x.online, x.tools]), [['Desk', true, true]]);
  assert.equal(c.askHeal(['a', 'b']), true);
  assert.deepEqual(c.report({ id: 'm1', name: 'Desk', status: {} }).heal, ['a', 'b']);
  assert.deepEqual(c.report({ id: 'm1', name: 'Desk', status: {} }).heal, []);
  now += 60000;
  assert.equal(c.status(), null);
  assert.equal(c.list()[0].online, false);
  c.report({ id: 'm1', name: 'Desk', status: {} });
  c.report({ id: 'm1', name: 'Desk', bye: true });
  assert.equal(c.list()[0].online, false);
  assert.deepEqual(createComputers({ file, now: () => now }).list().map((x) => [x.name, x.online]), [['Desk', false]]);
  assert.equal(c.report({}).ok, false);
});
