'use strict';

const http = require('node:http');

/**
 * Follows what the workbench wants to notify about ("note" events of /api/session-state/stream) and connects again
 * whenever that ends. target: where the workbench is, as http.get options. Returns stop().
 */
function followNotes(target, onNote, { retry = 5000 } = {}) {
  let stopped = false;
  let req = null;
  let timer = null;
  const again = () => {
    if (stopped || timer) return;
    timer = setTimeout(() => { timer = null; connect(); }, retry);
  };
  function connect() {
    req = http.get({ path: '/api/session-state/stream', ...target }, (res) => {
      let buf = '';
      res.setEncoding('utf8');
      res.setTimeout(70000, () => res.destroy()); // the feed says something every 20 s
      res.on('data', (d) => {
        buf += d;
        for (let i = buf.indexOf('\n\n'); i >= 0; i = buf.indexOf('\n\n')) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          if (!block.startsWith('event: note\n')) continue;
          try { Promise.resolve(onNote(JSON.parse(block.slice(block.indexOf('data: ') + 6)))).catch(() => {}); } catch {}
        }
      });
      res.on('error', () => {});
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

module.exports = { followNotes };
