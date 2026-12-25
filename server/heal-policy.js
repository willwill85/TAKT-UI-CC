'use strict';
/**
 * MCP tunnel health per node and when a node may be healed. Pure functions, shared by mcp-server/server.js
 * (its watchdog) and server/server.js (/api/heal, /api/status). A heal rebuilds one node's reverse tunnel and
 * drops every MCP call in flight on that node, so it only ever happens to a node whose own tunnel failed.
 */

const HEAL_DEFAULTS = {
  // a live tunnel master whose MCP ping fails counts as broken after this many failed probes in a row ...
  settleFails: 4,
  // ... spanning at least this long (one slow ping over a jittery link is not a failure)
  settleMs: 60000,
  // never heal one node more often than this, whoever asks
  minHealGapMs: 60000,
  // automatic heals back off: 30 s, 1 min, 2 min, ... up to 10 min while the node keeps failing
  backoffBaseMs: 30000,
  backoffMaxMs: 10 * 60000,
};

function opts(o) {
  return { ...HEAL_DEFAULTS, ...(o || {}) };
}

function blankNodeHealth() {
  return {
    lastProbeAt: 0,
    lastOkAt: 0,
    masterAlive: null, // the node's tunnel ControlMaster answers "ssh -O check" (local, no network)
    reachable: null, // the probe reached the node over SSH
    pingOk: null, // the node reached this MCP server through the tunnel
    fails: 0,
    firstFailAt: 0,
    lastHealAt: 0,
    healsInRow: 0,
    nextAutoHealAt: 0,
    lastHealOk: null,
    lastHealError: '',
  };
}

/** State after one probe. obs: { masterAlive, reachable, pingOk } */
function noteProbe(prev, obs, now = Date.now()) {
  const s = { ...blankNodeHealth(), ...(prev || {}) };
  const o = obs || {};
  s.lastProbeAt = now;
  s.masterAlive = o.masterAlive == null ? null : Boolean(o.masterAlive);
  s.reachable = Boolean(o.reachable);
  s.pingOk = Boolean(o.pingOk);
  const healthy = s.masterAlive !== false && s.reachable && s.pingOk;
  if (healthy) {
    s.fails = 0;
    s.firstFailAt = 0;
    s.lastOkAt = now;
    s.healsInRow = 0;
    s.nextAutoHealAt = 0;
  } else {
    s.fails += 1;
    if (!s.firstFailAt) s.firstFailAt = now;
  }
  return s;
}

/**
 * 'unknown' (not probed yet), 'ok', 'degraded' (failing, not settled yet), 'failed' (heal it) or
 * 'unreachable' (the node itself cannot be reached: a heal cannot help, the tunnel recovers with the link)
 */
function tunnelStatus(state, now = Date.now(), o) {
  const c = opts(o);
  const s = state || blankNodeHealth();
  if (!s.lastProbeAt) return 'unknown';
  if (s.fails === 0) return 'ok';
  if (!s.reachable) return s.masterAlive === false ? 'failed' : 'unreachable';
  if (s.masterAlive === false) return 'failed';
  if (s.fails >= c.settleFails && now - s.firstFailAt >= c.settleMs) return 'failed';
  return 'degraded';
}

function healBackoffMs(healsInRow, o) {
  const c = opts(o);
  const n = Math.max(1, Number(healsInRow) || 1);
  return Math.min(c.backoffMaxMs, c.backoffBaseMs * 2 ** (n - 1));
}

/** The watchdog's own decision: { heal, reason } */
function shouldAutoHeal(state, now = Date.now(), o) {
  const c = opts(o);
  const s = state || blankNodeHealth();
  const st = tunnelStatus(s, now, c);
  if (st !== 'failed') return { heal: false, reason: st };
  if (!s.reachable) return { heal: false, reason: 'unreachable' };
  if (s.lastHealAt && now - s.lastHealAt < c.minHealGapMs) return { heal: false, reason: 'healed recently' };
  if (now < s.nextAutoHealAt) return { heal: false, reason: 'backoff' };
  return {
    heal: true,
    reason: s.masterAlive === false
      ? 'tunnel master is gone'
      : 'MCP ping failed ' + s.fails + 'x over ' + Math.round((now - s.firstFailAt) / 1000) + ' s',
  };
}

/**
 * A heal somebody asked for (the heal button, a node that was just saved). Skips the settle time and the
 * backoff, but never touches a healthy tunnel, a node that cannot be reached while its tunnel is still up,
 * or a node healed less than minHealGapMs ago.
 */
function shouldHealOnRequest(state, now = Date.now(), o) {
  const c = opts(o);
  const s = state || blankNodeHealth();
  if (s.lastHealAt && now - s.lastHealAt < c.minHealGapMs) return { heal: false, reason: 'healed recently' };
  const st = tunnelStatus(s, now, c);
  if (st === 'ok') return { heal: false, reason: 'healthy' };
  if (st === 'unreachable') return { heal: false, reason: 'unreachable' };
  return { heal: true, reason: st === 'unknown' ? 'no tunnel yet' : 'requested (' + st + ')' };
}

function noteHeal(prev, now = Date.now(), result, o) {
  const s = { ...blankNodeHealth(), ...(prev || {}) };
  const r = result || {};
  s.lastHealAt = now;
  s.healsInRow += 1;
  s.nextAutoHealAt = now + healBackoffMs(s.healsInRow, o);
  s.lastHealOk = r.ok == null ? null : Boolean(r.ok);
  s.lastHealError = r.ok ? '' : String(r.error || '');
  return s;
}

/** Whether the UI should ask for a heal of this node: the tunnel failed and a heal can help */
function needsHeal(state, now = Date.now(), o) {
  const s = state || blankNodeHealth();
  return tunnelStatus(s, now, o) === 'failed' && s.reachable !== false;
}

/** "a,b , c" / ['a','b'] -> unique non-empty ids */
function parseNodeList(v) {
  const raw = Array.isArray(v) ? v : String(v == null ? '' : v).split(',');
  const out = [];
  for (const x of raw) {
    const id = String(x == null ? '' : x).trim();
    if (id && !out.includes(id)) out.push(id);
  }
  return out;
}

/** At most one heal request per node per minGapMs, whatever the callers do */
function createHealGate({ minGapMs = HEAL_DEFAULTS.minHealGapMs, now = Date.now } = {}) {
  const last = new Map();
  return {
    /** ids allowed now (and marked as used) */
    take(ids) {
      const t = now();
      const out = [];
      for (const id of parseNodeList(ids)) {
        if (!last.has(id) || t - last.get(id) >= minGapMs) {
          last.set(id, t);
          out.push(id);
        }
      }
      return out;
    },
    lastAt: (id) => last.get(id) || 0,
  };
}

module.exports = {
  HEAL_DEFAULTS,
  blankNodeHealth,
  noteProbe,
  tunnelStatus,
  healBackoffMs,
  shouldAutoHeal,
  shouldHealOnRequest,
  noteHeal,
  needsHeal,
  parseNodeList,
  createHealGate,
};
