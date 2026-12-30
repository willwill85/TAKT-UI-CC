'use strict';

/**
 * Keeps this computer's MCP server (mcp-server/server.js) running and asks it to repair its tunnels. Used by the
 * workbench, and by hub-client.js where the workbench runs on a server.
 */

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { parseNodeList } = require('./heal-policy');

const INTERVAL_MS = 10000;
const STATUS_TIMEOUT_MS = 4000;
const SPAWN_AFTER_FAILURES = 3;

// true when something accepts connections on host:port. Only a refused connection counts as "nothing
// listens"; a timeout or any other error is treated as "maybe busy" so it can never lead to a second spawn.
function isTcpPortListening(port, host = '127.0.0.1', timeoutMs = 1500) {
  return new Promise((resolve) => {
    let settled = false;
    const sock = net.connect({ port, host });
    const finish = (listening) => {
      if (settled) return;
      settled = true;
      try { sock.destroy(); } catch {}
      resolve(listening);
    };
    sock.setTimeout(timeoutMs, () => finish(true));
    sock.once('connect', () => finish(true));
    sock.once('error', (err) => finish(!(err && err.code === 'ECONNREFUSED')));
  });
}

function createMcpSupervisor({ url, host = '127.0.0.1', port, script, logDir, onStatus = () => {}, log = (msg) => console.log(`[${new Date().toISOString()}] [mcp-supervisor] ${msg}`) }) {
  // the MCP server binds MCP_HOST; wildcard binds are reachable on loopback
  const probeHost = ['', '0.0.0.0', '::'].includes(String(host || '')) ? '127.0.0.1' : host;
  let busy = false;
  let failures = 0;

  function spawnServer(reason) {
    if (!fs.existsSync(script)) {
      log(`cannot start MCP server: ${script} not found`);
      return;
    }
    let logFd = null;
    try {
      fs.mkdirSync(logDir, { recursive: true });
      logFd = fs.openSync(path.join(logDir, 'mcp-server.log'), 'a');
    } catch {}
    try {
      const out = logFd === null ? 'ignore' : logFd;
      const child = spawn(process.execPath, [script, '--http'], { detached: true, stdio: ['ignore', out, out], env: { ...process.env } });
      child.on('error', (err) => log(`MCP server spawn failed: ${err.message}`));
      child.unref();
      log(`started MCP server (pid ${child.pid || '?'}) on :${port}: ${reason}`);
    } catch (err) {
      log(`MCP server spawn failed: ${err && err.message}`);
    } finally {
      if (logFd !== null) {
        try { fs.closeSync(logFd); } catch {}
      }
    }
  }

  // immediate: skip the consecutive-failure count (user pressed "heal"); the port check still applies.
  async function ensure({ immediate = false } = {}) {
    if (busy) return;
    busy = true;
    try {
      let alive = false;
      let st = null;
      try {
        const res = await fetch(`${url}/system-status`, { signal: AbortSignal.timeout(STATUS_TIMEOUT_MS) });
        if (res.ok) {
          alive = true;
          st = await res.json().catch(() => null);
        }
      } catch {}

      if (alive) {
        // liveness only: tunnels are healed by the MCP server's own watchdog, one failing node at a time
        failures = 0;
        if (st) onStatus(st);
        return;
      }

      failures += 1;
      if (!immediate && failures < SPAWN_AFTER_FAILURES) return;
      if (await isTcpPortListening(port, probeHost)) {
        // Up but slow (or hung): starting another copy would only fight over the port and the tunnels
        if (failures === SPAWN_AFTER_FAILURES) log(`/system-status failed ${failures}x but :${port} is listening; not starting another MCP server`);
        return;
      }
      const n = failures;
      failures = 0;
      spawnServer(immediate ? 'requested by heal' : `/system-status failed ${n}x and nothing listens on :${port}`);
    } catch {} finally {
      busy = false;
    }
  }

  // POST /system-heal?nodes=<id,id>: the MCP watchdog heals those nodes, and only the ones whose tunnel is not
  // healthy (it probes first and keeps at least a minute between two heals of one node). Resolves the MCP
  // server's status document, or null.
  async function heal(nodeIds, { timeoutMs = 60000 } = {}) {
    const ids = parseNodeList(nodeIds);
    if (!ids.length) return null;
    const res = await fetch(`${url}/system-heal?nodes=${ids.map(encodeURIComponent).join(',')}`, { method: 'POST', signal: AbortSignal.timeout(timeoutMs) });
    return res.ok ? res.json().catch(() => null) : null;
  }

  function start() {
    const timer = setInterval(() => { ensure().catch(() => {}); }, INTERVAL_MS);
    ensure().catch(() => {});
    return () => clearInterval(timer);
  }

  return { ensure, heal, start, log };
}

module.exports = { createMcpSupervisor, isTcpPortListening };
