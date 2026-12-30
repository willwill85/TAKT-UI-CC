'use strict';

// Which phones may use the remote page. A device is added with a code shown on this computer's own screen
// (one use, a few minutes); after that it holds a random secret in a cookie, of which only a hash is kept here.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const CODE_TTL_MS = 5 * 60 * 1000;
const CODE_TRIES = 8;
const DEVICE_TTL_MS = 90 * 24 * 3600 * 1000; // since it was last used
const TOUCH_MS = 60 * 1000;
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no 0/O, 1/I/L
const CODE_LEN = 12;

const hash = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const same = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
const normCode = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

function createRemoteAuth({ file, now = Date.now }) {
  let code = null; // { hash, until, tries }
  let devices = [];
  try { devices = JSON.parse(fs.readFileSync(file, 'utf8')).devices.filter((d) => d && d.id && d.secret); } catch {}

  function save() {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.' + process.pid + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ devices }, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, file);
  }

  /** by: the paired device that asked for it, when it was not this computer */
  function newCode({ by = '' } = {}) {
    let c = '';
    for (let i = 0; i < CODE_LEN; i++) c += ALPHABET[crypto.randomInt(ALPHABET.length)];
    code = { hash: hash(c), until: now() + CODE_TTL_MS, tries: 0, by };
    return { code: c.match(/.{4}/g).join('-'), until: code.until };
  }

  /** Returns the cookie value of the new device, or null */
  function pair(given, { name = '' } = {}) {
    if (!code || now() > code.until) {
      code = null;
      return null;
    }
    if (!same(hash(normCode(given)), code.hash)) {
      code.tries += 1;
      if (code.tries >= CODE_TRIES) code = null;
      return null;
    }
    const { by } = code;
    code = null;
    const id = crypto.randomBytes(9).toString('base64url');
    const secret = crypto.randomBytes(32).toString('base64url');
    devices.push({ id, secret: hash(secret), name: String(name || '手机').slice(0, 80), createdAt: now(), seenAt: now(), ...(by ? { by } : {}) });
    save();
    return id + '.' + secret;
  }

  /** The device a cookie belongs to, or null */
  function check(cookie) {
    const [id, secret] = String(cookie || '').split('.');
    const d = id && secret ? devices.find((x) => x.id === id) : null;
    if (!d || !same(hash(secret), d.secret)) return null;
    if (now() - d.seenAt > DEVICE_TTL_MS) {
      revoke(id);
      return null;
    }
    if (now() - d.seenAt > TOUCH_MS) {
      d.seenAt = now();
      try { save(); } catch {}
    }
    return d;
  }

  function revoke(id) {
    const before = devices.length;
    devices = devices.filter((d) => d.id !== id);
    if (devices.length !== before) save();
    return devices.length !== before;
  }

  return {
    newCode,
    pair,
    check,
    revoke,
    codeOpen: () => Boolean(code && now() <= code.until),
    list: () => devices.map(({ id, name, createdAt, seenAt, by }) => ({ id, name, createdAt, seenAt, by })),
  };
}

module.exports = { createRemoteAuth, normCode };
