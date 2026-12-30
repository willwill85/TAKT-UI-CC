'use strict';

// Which phones may use the remote page. A device is added with a code shown on this computer's own screen
// (one use, a few minutes); after that it holds a random secret in a cookie, of which only a hash is kept here.

const crypto = require('node:crypto');
const { fileStore } = require('./json-store');

const CODE_TTL_MS = 5 * 60 * 1000;
const CODE_TRIES = 8;
const DEVICE_TTL_MS = 90 * 24 * 3600 * 1000; // since it was last used
const TOUCH_MS = 60 * 1000;
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no 0/O, 1/I/L
const CODE_LEN = 12;

const hash = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const same = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
const normCode = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

/** codeStore: also keeps the open code, where this program may be put away between two requests (cloud/) */
function createRemoteAuth({ file, store = fileStore(file), codeStore = null, now = Date.now }) {
  let code = codeStore ? codeStore.load() : null; // { hash, until, tries }
  let devices = [];
  try { devices = store.load().devices.filter((d) => d && d.id && d.secret); } catch {}

  const save = () => store.save({ devices });
  function setCode(next) {
    code = next;
    if (codeStore) codeStore.save(next);
  }

  /** by: the paired device that asked for it, when it was not this computer. full: the device may change the setup too */
  function newCode({ by = '', full = false } = {}) {
    let c = '';
    for (let i = 0; i < CODE_LEN; i++) c += ALPHABET[crypto.randomInt(ALPHABET.length)];
    setCode({ hash: hash(c), until: now() + CODE_TTL_MS, tries: 0, by, ...(full ? { full: true } : {}) });
    return { code: c.match(/.{4}/g).join('-'), until: code.until };
  }

  /** Returns the cookie value of the new device, or null */
  function pair(given, { name = '' } = {}) {
    if (!code || now() > code.until) {
      if (code) setCode(null);
      return null;
    }
    if (!same(hash(normCode(given)), code.hash)) {
      const tries = code.tries + 1;
      setCode(tries >= CODE_TRIES ? null : { ...code, tries });
      return null;
    }
    const { by, full } = code;
    setCode(null);
    const id = crypto.randomBytes(9).toString('base64url');
    const secret = crypto.randomBytes(32).toString('base64url');
    devices.push({ id, secret: hash(secret), name: String(name || '手机').slice(0, 80), createdAt: now(), seenAt: now(), ...(by ? { by } : {}), ...(full ? { full: true } : {}) });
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
    list: () => devices.map(({ id, name, createdAt, seenAt, by, full }) => ({ id, name, createdAt, seenAt, by, ...(full ? { full: true } : {}) })),
  };
}

module.exports = { createRemoteAuth, normCode };
