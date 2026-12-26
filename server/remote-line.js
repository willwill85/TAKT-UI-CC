'use strict';

/**
 * Runs cloudflared for the phone page and takes its connections to Cloudflare over one of your servers.
 *
 * Useful when this computer's own way to Cloudflare is slow or shaky (a proxy, a far entry point) while a server with a
 * good line is near. Each connection is one `ssh -W <cloudflare> <server>`: TLS is still between cloudflared here and
 * Cloudflare, the server passes on bytes it cannot read, holds no credentials and opens no port.
 *
 * When the server cannot be reached, connections go to Cloudflare directly, and move back once it answers again.
 * Set up with: bash scripts/remote-access.sh via <server>  ("via" in remote.json)
 */

const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { argsFilePath, parseArgsFile } = require('./route-selector');

const EDGE = [['region1.v2.argotunnel.com', 7844], ['region2.v2.argotunnel.com', 7844]]; // resolved by the server

/** The server "via" names (node id, badge or ssh host) and the ssh arguments of the route it uses at the moment */
function sshTarget(via, { nodesFile, runDir }) {
  let nodes = [];
  try {
    const all = JSON.parse(fs.readFileSync(nodesFile, 'utf8'));
    nodes = Array.isArray(all) ? all : all.nodes || [];
  } catch {}
  const node = nodes.find((n) => n && n.sshHost && [n.id, n.badge, n.sshHost].includes(via));
  const host = node ? node.sshHost : via;
  if (!/^[A-Za-z0-9][A-Za-z0-9._@-]*$/.test(host)) throw new Error(`not an ssh host: ${host}`);
  let route = [];
  if (node) try { route = parseArgsFile(fs.readFileSync(argsFilePath(runDir, node.id), 'utf8')); } catch {}
  return { host, route };
}

/**
 * One local port per edge address. Every connection to it goes over dial(), or directly while that fails.
 * dial(host, port) -> child process whose stdin and stdout are the connection.
 */
function createLine({ dial, edge = EDGE, log = () => {}, retryMs = 2 * 60 * 1000, stepMs = 20 * 1000, answerMs = 12 * 1000 }) {
  let badUntil = 0;
  const direct = new Set();
  let probing = null;

  function open(client, [host, port]) {
    client.on('error', () => {});
    client.setNoDelay(true);
    if (Date.now() < badUntil) return openDirect(client, host, port, []);
    const child = dial(host, port);
    const early = []; // what cloudflared said before the server answered: said again when going directly
    let answered = false;
    let over = false;
    const fail = (why) => {
      if (over) return;
      over = true;
      clearTimeout(timer);
      child.kill();
      if (answered || client.destroyed) return client.destroy();
      badUntil = Date.now() + retryMs;
      log(`the server does not pass on the connection (${why}); going to Cloudflare directly`);
      client.removeListener('data', toChild);
      openDirect(client, host, port, early);
    };
    const toChild = (d) => {
      if (!answered) early.push(d);
      if (!child.stdin.write(d)) { client.pause(); child.stdin.once('drain', () => client.resume()); }
    };
    const timer = setTimeout(() => fail('no answer'), answerMs);
    client.on('data', toChild);
    child.stdin.on('error', () => {});
    child.on('error', (e) => fail(e.message));
    child.on('close', (code) => fail(`ssh ended with ${code}`));
    child.stdout.on('data', (d) => {
      if (over) return;
      if (!answered) { answered = true; early.length = 0; clearTimeout(timer); }
      if (!client.write(d)) { child.stdout.pause(); client.once('drain', () => child.stdout.resume()); }
    });
    client.on('close', () => { if (!over) { over = true; clearTimeout(timer); child.kill(); } });
  }

  function openDirect(client, host, port, early) {
    const up = net.connect(port, host);
    up.setNoDelay(true);
    for (const d of early) up.write(d);
    up.on('error', () => client.destroy());
    client.pipe(up).pipe(client);
    client.on('close', () => { direct.delete(client); up.destroy(); });
    up.on('close', () => client.destroy());
    direct.add(client);
  }

  /** Does the server reach Cloudflare again? ssh stays open then; the edge says nothing until spoken to */
  function probe() {
    return new Promise((resolve) => {
      const child = dial(edge[0][0], edge[0][1]);
      const done = (ok) => { clearTimeout(t); child.kill(); resolve(ok); };
      const t = setTimeout(() => done(true), Math.min(answerMs, 8000));
      child.stdin.on('error', () => {});
      child.on('error', () => done(false));
      child.on('close', () => done(false));
    });
  }

  async function goBack() {
    if (probing || !direct.size || Date.now() < badUntil) return;
    probing = probe();
    const ok = await probing;
    if (ok) {
      log('the server passes on connections again');
      for (const c of Array.from(direct)) { // one at a time: the page stays reachable
        c.destroy();
        await new Promise((r) => setTimeout(r, stepMs));
        if (Date.now() < badUntil) break;
      }
    } else {
      badUntil = Date.now() + retryMs;
    }
    probing = null;
  }
  const timer = setInterval(goBack, Math.max(50, retryMs / 4));

  const servers = [];
  return {
    // cloudflared keeps one connection per address and wants four of them for two regions
    listen: () => Promise.all([...edge, ...edge].map((to) => new Promise((resolve, reject) => {
      const s = net.createServer((c) => open(c, to));
      servers.push(s);
      s.on('error', reject);
      s.listen(0, '127.0.0.1', () => resolve(`127.0.0.1:${s.address().port}`));
    }))),
    direct: () => direct.size,
    close: () => { clearInterval(timer); for (const s of servers) s.close(); },
  };
}

async function main() {
  const cfg = require('../config');
  const [cloudflared, tunnelConf] = process.argv.slice(2);
  const via = String(JSON.parse(fs.readFileSync(path.join(cfg.TAKT_HOME, 'remote.json'), 'utf8')).via || '');
  const log = (m) => console.log(`[line] ${m}`);
  if (!cloudflared || !tunnelConf || !via) throw new Error('usage: remote-line.js <cloudflared> <tunnel config>, with "via" in remote.json');
  const where = { nodesFile: cfg.NODES_FILE, runDir: path.join(cfg.TAKT_HOME, 'run') };
  const line = createLine({
    log,
    dial: (host, port) => {
      const { host: server, route } = sshTarget(via, where); // each time: the route can change
      return spawn('ssh', [...route, '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', '-o', 'ControlPath=none', '-o', 'ServerAliveInterval=5', '-o', 'ServerAliveCountMax=3',
        '-W', `${host}:${port}`, server], { stdio: ['pipe', 'pipe', 'ignore'] });
    },
  });
  const ports = await line.listen();
  log(`to Cloudflare over ${via}`);
  const child = spawn(cloudflared, ['tunnel', '--no-autoupdate', ...ports.flatMap((p) => ['--edge', p]), '--config', tunnelConf, 'run'], { stdio: 'inherit' });
  for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => child.kill(sig));
  child.on('error', (e) => { console.error(`[line] ${e.message}`); process.exit(1); });
  child.on('exit', (code) => process.exit(code || 0));
}

if (require.main === module) main().catch((e) => { console.error(`[line] ${e.message}`); process.exit(1); });

module.exports = { createLine, sshTarget };
