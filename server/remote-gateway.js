'use strict';

/**
 * The phone page: a small door in front of the workbench, for use through a tunnel on a public host name.
 *
 * The workbench itself (terminals, files, settings) only answers on loopback and stays that way. This process
 * lets a paired device through to a short list of its addresses: session states, the conversation view (reading,
 * answering, stopping), pictures shown in conversations and attachments. Everything else is refused here.
 *
 *   public  127.0.0.1:<port>       what the tunnel connects to; only the configured host name, HTTPS at the edge
 *   admin   127.0.0.1:<adminPort>  pairing (QR code) and the device list; only from this computer
 *
 * Settings: $TAKT_HOME/remote.json { "host": "takt.example.com", "port": 3081, "adminPort": 3082 }
 * Set up with scripts/remote-access.sh; see docs/REMOTE.md.
 */

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { WebSocket, WebSocketServer } = require('ws');
const { createRemoteAuth } = require('./remote-auth');

const PUBLIC_DIR = path.join(__dirname, 'public');
const COOKIE = '__Host-takt';
const COOKIE_AGE_S = 90 * 24 * 3600;
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };
const IMAGE_RE = /\.(?:png|jpe?g|gif|webp|avif|bmp|heic)$/i;
const OPEN_FILES = new Set(['pair.html', 'pair.js', 'm.css', 'icon-180.png', 'icon-512.png', 'manifest.webmanifest']);
const CSP = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; manifest-src 'self'; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const WS_MAX_BYTES = 4 * 1024 * 1024;

// what a paired device may reach on the workbench
const GET_API = new Set(['/api/session-state', '/api/session-state/stream', '/api/claude-meta', '/api/chat-image', '/api/raw-file']);
const POST_API = new Set(['/api/session-state/viewed', '/api/ui/focus', '/api/chat-upload']);

function allowedApi(method, u) {
  if (method === 'GET') return GET_API.has(u.pathname) && (u.pathname !== '/api/raw-file' || IMAGE_RE.test(u.searchParams.get('path') || ''));
  return method === 'POST' && POST_API.has(u.pathname);
}

function cookieOf(req) {
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === COOKIE) return part.slice(i + 1).trim();
  }
  return '';
}

/** "iPhone · Safari" from a user agent */
function deviceName(ua) {
  const s = String(ua || '');
  const what = /iPhone/.test(s) ? 'iPhone' : /iPad/.test(s) ? 'iPad' : /Android/.test(s) ? 'Android' : /Macintosh/.test(s) ? 'Mac' : /Windows/.test(s) ? 'Windows' : '设备';
  const by = /MicroMessenger/.test(s) ? '微信' : /EdgA?\//.test(s) ? 'Edge' : /CriOS|Chrome\//.test(s) ? 'Chrome' : /FxiOS|Firefox/.test(s) ? 'Firefox' : /Safari\//.test(s) ? 'Safari' : '';
  return by ? `${what} · ${by}` : what;
}

function secure(res) {
  res.setHeader('Content-Security-Policy', CSP);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.setHeader('Strict-Transport-Security', 'max-age=31536000');
  res.setHeader('Cache-Control', 'no-store, no-transform'); // no-transform: the edge adds no scripts of its own
}

function reply(res, code, body = '', type = 'text/plain; charset=utf-8') {
  res.writeHead(code, { 'Content-Type': type });
  res.end(body);
}
const json = (res, code, o) => reply(res, code, JSON.stringify(o), 'application/json; charset=utf-8');

function sendFile(res, dir, name) {
  const f = path.join(PUBLIC_DIR, dir, name);
  fs.readFile(f, (err, buf) => {
    if (err) return reply(res, 404, 'not found');
    if (/\.png$/.test(name)) res.setHeader('Cache-Control', 'public, max-age=86400');
    reply(res, 200, buf, MIME[path.extname(name)] || 'application/octet-stream');
  });
}

function readSmallJson(req, max = 2048) {
  return new Promise((resolve) => {
    let s = '';
    req.on('data', (d) => {
      s += d;
      if (s.length > max) { resolve(null); req.destroy(); }
    });
    req.on('end', () => { try { resolve(JSON.parse(s)); } catch { resolve(null); } });
    req.on('error', () => resolve(null));
  });
}

function createGateway({ host, auth, upstreamPort, log = console.log }) {
  const origin = `https://${host}`;
  const sockets = new Map(); // device id -> Set of open connections, closed when the device is removed
  const wss = new WebSocketServer({ noServer: true, maxPayload: WS_MAX_BYTES, perMessageDeflate: { threshold: 2048 } });

  function track(id, close) {
    const set = sockets.get(id) || new Set();
    sockets.set(id, set);
    set.add(close);
    return () => set.delete(close);
  }

  const rightHost = (req) => String(req.headers.host || '').toLowerCase().replace(/:443$/, '') === host;

  // The workbench sees a plain local request: no cookie, no origin, nothing of the tunnel's headers
  function forward(req, res, device, u) {
    const headers = { host: `127.0.0.1:${upstreamPort}` };
    for (const h of ['content-type', 'content-length', 'accept', 'range', 'x-filename']) if (req.headers[h]) headers[h] = req.headers[h];
    const up = http.request({ host: '127.0.0.1', port: upstreamPort, method: req.method, path: u.pathname + u.search, headers }, (r) => {
      const out = {};
      for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'x-accel-buffering']) if (r.headers[h]) out[h] = r.headers[h];
      if (/^image\//.test(r.headers['content-type'] || '')) out['cache-control'] = 'private, max-age=3600';
      else if (/event-stream/.test(r.headers['content-type'] || '')) out['cache-control'] = 'no-cache, no-transform';
      res.writeHead(r.statusCode, out);
      r.pipe(res);
    });
    const untrack = track(device.id, () => { up.destroy(); res.destroy(); });
    up.on('error', () => { if (!res.headersSent) json(res, 502, { ok: false, error: 'TAKT 没有在运行' }); else res.destroy(); });
    res.on('close', () => { untrack(); up.destroy(); });
    req.pipe(up);
  }

  async function handle(req, res) {
    secure(res);
    if (!rightHost(req)) return reply(res, 421, 'wrong host');
    let u;
    try { u = new URL(req.url, origin); } catch { return reply(res, 400, 'bad request'); }
    if (req.headers['x-forwarded-proto'] === 'http') { // the tunnel's edge also answers plain HTTP
      res.setHeader('Location', origin + '/');
      return reply(res, 301);
    }
    const get = req.method === 'GET';
    if (!get && req.headers.origin !== origin) return reply(res, 403, 'forbidden');

    const m = get && /^\/m\/([\w-]+(?:\.[\w-]+)+)$/.exec(u.pathname);
    if (m && OPEN_FILES.has(m[1])) return sendFile(res, 'm', m[1]);
    if (get && u.pathname === '/m/theme.css') return sendFile(res, 'chat', 'theme.css');
    if (get && u.pathname === '/apple-touch-icon.png') return sendFile(res, 'm', 'icon-180.png');

    if (req.method === 'POST' && u.pathname === '/pair') {
      const body = await readSmallJson(req);
      await new Promise((r) => setTimeout(r, 400));
      const name = deviceName(req.headers['user-agent']);
      const value = body && auth.pair(body.code, { name });
      log(`[remote] pairing ${value ? 'ok: ' + name : 'refused'}`);
      if (!value) return json(res, 403, { ok: false, error: '配对码不对或已过期，请在电脑上重新生成' });
      res.setHeader('Set-Cookie', `${COOKIE}=${value}; Path=/; Max-Age=${COOKIE_AGE_S}; Secure; HttpOnly; SameSite=Lax`);
      return json(res, 200, { ok: true });
    }

    const device = auth.check(cookieOf(req));
    if (get && u.pathname === '/') {
      if (device) res.setHeader('Set-Cookie', `${COOKIE}=${cookieOf(req)}; Path=/; Max-Age=${COOKIE_AGE_S}; Secure; HttpOnly; SameSite=Lax`);
      return sendFile(res, 'm', device ? 'index.html' : 'pair.html');
    }
    if (!device) return json(res, 401, { ok: false, error: '这台设备还没有配对' });
    if (m) return m[1] === 'admin.html' || m[1] === 'admin.js' ? reply(res, 404, 'not found') : sendFile(res, 'm', m[1]);
    const c = get && /^\/chat\/([\w-]+\.(?:js|css))$/.exec(u.pathname);
    if (c) return sendFile(res, 'chat', c[1]);
    if (req.method === 'POST' && u.pathname === '/logout') {
      dropDevice(device.id);
      res.setHeader('Set-Cookie', `${COOKIE}=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax`);
      return json(res, 200, { ok: true });
    }
    if (allowedApi(req.method, u)) return forward(req, res, device, u);
    return reply(res, 404, 'not found');
  }

  function upgrade(req, socket, head) {
    socket.on('error', () => {});
    const refuse = (code) => { socket.end(`HTTP/1.1 ${code}\r\nConnection: close\r\n\r\n`); };
    let u;
    try { u = new URL(req.url, origin); } catch { return refuse('400 Bad Request'); }
    if (!rightHost(req) || req.headers.origin !== origin || u.pathname !== '/ws/chat') return refuse('403 Forbidden');
    const device = auth.check(cookieOf(req));
    if (!device) return refuse('401 Unauthorized');
    u.searchParams.delete('sshHost'); // only machines the workbench knows by id
    wss.handleUpgrade(req, socket, head, (ws) => {
      const up = new WebSocket(`ws://127.0.0.1:${upstreamPort}/ws/chat?${u.searchParams}`, { perMessageDeflate: false });
      const waiting = [];
      let alive = true;
      const end = () => { clearInterval(ping); untrack(); try { ws.terminate(); } catch {} try { up.terminate(); } catch {} };
      const untrack = track(device.id, end);
      // keeps the tunnel's idle timer away, and notices a phone that is gone
      const ping = setInterval(() => {
        if (!alive) return end();
        alive = false;
        try { ws.ping(); } catch {}
      }, 30000);
      ws.on('pong', () => { alive = true; });
      ws.on('message', (d) => {
        alive = true;
        const text = d.toString('utf8');
        if (up.readyState === WebSocket.OPEN) up.send(text);
        else if (waiting.length < 50) waiting.push(text);
      });
      up.on('open', () => waiting.splice(0).forEach((t) => up.send(t)));
      up.on('message', (d) => { if (ws.readyState === WebSocket.OPEN) ws.send(d.toString('utf8')); });
      for (const s of [ws, up]) {
        s.on('close', end);
        s.on('error', end);
      }
    });
  }

  function dropDevice(id) {
    const gone = auth.revoke(id);
    for (const close of Array.from(sockets.get(id) || [])) close();
    sockets.delete(id);
    return gone;
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch(() => { if (!res.headersSent) reply(res, 500, 'error'); });
  });
  server.on('upgrade', upgrade);
  return { server, dropDevice };
}

// Pairing and devices: a page for this computer only
function createAdmin({ host, auth, dropDevice, port }) {
  const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  return http.createServer(async (req, res) => {
    secure(res);
    res.removeHeader('Strict-Transport-Security');
    // a tunnel or proxy in front would carry these; pairing must stay on this computer
    const relayed = Object.keys(req.headers).some((h) => /^(?:cf-|x-forwarded-|forwarded$)/.test(h));
    if (relayed || !hosts.has(String(req.headers.host || ''))) return reply(res, 403, 'forbidden');
    const p = new URL(req.url, 'http://127.0.0.1').pathname;
    if (req.method === 'GET') {
      if (p === '/') return sendFile(res, 'm', 'admin.html');
      if (p === '/admin.js' || p === '/m.css') return sendFile(res, 'm', p.slice(1));
      if (p === '/theme.css') return sendFile(res, 'chat', 'theme.css');
      if (p === '/qrcode.js') return sendFile(res, 'vendor', 'qrcode.js');
      if (p === '/state') return json(res, 200, { host, codeOpen: auth.codeOpen(), devices: auth.list() });
      return reply(res, 404, 'not found');
    }
    if (req.method !== 'POST' || !hosts.has(String(req.headers.origin || '').replace(/^http:\/\//, ''))) return reply(res, 403, 'forbidden');
    if (p === '/code') return json(res, 200, auth.newCode());
    if (p === '/revoke') {
      const body = await readSmallJson(req);
      return json(res, 200, { ok: dropDevice(String((body && body.id) || '')) });
    }
    return reply(res, 404, 'not found');
  });
}

function main() {
  const cfg = require('../config');
  let conf = {};
  try { conf = JSON.parse(fs.readFileSync(path.join(cfg.TAKT_HOME, 'remote.json'), 'utf8')); } catch {}
  const host = String(conf.host || '').trim().toLowerCase();
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(host)) {
    console.error('[remote] no host name in remote.json: run scripts/remote-access.sh <host name>');
    process.exit(1);
  }
  const port = Number(conf.port || 3081);
  const adminPort = Number(conf.adminPort || 3082);
  const auth = createRemoteAuth({ file: path.join(cfg.TAKT_HOME, 'remote-devices.json') });
  const gw = createGateway({ host, auth, upstreamPort: cfg.PORT });
  gw.server.listen(port, '127.0.0.1', () => console.log(`[remote] https://${host} -> 127.0.0.1:${port}`));
  createAdmin({ host, auth, dropDevice: gw.dropDevice, port: adminPort }).listen(adminPort, '127.0.0.1', () => console.log(`[remote] pairing: http://127.0.0.1:${adminPort}/`));
}

if (require.main === module) main();

module.exports = { createGateway, createAdmin, allowedApi, deviceName };
