'use strict';

/**
 * A machine's line to the TAKT in Cloudflare ({"role": "machine", "cloud": "https://<host>"} in config.json, docs/CLOUD.md).
 *
 * The machine calls out and keeps one WebSocket open; nothing listens here for the outside. What comes over it is
 * passed on to the workbench of this machine on loopback, and only to the addresses in OPEN. Without the line
 * everything here goes on as before.
 */

const crypto = require('node:crypto');
const http = require('node:http');
const wire = require('./cloud-wire');
const { followNotes } = require('./note-stream');

const PING_MS = 20000;
const SILENT_MS = 50000;
const TREE_MS = 20000;
const TREE_SAME_NAMES_MS = 60000;
const TOGETHER_MS = 25; // an answer that is complete this soon goes in one message
const TOGETHER_BYTES = 64 * 1024;

// what the cloud may ask of a workbench: conversations, terminals, files of the work folder, usage, sessions
const OPEN = /^\/api\/(?:tree|session-state(?:\/(?:stream|settings|viewed|mute|act))?|ui\/focus|claude-meta|chat-image|chat-upload|chat-search|raw-file|file-content|files(?:-events|\/(?:move|upload|mkdir))?|usage(?:\/(?:refresh|config))?|status|sessions-health|nodes\/[\w.%-]+\/(?:sessions-health|sessions\/close|sessions-settings|conversations\/(?:launch|open))|sessions(?:\/(?:register|rename))?|tabs|projects|tmux-aliases)$/;
const OPEN_WS = /^\/ws\/(?:chat|term)$/;
const HEADERS_IN = ['content-type', 'accept', 'range', 'x-filename', 'x-takt-remote'];
const HEADERS_OUT = ['content-type', 'content-length', 'content-range', 'accept-ranges', 'content-security-policy', 'cache-control'];

const pathOf = (p) => { try { return new URL(p, 'http://x').pathname; } catch { return ''; } };
const allowed = (p, re = OPEN) => typeof p === 'string' && p[0] === '/' && p[1] !== '/' && re.test(pathOf(p));
const pick = (h, names) => Object.fromEntries(names.filter((n) => h && h[n]).map((n) => [n, String(h[n])]));

/** The part of a tree that is names: other changes (times, sizes) are told less often */
function namesOf(tree) {
  return JSON.stringify((tree.folders || []).map((f) => [f.path, f.name, f.pinnedVisible, (f.sessions || []).map((s) => [s.id, s.title])]));
}

function createCloudLink({ url, node, token, port, onConfig = () => {}, log = console.log, WebSocket = require('ws'), treeMs = TREE_MS, retryMs = 1000 }) {
  const local = `127.0.0.1:${port}`;
  const at = `${url.replace(/^http/, 'ws')}/link?node=${encodeURIComponent(node)}`;
  let ws = null;
  let stopped = false;
  let wait = retryMs;
  let timer = null;
  let heard = 0;
  let pinged = 0;
  let why = '';
  let calls = new Map(); // id -> { req, res, credit, acks }
  let lines = new Map(); // id -> { ws, waiting }
  let sentTree = { names: '', all: '', at: 0 };

  const up = () => ws && ws.readyState === 1;
  const say = (o) => { if (up()) ws.send(JSON.stringify(o)); };

  // ---- one request ----
  function call({ id, method = 'GET', path, headers = {}, body, more }) {
    if (!allowed(path) || !/^(?:GET|HEAD|POST|PUT|PATCH|DELETE)$/.test(method)) { say({ t: 'fail', id, error: 'not allowed' }); return; }
    const c = { credit: wire.createCredit(), acks: wire.createAcks((n) => say({ t: 'ack', id, n })), res: null, req: null };
    calls.set(id, c);
    const done = () => { if (calls.get(id) === c) calls.delete(id); };
    const fail = (error) => { if (calls.get(id) === c) { done(); say({ t: 'fail', id, error: String(error || 'error') }); } };
    const h = { ...pick(headers, HEADERS_IN), host: local };
    if (typeof body === 'string') h['content-length'] = Buffer.byteLength(body);
    else if (more) h['transfer-encoding'] = 'chunked'; // Node says it by itself for some methods only
    c.req = http.request({ host: '127.0.0.1', port, method, path, headers: h }, (res) => {
      c.res = res;
      const type = String(res.headers['content-type'] || '');
      const asText = /^(?:application\/json|text\/)/.test(type);
      let held = [];
      let bytes = 0;
      const head = () => {
        clearTimeout(soon);
        const first = held;
        held = null;
        say({ t: 'head', id, status: res.statusCode, headers: pick(res.headers, HEADERS_OUT) });
        for (const d of first) pass(d);
      };
      const pass = (d) => {
        for (const p of wire.pieces(d)) if (up()) ws.send(wire.packData(id, p));
        if (!c.credit.sent(d.length)) { res.pause(); c.credit.room().then(() => res.resume()); }
      };
      const soon = setTimeout(() => { if (held) head(); }, TOGETHER_MS);
      res.on('data', (d) => {
        if (!held) { pass(d); return; }
        held.push(d);
        bytes += d.length;
        if (!asText || bytes > TOGETHER_BYTES) head();
      });
      res.on('end', () => {
        clearTimeout(soon);
        if (held && asText) say({ t: 'all', id, status: res.statusCode, headers: pick(res.headers, HEADERS_OUT.filter((n) => n !== 'content-length')), text: Buffer.concat(held).toString('utf8') });
        else { if (held) head(); say({ t: 'end', id }); }
        done();
      });
      res.on('error', (err) => { clearTimeout(soon); fail(err.message); });
      res.on('aborted', () => { clearTimeout(soon); fail('aborted'); });
    });
    c.req.on('error', (err) => fail(err.message));
    if (!more) c.req.end(typeof body === 'string' ? body : undefined);
  }

  function data({ id, bytes }) {
    const c = calls.get(id);
    if (!c || !c.req) return;
    const b = Buffer.from(bytes); // the frame is reused
    c.req.write(b, () => c.acks(b.length));
  }

  function drop(id) {
    const c = calls.get(id);
    if (!c) return;
    calls.delete(id);
    c.credit.release();
    if (c.res) c.res.destroy();
    c.req.destroy();
  }

  // ---- one terminal or conversation ----
  function openLine({ id, path }) {
    if (!allowed(path, OPEN_WS)) { say({ t: 'bye', id }); return; }
    const l = { ws: new WebSocket(`ws://${local}${path}`, { perMessageDeflate: false }), waiting: [] };
    lines.set(id, l);
    const over = () => { if (lines.get(id) === l) { lines.delete(id); say({ t: 'bye', id }); } };
    l.ws.on('open', () => { for (const t of l.waiting.splice(0)) l.ws.send(t); });
    l.ws.on('message', (d) => { if (up()) ws.send(wire.packMsg(id, d.toString('utf8'))); });
    l.ws.on('close', over);
    l.ws.on('error', over);
  }
  function closeLine(id) {
    const l = lines.get(id);
    if (!l) return;
    lines.delete(id);
    try { l.ws.terminate(); } catch {}
  }
  function lineSays(id, text) {
    const l = lines.get(id);
    if (!l) return;
    if (l.ws.readyState === 1) l.ws.send(text);
    else if (l.waiting.length < 100) l.waiting.push(text);
  }

  // ---- names, kept in the cloud too: they stay visible while this machine is off ----
  function ask(path) {
    return new Promise((resolve, reject) => {
      const req = http.get({ host: '127.0.0.1', port, path, headers: { host: local }, timeout: 15000 }, (res) => {
        const parts = [];
        res.on('data', (d) => parts.push(d));
        res.on('error', reject);
        res.on('end', () => { try { resolve(JSON.parse(Buffer.concat(parts).toString('utf8'))); } catch (err) { reject(err); } });
      });
      req.on('timeout', () => req.destroy(new Error('timeout')));
      req.on('error', reject);
    });
  }
  async function tellTree() {
    if (!up()) return;
    const { openTabs, tabConversations, tags, projectTags, dbPath, source, ...tree } = await ask('/api/tree');
    const names = namesOf(tree);
    const all = crypto.createHash('sha256').update(JSON.stringify(tree.folders)).digest('hex');
    if (all === sentTree.all || (names === sentTree.names && Date.now() - sentTree.at < TREE_SAME_NAMES_MS)) return;
    sentTree = { names, all, at: Date.now() };
    say({ t: 'tree', tree });
  }

  // ---- the line itself ----
  function connect() {
    const s = new WebSocket(at, { headers: { authorization: `Bearer ${token}` }, handshakeTimeout: 15000, maxPayload: 64 * 1024 * 1024, perMessageDeflate: { threshold: 2048 } });
    ws = s;
    heard = Date.now();
    s.on('open', () => { why = ''; heard = Date.now(); });
    s.on('unexpected-response', (_req, res) => {
      why = res.statusCode === 401 ? 'the token of this machine is not valid any more' : `HTTP ${res.statusCode}`;
      res.resume();
      s.terminate();
    });
    s.on('message', (d, binary) => {
      heard = Date.now();
      if (binary) { const f = wire.parseData(d); if (f) data(f); return; }
      const text = d.toString('utf8');
      if (text === 'pong') { if (pinged) say({ t: 'rtt', ms: Date.now() - pinged }); pinged = 0; return; }
      const m = wire.parseText(text);
      if (!m) return;
      if (m.t === 'msg') lineSays(m.id, m.data);
      else if (m.t === 'req') call(m);
      else if (m.t === 'end') { const c = calls.get(m.id); if (c) c.req.end(); }
      else if (m.t === 'ack') { const c = calls.get(m.id); if (c) c.credit.ack(m.n); }
      else if (m.t === 'stop') drop(m.id);
      else if (m.t === 'ws') openLine(m);
      else if (m.t === 'bye') closeLine(m.id);
      else if (m.t === 'config') {
        log(`connected to ${url}`);
        wait = retryMs;
        sentTree = { names: '', all: '', at: 0 };
        Promise.resolve().then(() => onConfig(m)).catch((err) => log(`names: ${err.message}`)).then(tellTree).catch(() => {});
      }
    });
    s.on('error', (err) => { why = why || err.message; });
    s.on('close', () => {
      if (ws !== s) return;
      ws = null;
      for (const id of Array.from(calls.keys())) drop(id);
      for (const id of Array.from(lines.keys())) closeLine(id);
      if (stopped) return;
      const ms = Math.round(wait * (1 + Math.random() / 2));
      log(`line closed${why ? `: ${why}` : ''}; again in ${Math.round(ms / 100) / 10} s`);
      wait = Math.min(wait * 2, 30000);
      timer = setTimeout(connect, ms);
    });
  }

  const ping = setInterval(() => {
    if (!ws) return;
    if (Date.now() - heard > SILENT_MS) { why = 'no answer'; ws.terminate(); return; }
    if (up()) { pinged = Date.now(); ws.send('ping'); }
  }, PING_MS);
  const trees = setInterval(() => { tellTree().catch(() => {}); }, treeMs);
  const stopNotes = followNotes({ host: '127.0.0.1', port, headers: { host: local } }, (note) => say({ t: 'note', ...note }));
  connect();

  return {
    up,
    stop() {
      stopped = true;
      clearInterval(ping);
      clearInterval(trees);
      clearTimeout(timer);
      stopNotes();
      if (ws) ws.terminate();
    },
  };
}

module.exports = { createCloudLink, allowed, namesOf, OPEN, OPEN_WS };
