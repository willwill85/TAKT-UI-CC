'use strict';

/**
 * The computers that use this TAKT (role "hub", docs/HUB.md): which are on, and what they bring along: their MCP tools
 * and the state of the file sync. A computer reports every few seconds (hub-client.js); TAKT works the same without any.
 *
 * $TAKT_HOME/computers.json keeps names and when each was last here, so that one that is off is still listed.
 */

const fs = require('node:fs');
const path = require('node:path');

const FRESH_MS = 35000;
const FORGET_MS = 60 * 24 * 3600 * 1000;
const MAX = 20;

function createComputers({ file, now = Date.now }) {
  const all = new Map(); // id -> { id, name, platform, seenAt, status, heal }
  let savedAt = 0;
  try {
    for (const c of JSON.parse(fs.readFileSync(file, 'utf8')).computers) if (c && c.id) all.set(c.id, { ...c, status: null, heal: [] });
  } catch {}

  function save() {
    if (!file) return;
    savedAt = now();
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify({ computers: Array.from(all.values(), ({ id, name, platform, seenAt }) => ({ id, name, platform, seenAt })) }, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch {}
  }

  const on = (c) => now() - c.seenAt < FRESH_MS;

  /** What a computer sends; the answer says which tunnels it should repair */
  function report({ id, name, platform, status, bye } = {}) {
    const key = String(id || '').replace(/[^\w.-]/g, '').slice(0, 64);
    if (!key) return { ok: false, error: 'id' };
    const had = all.get(key);
    const c = { id: key, name: String(name || key).slice(0, 60), platform: String(platform || '').slice(0, 20), seenAt: bye ? now() - FRESH_MS : now(), status: status && typeof status === 'object' ? status : null, heal: [] };
    all.set(key, c);
    for (const x of all.values()) if (now() - x.seenAt > FORGET_MS) all.delete(x.id);
    while (all.size > MAX) all.delete(Array.from(all.values()).sort((a, b) => a.seenAt - b.seenAt)[0].id);
    if (!had || had.name !== c.name || bye || now() - savedAt > 60000) save();
    return { ok: true, heal: had ? had.heal : [] };
  }

  /** The MCP server's status document of the computer that has one running, or null */
  function status() {
    const c = Array.from(all.values()).filter((x) => on(x) && x.status).sort((a, b) => b.seenAt - a.seenAt)[0];
    return c ? c.status : null;
  }

  function askHeal(nodeIds) {
    const c = Array.from(all.values()).find((x) => on(x) && x.status);
    if (!c) return false;
    c.heal = Array.from(new Set([...c.heal, ...nodeIds]));
    return true;
  }

  return {
    report,
    status,
    askHeal,
    list: () => Array.from(all.values(), (c) => ({ id: c.id, name: c.name, platform: c.platform, seenAt: c.seenAt, online: on(c), tools: Boolean(on(c) && c.status) })),
  };
}

module.exports = { createComputers };
