'use strict';

// The end of each conversation as last shown, kept on this computer (compressed, readable by the user only), so
// opening it shows something at once while the node is asked for the current state.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const MAX_FILES = 80;
const MAX_EVENTS = 700;
const MAX_AGE_MS = 30 * 24 * 3600 * 1000;
const V = 1;

/** The newest events, from the start of a turn */
function lastEvents(events) {
  if (events.length <= MAX_EVENTS) return events;
  const tail = events.slice(-MAX_EVENTS);
  const at = tail.findIndex((e) => e.type === 'message.user' || e.type === 'turn.start');
  return at > 0 ? tail.slice(at) : tail;
}

function createSnapshotCache({ dir }) {
  const fileOf = (nodeId, sessionId) => path.join(dir, `${crypto.createHash('sha1').update(`${nodeId}|${sessionId}`).digest('hex')}.gz`);

  function load(nodeId, sessionId) {
    try {
      const f = fileOf(nodeId, sessionId);
      const o = JSON.parse(zlib.gunzipSync(fs.readFileSync(f)).toString('utf8'));
      if (o.v !== V || !Array.isArray(o.events) || !o.events.length) return null;
      return o;
    } catch {
      return null;
    }
  }

  async function save(nodeId, sessionId, { events, model = '', effort = '', contextUsage = null }) {
    if (!sessionId || !events.length) return;
    const f = fileOf(nodeId, sessionId);
    const tmp = `${f}.${process.pid}.tmp`;
    try {
      const raw = JSON.stringify({ v: V, events: lastEvents(events), model, effort, contextUsage });
      const gz = await new Promise((resolve, reject) => zlib.gzip(raw, (err, buf) => (err ? reject(err) : resolve(buf))));
      await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
      await fs.promises.writeFile(tmp, gz, { mode: 0o600 });
      await fs.promises.rename(tmp, f);
    } catch {
      fs.promises.unlink(tmp).catch(() => {});
    }
  }

  async function prune() {
    try {
      const names = (await fs.promises.readdir(dir)).filter((n) => /\.(?:gz|tmp)$/.test(n));
      const files = await Promise.all(names.map(async (n) => ({ f: path.join(dir, n), at: (await fs.promises.stat(path.join(dir, n))).mtimeMs })));
      files.sort((a, b) => b.at - a.at);
      await Promise.all(files.filter((x, i) => i >= MAX_FILES || Date.now() - x.at > MAX_AGE_MS).map((x) => fs.promises.unlink(x.f)));
    } catch {}
  }

  return { load, save, prune };
}

module.exports = { createSnapshotCache, lastEvents };
