'use strict';

/**
 * TAKT on a computer whose workbench runs on a server ({"hub": "<ssh host>"} in config.json, docs/HUB.md).
 *
 * The page, the conversations and every setting come from there, over SSH. This process is the door to it on the usual
 * local address, and does what only this computer can do: open a file or a terminal here, run the MCP server with its
 * tunnels, show notifications. It also keeps nodes.json, the routes and the terminal aliases that the macOS app and
 * the MCP server read. The server works on without it.
 */

const { execFile, spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { createTmuxAliasStore } = require('./conversation-guard');
const { isLoopbackHost, isLocalOrigin } = require('./local-guard');
const { createMcpSupervisor } = require('./mcp-supervisor');
const { followNotes } = require('./note-stream');
const { macOpenArgs } = require('./open-on-mac');
const { placeOnNode, rootOf } = require('./remote-files');
const { createRouteSelector } = require('./route-selector');
const { buildNotification, buildNotifyCommand, decideNotifications, makeWhich } = require('./session-state');

const TICK_MS = 10000;
const SSH_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._@-]*$/;
const OPENED_KEEP_MS = 7 * 24 * 3600 * 1000;
// a node's settings that belong to this computer; everything else comes from the server
const OWN_FIELDS = ['localWorkDir', 'localWorkAlias', 'syncthingFolderId', 'syncthingDeviceId', 'routes', 'routeMode'];
// after these the terminal of a tab may belong to another running session
const ALIAS_PATH_RE = /^\/api\/nodes\/[^/]+\/conversations\/(?:open|launch)$/;

const shQuote = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

/** The machines as the server has them, with this computer's own folders */
function mergeNodes(fromHub, mine, taktHome) {
  const had = new Map((mine || []).map((n) => [n.id, n]));
  return (fromHub || []).filter((n) => n && n.id && (!n.sshHost || SSH_NAME_RE.test(n.sshHost))).map((n) => {
    const out = { ...n };
    for (const k of OWN_FIELDS) {
      delete out[k];
      const v = (had.get(n.id) || {})[k];
      if (v !== undefined) out[k] = v;
    }
    out.localWorkAlias = out.localWorkAlias || n.localWorkAlias || 'work';
    out.localWorkDir = out.localWorkDir || path.join(taktHome, path.basename(out.localWorkAlias));
    return out;
  });
}

/** Where this computer has the file, or '' */
function localCopy(nodes, { path: raw, cwd, nodeId }) {
  const name = String(raw || '').trim().replace(/^['"`]+|['"`]+$/g, '').replace(/^(.*?\.[a-zA-Z0-9_-]+):\d+(?::\d+)?$/, '$1');
  const node = nodes.find((n) => n.id === nodeId) || nodes[0];
  if (!node || !name || !node.localWorkDir) return '';
  const own = nodes.find((n) => n.localWorkDir && (name === n.localWorkDir || name.startsWith(`${n.localWorkDir}/`)));
  if (own) {
    const p = path.normalize(name);
    return p.startsWith(own.localWorkDir) && fs.existsSync(p) ? p : '';
  }
  const at = placeOnNode(name, cwd, node);
  const root = rootOf(node);
  if (at !== root && !at.startsWith(`${root}/`)) return '';
  const p = path.join(node.localWorkDir, at.slice(root.length));
  return fs.existsSync(p) ? p : '';
}

function offlinePage(hub, why) {
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta http-equiv="refresh" content="4"><title>TAKT</title>
<style>:root{color-scheme:light dark}body{margin:0;min-height:100vh;display:grid;place-content:center;gap:10px;text-align:center;font:15px/1.6 system-ui,sans-serif;background:Canvas;color:CanvasText}h1{margin:0;font-size:19px}p{margin:0;opacity:.65}code{font-size:13px}</style>
<h1>正在连接云端的 TAKT</h1><p>${esc(hub)} 暂时连不上，会自动重试。正在跑的对话不受影响。</p>${why ? `<p><code>${esc(why)}</code></p>` : ''}</html>`;
}

function sendJson(res, code, o) {
  const body = JSON.stringify(o);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store' });
  res.end(body);
}

function readBody(req, max = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const parts = [];
    let n = 0;
    req.on('data', (d) => {
      n += d.length;
      if (n > max) { reject(new Error('too large')); req.destroy(); return; }
      parts.push(d);
    });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(parts).toString('utf8') || '{}')); } catch { resolve({}); } });
    req.on('error', reject);
  });
}

/**
 * The door. dial: where the server's workbench answers here ({ socketPath } or { host, port }); hubPort: its own port;
 * local: "<METHOD> <path>" -> handler(req, res, u); afterCall(path) runs before the answer to an alias call goes back.
 */
function createDoor({ port, dial, hubPort, hubName = '', local = {}, afterCall = async () => {}, lastError = () => '' }) {
  const agent = new http.Agent({ keepAlive: true, maxFreeSockets: 8 });
  const headersFor = (h) => ({ ...h, host: `127.0.0.1:${hubPort}`, ...(h.origin ? { origin: `http://127.0.0.1:${hubPort}` } : {}) });
  const down = '连不上云端的 TAKT，正在重连';

  function forward(req, res, u) {
    const up = http.request({ ...dial, agent, method: req.method, path: req.url, headers: headersFor(req.headers) }, async (r) => {
      if (req.method === 'POST' && ALIAS_PATH_RE.test(u.pathname)) await afterCall(u.pathname).catch(() => {});
      res.writeHead(r.statusCode, r.headers);
      r.on('error', () => res.destroy());
      r.on('aborted', () => res.destroy());
      r.pipe(res);
    });
    up.on('error', () => {
      if (res.headersSent) { res.destroy(); return; }
      req.resume();
      if (req.method === 'GET' && /text\/html/.test(req.headers.accept || '')) {
        res.writeHead(503, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(offlinePage(hubName, lastError()));
      } else sendJson(res, 502, { ok: false, error: down });
    });
    res.on('close', () => up.destroy());
    req.pipe(up);
  }

  const server = http.createServer(async (req, res) => {
    let u;
    try { u = new URL(req.url, `http://127.0.0.1:${port()}`); } catch { res.writeHead(400).end(); return; }
    if (!isLoopbackHost(req.headers.host)
      || (req.headers.origin && req.method !== 'GET' && req.method !== 'HEAD' && !isLocalOrigin(req.headers.origin, port()))) {
      req.resume();
      sendJson(res, 403, { ok: false, error: 'forbidden' });
      return;
    }
    const own = local[`${req.method} ${u.pathname}`];
    if (!own) { forward(req, res, u); return; }
    try { await own(req, res, u); } catch (err) {
      if (!res.headersSent) sendJson(res, 500, { ok: false, error: err.message });
      else res.destroy();
    }
  });

  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => {});
    if (!isLoopbackHost(req.headers.host) || (req.headers.origin && !isLocalOrigin(req.headers.origin, port()))) { socket.destroy(); return; }
    const up = net.connect(dial.socketPath ? { path: dial.socketPath } : dial, () => {
      const h = headersFor(req.headers);
      up.write(`${req.method} ${req.url} HTTP/1.1\r\n${Object.entries(h).map(([k, v]) => `${k}: ${v}\r\n`).join('')}\r\n`);
      if (head.length) up.write(head);
      up.pipe(socket);
      socket.pipe(up);
    });
    up.setNoDelay(true);
    socket.setNoDelay(true);
    up.on('error', () => socket.destroy());
    up.on('close', () => socket.destroy());
    socket.on('close', () => up.destroy());
  });
  return server;
}

/** ssh -N with the forwards, started again whenever it ends */
function keepLine({ args, log, spawnFn = spawn }) {
  let child = null;
  let stopped = false;
  let wait = 1000;
  let last = '';
  let timer = null;
  function start() {
    const t0 = Date.now();
    child = spawnFn('ssh', args(), { stdio: ['ignore', 'ignore', 'pipe'] });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d) => {
      for (const l of d.split('\n')) if (l.trim() && !/^(?:Warning: (?:remote port forwarding|Permanently added)|\*\*)/.test(l)) last = l.trim().slice(0, 200);
    });
    child.on('error', (err) => { last = err.message; });
    child.on('close', () => {
      child = null;
      if (stopped) return;
      wait = Date.now() - t0 > 60000 ? 1000 : Math.min(wait * 2, 15000);
      log(`line closed${last ? `: ${last}` : ''}; again in ${wait / 1000} s`);
      timer = setTimeout(start, wait);
    });
  }
  start();
  return { lastError: () => last, ok: () => { last = ''; }, stop() { stopped = true; clearTimeout(timer); if (child) child.kill(); } };
}

function main() {
  const cfg = require('../config');
  const log = (msg) => console.log(`[${new Date().toISOString()}] [hub] ${msg}`);
  process.on('uncaughtException', (err) => { log(`error: ${err && err.stack}`); if (err && err.code === 'EADDRINUSE') process.exit(1); });
  process.on('unhandledRejection', (err) => log(`error: ${err && err.stack}`));

  const mcpUrl = `http://127.0.0.1:${cfg.MCP_PORT}`;
  const runDir = path.join(cfg.TAKT_HOME, 'run');
  const nodesFile = path.join(cfg.TAKT_HOME, 'nodes.json');
  const openedDir = path.join(cfg.TAKT_HOME, 'cache', 'opened');
  const socketDir = path.join(os.homedir(), '.ssh', 'sockets');
  for (const d of [runDir, socketDir]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  const sock = path.join(runDir, 'hub.sock');
  const adminPort = Number(process.env.TAKT_REMOTE_ADMIN_PORT || 3082);

  const loadNodes = () => { try { return JSON.parse(fs.readFileSync(nodesFile, 'utf8')).nodes || []; } catch { return []; } };
  const saveNodes = (nodes) => {
    const tmp = `${nodesFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ nodes }, null, 2));
    fs.renameSync(tmp, nodesFile);
  };
  const routes = createRouteSelector({ loadNodes, saveNodes, runDir, socketDir }).start();

  const line = keepLine({
    log,
    args: () => ['-N', '-T', ...routes.sshArgsFor(cfg.HUB), '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', '-o', 'ServerAliveInterval=10', '-o', 'ServerAliveCountMax=2',
      '-o', 'ControlMaster=no', '-o', 'ControlPath=none', '-o', 'ExitOnForwardFailure=no', '-o', 'StreamLocalBindUnlink=yes', '-o', 'Compression=yes',
      '-L', `${sock}:127.0.0.1:${cfg.HUB_PORT}`, '-L', `127.0.0.1:${adminPort}:127.0.0.1:${adminPort}`, cfg.HUB],
  });
  const dial = { socketPath: sock };
  const hubHeaders = { host: `127.0.0.1:${cfg.HUB_PORT}` };

  function ask(method, at, body, timeout = 15000) {
    return new Promise((resolve, reject) => {
      const data = body ? JSON.stringify(body) : '';
      const req = http.request({ ...dial, method, path: at, timeout, headers: { ...hubHeaders, ...(data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {}) } }, (res) => {
        const parts = [];
        res.on('data', (d) => parts.push(d));
        res.on('error', reject);
        res.on('end', () => { try { resolve(JSON.parse(Buffer.concat(parts).toString('utf8'))); } catch (err) { reject(err); } });
      });
      req.on('timeout', () => req.destroy(new Error('timeout')));
      req.on('error', reject);
      req.end(data);
    });
  }

  function fetchFile(at, to) {
    return new Promise((resolve, reject) => {
      const req = http.get({ ...dial, path: at, headers: hubHeaders, timeout: 120000 }, (res) => {
        if (res.statusCode !== 200) { res.resume(); reject(new Error('没有找到该文件')); return; }
        const tmp = `${to}.part`;
        const out = fs.createWriteStream(tmp);
        res.pipe(out);
        res.on('aborted', () => out.destroy(new Error('传输中断')));
        out.on('error', reject);
        out.on('finish', () => fsp.rename(tmp, to).then(() => resolve(to), reject));
      });
      req.on('timeout', () => req.destroy(new Error('timeout')));
      req.on('error', () => reject(new Error('连不上云端的 TAKT')));
    });
  }

  const run = (cmd, args, timeout = 8000) => new Promise((resolve) => execFile(cmd, args, { timeout }, (err, _out, stderr) => resolve({ ok: !err, error: err ? String(stderr || err.message).trim() : '' })));

  // ---- what only this computer can do ----
  const local = {
    async 'POST /api/open-local'(req, res) {
      const body = await readBody(req);
      const c = body.chatImage && typeof body.chatImage === 'object' ? body.chatImage : null;
      let target = c ? '' : localCopy(loadNodes(), body);
      const fromRemote = !target;
      if (!target) {
        const q = c ? new URLSearchParams({ nodeId: c.nodeId || '', path: c.path || '', off: String(c.off), idx: String(c.idx), u: c.u || '' })
          : new URLSearchParams({ path: body.path || '', cwd: body.cwd || '', nodeId: body.nodeId || '', open: '1' });
        const name = c ? 'image.png' : path.basename(String(body.path || 'file').replace(/:\d+$/, '')) || 'file';
        const dir = path.join(openedDir, crypto.createHash('sha256').update(q.toString()).digest('hex').slice(0, 16));
        await fsp.mkdir(dir, { recursive: true });
        try { target = await fetchFile(`${c ? '/api/chat-image' : '/api/raw-file'}?${q}`, path.join(dir, name)); } catch (err) {
          sendJson(res, 404, { ok: false, error: err.message });
          return;
        }
      }
      const how = macOpenArgs(target, Boolean(body.reveal));
      const r = await run('open', how.args);
      sendJson(res, r.ok ? 200 : 500, { ok: r.ok, target, mode: how.mode, fromRemote, error: r.ok ? undefined : r.error || 'open 失败' });
    },
    async 'POST /api/open-finder'(req, res) {
      const target = localCopy(loadNodes(), await readBody(req));
      if (!target) { sendJson(res, 404, { ok: false, error: '这台电脑上没有它的同步副本' }); return; }
      await run('open', ['-R', target], 3000);
      sendJson(res, 200, { ok: true, target });
    },
    async 'POST /api/open-system-terminal'(req, res) {
      const body = await readBody(req);
      const nodes = loadNodes();
      const node = nodes.find((n) => n.id === body.nodeId) || nodes.find((n) => n.sshHost && n.sshHost === body.sshHost);
      if (!node || !SSH_NAME_RE.test(node.sshHost || '')) { sendJson(res, 400, { ok: false, error: '这台机器没有配置 SSH' }); return; }
      const cmd = ['/bin/bash', path.join(__dirname, 'native-ssh-session.sh'), String(body.tabId || 'default').trim(), String(body.cwd || rootOf(node)).trim(), node.sshHost, routes.argsFileFor(node)].map(shQuote).join(' ');
      const r = await run('osascript', ['-e', `tell application "Terminal"\nactivate\ndo script ${JSON.stringify(cmd)}\nend tell`], 4000);
      sendJson(res, r.ok ? 200 : 500, { ok: r.ok, error: r.ok ? undefined : r.error });
    },
    'GET /api/remote-desktop': remoteDesktop,
    'POST /api/remote-desktop': remoteDesktop,
  };
  async function remoteDesktop(req, res, u) {
    const body = req.method === 'POST' ? await readBody(req) : {};
    const r = await fetch(`${mcpUrl}/remote-desktop`, {
      method: 'POST',
      signal: AbortSignal.timeout(30000),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: body.action || u.searchParams.get('action') || 'start', nodeId: body.nodeId || u.searchParams.get('nodeId') || '' }),
    });
    sendJson(res, r.status, await r.json());
  }

  // ---- kept in step with the server ----
  const aliases = createTmuxAliasStore(process.env.TAKT_TMUX_ALIAS_DIR || path.join(cfg.TAKT_HOME, 'tmux-alias'));
  async function syncAliases() {
    const { aliases: now } = await ask('GET', '/api/tmux-aliases', null, 4000);
    if (!now || typeof now !== 'object') return;
    for (const [tab] of aliases.entries()) if (!Object.hasOwn(now, tab)) aliases.delete(tab);
    for (const [tab, name] of Object.entries(now)) if (aliases.get(tab) !== name) aliases.set(tab, String(name));
  }
  async function syncNodes() {
    const { nodes } = await ask('GET', '/api/nodes');
    const mine = loadNodes();
    const next = mergeNodes(nodes, mine, cfg.TAKT_HOME);
    if (!next.length || JSON.stringify(next) === JSON.stringify(mine)) return;
    const keep = path.join(cfg.TAKT_HOME, 'nodes.before-hub.json');
    if (mine.length && !fs.existsSync(keep)) fs.copyFileSync(nodesFile, keep);
    saveNodes(next);
    log(`machines: ${next.map((n) => n.id).join(', ')}`);
  }

  let mcp = { at: 0, data: null };
  const supervisor = createMcpSupervisor({ url: mcpUrl, host: cfg.MCP_HOST, port: cfg.MCP_PORT, script: path.join(__dirname, '..', 'mcp-server', 'server.js'), logDir: cfg.LOG_DIR, onStatus: (data) => { mcp = { at: Date.now(), data }; } });
  if (process.env.TAKT_MCP_SUPERVISOR !== '0') supervisor.start();

  const idFile = path.join(cfg.TAKT_HOME, 'computer-id');
  let id = '';
  try { id = fs.readFileSync(idFile, 'utf8').trim(); } catch {}
  if (!id) {
    id = crypto.randomBytes(8).toString('hex');
    fs.writeFileSync(idFile, id, { mode: 0o600 });
  }
  const me = { id, name: os.hostname().replace(/\.(?:local|lan)$/i, ''), platform: process.platform };

  let ticks = 0;
  let wasUp = null;
  async function tick() {
    try {
      const r = await ask('POST', '/api/computer', { ...me, status: Date.now() - mcp.at < 30000 ? mcp.data : null });
      if (r.ok !== true) throw new Error(`${cfg.HUB} runs no TAKT with role "hub"`);
      if (wasUp !== true) log(`connected to ${cfg.HUB}`);
      wasUp = true;
      line.ok();
      if (Array.isArray(r.heal) && r.heal.length) supervisor.heal(r.heal).catch(() => {});
      await syncAliases();
      if (ticks++ % 6 === 0) await syncNodes();
    } catch (err) {
      if (wasUp !== false) log(`not connected: ${line.lastError() || err.message}`);
      wasUp = false;
      ticks = 0;
    }
  }
  setInterval(tick, TICK_MS);
  setTimeout(tick, 1500);

  // ---- notifications: the server decides what is worth one, this computer shows it ----
  const which = makeWhich();
  const lastSent = new Map();
  if (process.env.TAKT_NOTIFY !== '0') {
    followNotes({ ...dial, headers: hubHeaders }, async ({ events }) => {
      const { settings } = await ask('GET', '/api/session-state/settings').catch(() => ({}));
      const note = buildNotification(decideNotifications(events, { ...(settings ? { settings } : {}), lastSent }), { port: cfg.PORT });
      const cmd = buildNotifyCommand(note, { which, sound: Boolean(settings && settings.sound) });
      if (cmd) await run(cmd.cmd, cmd.args, 10000);
    });
  }

  fsp.readdir(openedDir, { withFileTypes: true }).then(async (list) => {
    for (const d of list) {
      const p = path.join(openedDir, d.name);
      if (Date.now() - (await fsp.stat(p)).mtimeMs > OPENED_KEEP_MS) await fsp.rm(p, { recursive: true, force: true });
    }
  }).catch(() => {});

  createDoor({ port: () => cfg.PORT, dial, hubPort: cfg.HUB_PORT, hubName: cfg.HUB, local, afterCall: syncAliases, lastError: line.lastError })
    .listen(cfg.PORT, '127.0.0.1', () => log(`http://127.0.0.1:${cfg.PORT} -> TAKT on ${cfg.HUB}`));

  for (const sig of ['SIGTERM', 'SIGINT']) {
    process.on(sig, () => {
      ask('POST', '/api/computer', { ...me, bye: true }, 1500).catch(() => {}).finally(() => { line.stop(); process.exit(0); });
    });
  }
}

module.exports = { main, createDoor, keepLine, localCopy, mergeNodes };
