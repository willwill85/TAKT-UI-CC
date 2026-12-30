'use strict';

/**
 * The phone page: a small door in front of the workbench, for use through a tunnel on a public host name.
 *
 * The workbench itself only answers on loopback and stays that way. This process lets a paired device through to a
 * short list of its addresses: session states, conversations, terminals, the work folders' files, usage and the
 * state of the machines. Machine setup, this computer's own files, its settings and the MCP server are refused here.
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
const zlib = require('node:zlib');
const { WebSocket, WebSocketServer } = require('ws');
const { createRemoteAuth } = require('./remote-auth');
const { createAssets, encodingFor } = require('./remote-assets');
const { createPhonePush } = require('./phone-push');

const PUBLIC_DIR = path.join(__dirname, 'public');
const COOKIE = '__Host-takt';
const COOKIE_AGE_S = 90 * 24 * 3600;
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };
const OPEN_FILES = new Set(['pair.html', 'pair.js', 'm.css', 'icon-180.png', 'icon-512.png', 'manifest.webmanifest']);
const VENDOR_FILES = new Set(['xterm.js', 'addon-fit.js', 'xterm.css']);
const CSP = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; manifest-src 'self'; font-src 'self'; frame-src 'self'; worker-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const WS_MAX_BYTES = 4 * 1024 * 1024;
const WS_PATHS = new Set(['/ws/chat', '/ws/term', '/ws/ready']);

// what a paired device may reach on the workbench
const API = {
  GET: new Set(['/api/session-state', '/api/session-state/stream', '/api/claude-meta', '/api/chat-image', '/api/raw-file',
    '/api/tree', '/api/files', '/api/file-content', '/api/usage', '/api/status', '/api/sessions-health', '/api/chat-search', '/api/prefs']),
  POST: new Set(['/api/session-state/viewed', '/api/session-state/act', '/api/prefs', '/api/session-state/mute', '/api/ui/focus', '/api/chat-upload', '/api/sessions/register', '/api/sessions/rename',
    '/api/projects', '/api/files/upload', '/api/files/mkdir', '/api/usage/refresh', '/api/heal']),
  PUT: new Set(['/api/project-tag']),
};
const NODE_API = { GET: /^\/api\/nodes\/[\w.%-]+\/sessions-health$/, POST: /^\/api\/nodes\/[\w.%-]+\/sessions(?:\/close|-settings)$/ };
const FILE_API = new Set(['/api/raw-file', '/api/files', '/api/file-content']);

function allowedApi(method, u) {
  // files are named by their place on a machine; the workbench also checks where the name leads (closedToPhone)
  if (FILE_API.has(u.pathname) && ['path', 'cwd'].some((k) => /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(u.searchParams.get(k) || ''))) return false;
  return Boolean((API[method] && API[method].has(u.pathname)) || (NODE_API[method] && NODE_API[method].test(u.pathname)));
}

/** How a file of the work folders may be shown: a page or script in it must never run as part of the phone page */
function fileHeaders(type, u) {
  const t = String(type || '');
  const name = path.posix.basename(u.searchParams.get('path') || 'file');
  const out = {};
  if (u.searchParams.get('dl') === '1') out['content-disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent(name)}`;
  if (/^(?:text\/html|application\/xhtml|image\/svg)/.test(t)) out['content-security-policy'] = "sandbox allow-scripts allow-forms allow-popups allow-modals; frame-ancestors 'self'";
  else if (!/^(?:image|audio|video)\/|^application\/pdf/.test(t)) {
    out['content-type'] = 'text/plain; charset=utf-8';
    out['content-security-policy'] = "sandbox; default-src 'none'; frame-ancestors 'self'";
  }
  return out;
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

function sendPacked(req, res, packed, type, cache) {
  const enc = encodingFor(req);
  const body = enc ? packed[enc] : packed.raw;
  if (cache) res.setHeader('Cache-Control', cache);
  res.writeHead(200, { 'Content-Type': type, 'Content-Length': body.length, Vary: 'Accept-Encoding', ...(enc ? { 'Content-Encoding': enc } : {}) });
  res.end(req.method === 'HEAD' ? undefined : body);
}

function createGateway({ host, auth, upstreamPort, push = null, log = console.log }) {
  const origin = `https://${host}`;
  const assets = createAssets({ publicDir: PUBLIC_DIR });
  assets.app().catch((e) => log(`[remote] page: ${e.message}`)); // compressed before the first phone asks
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
    const headers = { host: `127.0.0.1:${upstreamPort}`, 'x-takt-remote': '1' };
    for (const h of ['content-type', 'content-length', 'accept', 'range', 'x-filename']) if (req.headers[h]) headers[h] = req.headers[h];
    const up = http.request({ host: '127.0.0.1', port: upstreamPort, method: req.method, path: u.pathname + u.search, headers }, (r) => {
      const out = {};
      for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'x-accel-buffering']) if (r.headers[h]) out[h] = r.headers[h];
      if (/^image\//.test(r.headers['content-type'] || '')) out['cache-control'] = 'private, max-age=3600';
      else if (/event-stream/.test(r.headers['content-type'] || '')) out['cache-control'] = 'no-cache, no-transform';
      if (u.pathname === '/api/raw-file') Object.assign(out, fileHeaders(out['content-type'], u));
      const enc = !out['content-range'] && /^(?:application\/json|text\/(?!event-stream))/.test(out['content-type'] || '') && !(Number(out['content-length']) < 1024) ? encodingFor(req) : '';
      if (enc) {
        delete out['content-length'];
        Object.assign(out, { 'content-encoding': enc, vary: 'Accept-Encoding' });
        const z = enc === 'br' ? zlib.createBrotliCompress({ params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 } }) : zlib.createGzip({ level: 6 });
        res.writeHead(r.statusCode, out);
        z.on('error', () => res.destroy());
        r.on('aborted', () => res.destroy());
        r.pipe(z).pipe(res);
        return;
      }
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
    // The program itself is no secret (it is on GitHub): these may be kept by the phone and by the edge near it
    const bundle = m && /^app\.[0-9a-f]{12}\.(?:js|css)$/.test(m[1]) && await assets.bundle(m[1]);
    if (bundle) return sendPacked(req, res, bundle, MIME[path.extname(m[1])], 'public, max-age=31536000, immutable');
    const v = get && /^\/vendor\/([\w-]+\.(?:js|css))$/.exec(u.pathname);
    if (v && VENDOR_FILES.has(v[1])) return sendPacked(req, res, await assets.plain(`vendor/${v[1]}`), MIME[path.extname(v[1])], 'public, max-age=604800');
    if (get && u.pathname === '/sw.js') return sendPacked(req, res, await assets.plain('m/sw.js'), MIME['.js'], 'no-cache, no-transform');

    if (req.method === 'POST' && u.pathname === '/pair') {
      const body = await readSmallJson(req);
      await new Promise((r) => setTimeout(r, 400));
      const name = deviceName(req.headers['user-agent']);
      const value = body && auth.pair(body.code, { name });
      log(`[remote] pairing ${value ? 'ok: ' + name : 'refused'}`);
      if (!value) return json(res, 403, { ok: false, error: '配对码不对或已过期，请重新生成一个' });
      res.setHeader('Set-Cookie', `${COOKIE}=${value}; Path=/; Max-Age=${COOKIE_AGE_S}; Secure; HttpOnly; SameSite=Lax`);
      return json(res, 200, { ok: true });
    }

    const device = auth.check(cookieOf(req));
    if (get && u.pathname === '/') {
      if (!device) return sendFile(res, 'm', 'pair.html');
      res.setHeader('Set-Cookie', `${COOKIE}=${cookieOf(req)}; Path=/; Max-Age=${COOKIE_AGE_S}; Secure; HttpOnly; SameSite=Lax`);
      res.setHeader('X-Takt-Page', 'app'); // the service worker keeps this page, never the pairing page
      return sendPacked(req, res, (await assets.app()).html, MIME['.html']);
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
    // a phone that is in may let another one in: also when no computer is on, and for a new icon on the home screen
    if (req.method === 'POST' && u.pathname === '/pair-code') {
      log(`[remote] pairing code asked for by ${device.name}`);
      return json(res, 200, { ok: true, host, ...auth.newCode({ by: device.name }) });
    }
    if (push && u.pathname === '/push') {
      if (get) return json(res, 200, { ok: true, ...push.get(device.id) });
      if (req.method === 'POST') {
        const body = (await readSmallJson(req, 4096)) || {};
        if (body.off) push.drop(device.id);
        else if (!push.set(device.id, body)) return json(res, 400, { ok: false, error: '这个浏览器的推送服务不受支持' });
        const sent = body.test === true && await push.test(device.id);
        return json(res, 200, { ok: true, ...push.get(device.id), sent });
      }
    }
    if (allowedApi(req.method, u)) return forward(req, res, device, u);
    return reply(res, 404, 'not found');
  }

  function upgrade(req, socket, head) {
    socket.on('error', () => {});
    const refuse = (code) => { socket.end(`HTTP/1.1 ${code}\r\nConnection: close\r\n\r\n`); };
    let u;
    try { u = new URL(req.url, origin); } catch { return refuse('400 Bad Request'); }
    if (!rightHost(req) || req.headers.origin !== origin || !WS_PATHS.has(u.pathname)) return refuse('403 Forbidden');
    const device = auth.check(cookieOf(req));
    if (!device) return refuse('401 Unauthorized');
    wss.handleUpgrade(req, socket, head, (ws) => {
      let up = null;
      const waiting = [];
      let alive = true;
      const end = () => { clearInterval(ping); untrack(); try { ws.terminate(); } catch {} try { if (up) up.terminate(); } catch {} };
      const open = (to) => {
        to.searchParams.delete('sshHost'); // only machines the workbench knows by id
        if (to.pathname === '/ws/term') to.searchParams.set('passing', '1');
        up = new WebSocket(`ws://127.0.0.1:${upstreamPort}${to.pathname}?${to.searchParams}`, { perMessageDeflate: false });
        up.on('open', () => waiting.splice(0).forEach((t) => up.send(t)));
        up.on('message', (d) => { if (ws.readyState === WebSocket.OPEN) ws.send(d.toString('utf8')); });
        up.on('close', end);
        up.on('error', end);
      };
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
        if (!up) {
          // connected ahead of time (/ws/ready): the first message says to what
          let to = null;
          try { to = new URL(text, origin); } catch {}
          if (!to || to.origin !== origin || !WS_PATHS.has(to.pathname) || to.pathname === '/ws/ready') return end();
          return open(to);
        }
        if (up.readyState === WebSocket.OPEN) up.send(text);
        else if (waiting.length < 50) waiting.push(text);
      });
      ws.on('close', end);
      ws.on('error', end);
      if (u.pathname !== '/ws/ready') open(u);
    });
  }

  function dropDevice(id) {
    const gone = auth.revoke(id);
    if (push) push.drop(id);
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
  const push = createPhonePush({ file: path.join(cfg.TAKT_HOME, 'remote-push.json'), host, devices: auth.list });
  push.follow({ port: cfg.PORT });
  const gw = createGateway({ host, auth, upstreamPort: cfg.PORT, push });
  gw.server.listen(port, '127.0.0.1', () => console.log(`[remote] https://${host} -> 127.0.0.1:${port}`));
  createAdmin({ host, auth, dropDevice: gw.dropDevice, port: adminPort }).listen(adminPort, '127.0.0.1', () => console.log(`[remote] pairing: http://127.0.0.1:${adminPort}/`));
}

if (require.main === module) main();

module.exports = { createGateway, createAdmin, allowedApi, fileHeaders, deviceName };
