'use strict';

/**
 * What a machine and the TAKT in Cloudflare say to each other over the machine's one WebSocket (docs/CLOUD.md).
 * Used on both sides: server/cloud-link.js and cloud/src.
 *
 *   text  "{...}"          control, { t, id, ... }
 *   text  "m<id>:<text>"   a message of a relayed WebSocket (terminal, conversation)
 *   bytes <id: 4> <data>   a piece of a request's or an answer's body
 *
 * To the machine:   req { method, path, headers, body?, more? } · end · stop · ack { n } · ws { path } · bye · config
 * From the machine: all { status, headers, text } · head { status, headers } · end · fail { error } · ack { n } · bye ·
 *                   note · tree · rtt. ids are chosen in the cloud. "ping"/"pong" are plain text.
 *
 * A sender stops after WINDOW bytes until the other side says it has passed them on, so that a slow phone never
 * fills the memory in between.
 */

const CHUNK = 256 * 1024;
const WINDOW = 1024 * 1024;
const ACK_EVERY = 256 * 1024;

const packMsg = (id, text) => `m${id.toString(36)}:${text}`;

function parseText(s) {
  if (s[0] === 'm') {
    const i = s.indexOf(':');
    const id = i > 0 ? parseInt(s.slice(1, i), 36) : NaN;
    return Number.isFinite(id) ? { t: 'msg', id, data: s.slice(i + 1) } : null;
  }
  try {
    const o = JSON.parse(s);
    return o && typeof o === 'object' && typeof o.t === 'string' && o.t !== 'msg' ? o : null;
  } catch {
    return null;
  }
}

function packData(id, bytes) {
  const out = new Uint8Array(4 + bytes.length);
  new DataView(out.buffer).setUint32(0, id);
  out.set(bytes, 4);
  return out;
}

function parseData(data) {
  const b = data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  if (b.length < 4) return null;
  return { id: new DataView(b.buffer, b.byteOffset, 4).getUint32(0), bytes: b.subarray(4) };
}

/** A body in pieces of at most CHUNK */
function* pieces(bytes) {
  for (let i = 0; i < bytes.length; i += CHUNK) yield bytes.subarray(i, i + CHUNK);
}

/** The sender's side of WINDOW */
function createCredit() {
  let open = 0;
  let wake = null;
  return {
    sent(n) { open += n; return open < WINDOW; },
    ack(n) {
      open = Math.max(0, open - (Number(n) || 0));
      if (open < WINDOW && wake) { const w = wake; wake = null; w(); }
    },
    full: () => open >= WINDOW,
    room: () => (open < WINDOW ? Promise.resolve() : new Promise((ok) => { wake = ok; })),
    release() { open = 0; if (wake) { const w = wake; wake = null; w(); } },
  };
}

/** The receiver's side: call it with what was passed on, it says when to tell */
function createAcks(tell) {
  let n = 0;
  return (bytes) => {
    n += bytes;
    if (n < ACK_EVERY) return;
    const told = n;
    n = 0;
    tell(told);
  };
}

module.exports = { CHUNK, WINDOW, ACK_EVERY, packMsg, parseText, packData, parseData, pieces, createCredit, createAcks };
