'use strict';
// TAKT in Cloudflare (docs/CLOUD.md): the parts that run or can run in Node
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { WebSocketServer } = require('ws');
const wire = require('../server/cloud-wire');
const { createCloudLink, allowed, OPEN_WS } = require('../server/cloud-link');
const { createRemoteAuth } = require('../server/remote-auth');
const merge = require('../cloud/src/merge');

const listen = (s) => new Promise((ok) => s.listen(0, '127.0.0.1', () => ok(s.address().port)));
const until = async (f, ms = 5000) => { const end = Date.now() + ms; for (;;) { const v = f(); if (v) return v; if (Date.now() > end) throw new Error('waited too long'); await new Promise((ok) => setTimeout(ok, 10)); } };

test('wire: messages and data come back as they were sent', () => {
  assert.deepEqual(wire.parseText(wire.packMsg(4294967295, 'a:b\n中')), { t: 'msg', id: 4294967295, data: 'a:b\n中' });
  const d = wire.parseData(Buffer.from(wire.packData(7, Buffer.from([1, 2, 3]))));
  assert.equal(d.id, 7);
  assert.deepEqual([...d.bytes], [1, 2, 3]);
  assert.equal(wire.parseText('{"t":"msg","id":1}'), null); // only in the short form
  assert.equal(wire.parseText('nonsense'), null);
  assert.equal(wire.parseData(Buffer.from([1])), null);
  assert.deepEqual([...wire.pieces(Buffer.alloc(wire.CHUNK + 1))].map((p) => p.length), [wire.CHUNK, 1]);
});

test('wire: a sender waits while too much is on its way', async () => {
  const c = wire.createCredit();
  assert.equal(c.sent(wire.WINDOW), false);
  let through = false;
  const wait = c.room().then(() => { through = true; });
  await new Promise((ok) => setImmediate(ok));
  assert.equal(through, false);
  const told = [];
  const acks = wire.createAcks((n) => { told.push(n); c.ack(n); });
  acks(wire.ACK_EVERY - 1);
  assert.deepEqual(told, []);
  acks(1);
  await wait;
  assert.deepEqual(told, [wire.ACK_EVERY]);
});

test('a machine answers the cloud only about itself and its work', () => {
  for (const p of ['/api/tree?sync=1', '/api/raw-file?path=%2Fx', '/api/nodes/box/sessions/close', '/api/sessions/rename', '/api/session-state/stream']) assert.ok(allowed(p), p);
  for (const p of ['/', '/api/nodes', '/api/nodes/box/provision', '/api/transfer/start', '/api/open-local', '//elsewhere/api/tree', '/api/../api/nodes', 'http://x/api/tree', '/api/heal', undefined]) assert.ok(!allowed(p), String(p));
  assert.ok(allowed('/ws/term?tabId=x', OPEN_WS));
  assert.ok(!allowed('/ws/other', OPEN_WS));
});

/** A workbench on loopback and the cloud's end of the line */
async function setup(t, { onConfig } = {}) {
  const seen = [];
  const big = crypto.randomBytes(3 * 1024 * 1024);
  const bench = http.createServer((req, res) => {
    const parts = [];
    req.on('data', (d) => parts.push(d));
    req.on('end', () => {
      const body = Buffer.concat(parts);
      seen.push({ method: req.method, url: req.url, headers: req.headers, body });
      if (req.url === '/api/session-state/stream') { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); setTimeout(() => res.write('event: note\ndata: {"events":[{"key":"box/takt_1"}],"needsYou":1}\n\n'), 300); return; }
      if (req.url.startsWith('/api/raw-file')) { res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': big.length, 'X-Other': '1' }); res.end(big); return; }
      if (req.url === '/api/files/upload') { res.end(crypto.createHash('sha256').update(body).digest('hex')); return; }
      res.writeHead(req.url === '/api/files' ? 404 : 200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(req.url === '/api/tree' ? { ok: true, folders: [{ path: '/w/a', name: 'a', sessions: [{ id: '1', title: 'T' }] }], openTabs: ['secret'], tags: [], dbPath: '/x' } : { ok: true, echo: body.toString() }));
    });
  });
  const benchWs = new WebSocketServer({ server: bench });
  benchWs.on('connection', (ws, req) => { ws.send('hello ' + req.url); ws.on('message', (d) => ws.send('you said ' + d)); });
  const port = await listen(bench);
  const cloud = http.createServer();
  const cloudWs = new WebSocketServer({ server: cloud });
  const got = [];
  const data = new Map();
  const state = { ws: null, req: null, connections: 0, ackData: true };
  cloudWs.on('connection', (ws, req) => {
    Object.assign(state, { ws, req, connections: state.connections + 1 });
    ws.on('message', (d, binary) => {
      if (binary) {
        const f = wire.parseData(d);
        if (!data.has(f.id)) data.set(f.id, []);
        data.get(f.id).push(Buffer.from(f.bytes));
        if (state.ackData) ws.send(JSON.stringify({ t: 'ack', id: f.id, n: f.bytes.length }));
        return;
      }
      if (String(d) === 'ping') ws.send('pong');
      else got.push(wire.parseText(String(d)));
    });
    ws.send(JSON.stringify({ t: 'config', node: { name: 'Box' }, names: {} }));
  });
  const url = `http://127.0.0.1:${await listen(cloud)}`;
  const link = createCloudLink({ url, node: 'box', token: 'secret-token', port, onConfig, log: () => {}, retryMs: 20 });
  t.after(() => { link.stop(); for (const s of [benchWs, cloudWs]) for (const c of s.clients) c.terminate(); bench.closeAllConnections(); bench.close(); cloud.closeAllConnections(); cloud.close(); });
  await until(() => state.ws);
  return { seen, big, got, data, state, link, say: (o) => state.ws.send(typeof o === 'string' ? o : JSON.stringify(o)), answer: (id, kind) => until(() => got.find((m) => m && m.id === id && (!kind || m.t === kind))) };
}

test('link: says who it is, takes its settings, sends its names and what to notify about', async (t) => {
  const configs = [];
  const s = await setup(t, { onConfig: (c) => configs.push(c) });
  assert.equal(s.state.req.headers.authorization, 'Bearer secret-token');
  assert.equal(s.state.req.url, '/link?node=box');
  const tree = (await until(() => s.got.find((m) => m.t === 'tree'))).tree;
  assert.equal(configs[0].node.name, 'Box');
  assert.equal(tree.folders[0].sessions[0].title, 'T');
  assert.ok(!('openTabs' in tree) && !('dbPath' in tree));
  const note = await until(() => s.got.find((m) => m.t === 'note'));
  assert.equal(note.events[0].key, 'box/takt_1');
});

test('link: small answers in one message, errors as they are, nothing outside the list', async (t) => {
  const s = await setup(t);
  s.say({ t: 'req', id: 1, method: 'POST', path: '/api/usage/config', headers: { 'content-type': 'application/json', cookie: 'x=1', 'x-takt-remote': '1' }, body: '{"n":1}' });
  const a = await s.answer(1, 'all');
  assert.equal(JSON.parse(a.text).echo, '{"n":1}');
  const r = s.seen.find((x) => x.url === '/api/usage/config');
  assert.equal(r.headers['x-takt-remote'], '1');
  assert.equal(r.headers.cookie, undefined);
  s.say({ t: 'req', id: 2, method: 'GET', path: '/api/files' });
  assert.equal((await s.answer(2, 'all')).status, 404);
  s.say({ t: 'req', id: 3, method: 'GET', path: '/api/nodes' });
  assert.equal((await s.answer(3)).t, 'fail');
  assert.ok(!s.seen.some((x) => x.url === '/api/nodes'));
});

test('link: a big file comes in pieces, and waits for a reader that is slow', async (t) => {
  const s = await setup(t);
  s.state.ackData = false;
  s.say({ t: 'req', id: 5, method: 'GET', path: '/api/raw-file?path=big' });
  const head = await s.answer(5, 'head');
  assert.equal(head.headers['content-length'], String(s.big.length));
  assert.equal(head.headers['x-other'], undefined);
  const have = () => (s.data.get(5) || []).reduce((n, b) => n + b.length, 0);
  await until(() => have() >= wire.WINDOW);
  await new Promise((ok) => setTimeout(ok, 150));
  assert.ok(have() < wire.WINDOW + 4 * wire.CHUNK, `${have()} bytes without an ack`);
  s.state.ackData = true;
  s.say({ t: 'ack', id: 5, n: have() });
  await s.answer(5, 'end');
  assert.ok(Buffer.concat(s.data.get(5)).equals(s.big));
});

test('link: an upload arrives whole and is acknowledged', async (t) => {
  const s = await setup(t);
  s.say({ t: 'req', id: 6, method: 'POST', path: '/api/files/upload', headers: { 'content-type': 'application/octet-stream' }, more: true });
  for (const p of wire.pieces(s.big)) s.state.ws.send(wire.packData(6, p));
  s.say({ t: 'end', id: 6 });
  await s.answer(6, 'end');
  assert.equal(Buffer.concat(s.data.get(6)).toString(), crypto.createHash('sha256').update(s.big).digest('hex'));
  assert.ok(s.got.filter((m) => m.t === 'ack' && m.id === 6).reduce((n, m) => n + m.n, 0) > s.big.length - wire.ACK_EVERY);
});

test('link: a body also with DELETE', async (t) => {
  const s = await setup(t);
  s.say({ t: 'req', id: 7, method: 'DELETE', path: '/api/sessions?id=x', headers: { 'content-type': 'application/json' }, more: true });
  s.state.ws.send(wire.packData(7, Buffer.from('{"id":"x"}')));
  s.say({ t: 'end', id: 7 });
  const a = await s.answer(7);
  assert.deepEqual([a.t, a.status, JSON.parse(a.text).echo], ['all', 200, '{"id":"x"}']);
});

test('link: a terminal both ways, and its end', async (t) => {
  const s = await setup(t);
  s.say({ t: 'ws', id: 9, path: '/ws/term?tabId=1' });
  s.say(wire.packMsg(9, 'early')); // before the terminal is there
  await until(() => s.got.some((m) => m.t === 'msg' && m.data === 'you said early'));
  assert.ok(s.got.some((m) => m.t === 'msg' && m.id === 9 && m.data === 'hello /ws/term?tabId=1'));
  s.say({ t: 'bye', id: 9 });
  s.say({ t: 'ws', id: 10, path: '/ws/evil' });
  await s.answer(10, 'bye');
});

test('link: connects again after the line broke', async (t) => {
  const s = await setup(t);
  s.state.ws.terminate();
  await until(() => s.state.connections === 2);
  s.say({ t: 'req', id: 1, method: 'GET', path: '/api/status' });
  assert.equal((await s.answer(1, 'all')).status, 200);
});

const NODES = [{ id: 'a', name: 'A', badge: 'AA', sshHost: 'host-a', token: 'hash' }, { id: 'b', name: 'B', badge: 'BB' }];
const treeOf = (id, title) => ({ nodes: [{ id, sessionCount: 1 }], folders: [{ key: `${id}::/w`, path: '/w', nodeId: id, sessions: [{ id: 's', title }] }], openTabs: [{ tabId: 't', nodeId: id }] });

test('merge: a machine that is off keeps its names; its token never leaves', () => {
  const t = merge.mergeTree(NODES, new Map([['a', treeOf('a', 'now')]]), new Map([['a', treeOf('a', 'old')], ['b', treeOf('b', 'kept')]]), { tags: [{ id: 't1' }], projectTags: { 'b::/w': 't1' } });
  assert.deepEqual(t.folders.map((f) => [f.nodeBadge, f.online, f.sessions[0].title, f.pinnedVisible]), [['AA', true, 'now', false], ['BB', false, 'kept', true]]);
  assert.deepEqual(t.nodes.map((n) => n.online), [true, false]);
  assert.deepEqual(t.openTabs, [{ tabId: 't', nodeId: 'a', sshHost: 'host-a' }]);
  assert.ok(!JSON.stringify(t).includes('hash'));
});

test('merge: states of all machines, each only its own', () => {
  const f = merge.createFeed();
  f.snapshot('a', { sessions: [{ key: 'a/1', nodeId: 'a', dot: 'asking' }, { key: 'b/9', nodeId: 'b', dot: 'done' }], nodes: [{ id: 'a', online: true }] });
  f.snapshot('b', { sessions: [{ key: 'b/1', nodeId: 'b', dot: 'working' }], nodes: [{ id: 'b', online: true }] });
  assert.equal(f.total(), 1);
  assert.deepEqual(merge.mergeStates(NODES, f.view(), {}).sessions.map((s) => s.key), ['a/1', 'b/1']);
  assert.deepEqual(f.change('b', { upserts: [{ key: 'b/1', nodeId: 'b', dot: 'done' }], removed: ['a/1'] }), { upserts: [{ key: 'b/1', nodeId: 'b', dot: 'done' }], removed: [], needsYou: 2, nodes: false });
  f.off('b');
  assert.deepEqual(merge.nodeLights(NODES, f.view()).map((n) => [n.badge, n.online]), [['AA', true], ['BB', false]]);
  assert.equal(f.change('c', { upserts: [] }), null);
});

test('merge: one entry per account, with the numbers read last', () => {
  const u = merge.mergeUsage(NODES, new Map([['a', { accounts: [{ id: 'x', nodes: ['AA'], windows: [{ p: 1 }], fetchedAt: 1 }] }], ['b', { accounts: [{ id: 'x', nodes: ['BB'], windows: [{ p: 2 }], fetchedAt: 2 }] }]]), 15);
  assert.equal(u.accounts.length, 1);
  assert.deepEqual([u.accounts[0].nodes, u.accounts[0].windows], [['AA', 'BB'], [{ p: 2 }]]);
});

test('devices: kept anywhere; only a computer code makes a computer', () => {
  const mem = () => { let v = null; return { load: () => v && JSON.parse(v), save: (o) => { v = JSON.stringify(o); } }; };
  const [store, codeStore] = [mem(), mem()];
  const open = () => createRemoteAuth({ store, codeStore });
  const phone = open().newCode();
  const p = open().pair(phone.code); // another instance: the program was put away in between
  assert.equal(open().check(p).full, undefined);
  const computer = open().newCode({ full: true });
  const c = open().pair(computer.code);
  assert.equal(open().check(c).full, true);
  assert.equal(open().pair(phone.code), null);
});

test('pages for the cloud hold no code of their own and name files by content', async (t) => {
  const to = fs.mkdtempSync(path.join(os.tmpdir(), 'takt-pages-'));
  t.after(() => fs.rmSync(to, { recursive: true, force: true }));
  await require('../cloud/build').build(to);
  for (const p of ['desk', 'phone', 'pair', 'devices']) {
    const html = fs.readFileSync(path.join(to, 'pages', `${p}.html`), 'utf8');
    assert.ok(!/<script(?![^>]*\ssrc=)/.test(html), p);
    for (const m of html.matchAll(/(?:src|href)="\/([^"?#]+)"/g)) assert.ok(fs.existsSync(path.join(to, m[1])), `${p}: ${m[1]}`);
  }
  assert.ok(!fs.existsSync(path.join(to, 'index.html'))); // "/" is for the Worker to decide
});

test('cloud.sh import: names, labels and settings of this computer, nothing else', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'takt-import-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.writeFileSync(path.join(home, 'nodes.json'), JSON.stringify({ nodes: [{ id: 'a', sshHost: 'host-a' }] }));
  fs.writeFileSync(path.join(home, 'notify.json'), '{"sound":false}');
  const db = new DatabaseSync(path.join(home, 'takt-workbench.sqlite'));
  db.exec(`CREATE TABLE projects (key TEXT, node_id TEXT, path TEXT, local_path TEXT, name TEXT, pinned_visible INTEGER, deleted INTEGER, updated_at INTEGER);
    CREATE TABLE sessions (id TEXT, node_id TEXT, custom_title TEXT, deleted INTEGER);
    CREATE TABLE tags (id TEXT, name TEXT, color TEXT, sort INTEGER, created_at INTEGER);
    CREATE TABLE project_tags (project_key TEXT, tag_id TEXT);
    INSERT INTO projects VALUES ('a::/w/p', 'a', '/w/p', '/local', 'p', 1, 0, 0), ('a::/w/q', 'a', '/w/q', '', 'q', 0, 0, 0);
    INSERT INTO sessions VALUES ('s1', 'a', 'Mine', 0), ('s2', 'a', '', 1), ('s3', 'gone', 'X', 0);
    INSERT INTO tags VALUES ('t1', 'Work', 'green', 1, 0);
    INSERT INTO project_tags VALUES ('a::/w/p', 't1');`);
  db.close();
  const out = JSON.parse(execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', '-e', 'console.log(JSON.stringify(require(process.argv[1]).local()))', path.join(__dirname, '../cloud/cli.js')], { env: { ...process.env, TAKT_HOME: home }, encoding: 'utf8' }));
  assert.deepEqual(out.names, { a: { titles: [{ id: 's1', title: 'Mine' }], projects: [{ path: '/w/p', pinned: true, deleted: false }], gone: ['s2'] } });
  assert.deepEqual([out.tags[0].name, out.projectTags, out.settings], ['Work', { 'a::/w/p': 't1' }, { sound: false }]);
  assert.ok(!JSON.stringify(out).includes('/local'));
});
