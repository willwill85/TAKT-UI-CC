'use strict';
/**
 * TAKT-UI-CC — automatic SSH route per node (direct vs Tailscale) and the shared SSH layer.
 *
 * Every ssh invocation for a node puts sshArgsFor(node) in front of its own options:
 *   - route: when the node currently uses a route other than the one ~/.ssh/config resolves to, the args
 *     re-point the alias: -o HostName=<ip> -o HostKeyAlias=<original host> (known_hosts keeps matching),
 *     plus ProxyJump/ProxyCommand=none when the alias had one. The default route adds nothing.
 *   - { mux: true } (background, non-interactive calls only; never terminals, never -R/-L tunnels): one
 *     reusable ControlMaster connection per node and route, so polling no longer logs in every few seconds.
 *
 * How a route is chosen (every 30 s, on start and on demand):
 *   candidates  ssh -G <sshHost> (cached 10 min) gives hostname/port/proxy. Direct = that hostname unless it is
 *               a Tailscale address; Tailscale = the matching peer of "tailscale status --json". A Tailscale
 *               hostname looks for its direct twin in an alias "<sshHost>-Direct" or a public endpoint of the
 *               peer. nodes.json may override: node.routes = {direct, tailscale}, node.routeMode = auto|direct|tailscale.
 *   probing     TCP connect + time until the server's "SSH-" banner; no login, so no auth-log noise.
 *   score       p50 + 2*(p90-p50) + 1500*loss (+10 s after 2 failures in a row): loss, then jitter, then latency.
 *   switching   only when the other route has >= 5 samples and scores < 0.7x the current one (and the current
 *               one has been in use for 2 min), or the current route failed 2 probes in a row while the other
 *               answers.
 * The choice is persisted to $TAKT_HOME/run/routes.json and $TAKT_HOME/run/route-<nodeId>.args (one ssh arg per
 * line; native-ssh-session.sh reads it before every reconnect, mcp-server reads routes.json for its tunnels).
 * No dependencies; every external command has a timeout and nothing here can reject unhandled.
 */

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const dns = require('node:dns');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');

const ROUTES = ['direct', 'tailscale'];
const MODES = ['auto', 'direct', 'tailscale'];
const ROUTE_LABELS = { direct: '直连', tailscale: 'Tailscale' };

const DEFAULTS = {
  probeIntervalMs: 60000,
  // after a failed probe, look again sooner so a dying route is left quickly
  fastProbeMs: 15000,
  probeTimeoutMs: 4000,
  startDelayMs: 1500,
  maxSamples: 20,
  maxSwitches: 50,
  sshGTtlMs: 10 * 60 * 1000,
  minSamplesToSwitch: 5,
  switchRatio: 0.7,
  failStreak: 2,
  minDwellMs: 2 * 60 * 1000,
  cmdTimeoutMs: 4000,
};

// macOS sun_path is 104 bytes; ssh binds "<ControlPath>.<16 hex>" first, so the path itself must stay <= 86.
const MAX_CONTROL_PATH = 86;
const MUX_PERSIST_S = 120;
const MUX_FAILS_BEFORE_RESET = 2;
// Lines of an .args file that may reach ssh (same list as native-ssh-session.sh)
const ARGS_FILE_OPTION_RE = /^(HostName=[^\s]+|HostKeyAlias=[^\s]+|Port=\d+|ProxyJump=none|ProxyCommand=none)$/;
const SAFE_HOST_RE = /^[A-Za-z0-9._:-]+$/;

// ---------------------------------------------------------------------------------------------------------
// Pure helpers (exported for tests)
// ---------------------------------------------------------------------------------------------------------

function isIPv4(s) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(s || ''));
  return Boolean(m) && m.slice(1).every((x) => Number(x) <= 255);
}

function ipv4Octets(ip) {
  return String(ip).split('.').map(Number);
}

/** 100.64.0.0/10, the CGNAT range Tailscale hands out */
function isTailscaleIp(ip) {
  if (!isIPv4(ip)) return false;
  const [a, b] = ipv4Octets(ip);
  return a === 100 && b >= 64 && b <= 127;
}

function isTailscaleHost(h) {
  const s = String(h || '').toLowerCase().replace(/\.$/, '');
  return isTailscaleIp(s) || s.endsWith('.ts.net');
}

function isPublicIPv4(ip) {
  if (!isIPv4(ip)) return false;
  const [a, b] = ipv4Octets(ip);
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 198 && (b === 18 || b === 19)) return false;
  return true;
}

/** "1.2.3.4:41641" -> "1.2.3.4", "[fd7a::1]:41641" -> "fd7a::1" */
function stripPort(addr) {
  const s = String(addr || '').trim();
  const v6 = /^\[([^\]]+)\]:\d+$/.exec(s);
  if (v6) return v6[1];
  const v4 = /^([^:]+):\d+$/.exec(s);
  return v4 ? v4[1] : s;
}

function sameHost(a, b) {
  return String(a || '').toLowerCase().replace(/\.$/, '') === String(b || '').toLowerCase().replace(/\.$/, '');
}

/** Parses "ssh -G <host>" output (lowercase "key value" lines; the first value of a key wins). */
function parseSshG(text) {
  const kv = {};
  for (const raw of String(text || '').split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const i = line.indexOf(' ');
    const k = (i < 0 ? line : line.slice(0, i)).toLowerCase();
    if (!(k in kv)) kv[k] = i < 0 ? '' : line.slice(i + 1).trim();
  }
  const unset = (v) => (!v || String(v).toLowerCase() === 'none' ? '' : String(v));
  return {
    hostname: kv.hostname || '',
    port: Number(kv.port) || 22,
    user: kv.user || '',
    proxyJump: unset(kv.proxyjump),
    proxyCommand: unset(kv.proxycommand),
    hostKeyAlias: unset(kv.hostkeyalias),
  };
}

/** Host aliases (no wildcards / negations) declared in an ssh config file */
function parseSshConfigAliases(text) {
  const out = [];
  for (const raw of String(text || '').split('\n')) {
    const m = /^\s*Host\s+(.+?)\s*$/i.exec(raw);
    if (!m) continue;
    for (const tok of m[1].replace(/#.*$/, '').split(/\s+/)) {
      const t = tok.replace(/^"|"$/g, '');
      if (t && !/[*?!]/.test(t) && !out.includes(t)) out.push(t);
    }
  }
  return out;
}

function findDirectAlias(aliases, sshHost) {
  const want = String(sshHost || '').replace(/^.*@/, '').toLowerCase() + '-direct';
  return (aliases || []).find((a) => String(a).toLowerCase() === want) || '';
}

/** "tailscale status --json" -> { backendState, running, peers[] } (null when it is not JSON) */
function parseTailscaleStatus(input) {
  let j = input;
  if (typeof input === 'string') {
    try { j = JSON.parse(input); } catch { return null; }
  }
  if (!j || typeof j !== 'object') return null;
  const peers = [];
  for (const p of Object.values(j.Peer || {})) {
    if (!p || typeof p !== 'object') continue;
    const ips = Array.isArray(p.TailscaleIPs) ? p.TailscaleIPs.map(String) : [];
    const dnsName = String(p.DNSName || '');
    peers.push({
      hostName: String(p.HostName || ''),
      dnsName,
      dnsLabel: dnsName.split('.')[0] || '',
      ips,
      ipv4: ips.find(isIPv4) || '',
      online: Boolean(p.Online),
      relay: String(p.Relay || ''),
      curAddr: String(p.CurAddr || ''),
      addrs: (Array.isArray(p.Addrs) ? p.Addrs : []).map(stripPort).filter(Boolean),
    });
  }
  const backendState = String(j.BackendState || '');
  return { backendState, running: backendState === 'Running', peers };
}

/**
 * The tailnet peer that is this node: its Tailscale IP is the ssh -G hostname, or its HostName / first DNS
 * label equals the ssh alias or node id (case-insensitive), or one of its endpoints is the node's direct IP.
 */
function findTailscalePeer(peers, { sshHost = '', nodeId = '', hostname = '', directIp = '' } = {}) {
  const list = Array.isArray(peers) ? peers : [];
  if (hostname) {
    const byIp = list.find((p) => p.ips.includes(String(hostname)));
    if (byIp) return byIp;
  }
  const names = new Set([String(sshHost).replace(/^.*@/, ''), nodeId].map((s) => String(s || '').toLowerCase()).filter(Boolean));
  const byName = list.find((p) => names.has(p.hostName.toLowerCase()) || names.has(p.dnsLabel.toLowerCase()));
  if (byName) return byName;
  if (directIp) {
    const byAddr = list.find((p) => p.addrs.includes(directIp));
    if (byAddr) return byAddr;
  }
  return null;
}

/** nodes.json override for one route: "1.2.3.4", "1.2.3.4:2222", {host, port}; false/"off" disables it */
function parseRouteOverride(v, defaultPort = 22) {
  if (v === false || v === 'off' || v === 'none') return false;
  let host = '';
  let port = defaultPort;
  if (v && typeof v === 'object') {
    host = String(v.host || v.hostName || '').trim();
    port = Number(v.port) || defaultPort;
  } else {
    const s = String(v == null ? '' : v).trim();
    const m = /^\[([^\]]+)\]:(\d+)$/.exec(s) || /^([^:\s]+):(\d+)$/.exec(s);
    host = m ? m[1] : s;
    if (m) port = Number(m[2]);
  }
  if (!host || host.startsWith('-') || !SAFE_HOST_RE.test(host) || !(port > 0 && port < 65536)) return null;
  return { host, port };
}

function normalizeMode(m) {
  return MODES.includes(m) ? m : 'auto';
}

/**
 * Candidates of one node from already-gathered facts (no I/O):
 *   sshG        parsed ssh -G of node.sshHost
 *   peers       parsed tailscale peers (or null when the CLI is missing)
 *   directAlias { alias, sshG } of "<sshHost>-Direct" when the configured host is a Tailscale address
 *   directIp    IPv4 of the configured host when it is a DNS name
 */
function buildCandidates({ node = {}, sshG, peers = null, directAlias = null, directIp = '' } = {}) {
  const ctx = {
    natural: null,
    naturalHost: sshG ? sshG.hostname : '',
    naturalPort: sshG ? sshG.port : 22,
    hostKeyAlias: '',
    proxyJump: sshG ? sshG.proxyJump : '',
    proxyCommand: sshG ? sshG.proxyCommand : '',
    viaProxy: Boolean(sshG && (sshG.proxyJump || sshG.proxyCommand)),
    candidates: {},
    peer: null,
  };
  if (!sshG || !sshG.hostname) return ctx;
  const natHost = sshG.hostname;
  const natPort = sshG.port || 22;
  ctx.hostKeyAlias = sshG.hostKeyAlias || (natPort === 22 ? natHost : '[' + natHost + ']:' + natPort);
  const natIsTs = isTailscaleHost(natHost);
  const dIp = isIPv4(natHost) ? natHost : directIp;
  const peer = peers ? findTailscalePeer(peers, { sshHost: node.sshHost, nodeId: node.id, hostname: natHost, directIp: natIsTs ? '' : dIp }) : null;
  ctx.peer = peer;
  const c = {};
  if (natIsTs) {
    c.tailscale = { route: 'tailscale', host: natHost, port: natPort, source: 'ssh config' };
    const ag = directAlias && directAlias.sshG;
    if (ag && ag.hostname && !isTailscaleHost(ag.hostname)) {
      c.direct = { route: 'direct', host: ag.hostname, port: ag.port || natPort, source: 'ssh config ' + directAlias.alias };
    } else if (peer) {
      const pub = peer.addrs.find(isPublicIPv4);
      if (pub) c.direct = { route: 'direct', host: pub, port: natPort, source: 'tailscale endpoint' };
    }
  } else {
    c.direct = { route: 'direct', host: natHost, port: natPort, source: 'ssh config' };
    if (peer && peer.ipv4) c.tailscale = { route: 'tailscale', host: peer.ipv4, port: natPort, source: 'tailscale ' + (peer.hostName || peer.dnsLabel) };
  }
  const ov = node.routes && typeof node.routes === 'object' ? node.routes : {};
  for (const r of ROUTES) {
    if (!(r in ov)) continue;
    const o = parseRouteOverride(ov[r], natPort);
    if (o === false) delete c[r];
    else if (o) c[r] = { route: r, host: o.host, port: o.port, source: 'nodes.json' };
  }
  if (c.tailscale && peer && (peer.ips.includes(c.tailscale.host) || sameHost(c.tailscale.host, natHost))) {
    c.tailscale.peer = {
      name: peer.hostName || peer.dnsLabel,
      online: peer.online,
      relay: peer.relay,
      curAddr: peer.curAddr,
      relayed: !peer.curAddr && Boolean(peer.relay),
    };
  }
  for (const r of ROUTES) {
    if (c[r] && sameHost(c[r].host, natHost) && c[r].port === natPort) ctx.natural = r;
  }
  ctx.candidates = c;
  return ctx;
}

/** ssh options that make the node's alias use "route" ([] when that is what ~/.ssh/config already does) */
function buildRouteArgs(ctx, route) {
  const c = ctx && ctx.candidates ? ctx.candidates[route] : null;
  if (!c) return [];
  if (sameHost(c.host, ctx.naturalHost) && c.port === ctx.naturalPort) return [];
  const args = ['-o', 'HostName=' + c.host, '-o', 'HostKeyAlias=' + ctx.hostKeyAlias];
  if (c.port !== ctx.naturalPort) args.push('-o', 'Port=' + c.port);
  if (ctx.proxyJump) args.push('-o', 'ProxyJump=none');
  if (ctx.proxyCommand) args.push('-o', 'ProxyCommand=none');
  return args;
}

function percentile(sorted, q) {
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))];
}

function scoreOf(s, { probeTimeoutMs = DEFAULTS.probeTimeoutMs, failStreak = DEFAULTS.failStreak } = {}) {
  if (!s || !s.samples) return Infinity;
  const p50 = s.p50 == null ? probeTimeoutMs : s.p50;
  const p90 = s.p90 == null ? probeTimeoutMs : s.p90;
  return p50 + 2 * (p90 - p50) + 1500 * s.loss + (s.consecFails >= failStreak ? 10000 : 0);
}

/** p50/p90 of the answered probes, loss rate, failure streak and the stability score of a sample list */
function summarizeSamples(samples, opts = {}) {
  const list = Array.isArray(samples) ? samples : [];
  const ok = list.filter((s) => s && s.ok && Number.isFinite(s.ms)).map((s) => s.ms).sort((a, b) => a - b);
  let consecFails = 0;
  for (let i = list.length - 1; i >= 0 && !(list[i] && list[i].ok); i--) consecFails++;
  const last = list.length ? list[list.length - 1] : null;
  let lastErr = null;
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i] && !list[i].ok) { lastErr = list[i]; break; }
  }
  const round = (v) => (v == null ? null : Math.round(v));
  const s = {
    samples: list.length,
    okCount: ok.length,
    p50: round(percentile(ok, 0.5)),
    p90: round(percentile(ok, 0.9)),
    loss: list.length ? (list.length - ok.length) / list.length : 0,
    consecFails,
    lastOk: Boolean(last && last.ok),
    lastAt: last ? last.at : 0,
    lastError: lastErr ? String(lastErr.error || 'failed') : '',
    lastErrorAt: lastErr ? lastErr.at : 0,
  };
  s.score = scoreOf(s, opts);
  return s;
}

/** Auto-mode hysteresis. stats: { route: summary }. Returns { to, reason } or null (stay). */
function decideSwitch({ current, stats, now = Date.now(), lastSwitchAt = 0, opts = {} } = {}) {
  const o = { ...DEFAULTS, ...opts };
  const all = stats || {};
  const cur = all[current];
  if (!cur) return null;
  let best = null;
  for (const r of Object.keys(all)) {
    if (r === current || !all[r]) continue;
    if (!best || all[r].score < all[best].score) best = r;
  }
  if (!best) return null;
  const other = all[best];
  if (cur.consecFails >= o.failStreak && other.lastOk) {
    return { to: best, reason: '当前线路连续 ' + cur.consecFails + ' 次探测失败' };
  }
  if (other.samples >= o.minSamplesToSwitch && other.score < o.switchRatio * cur.score && now - lastSwitchAt >= o.minDwellMs) {
    const fmt = (v) => (Number.isFinite(v) ? String(Math.round(v)) : '∞');
    return { to: best, reason: '评分 ' + fmt(other.score) + ' < ' + o.switchRatio + ' × ' + fmt(cur.score) };
  }
  return null;
}

function formatArgsFile(args) {
  const list = Array.isArray(args) ? args.map(String) : [];
  return list.length ? list.join('\n') + '\n' : '';
}

/** Reads an .args file the way native-ssh-session.sh does: "-o" + an allowed "Key=Value" per pair */
function parseArgsFile(text) {
  const out = [];
  let want = false;
  for (const raw of String(text || '').split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (want) {
      want = false;
      if (ARGS_FILE_OPTION_RE.test(line)) out.push('-o', line);
    } else if (line === '-o') {
      want = true;
    }
  }
  return out;
}

function safeNodeId(id) {
  return String(id || '').replace(/[^a-zA-Z0-9_-]/g, '') || 'node';
}

function argsFilePath(runDir, nodeId) {
  return path.join(runDir, 'route-' + safeNodeId(nodeId) + '.args');
}

/** Short, collision-free ControlPath of a node's background master: <dir>/tb-<id>-<d|t|n>-<hash> */
function muxControlPath({ socketDir, nodeId = '', route = '', target = '' } = {}) {
  const dir = String(socketDir || '/tmp').replace(/\/+$/, '') || '/tmp';
  const id = safeNodeId(nodeId).slice(0, 12);
  const r = route === 'direct' ? 'd' : route === 'tailscale' ? 't' : 'n';
  const h = crypto.createHash('sha1').update(String(nodeId) + '|' + String(target)).digest('hex');
  let p = dir + '/tb-' + id + '-' + r + '-' + h.slice(0, 6);
  if (p.length > MAX_CONTROL_PATH) p = dir + '/tb-' + h.slice(0, 10);
  if (p.length > MAX_CONTROL_PATH) p = '/tmp/tb-' + h.slice(0, 10);
  return p;
}

function controlPathOption(cp) {
  const v = String(cp).replace(/%/g, '%%');
  return 'ControlPath=' + (/\s/.test(v) ? '"' + v + '"' : v);
}

/** argv with the shared-master options replaced by a standalone connection */
function withoutMux(argv) {
  const out = ['-o', 'ControlMaster=no', '-o', 'ControlPath=none'];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '-o' && /^(ControlMaster|ControlPath|ControlPersist)=/i.test(String(argv[i + 1] || ''))) { i++; continue; }
    out.push(argv[i]);
  }
  return out;
}

function muxArgs(cp) {
  return [
    '-o', 'ControlMaster=auto',
    '-o', controlPathOption(cp),
    '-o', 'ControlPersist=' + MUX_PERSIST_S,
    '-o', 'ConnectTimeout=8',
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=3',
    '-o', 'ClearAllForwardings=yes',
  ];
}

// ssh(1) flags that take a value
const SSH_FLAGS_WITH_VALUE = new Set('BbcDEeFIiJLlmOoPpQRSWw'.split(''));

/** Index of the destination in an ssh argv (-1 when there is none) */
function sshDestinationIndex(argv) {
  const a = Array.isArray(argv) ? argv : [];
  for (let i = 0; i < a.length; i++) {
    const s = String(a[i]);
    if (s === '--') return i + 1 < a.length ? i + 1 : -1;
    if (s.length > 1 && s[0] === '-') {
      for (let j = 1; j < s.length; j++) {
        if (SSH_FLAGS_WITH_VALUE.has(s[j])) {
          if (j === s.length - 1) i++;
          break;
        }
      }
      continue;
    }
    return i;
  }
  return -1;
}

/** Values of "-o Name=..." / "-oName=..." / "-o 'Name value'" options in an ssh argv (before the destination) */
function sshOptionValues(argv, name) {
  const a = Array.isArray(argv) ? argv : [];
  const end = sshDestinationIndex(a);
  const lim = end < 0 ? a.length : end;
  const re = new RegExp('^' + name + '\\s*[=\\s]\\s*(.*)$', 'i');
  const out = [];
  for (let i = 0; i < lim; i++) {
    const s = String(a[i]);
    let opt = null;
    if (s === '-o' && i + 1 < lim) opt = String(a[++i]);
    else if (s.startsWith('-o') && s.length > 2) opt = s.slice(2);
    if (opt == null) continue;
    const m = re.exec(opt.trim());
    if (m) out.push(m[1].replace(/^"|"$/g, ''));
  }
  return out;
}

/** argv with "extra" inserted right before the destination */
function insertBeforeDestination(argv, extra) {
  const a = Array.isArray(argv) ? argv.slice() : [];
  if (!extra || !extra.length) return a;
  const i = sshDestinationIndex(a);
  if (i < 0) return a;
  return [...a.slice(0, i), ...extra, ...a.slice(i)];
}

/** Probes one candidate: TCP connect + time until the server's "SSH-" banner; then a polite goodbye. */
function probeSshBanner(host, port = 22, timeoutMs = DEFAULTS.probeTimeoutMs) {
  return new Promise((resolve) => {
    const t0 = process.hrtime.bigint();
    let done = false;
    let buf = '';
    let sock = null;
    let timer = null;
    const finish = (ok, error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      const ms = Number(process.hrtime.bigint() - t0) / 1e6;
      if (sock) {
        if (ok) {
          // Send an identification string before closing, so sshd logs a plain disconnect, not a scan
          try { sock.end('SSH-2.0-TAKT_route_probe\r\n'); } catch {}
          const t = setTimeout(() => { try { sock.destroy(); } catch {} }, 1000);
          if (t && typeof t.unref === 'function') t.unref();
        } else {
          try { sock.destroy(); } catch {}
        }
      }
      resolve({ ok, ms: ok ? Math.round(ms * 10) / 10 : null, error: ok ? '' : String(error || 'failed') });
    };
    timer = setTimeout(() => finish(false, 'timeout'), timeoutMs);
    try {
      sock = net.connect({ host, port: Number(port) || 22 });
    } catch (err) {
      finish(false, (err && (err.code || err.message)) || 'connect failed');
      return;
    }
    sock.on('data', (d) => {
      buf += d.toString('latin1');
      if (/(^|\n)SSH-/.test(buf)) finish(true);
      else if (buf.length > 8192) finish(false, 'no SSH banner');
    });
    sock.on('error', (err) => finish(false, (err && (err.code || err.message)) || 'error'));
    sock.on('close', () => finish(false, 'closed before banner'));
  });
}

function defaultExec(cmd, args, { timeoutMs = DEFAULTS.cmdTimeoutMs, env = null, maxBuffer = 4 * 1024 * 1024 } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = execFile(cmd, args, {
        timeout: timeoutMs,
        killSignal: 'SIGKILL',
        maxBuffer,
        windowsHide: true,
        env: {
          ...process.env,
          PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:' + (process.env.PATH || ''),
          ...(env || {}),
        },
      }, (err, stdout, stderr) => {
        resolve({
          code: err ? (typeof err.code === 'number' ? err.code : -1) : 0,
          stdout: String(stdout || ''),
          stderr: String(stderr || '') || (err ? String(err.message || '') : ''),
          timedOut: Boolean(err && err.killed),
        });
      });
    } catch (err) {
      resolve({ code: -1, stdout: '', stderr: String((err && err.message) || err), timedOut: false });
      return;
    }
    try { if (child && child.stdin) child.stdin.end(); } catch {}
  });
}

async function defaultLookupIPv4(host, timeoutMs = 2000) {
  let t = null;
  try {
    return await Promise.race([
      dns.promises.lookup(host, { family: 4 }).then((r) => (r && r.address) || ''),
      new Promise((resolve) => { t = setTimeout(() => resolve(''), timeoutMs); }),
    ]);
  } catch {
    return '';
  } finally {
    clearTimeout(t);
  }
}

function withTimeout(promise, ms) {
  let t = null;
  return Promise.race([
    Promise.resolve(promise).catch(() => {}),
    new Promise((resolve) => { t = setTimeout(resolve, ms); }),
  ]).finally(() => clearTimeout(t));
}

async function writeFileAtomic(file, text) {
  const tmp = file + '.tmp-' + process.pid + '-' + Math.random().toString(36).slice(2, 8);
  await fsp.writeFile(tmp, text, { mode: 0o600 });
  await fsp.rename(tmp, file);
}

function routeLabel(route, p50, relayed) {
  if (!route) return '';
  return (ROUTE_LABELS[route] || route) + (p50 != null ? ' · ' + p50 + 'ms' : '') + (relayed ? ' · 中继' : '');
}

function sameArgs(a, b) {
  return JSON.stringify(a || []) === JSON.stringify(b || []);
}

function lazyConfig() {
  try { return require('../config'); } catch { return null; }
}
function defaultRunDir() {
  const cfg = lazyConfig();
  return path.join((cfg && cfg.TAKT_HOME) || path.join(os.homedir(), '.takt-ai'), 'run');
}
function defaultSocketDir() {
  const cfg = lazyConfig();
  return (cfg && cfg.SSH_SOCKET_DIR) || path.join(os.homedir(), '.ssh', 'sockets');
}

/** Sanitised entries of a routes.json document (keyed by node id) */
function normalizeRoutesDoc(doc) {
  const out = {};
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return out;
  for (const [id, e] of Object.entries(doc)) {
    if (!e || typeof e !== 'object') continue;
    out[id] = {
      nodeId: id,
      sshHost: String(e.sshHost || ''),
      route: ROUTES.includes(e.route) ? e.route : null,
      hostName: String(e.hostName || ''),
      hostKeyAlias: String(e.hostKeyAlias || ''),
      port: Number(e.port) || 22,
      args: parseArgsFile(formatArgsFile(e.args)),
      since: Number(e.since) || 0,
      mode: normalizeMode(e.mode),
    };
  }
  return out;
}

function lookupEntry(entries, nodeOrHost) {
  if (!nodeOrHost) return { entry: null, nodeId: '', host: '' };
  const list = entries instanceof Map ? Array.from(entries.values()) : Object.values(entries || {});
  if (typeof nodeOrHost === 'object') {
    const e = list.find((x) => x && x.nodeId === nodeOrHost.id) || null;
    const host = String(nodeOrHost.sshHost || '');
    return { entry: e && e.sshHost === host ? e : null, nodeId: String(nodeOrHost.id || host), host };
  }
  const host = String(nodeOrHost);
  const e = list.find((x) => x && x.sshHost === host) || null;
  return { entry: e, nodeId: e ? e.nodeId : host, host };
}

function argsFromEntry(entry, nodeId, host, opts, socketDir) {
  const route = entry && Array.isArray(entry.args) ? entry.args.slice() : [];
  if (!opts || !opts.mux) return route;
  const cp = muxControlPath({
    socketDir,
    nodeId,
    route: entry ? entry.route : '',
    target: host + '|' + (entry ? entry.hostName + '|' + entry.port : ''),
  });
  return [...route, ...muxArgs(cp)];
}

// ---------------------------------------------------------------------------------------------------------
// Runtime
// ---------------------------------------------------------------------------------------------------------

let activeSelector = null;

function createRouteSelector(opts = {}) {
  const o = { ...DEFAULTS };
  for (const k of Object.keys(DEFAULTS)) if (Number.isFinite(opts[k])) o[k] = opts[k];
  const runDir = opts.runDir || defaultRunDir();
  const socketDir = opts.socketDir || defaultSocketDir();
  const loadNodes = typeof opts.loadNodes === 'function' ? opts.loadNodes : () => [];
  const saveNodes = typeof opts.saveNodes === 'function' ? opts.saveNodes : null;
  const exec = typeof opts.exec === 'function' ? opts.exec : defaultExec;
  const probe = typeof opts.probe === 'function' ? opts.probe : probeSshBanner;
  const lookupIPv4 = typeof opts.lookupIPv4 === 'function' ? opts.lookupIPv4 : defaultLookupIPv4;
  const now = typeof opts.now === 'function' ? opts.now : Date.now;
  const log = typeof opts.log === 'function' ? opts.log : (m) => console.log('[' + new Date().toISOString() + '] [route] ' + m);
  const sshConfigPath = opts.sshConfigPath || path.join(os.homedir(), '.ssh', 'config');
  const tailscaleBins = Array.isArray(opts.tailscaleBins) ? opts.tailscaleBins : [
    process.env.TAKT_TAILSCALE_BIN || '',
    '/opt/homebrew/bin/tailscale',
    '/usr/local/bin/tailscale',
    '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
    'tailscale',
  ].filter(Boolean);

  const states = new Map(); // nodeId -> node state (also the source of sshArgsFor)
  const sshGCache = new Map(); // alias -> { at, value }
  let aliasCache = { at: 0, list: [] };
  const ts = { bin: undefined, binAt: 0, status: null, at: 0, error: '' };
  const muxFails = new Map(); // ControlPath -> consecutive failures
  const muxResets = new Map(); // ControlPath -> in-flight cleanup
  let dirty = false;
  let cycle = null;
  let timer = null;
  let startTimer = null;

  function blankState(nodeId, sshHost) {
    return {
      nodeId, sshHost, route: null, args: [], hostName: '', hostKeyAlias: '', port: 22, since: 0, mode: 'auto',
      appliedSshHost: '', samples: {}, switches: [], lastSwitchAt: 0, ctx: null, error: '', lastProbeAt: 0,
    };
  }

  // Last persisted choice: routes keep working right after a restart, before the first probe round
  try {
    const doc = normalizeRoutesDoc(JSON.parse(fs.readFileSync(path.join(runDir, 'routes.json'), 'utf8')));
    for (const e of Object.values(doc)) {
      states.set(e.nodeId, { ...blankState(e.nodeId, e.sshHost), ...e, appliedSshHost: e.sshHost });
    }
  } catch {}

  function stateFor(node) {
    let st = states.get(node.id);
    if (!st) {
      st = blankState(node.id, node.sshHost);
      states.set(node.id, st);
    }
    if (st.sshHost !== node.sshHost) {
      // re-bound to another host: nothing measured so far applies any more
      closeMuxFor(st);
      Object.assign(st, blankState(node.id, node.sshHost), { switches: st.switches });
      dirty = true;
    }
    return st;
  }

  async function sshG(alias) {
    const c = sshGCache.get(alias);
    if (c && now() - c.at < (c.value ? o.sshGTtlMs : 30000)) return c.value;
    let value = null;
    if (alias && !String(alias).startsWith('-')) {
      const r = await exec('ssh', ['-G', alias], { timeoutMs: o.cmdTimeoutMs });
      if (r.code === 0) {
        value = parseSshG(r.stdout);
        if (!value.hostname) value = null;
      }
    }
    sshGCache.set(alias, { at: now(), value });
    return value;
  }

  async function sshAliases() {
    if (aliasCache.at && now() - aliasCache.at < o.sshGTtlMs) return aliasCache.list;
    let list = [];
    try { list = parseSshConfigAliases(await fsp.readFile(sshConfigPath, 'utf8')); } catch {}
    aliasCache = { at: now(), list };
    return list;
  }

  async function findTailscaleBin() {
    for (const b of tailscaleBins) {
      if (b.includes('/')) {
        try { await fsp.access(b, fs.constants.X_OK); return b; } catch {}
      } else {
        const r = await exec(b, ['version'], { timeoutMs: 2000, env: { TAILSCALE_BE_CLI: '1' } });
        if (r.code === 0) return b;
      }
    }
    return '';
  }

  async function refreshTailscale() {
    if (ts.bin === undefined || now() - ts.binAt > 10 * 60 * 1000) {
      ts.bin = await findTailscaleBin();
      ts.binAt = now();
    }
    if (!ts.bin) {
      ts.status = null;
      ts.error = '没有找到 tailscale 命令';
      return null;
    }
    const r = await exec(ts.bin, ['status', '--json'], { timeoutMs: o.cmdTimeoutMs, env: { TAILSCALE_BE_CLI: '1' } });
    const parsed = parseTailscaleStatus(r.stdout);
    if (parsed) {
      ts.status = parsed;
      ts.at = now();
      ts.error = parsed.running ? '' : 'Tailscale ' + (parsed.backendState || '未运行');
    } else {
      ts.error = (String(r.stderr || '').trim().split('\n').pop() || 'tailscale status 失败').slice(0, 160);
      if (now() - ts.at > 2 * o.probeIntervalMs + 60000) ts.status = null;
    }
    return ts.status;
  }

  async function resolveContext(node, tsStatus) {
    const g = await sshG(node.sshHost);
    if (!g) return { error: 'ssh -G ' + node.sshHost + ' 失败', ctx: null };
    let directAlias = null;
    let directIp = '';
    if (isTailscaleHost(g.hostname)) {
      const alias = findDirectAlias(await sshAliases(), node.sshHost);
      if (alias) {
        const ag = await sshG(alias);
        if (ag) directAlias = { alias, sshG: ag };
      }
    } else if (!isIPv4(g.hostname) && tsStatus) {
      directIp = await lookupIPv4(g.hostname);
    }
    const ctx = buildCandidates({ node, sshG: g, peers: tsStatus ? tsStatus.peers : null, directAlias, directIp });
    return { error: '', ctx };
  }

  async function probeCandidate(st, c) {
    const key = c.host + ':' + c.port;
    let bucket = st.samples[c.route];
    if (!bucket || bucket.key !== key) {
      bucket = { key, list: [] };
      st.samples[c.route] = bucket;
    }
    let r;
    try {
      r = await probe(c.host, c.port, o.probeTimeoutMs);
    } catch (err) {
      r = { ok: false, error: String((err && err.message) || err) };
    }
    bucket.list.push({ at: now(), ok: Boolean(r && r.ok), ms: r && r.ok ? Number(r.ms) : null, error: r && !r.ok ? String(r.error || 'failed') : '' });
    if (bucket.list.length > o.maxSamples) bucket.list.splice(0, bucket.list.length - o.maxSamples);
  }

  /** true when the latest probe of any candidate of any node failed */
  function anyRecentFailure() {
    for (const st of states.values()) {
      for (const b of Object.values(st.samples || {})) {
        const last = b && b.list && b.list[b.list.length - 1];
        if (last && !last.ok) return true;
      }
    }
    return false;
  }

  function statsOf(st) {
    const out = {};
    const cands = (st && st.ctx && st.ctx.candidates) || {};
    for (const r of Object.keys(cands)) {
      const b = st.samples[r];
      out[r] = summarizeSamples(b ? b.list : [], o);
    }
    return out;
  }

  function evaluate(st, node) {
    const ctx = st.ctx;
    if (!ctx) return;
    const cands = ctx.candidates;
    const routes = ROUTES.filter((r) => cands[r]);
    if (!routes.length) return;
    const mode = normalizeMode(node.routeMode);
    st.mode = mode;
    const current = st.route && cands[st.route] ? st.route : null;
    let target = current;
    let reason = '';
    if (mode !== 'auto') {
      if (cands[mode]) {
        target = mode;
        reason = '手动选择';
      } else {
        target = current || ctx.natural || routes[0];
      }
    } else if (!current) {
      target = ctx.natural || routes[0];
      reason = '初始';
    } else if (!ctx.viaProxy) {
      // an alias with ProxyJump/ProxyCommand cannot be measured by a direct probe: auto keeps it
      const d = decideSwitch({ current, stats: statsOf(st), now: now(), lastSwitchAt: st.lastSwitchAt, opts: o });
      if (d) {
        target = d.to;
        reason = d.reason;
      }
    }
    applyRoute(st, target, reason);
  }

  function applyRoute(st, route, reason) {
    const ctx = st.ctx;
    const c = ctx && route ? ctx.candidates[route] : null;
    if (!c) return false;
    const args = buildRouteArgs(ctx, route);
    if (st.route === route && sameArgs(st.args, args) && st.appliedSshHost === st.sshHost && st.hostName === c.host && st.port === c.port) return false;
    const oldMux = st.appliedSshHost ? muxPathOf(st) : '';
    const from = st.route;
    if (from && from !== route) {
      st.switches.push({ at: now(), from, to: route, reason: reason || '', mode: st.mode });
      if (st.switches.length > o.maxSwitches) st.switches.splice(0, st.switches.length - o.maxSwitches);
      st.lastSwitchAt = now();
      log(st.nodeId + ' (' + st.sshHost + '): ' + from + ' -> ' + route + ' ' + c.host + ':' + c.port + (reason ? ' (' + reason + ')' : ''));
    }
    if (from !== route || !st.since) st.since = now();
    st.route = route;
    st.args = args;
    st.hostName = c.host;
    st.port = c.port;
    st.hostKeyAlias = ctx.hostKeyAlias;
    st.appliedSshHost = st.sshHost;
    dirty = true;
    const newMux = muxPathOf(st);
    // new background calls already use the new ControlPath; the old master would otherwise linger
    if (oldMux && oldMux !== newMux) closeMuxMaster(oldMux, st.sshHost);
    return true;
  }

  async function refreshNode(node, tsStatus) {
    const st = stateFor(node);
    const { error, ctx } = await resolveContext(node, tsStatus);
    st.error = error;
    if (!ctx) return; // keep the last good choice while ssh -G is unhappy
    st.ctx = ctx;
    for (const r of Object.keys(st.samples)) if (!ctx.candidates[r]) delete st.samples[r];
    await Promise.all(Object.values(ctx.candidates).map((c) => probeCandidate(st, c)));
    st.lastProbeAt = now();
    evaluate(st, node);
  }

  function eligibleNodes() {
    let list = [];
    try { list = loadNodes() || []; } catch {}
    return list.filter((n) => n && n.id && n.sshHost && n.enabled !== false);
  }

  async function persist() {
    if (!dirty) return;
    dirty = false;
    const doc = {};
    for (const st of states.values()) {
      if (!st.appliedSshHost) continue;
      doc[st.nodeId] = {
        sshHost: st.sshHost,
        route: st.route,
        hostName: st.hostName,
        hostKeyAlias: st.hostKeyAlias,
        port: st.port,
        args: st.args,
        since: st.since,
        mode: st.mode,
      };
    }
    try {
      await fsp.mkdir(runDir, { recursive: true });
      await writeFileAtomic(path.join(runDir, 'routes.json'), JSON.stringify(doc, null, 2) + '\n');
      for (const st of states.values()) {
        await writeFileAtomic(argsFilePath(runDir, st.nodeId), formatArgsFile(st.appliedSshHost ? st.args : []));
      }
    } catch (err) {
      dirty = true;
      log('cannot write ' + runDir + ': ' + ((err && err.message) || err));
    }
  }

  async function runCycle() {
    const list = eligibleNodes();
    const ids = new Set(list.map((n) => n.id));
    for (const [id, st] of states) {
      if (ids.has(id)) continue;
      closeMuxFor(st);
      states.delete(id);
      dirty = true;
      fsp.unlink(argsFilePath(runDir, id)).catch(() => {});
    }
    let tsStatus = null;
    try { tsStatus = await refreshTailscale(); } catch {}
    await Promise.all(list.map((n) => refreshNode(n, tsStatus).catch((err) => {
      const st = states.get(n.id);
      if (st) st.error = String((err && err.message) || err);
    })));
    await persist();
  }

  /** One probe round for every node (concurrent callers share it). Never rejects. */
  function refresh() {
    if (!cycle) {
      cycle = runCycle()
        .catch((err) => log('probe round failed: ' + ((err && err.message) || err)))
        .finally(() => { cycle = null; });
    }
    return cycle;
  }

  // --- shared background SSH connections -------------------------------------------------------------

  function muxPathOf(st) {
    return muxControlPath({ socketDir, nodeId: st.nodeId, route: st.route || '', target: st.sshHost + '|' + st.hostName + '|' + st.port });
  }

  function closeMuxFor(st) {
    if (st && st.appliedSshHost) closeMuxMaster(muxPathOf(st), st.sshHost);
  }

  /** ssh -O exit on a background master, then removes its socket. Never rejects. */
  function closeMuxMaster(cp, host) {
    if (!cp) return Promise.resolve();
    if (muxResets.has(cp)) return muxResets.get(cp);
    const job = (async () => {
      try { await fsp.access(cp); } catch { return; }
      await exec('ssh', ['-O', 'exit', '-o', controlPathOption(cp), host || 'localhost'], { timeoutMs: 3000 });
      await fsp.unlink(cp).catch(() => {});
    })()
      .catch(() => {})
      .finally(() => { muxResets.delete(cp); muxFails.delete(cp); });
    muxResets.set(cp, job);
    return job;
  }

  function ownControlPath(argv) {
    const vals = sshOptionValues(argv, 'ControlPath');
    const cp = vals.length ? vals[0].replace(/%%/g, '%') : '';
    return cp && path.basename(cp).startsWith('tb-') ? cp : '';
  }

  /** Bookkeeping after a background (mux) call: two dead-master failures in a row reset the socket. */
  function noteMuxResult(argv, result, timedOut) {
    const cp = ownControlPath(argv);
    if (!cp) return;
    const r = result || {};
    const stderr = String(r.stderr || '');
    // MaxSessions reached on the server: the master is fine, only this session was refused
    const refused = /administratively prohibited|refused by peer|open failed/i.test(stderr);
    const failed = (r.exitCode === 255 && !refused) || Boolean(timedOut);
    if (!failed) {
      muxFails.delete(cp);
      return;
    }
    const n = (muxFails.get(cp) || 0) + 1;
    muxFails.set(cp, n);
    if (n >= MUX_FAILS_BEFORE_RESET) {
      const i = sshDestinationIndex(argv);
      log('background SSH master ' + path.basename(cp) + ' failed ' + n + ' times in a row, resetting it');
      closeMuxMaster(cp, i >= 0 ? String(argv[i]) : '');
    }
  }

  /**
   * Runs an ssh argv through rawRun(cmd, args, timeoutMs) (server.js runCmd): adds the route args when the
   * caller did not, waits for a pending master reset, and counts background-master failures.
   */
  async function runSsh(args, timeoutMs, rawRun) {
    let argv = Array.isArray(args) ? args : [];
    try {
      if (!sshOptionValues(argv, 'HostName').length) {
        const i = sshDestinationIndex(argv);
        const { entry } = i >= 0 ? lookupEntry(states, String(argv[i])) : { entry: null };
        if (entry && entry.appliedSshHost) argv = insertBeforeDestination(argv, entry.args);
      }
    } catch {}
    const cp = ownControlPath(argv);
    if (cp && muxResets.has(cp)) await muxResets.get(cp);
    const t0 = now();
    let r = await rawRun('ssh', argv, timeoutMs);
    if (cp) {
      try { noteMuxResult(argv, r, now() - t0 >= Number(timeoutMs || 0) - 50); } catch {}
      // the shared master refused a new session (sshd MaxSessions): run this call on its own connection
      if (r && r.exitCode === 255 && /administratively prohibited|open failed/i.test(String(r.stderr || ''))) {
        r = await rawRun('ssh', withoutMux(argv), timeoutMs);
      }
    }
    return r;
  }

  // --- public lookups --------------------------------------------------------------------------------

  /** ssh options for a node (object) or ssh host string; { mux: true } adds the shared background connection */
  function sshArgsFor(nodeOrHost, opts2) {
    try {
      const { entry, nodeId, host } = lookupEntry(states, nodeOrHost);
      if (!host) return [];
      const e = entry && entry.appliedSshHost ? entry : null;
      return argsFromEntry(e, nodeId, host, opts2, socketDir);
    } catch {
      return [];
    }
  }

  function argsFileFor(nodeOrId) {
    const id = nodeOrId && typeof nodeOrId === 'object' ? nodeOrId.id : nodeOrId;
    return argsFilePath(runDir, id);
  }

  function statusOf(st, node) {
    const ctx = st && st.sshHost === node.sshHost ? st.ctx : null;
    const stats = ctx ? statsOf(st) : {};
    const applied = Boolean(st && st.appliedSshHost && st.sshHost === node.sshHost);
    const cur = applied && st.route ? stats[st.route] : null;
    const curCand = ctx && applied && st.route ? ctx.candidates[st.route] : null;
    const relayed = Boolean(curCand && curCand.peer && curCand.peer.relayed);
    return {
      nodeId: node.id,
      name: node.name || node.id,
      badge: node.badge || node.id,
      sshHost: node.sshHost || '',
      enabled: node.enabled !== false && Boolean(node.sshHost),
      mode: normalizeMode(node.routeMode),
      route: applied ? st.route : null,
      label: applied ? routeLabel(st.route, cur ? cur.p50 : null, relayed) : '',
      hostName: applied ? st.hostName : '',
      port: applied ? st.port : 22,
      since: applied ? st.since : 0,
      natural: ctx ? ctx.natural : null,
      viaProxy: Boolean(ctx && ctx.viaProxy),
      error: st ? st.error : '',
      lastProbeAt: st ? st.lastProbeAt : 0,
      candidates: ROUTES.filter((r) => ctx && ctx.candidates[r]).map((r) => {
        const c = ctx.candidates[r];
        const s = stats[r];
        return {
          route: r,
          label: ROUTE_LABELS[r],
          host: c.host,
          port: c.port,
          source: c.source,
          current: applied && st.route === r,
          natural: ctx.natural === r,
          samples: s.samples,
          p50: s.p50,
          p90: s.p90,
          loss: Math.round(s.loss * 1000) / 1000,
          consecFails: s.consecFails,
          lastOk: s.lastOk,
          lastAt: s.lastAt,
          lastError: s.lastError,
          lastErrorAt: s.lastErrorAt,
          score: Number.isFinite(s.score) ? Math.round(s.score) : null,
          tailscale: c.peer || null,
        };
      }),
      switches: st ? st.switches.slice().reverse() : [],
    };
  }

  /** Everything the route API and the node dialog show */
  function snapshot() {
    let list = [];
    try { list = loadNodes() || []; } catch {}
    return {
      tailscale: {
        available: Boolean(ts.bin),
        running: Boolean(ts.status && ts.status.running),
        backendState: ts.status ? ts.status.backendState : '',
        error: ts.error,
      },
      probeIntervalMs: o.probeIntervalMs,
      nodes: list.filter((n) => n && n.id).map((n) => statusOf(states.get(n.id), n)),
    };
  }

  /** Compact { nodeId: { route, label, p50, relayed, mode } } for the status bar poll */
  function statusMap() {
    const out = {};
    for (const n of snapshot().nodes) {
      if (!n.route) continue;
      const c = n.candidates.find((x) => x.route === n.route);
      out[n.nodeId] = { route: n.route, label: n.label, p50: c ? c.p50 : null, relayed: Boolean(c && c.tailscale && c.tailscale.relayed), mode: n.mode };
    }
    return out;
  }

  /** Sets nodes.json routeMode of a node and applies it at once */
  async function setMode(nodeId, mode) {
    if (!MODES.includes(mode)) throw new Error('mode 只能是 auto / direct / tailscale');
    const list = loadNodes() || [];
    const node = list.find((n) => n && n.id === nodeId);
    if (!node) throw new Error('没有这个节点: ' + nodeId);
    node.routeMode = mode;
    if (saveNodes) saveNodes(list);
    const st = states.get(nodeId);
    if (st && st.ctx && st.sshHost === node.sshHost) {
      evaluate(st, node);
      await persist();
    } else {
      await withTimeout(refresh(), o.probeTimeoutMs + 5000);
    }
  }

  /** GET/POST /api/routes. Returns true when it answered the request. */
  async function handleApi(req, res, u, { readJsonBody, sendJson }) {
    if (!u || u.pathname !== '/api/routes') return false;
    if (req.method === 'GET') {
      if (u.searchParams.get('probe') === '1') await withTimeout(refresh(), o.probeTimeoutMs + 5000);
      sendJson(res, 200, { ok: true, ...snapshot() });
      return true;
    }
    if (req.method === 'POST') {
      let body = {};
      try { body = (await readJsonBody(req)) || {}; } catch {}
      try {
        const nodeId = String(body.nodeId || '').trim();
        if (body.mode !== undefined) await setMode(nodeId, String(body.mode));
        if (body.probe) await withTimeout(refresh(), o.probeTimeoutMs + 5000);
        sendJson(res, 200, { ok: true, ...snapshot() });
      } catch (err) {
        sendJson(res, 400, { ok: false, error: String((err && err.message) || err) });
      }
      return true;
    }
    sendJson(res, 405, { ok: false, error: 'GET 或 POST' });
    return true;
  }

  function start() {
    if (timer) return api;
    activeSelector = api;
    // self-scheduling loop: normal pace, faster right after a failed probe
    const schedule = (delay) => {
      timer = setTimeout(async () => {
        await refresh();
        if (timer !== null) schedule(anyRecentFailure() ? o.fastProbeMs : o.probeIntervalMs);
      }, delay);
      if (timer && typeof timer.unref === 'function') timer.unref();
    };
    startTimer = setTimeout(() => { refresh(); }, o.startDelayMs);
    if (startTimer && typeof startTimer.unref === 'function') startTimer.unref();
    schedule(o.probeIntervalMs);
    return api;
  }

  function stop() {
    clearTimeout(startTimer);
    clearTimeout(timer);
    startTimer = null;
    timer = null;
    if (activeSelector === api) activeSelector = null;
  }

  const api = {
    start,
    stop,
    refresh,
    sshArgsFor,
    argsFileFor,
    runSsh,
    noteMuxResult,
    closeMuxMaster,
    snapshot,
    statusMap,
    setMode,
    handleApi,
  };
  return api;
}

// ---------------------------------------------------------------------------------------------------------
// Process-wide entry points
// ---------------------------------------------------------------------------------------------------------

let fileCache = { file: '', mtimeMs: -1, size: -1, entries: {} };

/** Entries of a routes.json file, re-read only when its mtime/size change */
function readRoutesFile(file) {
  try {
    const st = fs.statSync(file);
    if (fileCache.file === file && fileCache.mtimeMs === st.mtimeMs && fileCache.size === st.size) return fileCache.entries;
    const entries = normalizeRoutesDoc(JSON.parse(fs.readFileSync(file, 'utf8')));
    fileCache = { file, mtimeMs: st.mtimeMs, size: st.size, entries };
    return entries;
  } catch {
    return {};
  }
}

/**
 * ssh options for a node (object with id + sshHost) or an ssh host string. Uses the running selector of
 * this process; elsewhere (mcp-server) it reads $TAKT_HOME/run/routes.json.
 */
function sshArgsFor(nodeOrHost, opts, { routesFile = '', socketDir = '' } = {}) {
  if (activeSelector && !routesFile) return activeSelector.sshArgsFor(nodeOrHost, opts);
  try {
    const entries = readRoutesFile(routesFile || path.join(defaultRunDir(), 'routes.json'));
    const { entry, nodeId, host } = lookupEntry(entries, nodeOrHost);
    if (!host) return [];
    return argsFromEntry(entry, nodeId, host, opts, socketDir || defaultSocketDir());
  } catch {
    return [];
  }
}

module.exports = {
  createRouteSelector,
  sshArgsFor,
  // pure helpers (tests, mcp-server)
  ROUTES,
  MODES,
  ROUTE_LABELS,
  DEFAULTS,
  MAX_CONTROL_PATH,
  isIPv4,
  isTailscaleIp,
  isTailscaleHost,
  isPublicIPv4,
  parseSshG,
  parseSshConfigAliases,
  findDirectAlias,
  parseTailscaleStatus,
  findTailscalePeer,
  parseRouteOverride,
  buildCandidates,
  buildRouteArgs,
  summarizeSamples,
  scoreOf,
  decideSwitch,
  formatArgsFile,
  parseArgsFile,
  argsFilePath,
  muxControlPath,
  muxArgs,
  sshDestinationIndex,
  sshOptionValues,
  insertBeforeDestination,
  probeSshBanner,
  readRoutesFile,
  routeLabel,
};
