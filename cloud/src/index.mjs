/**
 * TAKT in Cloudflare (docs/CLOUD.md): the pages, the names and settings, the paired devices and their notifications.
 * Conversations, terminals and files stay on the machines; each of them keeps one line open to here
 * (server/cloud-link.js) and requests are passed on over it.
 *
 * One Durable Object, "home", holds everything: it is one person's workbench, and the answers of all machines have
 * to come together in one place anyway.
 */

import { DurableObject } from 'cloudflare:workers';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import wire from '../../server/cloud-wire.js';
import rules from '../../server/door-rules.js';
import authLib from '../../server/remote-auth.js';
import pushLib from '../../server/phone-push.js';
import webPush from '../../server/web-push.js';
import prefsLib from '../../server/prefs.js';
import computersLib from '../../server/computers.js';
import merge from './merge.js';

const { packMsg, packData, parseText, parseData, pieces, createCredit, createAcks } = wire;

const HEAD_MS = 100000; // for the head of an answer
const TOGETHER_MS = 6000; // for an answer that is one of several
const STALE_MS = 65000; // a line that has not said "ping" for this long is dead
const SMALL_BODY = 2 * 1024 * 1024;
const TREE_MAX = 1900000; // one row of the database
const DEFAULT_SETTINGS = { notifyAsking: true, notifyDone: true, sound: true };
const WS_PATHS = new Set(['/ws/chat', '/ws/term', '/ws/ready']);
const COMPUTER_ONLY = new Set(['/api/open-local', '/api/open-finder', '/api/open-system-terminal', '/api/remote-desktop']);
const NODE_FIELDS = ['id', 'name', 'badge', 'sshHost', 'remoteWorkDir', 'localWorkAlias', 'enabled'];

const enc = new TextEncoder();
const sha = (s) => createHash('sha256').update(String(s)).digest('hex');
const same = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length && timingSafeEqual(enc.encode(a), enc.encode(b));
const bearer = (req) => (/^Bearer (\S+)$/.exec(req.headers.get('authorization') || '') || [])[1] || '';
const newId = () => crypto.getRandomValues(new Uint32Array(1))[0];
const send = (ws, data) => { try { ws.send(data); return true; } catch { return false; } };
const shut = (ws, code, why) => { try { ws.close(code, why); } catch {} };

const HEADERS = {
  'Content-Security-Policy': rules.CSP,
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Robots-Tag': 'noindex, nofollow',
  'Strict-Transport-Security': 'max-age=31536000',
  'Cache-Control': 'no-store',
};
const json = (o, status = 200, headers = {}) => new Response(JSON.stringify(o), { status, headers: { ...HEADERS, 'Content-Type': 'application/json; charset=utf-8', ...headers } });
const text = (s, status) => new Response(s, { status, headers: { ...HEADERS, 'Content-Type': 'text/plain; charset=utf-8' } });

/** A small JSON body; {} when it is none */
async function readJson(req, max = SMALL_BODY) {
  if (Number(req.headers.get('content-length') || 0) > max) return {};
  const s = await req.text();
  if (s.length > max) return {};
  try { const o = JSON.parse(s || '{}'); return o && typeof o === 'object' ? o : {}; } catch { return {}; }
}

class Off extends Error {}

const DOORS = /^\/(?:api\/|ws\/|admin\/|(?:link|pair|pair-code|push|logout|state|code|revoke)$)/;
const NO_DEVICE = /^\/(?:admin\/|(?:link|pair)$)/; // these ask for something else than a paired device

export default {
  async fetch(req, env) {
    const u = new URL(req.url);
    if (env.HOST && u.hostname !== env.HOST) return text('wrong host', 421);
    if (u.protocol === 'http:' && !env.DEV) return Response.redirect(`https://${u.host}/`, 301);
    const home = env.HOME.get(env.HOME.idFromName('home'), env.PLACE ? { locationHint: env.PLACE } : {});
    if ((req.method === 'GET' || req.method === 'HEAD') && (u.pathname === '/' || u.pathname === '/devices')) {
      const cookie = rules.deviceCookie(req.headers.get('cookie'));
      const device = cookie ? await home.whose(cookie) : null;
      if (u.pathname === '/devices' && !(device && device.full)) return Response.redirect(`${u.origin}/`, 302);
      const small = /iPhone|iPod|Android.+Mobile|Mobile.+Android/.test(req.headers.get('user-agent') || '');
      const page = !device ? 'pair' : u.pathname === '/devices' ? 'devices' : device.full && !small && !u.searchParams.has('phone') ? 'desk' : 'phone';
      const file = await env.ASSETS.fetch(new URL(`/pages/${page}.html`, u));
      if (!file.ok) return text('not built', 500);
      return new Response(req.method === 'HEAD' ? null : file.body, {
        headers: { ...HEADERS, 'Content-Type': 'text/html; charset=utf-8', ...(page === 'desk' ? {} : { 'Cache-Control': 'no-store, no-transform' }), ...(device ? { 'Set-Cookie': rules.keepCookie(cookie) } : {}), ...(page === 'phone' ? { 'X-Takt-Page': 'app' } : {}) },
      });
    }
    if (!DOORS.test(u.pathname)) return text('not found', 404);
    if (!NO_DEVICE.test(u.pathname) && !rules.deviceCookie(req.headers.get('cookie'))) return json({ ok: false, error: '这台设备还没有配对' }, 401);
    return home.fetch(req);
  },
};

export class Home extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS doc (k TEXT PRIMARY KEY, v TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS tags (id TEXT PRIMARY KEY, name TEXT NOT NULL, color TEXT NOT NULL, sort INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS project_tags (project_key TEXT PRIMARY KEY, tag_id TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS names (node_id TEXT NOT NULL, kind TEXT NOT NULL, id TEXT NOT NULL, v TEXT NOT NULL, PRIMARY KEY (node_id, kind, id));
      CREATE TABLE IF NOT EXISTS trees (node_id TEXT PRIMARY KEY, v TEXT NOT NULL, at INTEGER NOT NULL);
    `);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
    this.calls = new Map(); // id -> an answer on its way
    this.pages = new Set(); // open state feeds of the pages
    this.feeds = new Map(); // node id -> { stop }
    this.feed = merge.createFeed();
    this.beat = null;
    this.openDoor();
    this.prefs = prefsLib.createPrefs({ store: this.store('prefs') });
    this.computers = computersLib.createComputers({ store: this.store('computers') });
  }

  openDoor() {
    this.auth = authLib.createRemoteAuth({ store: this.store('devices'), codeStore: this.store('code') });
    this.push = pushLib.createPhonePush({ store: this.store('push'), host: this.env.HOST || 'localhost', devices: this.auth.list, send: sendPush });
  }

  // ---- what is kept ----------------------------------------------------------------------------------------

  doc(k, otherwise = null) {
    const r = this.sql.exec('SELECT v FROM doc WHERE k = ?', k).toArray()[0];
    return r ? JSON.parse(r.v) : otherwise;
  }

  keep(k, v) {
    if (v === null || v === undefined) this.sql.exec('DELETE FROM doc WHERE k = ?', k);
    else this.sql.exec('INSERT INTO doc (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v', k, JSON.stringify(v));
  }

  store(k) { return { load: () => this.doc(k), save: (v) => this.keep(k, v) }; }

  allNodes() { return this.doc('nodes', []); }
  nodes() { return this.allNodes().filter((n) => n.enabled !== false); }

  tagList() {
    const projectTags = {};
    for (const r of this.sql.exec('SELECT project_key, tag_id FROM project_tags')) projectTags[r.project_key] = r.tag_id;
    return { tags: this.sql.exec('SELECT id, name, color, sort FROM tags ORDER BY sort, id').toArray(), projectTags };
  }

  name(node, kind, id, v) {
    if (v === null) this.sql.exec('DELETE FROM names WHERE node_id = ? AND kind = ? AND id = ?', node, kind, id);
    else this.sql.exec('INSERT INTO names (node_id, kind, id, v) VALUES (?, ?, ?, ?) ON CONFLICT(node_id, kind, id) DO UPDATE SET v = excluded.v', node, kind, id, JSON.stringify(v));
  }

  namesOf(node) {
    const out = { titles: [], projects: [], gone: [] };
    for (const r of this.sql.exec('SELECT kind, id, v FROM names WHERE node_id = ?', node)) {
      if (r.kind === 'title') out.titles.push({ id: r.id, title: JSON.parse(r.v) });
      else if (r.kind === 'project') out.projects.push({ path: r.id, ...JSON.parse(r.v) });
      else if (r.kind === 'gone') out.gone.push(r.id);
    }
    return out;
  }

  // ---- the machines' lines -----------------------------------------------------------------------------------

  /** The open line of a machine, or null */
  machine(node) {
    let best = null;
    let at = -1;
    for (const ws of this.ctx.getWebSockets(`n:${node}`)) {
      const a = ws.deserializeAttachment() || {};
      const last = Math.max(a.at || 0, Number(this.ctx.getWebSocketAutoResponseTimestamp(ws)) || 0);
      if (ws.readyState !== WebSocket.OPEN || Date.now() - last > STALE_MS) continue;
      if ((a.at || 0) > at) { best = ws; at = a.at || 0; }
    }
    return best;
  }

  openLink(req, u) {
    const node = this.allNodes().find((n) => n.id === u.searchParams.get('node'));
    if (!node || !node.token || !same(sha(bearer(req)), node.token)) return text('unauthorized', 401);
    const [client, server] = Object.values(new WebSocketPair());
    const old = this.ctx.getWebSockets(`n:${node.id}`);
    this.ctx.acceptWebSocket(server, [`n:${node.id}`]);
    server.serializeAttachment({ node: node.id, at: Date.now(), rtt: null, needsYou: 0 });
    for (const ws of old) { this.gone(ws, node.id, true); shut(ws, 4001, 'a newer line'); }
    this.configure(node, server);
    if (this.pages.size) this.startFeed(node.id);
    return new Response(null, { status: 101, webSocket: client });
  }

  configure(node, ws = this.machine(node.id)) {
    if (!ws) return;
    send(ws, JSON.stringify({ t: 'config', node: Object.fromEntries(NODE_FIELDS.map((k) => [k, node[k]])), names: this.namesOf(node.id), settings: this.doc('settings', DEFAULT_SETTINGS), usageMin: this.doc('usageMin', 15) }));
  }

  /** One request to a machine -> { status, headers, text } or { status, headers, body } */
  call(node, { method = 'GET', path, headers = {}, body, stream = null, signal = null, timeout = HEAD_MS }) {
    const ws = this.machine(node);
    if (!ws) return Promise.reject(new Off('这台机器现在连不上'));
    const id = newId();
    return new Promise((resolve, reject) => {
      const c = { node, ws, resolve, reject, credit: createCredit(), writer: null, timer: setTimeout(() => this.failCall(id, new Error('没有及时回答')), timeout) };
      this.calls.set(id, c);
      if (signal) signal.addEventListener('abort', () => this.failCall(id, new Error('stopped')));
      if (!send(ws, JSON.stringify({ t: 'req', id, method, path, headers, ...(body === undefined ? {} : { body }), ...(stream ? { more: true } : {}) }))) {
        this.failCall(id, new Off('这台机器现在连不上'));
        return;
      }
      if (stream) this.upload(id, c, stream);
    });
  }

  async upload(id, c, stream) {
    try {
      for await (const part of stream) {
        for (const p of pieces(part)) {
          await c.credit.room();
          if (this.calls.get(id) !== c) return;
          c.ws.send(packData(id, p));
          c.credit.sent(p.length);
        }
      }
      c.ws.send(JSON.stringify({ t: 'end', id }));
    } catch (err) {
      this.failCall(id, err);
    }
  }

  takeCall(id) {
    const c = this.calls.get(id);
    if (!c) return null;
    this.calls.delete(id);
    clearTimeout(c.timer);
    c.credit.release();
    return c;
  }

  /** told: the machine knows already */
  failCall(id, err, told = false) {
    const c = this.takeCall(id);
    if (!c) return;
    if (!told) send(c.ws, JSON.stringify({ t: 'stop', id }));
    c.reject(err);
    if (c.writer) c.writer.abort(err).catch(() => {});
  }

  fromMachine(ws, a, data) {
    if (typeof data !== 'string') {
      const f = parseData(data);
      const c = f && this.calls.get(f.id);
      if (!c || c.ws !== ws || !c.writer) return undefined;
      const n = f.bytes.length;
      c.writer.write(f.bytes).then(() => c.acks(n), () => this.failCall(f.id, new Error('stopped')));
      return undefined;
    }
    const m = parseText(data);
    if (!m) return undefined;
    if (m.t === 'msg' || m.t === 'bye') {
      const page = this.ctx.getWebSockets(`s:${m.id}`)[0];
      if (!page || (page.deserializeAttachment() || {}).node !== a.node) return undefined;
      if (m.t === 'msg') send(page, m.data);
      else shut(page, 1000, 'over');
      return undefined;
    }
    if (m.t === 'note') return this.onNote(ws, a, m);
    if (m.t === 'tree') {
      const v = JSON.stringify(m.tree || {});
      if (v.length < TREE_MAX) this.sql.exec('INSERT INTO trees (node_id, v, at) VALUES (?, ?, ?) ON CONFLICT(node_id) DO UPDATE SET v = excluded.v, at = excluded.at', a.node, v, Date.now());
      return undefined;
    }
    if (m.t === 'rtt') { if (Number.isFinite(m.ms)) ws.serializeAttachment({ ...a, rtt: Math.round(m.ms) }); return undefined; }
    const c = this.calls.get(m.id);
    if (!c || c.ws !== ws) return undefined;
    if (m.t === 'ack') c.credit.ack(m.n);
    else if (m.t === 'all') { this.takeCall(m.id); c.resolve({ status: m.status, headers: m.headers || {}, text: String(m.text) }); }
    else if (m.t === 'fail') this.failCall(m.id, new Error(String(m.error || 'error')), true);
    else if (m.t === 'head') {
      clearTimeout(c.timer);
      const length = Number((m.headers || {})['content-length']);
      const { readable, writable } = Number.isFinite(length) && length > 0 ? new FixedLengthStream(length) : new IdentityTransformStream();
      c.writer = writable.getWriter();
      c.writer.closed.catch(() => {});
      c.acks = createAcks((n) => send(ws, JSON.stringify({ t: 'ack', id: m.id, n })));
      c.resolve({ status: m.status, headers: m.headers || {}, body: readable });
    } else if (m.t === 'end') {
      this.takeCall(m.id);
      if (c.writer) c.writer.close().catch(() => {});
    }
    return undefined;
  }

  /** A line ended: what was on its way over it ends too */
  gone(ws, node, replaced = false) {
    for (const [id, c] of Array.from(this.calls)) if (c.ws === ws) this.failCall(id, new Off('这台机器刚刚断开了'), true);
    for (const page of this.ctx.getWebSockets('page')) {
      const a = page.deserializeAttachment() || {};
      if (a.node === node && a.at < Date.now()) shut(page, 1012, 'machine gone');
    }
    const f = this.feeds.get(node);
    if (f) { this.feeds.delete(node); f.stop(); }
    if (!replaced) this.tell(this.feed.off(node));
  }

  /** The same question to every machine that is on -> Map node id -> answer */
  async each(path, { method = 'GET', body, timeout = TOGETHER_MS, only = null } = {}) {
    const out = new Map();
    await Promise.all(this.nodes().filter((n) => !only || only === n.id).map(async (n) => {
      try {
        const r = await this.call(n.id, { method, path, timeout, ...(body ? { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } } : {}) });
        const o = JSON.parse(r.text === undefined ? await new Response(r.body).text() : r.text);
        if (r.status < 400) out.set(n.id, o);
      } catch {}
    }));
    return out;
  }

  // ---- sockets --------------------------------------------------------------------------------------------------

  webSocketMessage(ws, data) {
    const a = ws.deserializeAttachment() || {};
    return a.device ? this.fromPage(ws, a, data) : this.fromMachine(ws, a, data);
  }

  webSocketClose(ws, code) {
    const a = ws.deserializeAttachment() || {};
    shut(ws, code === 1005 || code === 1006 ? 1000 : code, '');
    if (!a.device) { if (a.node && !this.machine(a.node)) this.gone(ws, a.node); else if (a.node) this.gone(ws, a.node, true); return; }
    const m = a.node && this.machine(a.node);
    if (m) send(m, JSON.stringify({ t: 'bye', id: a.id }));
  }

  webSocketError(ws) { this.webSocketClose(ws, 1011); }

  openPage(device, u) {
    const [client, server] = Object.values(new WebSocketPair());
    const id = newId();
    this.ctx.acceptWebSocket(server, ['page', `s:${id}`]);
    const a = { id, device: device.id, full: Boolean(device.full), node: '', at: Date.now() };
    server.serializeAttachment(a);
    // /ws/ready: connected ahead of time, the first message says to what
    if (u.pathname !== '/ws/ready') this.joinPage(server, a, u);
    return new Response(null, { status: 101, webSocket: client });
  }

  joinPage(ws, a, u) {
    const node = this.nodeOf(u.searchParams.get('nodeId'));
    const m = node && this.machine(node.id);
    if (!m) { shut(ws, 1013, 'machine off'); return; }
    u.searchParams.delete('sshHost'); // the machine knows itself
    u.searchParams.set('nodeId', node.id);
    // a terminal opened on a phone goes when the phone leaves it; the session on the machine stays
    if (u.pathname === '/ws/term' && !a.full) u.searchParams.set('passing', '1');
    ws.serializeAttachment({ ...a, node: node.id });
    send(m, JSON.stringify({ t: 'ws', id: a.id, path: u.pathname + u.search }));
  }

  fromPage(ws, a, data) {
    if (typeof data !== 'string' || data.length > 4 * 1024 * 1024) { shut(ws, 1009, 'too large'); return; }
    if (!a.node) {
      let to = null;
      try { to = new URL(data, 'https://x'); } catch {}
      if (!to || to.host !== 'x' || !WS_PATHS.has(to.pathname) || to.pathname === '/ws/ready') { shut(ws, 1008, 'no'); return; }
      this.joinPage(ws, a, to);
      return;
    }
    const m = this.machine(a.node);
    if (!m || !send(m, packMsg(a.id, data))) shut(ws, 1012, 'machine gone');
  }

  // ---- states of all conversations ---------------------------------------------------------------------------------

  tell(change) {
    if (!change || !this.pages.size) return;
    const { nodes, ...msg } = change;
    this.write('change', nodes ? { ...msg, nodes: merge.nodeLights(this.nodes(), this.feed.view()) } : msg);
  }

  write(event, data, to = this.pages) {
    const b = enc.encode(event ? `event: ${event}\ndata: ${JSON.stringify(data)}\n\n` : ': ka\n\n');
    for (const p of Array.from(to)) {
      if (p.waiting > 200) { this.leave(p); continue; } // a page that does not read any more
      p.waiting += 1;
      p.writer.write(b).then(() => { p.waiting -= 1; }, () => this.leave(p));
    }
  }

  leave(p) {
    if (!this.pages.delete(p)) return;
    p.writer.abort().catch(() => {});
    if (this.pages.size) return;
    clearInterval(this.beat);
    this.beat = null;
    for (const f of this.feeds.values()) f.stop();
    this.feeds.clear();
    this.feed = merge.createFeed();
  }

  async startFeed(node) {
    if (this.feeds.has(node) || !this.machine(node)) return;
    let stopped = false;
    const f = { stop: () => { stopped = true; if (f.reader) f.reader.cancel().catch(() => {}); } };
    this.feeds.set(node, f);
    try {
      const r = await this.call(node, { path: '/api/session-state/stream', headers: { accept: 'text/event-stream' }, timeout: 15000 });
      if (!r.body) throw new Error('no stream');
      f.reader = r.body.getReader();
      if (stopped) { f.stop(); return; }
      const dec = new TextDecoder();
      let buf = '';
      for (;;) {
        const { done, value } = await f.reader.read();
        if (done || stopped) break;
        buf += dec.decode(value, { stream: true });
        for (let i = buf.indexOf('\n\n'); i >= 0; i = buf.indexOf('\n\n')) {
          const m = /^event: (\w+)\ndata: (.*)$/s.exec(buf.slice(0, i));
          buf = buf.slice(i + 2);
          if (m) this.onFeed(node, m[1], JSON.parse(m[2]));
        }
      }
    } catch {}
    if (this.feeds.get(node) !== f) return;
    this.feeds.delete(node);
    if (!stopped && this.pages.size) setTimeout(() => this.startFeed(node), 2000);
  }

  onFeed(node, event, data) {
    if (event === 'snapshot') this.tell(this.feed.snapshot(node, data));
    else if (event === 'change') this.tell(this.feed.change(node, data));
    else if (event === 'note') this.write('note', { events: (data.events || []).filter((e) => e && String(e.key || '').startsWith(`${node}/`)), needsYou: this.feed.total() });
  }

  async openFeed(device) {
    const { readable, writable } = new IdentityTransformStream();
    const p = { writer: writable.getWriter(), waiting: 0, device: device.id };
    p.writer.closed.catch(() => {});
    const res = new Response(readable, { headers: { ...HEADERS, 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform' } });
    const first = !this.pages.size;
    const on = this.nodes().filter((n) => this.machine(n.id));
    // the feeds run while somebody looks; the page gets all machines at once, or late ones a moment after
    const start = async () => {
      this.pages.add(p);
      if (first) this.beat = setInterval(() => this.write(''), 20000);
      const until = Date.now() + 2000;
      for (const n of on) this.startFeed(n.id);
      while (on.some((n) => !this.feed.has(n.id)) && Date.now() < until) await new Promise((ok) => setTimeout(ok, 40));
      this.write('snapshot', merge.mergeStates(this.nodes(), this.feed.view(), this.doc('settings', DEFAULT_SETTINGS)), [p]);
    };
    start();
    return res;
  }

  async onNote(ws, a, { events = [], needsYou = 0 }) {
    ws.serializeAttachment({ ...a, needsYou: Number(needsYou) || 0 });
    let all = 0;
    for (const n of this.nodes()) { const m = this.machine(n.id); if (m) all += (m.deserializeAttachment() || {}).needsYou || 0; }
    const node = this.nodes().find((n) => n.id === a.node);
    if (!node) return;
    await this.push.onNote({ events: events.filter((e) => e && String(e.key || '').startsWith(`${a.node}/`)).map((e) => ({ ...e, nodeBadge: node.badge || node.id })), needsYou: all });
  }

  async statusNow() {
    const rtt = {};
    for (const n of this.nodes()) { const m = this.machine(n.id); if (m) rtt[n.id] = (m.deserializeAttachment() || {}).rtt; }
    return merge.mergeStatus(this.nodes(), await this.each('/api/status'), { computers: this.computers.list(), computer: this.computers.status(), rtt });
  }

  // ---- requests ----------------------------------------------------------------------------------------------------

  whose(cookie) {
    const d = this.auth.check(cookie);
    return d ? { id: d.id, name: d.name, full: Boolean(d.full) } : null;
  }

  nodeOf(id) {
    const all = this.nodes();
    return id ? all.find((n) => n.id === id) || null : all[0] || null;
  }

  async fetch(req) {
    try {
      return await this.handle(req);
    } catch (err) {
      if (err instanceof Off) return json({ ok: false, offline: true, error: err.message }, 503);
      console.error(JSON.stringify({ at: new URL(req.url).pathname, error: err && err.stack }));
      return json({ ok: false, error: '出错了，请再试一次' }, 500);
    }
  }

  async handle(req) {
    const u = new URL(req.url);
    const p = u.pathname;
    const get = req.method === 'GET';
    const wants = (req.headers.get('upgrade') || '').toLowerCase() === 'websocket';
    if (p === '/link') return wants ? this.openLink(req, u) : text('websocket', 426);
    if (p.startsWith('/admin/')) return this.admin(req, p.slice(7));
    if ((!get || wants) && req.headers.get('origin') !== u.origin) return text('forbidden', 403);

    if (req.method === 'POST' && p === '/pair') {
      const { code } = await readJson(req, 2048);
      await new Promise((ok) => setTimeout(ok, 400));
      const name = rules.deviceName(req.headers.get('user-agent'));
      const value = this.auth.pair(code, { name });
      if (!value) return json({ ok: false, error: '配对码不对或已过期，请重新生成一个' }, 403);
      return json({ ok: true }, 200, { 'Set-Cookie': rules.keepCookie(value) });
    }
    const device = this.auth.check(rules.deviceCookie(req.headers.get('cookie')));
    if (!device) return json({ ok: false, error: '这台设备还没有配对' }, 401);
    if (wants) return WS_PATHS.has(p) ? this.openPage(device, u) : text('not found', 404);

    if (req.method === 'POST' && p === '/logout') { this.dropDevice(device.id); return json({ ok: true }, 200, { 'Set-Cookie': rules.keepCookie('') }); }
    if (req.method === 'POST' && p === '/pair-code') return json({ ok: true, host: u.host, ...this.auth.newCode({ by: device.name }) });
    if (p === '/push' && get) return json({ ok: true, ...this.push.get(device.id) });
    if (p === '/push' && req.method === 'POST') {
      const body = await readJson(req, 4096);
      if (body.off) this.push.drop(device.id);
      else if (!this.push.set(device.id, body)) return json({ ok: false, error: '这个浏览器的推送服务不受支持' }, 400);
      const sent = body.test === true && await this.push.test(device.id);
      return json({ ok: true, ...this.push.get(device.id), sent });
    }
    if (device.full) {
      if (get && p === '/state') return json({ host: u.host, cloud: true, codeOpen: this.auth.codeOpen(), devices: this.auth.list() });
      if (req.method === 'POST' && p === '/code') return json(this.auth.newCode({ by: device.name, full: (await readJson(req, 2048)).full === true }));
      if (req.method === 'POST' && p === '/revoke') return json({ ok: this.dropDevice(String((await readJson(req, 2048)).id || '')) });
    }
    if (!p.startsWith('/api/') || !(device.full || rules.allowedApi(req.method, u))) return text('not found', 404);
    return this.api(req, u, device);
  }

  dropDevice(id) {
    const gone = this.auth.revoke(id);
    this.push.drop(id);
    for (const ws of this.ctx.getWebSockets('page')) {
      if ((ws.deserializeAttachment() || {}).device !== id) continue;
      this.webSocketClose(ws, 1008);
    }
    for (const p of Array.from(this.pages)) if (p.device === id) this.leave(p);
    return gone;
  }

  async api(req, u, device) {
    const p = u.pathname;
    const own = OWN[`${req.method} ${p}`];
    if (own) return own.call(this, req, u, device);
    if (COMPUTER_ONLY.has(p)) return json({ ok: false, error: '这个操作要在电脑上的 TAKT 里做' }, 409);
    if (p.startsWith('/api/transfer')) return json({ ok: false, error: '在机器之间搬项目，这个版本还不支持' }, 409);

    // everything else is about one machine
    let id = u.searchParams.get('nodeId') || '';
    const m = /^\/api\/nodes\/([^/]+)\//.exec(p);
    if (m) try { id = decodeURIComponent(m[1]); } catch {}
    const headers = { ...(device.full ? {} : { 'x-takt-remote': '1' }) };
    for (const h of ['content-type', 'accept', 'range', 'x-filename']) if (req.headers.get(h)) headers[h] = req.headers.get(h);
    const more = { headers, signal: req.signal };
    if (req.method !== 'GET' && req.method !== 'HEAD' && req.body) {
      if (id) more.stream = req.body;
      else {
        const o = await readJson(req);
        id = String(o.nodeId || String(o.key || '').split('/')[0] || '');
        more.body = JSON.stringify(o);
      }
    }
    const node = this.nodeOf(id);
    if (!node) return json({ ok: false, error: '没有这台机器' }, 404);
    const r = await this.call(node.id, { method: req.method, path: p + u.search, ...more });
    const after = AFTER[`${req.method} ${p}`];
    if (after && r.status < 400 && r.text !== undefined) after.call(this, node.id, JSON.parse(more.body || '{}'), JSON.parse(r.text), u);
    return this.answer(r, u);
  }

  answer(r, u) {
    const out = { ...HEADERS };
    for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges']) if (r.headers[h]) out[h] = r.headers[h];
    if (/^image\//.test(out['content-type'] || '')) out['Cache-Control'] = 'private, max-age=3600';
    else if (/event-stream/.test(out['content-type'] || '')) out['Cache-Control'] = 'no-cache, no-transform';
    if (u.pathname === '/api/raw-file') {
      const f = rules.fileHeaders(out['content-type'], u);
      delete out['Content-Security-Policy'];
      Object.assign(out, f);
      if (!f['content-security-policy']) out['content-security-policy'] = "default-src 'none'; frame-ancestors 'self'";
    }
    return new Response(r.text === undefined ? r.body : r.text, { status: r.status, headers: out });
  }

  // ---- set up from a computer (scripts/cloud.sh) ----------------------------------------------------------------------

  async admin(req, what) {
    if (!this.env.ADMIN_KEY || !same(sha(bearer(req)), sha(this.env.ADMIN_KEY))) return text('unauthorized', 401);
    if (req.method === 'GET' && what === 'state') {
      return json({
        ok: true,
        nodes: this.allNodes().map((n) => ({ ...merge.publicNode(n), online: Boolean(this.machine(n.id)), names: this.sql.exec('SELECT COUNT(*) AS n FROM names WHERE node_id = ?', n.id).one().n })),
        devices: this.auth.list(),
        tags: this.tagList().tags.length,
      });
    }
    if (req.method !== 'POST') return text('not found', 404);
    const body = await readJson(req, 16 * 1024 * 1024);
    if (what === 'code') return json({ ok: true, ...this.auth.newCode({ full: body.full === true }) });
    if (what === 'machine') return this.addMachine(body);
    if (what === 'forget') return json({ ok: this.forget(String(body.id || '')) });
    if (what === 'import') return this.importAll(body);
    if (what === 'devices') {
      this.keep('devices', body.devices);
      this.keep('push', body.push);
      this.openDoor();
      return json({ ok: true, devices: this.auth.list().length });
    }
    return text('not found', 404);
  }

  addMachine(body) {
    const id = String(body.id || '');
    if (!/^[A-Za-z0-9][\w.-]{0,60}$/.test(id)) return json({ ok: false, error: 'id' }, 400);
    const all = this.allNodes();
    const token = randomBytes(32).toString('base64url');
    const had = all.find((n) => n.id === id);
    const n = { ...(had || { id, name: id, badge: id.slice(0, 8), localWorkAlias: 'work', enabled: true }), token: sha(token) };
    for (const k of NODE_FIELDS) if (k !== 'id' && body[k] !== undefined && body[k] !== '') n[k] = body[k];
    this.keep('nodes', had ? all.map((x) => (x.id === id ? n : x)) : [...all, n]);
    for (const ws of this.ctx.getWebSockets(`n:${id}`)) shut(ws, 4002, 'new token');
    return json({ ok: true, token, node: merge.publicNode(n) });
  }

  forget(id) {
    const all = this.allNodes();
    if (!all.some((n) => n.id === id)) return false;
    this.keep('nodes', all.filter((n) => n.id !== id));
    this.sql.exec('DELETE FROM names WHERE node_id = ?', id);
    this.sql.exec('DELETE FROM trees WHERE node_id = ?', id);
    this.sql.exec('DELETE FROM project_tags WHERE substr(project_key, 1, ?) = ?', id.length + 2, `${id}::`);
    for (const ws of this.ctx.getWebSockets(`n:${id}`)) { this.gone(ws, id, true); shut(ws, 4003, 'forgotten'); }
    this.feed.forget(id);
    this.tell({ upserts: [], removed: [], needsYou: this.feed.total(), nodes: true });
    return true;
  }

  /** Names, labels and settings of a TAKT that ran on a computer. Tokens of machines that are here already stay. */
  importAll(b) {
    const had = new Map(this.allNodes().map((n) => [n.id, n]));
    this.ctx.storage.transactionSync(() => {
      if (Array.isArray(b.nodes)) {
        const next = b.nodes.filter((n) => n && n.id).map((n) => ({ ...Object.fromEntries(NODE_FIELDS.filter((k) => n[k] !== undefined).map((k) => [k, n[k]])), token: (had.get(n.id) || {}).token || '' }));
        this.keep('nodes', [...next, ...Array.from(had.values()).filter((n) => !next.some((x) => x.id === n.id))]);
      }
      if (Array.isArray(b.tags)) {
        this.sql.exec('DELETE FROM tags');
        b.tags.forEach((t, i) => this.sql.exec('INSERT INTO tags (id, name, color, sort) VALUES (?, ?, ?, ?)', String(t.id), String(t.name), String(t.color || 'blue'), Number(t.sort) || i));
        this.sql.exec('DELETE FROM project_tags');
        for (const [k, t] of Object.entries(b.projectTags || {})) this.sql.exec('INSERT INTO project_tags (project_key, tag_id) VALUES (?, ?)', k, String(t));
      }
      for (const [node, n] of Object.entries(b.names || {})) {
        this.sql.exec('DELETE FROM names WHERE node_id = ?', node);
        for (const t of n.titles || []) this.name(node, 'title', String(t.id), String(t.title));
        for (const x of n.projects || []) this.name(node, 'project', String(x.path), { pinned: Boolean(x.pinned), deleted: Boolean(x.deleted) });
        for (const id of n.gone || []) this.name(node, 'gone', String(id), 1);
      }
      if (b.prefs) this.keep('prefs', b.prefs);
      if (b.settings) this.keep('settings', { ...DEFAULT_SETTINGS, ...b.settings });
      if (Number.isFinite(b.usageMin)) this.keep('usageMin', b.usageMin);
    });
    this.prefs = prefsLib.createPrefs({ store: this.store('prefs') });
    for (const n of this.nodes()) this.configure(n);
    return json({ ok: true, nodes: this.allNodes().length, tags: this.tagList().tags.length });
  }
}

async function sendPush(what) {
  try {
    const { headers, body } = webPush.pushRequest(what);
    const { 'Content-Length': _length, ...rest } = headers;
    const r = await fetch(what.subscription.endpoint, { method: 'POST', headers: rest, body, signal: AbortSignal.timeout(15000) });
    await r.body?.cancel();
    return webPush.outcome(r.status);
  } catch (err) {
    return { ok: false, status: 0, gone: false, error: err.message };
  }
}

/** What the cloud answers itself, or puts together from all machines */
const OWN = {
  async 'GET /api/tree'(req, u) {
    const kept = new Map(this.sql.exec('SELECT node_id, v FROM trees').toArray().map((r) => [r.node_id, JSON.parse(r.v)]));
    const sync = u.searchParams.get('sync') === '1';
    return json(merge.mergeTree(this.nodes(), await this.each(`/api/tree${sync ? '?sync=1' : ''}`, { timeout: sync ? 12000 : TOGETHER_MS }), kept, this.tagList()));
  },
  async 'GET /api/session-state'() {
    const states = this.feeds.size ? this.feed.view() : await this.each('/api/session-state');
    return json({ ok: true, ...merge.mergeStates(this.nodes(), states, this.doc('settings', DEFAULT_SETTINGS)) });
  },
  'GET /api/session-state/stream'(req, u, device) { return this.openFeed(device); },
  'GET /api/session-state/settings'() { return json({ ok: true, settings: this.doc('settings', DEFAULT_SETTINGS) }); },
  async 'POST /api/session-state/settings'(req) {
    const body = await readJson(req);
    const next = { ...DEFAULT_SETTINGS, ...this.doc('settings', {}) };
    for (const k of Object.keys(DEFAULT_SETTINGS)) if (typeof body[k] === 'boolean') next[k] = body[k];
    this.keep('settings', next);
    this.write('settings', next);
    await this.each('/api/session-state/settings', { method: 'POST', body: next });
    return json({ ok: true, settings: next });
  },
  async 'POST /api/session-state/mute'(req) {
    await this.each('/api/session-state/mute', { method: 'POST', body: await readJson(req) });
    return json({ ok: true });
  },
  async 'POST /api/session-state/viewed'(req) {
    const body = await readJson(req);
    const r = await this.each('/api/session-state/viewed', { method: 'POST', body, only: body.nodeId || null });
    return json({ ok: true, cleared: Array.from(r.values()).reduce((n, x) => n + (Number(x.cleared) || 0), 0) });
  },
  async 'POST /api/ui/focus'(req) {
    // every machine: the others learn that nobody looks at theirs any more
    await this.each('/api/ui/focus', { method: 'POST', body: await readJson(req) });
    return json({ ok: true });
  },
  async 'GET /api/chat-search'(req, u) {
    const q = u.searchParams.get('q') || '';
    return json(merge.mergeSearch(this.nodes(), await this.each(`/api/chat-search?q=${encodeURIComponent(q)}`, { timeout: 60000 }), q));
  },
  async 'GET /api/usage'() { return json(merge.mergeUsage(this.nodes(), await this.each('/api/usage'), this.doc('usageMin', 15))); },
  async 'POST /api/usage/refresh'(req, u) {
    const wait = u.searchParams.get('wait') === '1';
    await this.each(`/api/usage/refresh${wait ? '?wait=1' : ''}`, { method: 'POST', only: u.searchParams.get('nodeId') || null, timeout: wait ? 90000 : TOGETHER_MS });
    return json(merge.mergeUsage(this.nodes(), await this.each('/api/usage'), this.doc('usageMin', 15)));
  },
  async 'POST /api/usage/config'(req) {
    const min = Number((await readJson(req)).intervalMin);
    const intervalMin = [0, 5, 10, 15, 30, 60].includes(min) ? min : 15;
    this.keep('usageMin', intervalMin);
    await this.each('/api/usage/config', { method: 'POST', body: { intervalMin } });
    return json({ ok: true, intervalMin });
  },
  async 'GET /api/status'() { return json(await this.statusNow()); },
  async 'POST /api/heal'(req, u) {
    // the tunnels start on the computer: it is told with its next report
    const asked = (u.searchParams.get('nodes') || '').split(',').map((s) => s.trim()).filter(Boolean);
    let st = await this.statusNow();
    const ids = (asked.length ? asked : Object.keys(st.nodesStatus)).filter((id) => st.nodesStatus[id] && st.nodesStatus[id].online && st.nodesStatus[id].mcpOk !== true);
    const going = ids.length ? this.computers.askHeal(ids) : false;
    if (going) { await new Promise((ok) => setTimeout(ok, 15000)); st = await this.statusNow(); }
    return json({ ...st, heal: { requested: asked, healing: going ? ids : [], skipped: [], ...(ids.length && !going ? { reason: 'computer-offline' } : {}) } });
  },
  async 'GET /api/sessions-health'(req, u) { return json(merge.mergeHealth(this.nodes(), await this.each(u.pathname + u.search))); },
  async 'GET /api/tmux-aliases'() {
    return json({ ok: true, aliases: Object.assign({}, ...Array.from((await this.each('/api/tmux-aliases')).values(), (a) => a.aliases || {})) });
  },
  'GET /api/prefs'() { return json({ ok: true, ...this.prefs.get() }); },
  async 'POST /api/prefs'(req) {
    const ok = this.prefs.change(await readJson(req));
    return ok ? json({ ok: true, ...this.prefs.get() }) : json({ ok: false, error: '没有可保存的内容' }, 400);
  },
  'GET /api/routes'() { return json({ ok: true, tailscale: { available: false, running: false, backendState: '', error: '' }, probeIntervalMs: 0, nodes: [] }); },
  'GET /api/remote-access'(req, u) { return json({ ok: true, host: u.host, cloud: true }); },
  async 'POST /api/computer'(req) {
    const r = this.computers.report(await readJson(req));
    return json(r, r.ok ? 200 : 400);
  },

  async 'POST /api/tags'(req) {
    const body = await readJson(req);
    const name = String(body.name || '').trim().slice(0, 24);
    if (!name) return json({ ok: false, error: '标签名不能为空' }, 400);
    const id = `tag_${crypto.randomUUID().slice(0, 8)}`;
    this.sql.exec('INSERT INTO tags (id, name, color, sort) SELECT ?, ?, ?, COALESCE(MAX(sort), 0) + 1 FROM tags', id, name, String(body.color || 'blue').slice(0, 20));
    return json({ ok: true, id, ...this.tagList() });
  },
  async 'PATCH /api/tags'(req) {
    const body = await readJson(req);
    const name = String(body.name === undefined ? '' : body.name).trim().slice(0, 24);
    if (name) this.sql.exec('UPDATE tags SET name = ? WHERE id = ?', name, String(body.id || ''));
    if (body.color) this.sql.exec('UPDATE tags SET color = ? WHERE id = ?', String(body.color).slice(0, 20), String(body.id || ''));
    return json({ ok: true, ...this.tagList() });
  },
  'DELETE /api/tags'(req, u) {
    const id = u.searchParams.get('id') || '';
    this.sql.exec('DELETE FROM tags WHERE id = ?', id);
    this.sql.exec('DELETE FROM project_tags WHERE tag_id = ?', id);
    return json({ ok: true, ...this.tagList() });
  },
  async 'PUT /api/project-tag'(req) {
    const body = await readJson(req);
    const key = String(body.projectKey || '');
    if (!key) return json({ ok: false, error: 'Missing projectKey' }, 400);
    if (body.tagId) this.sql.exec('INSERT INTO project_tags (project_key, tag_id) VALUES (?, ?) ON CONFLICT(project_key) DO UPDATE SET tag_id = excluded.tag_id', key, String(body.tagId));
    else this.sql.exec('DELETE FROM project_tags WHERE project_key = ?', key);
    return json({ ok: true, ...this.tagList() });
  },

  'GET /api/nodes'() { return json({ ok: true, nodes: this.allNodes().map(merge.publicNode), sshCandidates: [] }); },
  async 'POST /api/nodes'(req) {
    const body = await readJson(req);
    const all = this.allNodes();
    const n = all.find((x) => x.id === body.id);
    if (!n) return json({ ok: false, error: '新机器要在电脑上用命令添加：bash scripts/cloud.sh add <SSH 名字>' }, 400);
    for (const k of ['name', 'badge', 'sshHost', 'remoteWorkDir', 'localWorkAlias']) if (typeof body[k] === 'string' && body[k].trim()) n[k] = body[k].trim().slice(0, k === 'badge' ? 8 : 200);
    if (typeof body.enabled === 'boolean') n.enabled = body.enabled;
    this.keep('nodes', all);
    this.configure(n);
    return json({ ok: true, node: merge.publicNode(n), nodes: all.map(merge.publicNode), logs: [] });
  },
  'DELETE /api/nodes'(req, u) {
    if (this.allNodes().length < 2) return json({ ok: false, error: '至少保留一个节点' }, 400);
    if (!this.forget(u.searchParams.get('id') || '')) return json({ ok: false, error: '没有这台机器' }, 404);
    return json({ ok: true, nodes: this.allNodes().map(merge.publicNode) });
  },

  // a new name counts at once, also for a conversation on a machine that is off: it hears of it when it is back
  async 'POST /api/sessions/rename'(req) {
    const body = await readJson(req);
    const id = String(body.id || '').trim();
    const title = String(body.title || '').trim().slice(0, 120);
    const node = this.nodeOf(body.nodeId);
    if (!node || !/^[a-zA-Z0-9_-]+$/.test(id) || !title) return json({ ok: false, error: '会话 ID 或新名称不能为空' }, 400);
    this.name(node.id, 'title', id, title);
    const r = await this.each('/api/sessions/rename', { method: 'POST', body: { ...body, id, title, nodeId: node.id }, only: node.id, timeout: 15000 });
    if (!r.size) {
      const row = this.sql.exec('SELECT v FROM trees WHERE node_id = ?', node.id).toArray()[0];
      const tree = row ? JSON.parse(row.v) : {};
      for (const f of tree.folders || []) for (const s of f.sessions || []) if (s.id === id) s.title = title;
      if (row) this.sql.exec('UPDATE trees SET v = ? WHERE node_id = ?', JSON.stringify(tree), node.id);
    }
    return json({ ok: true, id, title, ...(r.get(node.id) || {}) });
  },
};

/** What the cloud remembers of a change on a machine */
const AFTER = {
  'DELETE /api/sessions'(node, _body, _r, u) { const id = u.searchParams.get('id') || ''; if (id) this.name(node, 'gone', id, 1); },
  'POST /api/sessions/register'(node, body) { if (body.id) this.name(node, 'gone', String(body.id), null); },
  'POST /api/projects'(node, _body, r) { if (r.path) this.name(node, 'project', r.path, { pinned: true, deleted: false }); },
};
