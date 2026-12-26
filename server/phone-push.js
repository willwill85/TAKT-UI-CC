'use strict';

/**
 * Notifications on the paired phones: "Claude waits for you" and "done", as decided by the workbench's state feed
 * (session-state.js, event "note"). Runs in the gateway, which knows the phones. Each phone turns it on for itself.
 *
 * $TAKT_HOME/remote-push.json (0600): this computer's signing key and one subscription per phone.
 */

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { newVapidKeys, cleanSubscription, sendPush } = require('./web-push');

const RETRY_MS = [5000, 30000, 120000];
const MAX_AT_ONCE = 4;
const cut = (s, n) => { const a = Array.from(String(s || '').replace(/\s+/g, ' ').trim()); return a.length > n ? a.slice(0, n - 1).join('') + '…' : a.join(''); };

/** One event -> what the phone shows */
function noteFor(ev, badge) {
  const what = ev.kind === 'asking' ? '等你确认' : '已完成';
  const more = cut(ev.kind === 'asking' ? ev.question : ev.said, 160);
  return {
    title: cut(ev.title || ev.session || 'Claude', 60),
    body: [ev.nodeBadge ? `${what} · ${ev.nodeBadge}` : what, more].filter(Boolean).join('\n'),
    tag: String(ev.key || ''),
    key: String(ev.key || ''),
    badge: Number(badge) || 0,
  };
}

/** Which of the events a phone wants, those waiting for an answer first */
function wantedBy(sub, events) {
  return events.filter((e) => (e.kind === 'asking' ? sub.asking : e.kind === 'done' && sub.done))
    .sort((a, b) => (a.kind === 'asking' ? 0 : 1) - (b.kind === 'asking' ? 0 : 1));
}

function createPhonePush({ file, host, devices, send = sendPush, retryMs = RETRY_MS, log = console.log }) {
  let data = { vapid: null, subs: {} };
  try {
    const o = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (o && o.vapid && o.subs) data = o;
  } catch {}

  function save() {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, file);
  }

  function publicKey() {
    if (!data.vapid) {
      data.vapid = newVapidKeys();
      save();
    }
    return data.vapid.publicKey;
  }

  function get(id) {
    const s = data.subs[id];
    return { publicKey: publicKey(), on: Boolean(s), asking: s ? s.asking : true, done: s ? s.done : true, endpoint: s ? s.endpoint : '' };
  }

  /** null when the subscription is not one of a known push service */
  function set(id, { subscription, asking, done } = {}) {
    const sub = cleanSubscription(subscription);
    if (!sub) return null;
    publicKey();
    data.subs[id] = { ...sub, asking: asking !== false, done: done !== false };
    save();
    return get(id);
  }

  function drop(id) {
    if (!data.subs[id]) return;
    delete data.subs[id];
    save();
  }

  async function deliver(id, note, { urgent = true, tries = retryMs } = {}) {
    for (let i = 0; ; i++) {
      const sub = data.subs[id];
      if (!sub) return false;
      const r = await send({ subscription: sub, payload: note, keys: data.vapid, subject: `https://${host}`, topic: note.tag, urgent });
      if (r.ok) return true;
      if (r.gone) {
        log('[remote] a phone gave up its notifications');
        if (data.subs[id] === sub) drop(id);
        return false;
      }
      // no connection, too many requests or a fault at the service: later again; anything else stays wrong
      const again = r.status === 0 || r.status === 429 || r.status >= 500;
      if (!again || i >= tries.length) {
        log(`[remote] notification not delivered (${r.status || r.error})`);
        return false;
      }
      await new Promise((ok) => setTimeout(ok, tries[i]));
    }
  }

  function onNote({ events = [], needsYou = 0 } = {}) {
    const known = new Set(devices().map((d) => d.id));
    const jobs = [];
    for (const [id, sub] of Object.entries(data.subs)) {
      if (!known.has(id)) {
        drop(id);
        continue;
      }
      for (const ev of wantedBy(sub, events).slice(0, MAX_AT_ONCE)) jobs.push(deliver(id, noteFor(ev, needsYou), { urgent: ev.kind === 'asking' }));
    }
    return Promise.all(jobs);
  }

  const test = (id) => deliver(id, { title: 'TAKT', body: '通知已开启。Claude 等你或做完时会在这里提醒。', tag: 'takt-test', key: '', badge: 0 }, { tries: [] });

  /** Follows the workbench's state feed, for as long as this process runs */
  function follow({ port, retry = 5000 }) {
    let stopped = false;
    let req = null;
    let timer = null;
    const again = () => {
      if (stopped || timer) return;
      timer = setTimeout(() => { timer = null; connect(); }, retry);
    };
    function connect() {
      req = http.get({ host: '127.0.0.1', port, path: '/api/session-state/stream', headers: { host: `127.0.0.1:${port}` } }, (res) => {
        let buf = '';
        res.setEncoding('utf8');
        res.setTimeout(70000, () => res.destroy()); // the feed says something every 20 s
        res.on('data', (d) => {
          buf += d;
          for (let i = buf.indexOf('\n\n'); i >= 0; i = buf.indexOf('\n\n')) {
            const block = buf.slice(0, i);
            buf = buf.slice(i + 2);
            if (!block.startsWith('event: note\n')) continue;
            try { onNote(JSON.parse(block.slice(block.indexOf('data: ') + 6))).catch(() => {}); } catch {}
          }
        });
        res.on('close', again);
      });
      req.on('error', again);
    }
    connect();
    return () => {
      stopped = true;
      clearTimeout(timer);
      if (req) req.destroy();
    };
  }

  return { get, set, drop, test, onNote, follow };
}

module.exports = { createPhonePush, noteFor, wantedBy };
