'use strict';

// Reads the conversations whose Claude is running before anyone opens them, so the conversation view is there at
// once. Driven by the rounds of session-state.js, which already see every session and the size of its transcript:
// a conversation is read once, and again (only what was added) when it changed. One read at a time per node.

const REREAD_MS = 15000; // a conversation being written is caught up at most this often
const RETRY_MS = 60000;
const MAX_SESSIONS = 30;

function createChatPreloader({ warm, keep = () => {}, now = Date.now }) {
  const known = new Map(); // "<nodeId>|<conversation id>" -> { size, state, at, ok }
  const queues = new Map(); // nodeId -> { jobs: Map(key -> session), running }

  function due(rec, x) {
    if (!rec) return true;
    const age = now() - rec.at;
    if (!rec.ok) return age >= RETRY_MS;
    if (rec.state !== x.state) return true; // finished, or asks something
    return rec.size !== x.size && age >= REREAD_MS;
  }

  async function drain(nodeId, q) {
    if (q.running) return;
    q.running = true;
    try {
      while (q.jobs.size) {
        const [key, x] = q.jobs.entries().next().value;
        q.jobs.delete(key);
        let ok = false;
        try { ok = await warm({ ...x, nodeId }); } catch {}
        known.set(key, { size: x.size, state: x.state, at: now(), ok: Boolean(ok) });
      }
    } finally {
      q.running = false;
    }
  }

  /** sessions: [{ tabIds, conversationId, cwd, title, state, size, mtime }] of one node, Claude running in each */
  function onRound({ nodeId, sessions, uiOpen }) {
    const live = new Set(sessions.map((x) => `${nodeId}|${x.conversationId}`));
    for (const k of known.keys()) if (k.startsWith(`${nodeId}|`) && !live.has(k)) known.delete(k);
    const q = queues.get(nodeId) || { jobs: new Map(), running: false };
    queues.set(nodeId, q);
    for (const k of q.jobs.keys()) if (!live.has(k)) q.jobs.delete(k);
    if (!uiOpen) {
      q.jobs.clear();
      return Promise.resolve();
    }
    // tabs that are open first, then what was used last
    const list = sessions.slice()
      .sort((a, b) => (b.tabIds.length ? 1 : 0) - (a.tabIds.length ? 1 : 0) || (b.mtime || 0) - (a.mtime || 0))
      .slice(0, MAX_SESSIONS);
    for (const x of list) {
      const key = `${nodeId}|${x.conversationId}`;
      keep({ ...x, nodeId });
      if (due(known.get(key), x)) q.jobs.set(key, x);
    }
    return drain(nodeId, q);
  }

  return { onRound };
}

module.exports = { createChatPreloader };
