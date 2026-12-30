'use strict';

/**
 * Web Push with node:crypto only: the message is encrypted for one browser (RFC 8291, aes128gcm) and handed to the
 * push service that browser named (RFC 8030), signed with this computer's own key (VAPID, RFC 8292). The push
 * service sees who and when, never what.
 */

const crypto = require('node:crypto');
const https = require('node:https');

const RECORD_SIZE = 4096;
const MAX_PAYLOAD = 3000;
// the push services of Safari, Chrome, Firefox and Edge: a device can't make this computer call anything else
const SERVICE_RE = /(?:^|\.)(?:push\.apple\.com|fcm\.googleapis\.com|push\.services\.mozilla\.com|notify\.windows\.com)$/;

const b64u = (b) => Buffer.from(b).toString('base64url');
const fromB64u = (s) => Buffer.from(String(s || ''), 'base64url');
const hkdf = (ikm, salt, info, len) => Buffer.from(crypto.hkdfSync('sha256', ikm, salt, info, len));

function newVapidKeys() {
  const jwk = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ format: 'jwk' });
  return { publicKey: b64u(Buffer.concat([Buffer.from([4]), fromB64u(jwk.x), fromB64u(jwk.y)])), jwk };
}

function vapidHeader({ keys, endpoint, subject, now = Date.now() }) {
  const head = b64u(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const body = b64u(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + 12 * 3600, sub: subject }));
  const sig = crypto.sign('sha256', Buffer.from(`${head}.${body}`), { key: keys.jwk, format: 'jwk', dsaEncoding: 'ieee-p1363' });
  return `vapid t=${head}.${body}.${b64u(sig)}, k=${keys.publicKey}`;
}

/** The request body for one browser. salt and privateKey are only given by the test (the RFC's own example). */
function encrypt(payload, { p256dh, auth }, { salt = crypto.randomBytes(16), privateKey = null } = {}) {
  const theirs = fromB64u(p256dh);
  const dh = crypto.createECDH('prime256v1');
  if (privateKey) dh.setPrivateKey(privateKey);
  else dh.generateKeys();
  const ours = dh.getPublicKey();
  const ikm = hkdf(dh.computeSecret(theirs), fromB64u(auth), Buffer.concat([Buffer.from('WebPush: info\0'), theirs, ours]), 32);
  const cipher = crypto.createCipheriv('aes-128-gcm', hkdf(ikm, salt, 'Content-Encoding: aes128gcm\0', 16), hkdf(ikm, salt, 'Content-Encoding: nonce\0', 12));
  const text = Buffer.concat([cipher.update(Buffer.concat([Buffer.from(payload), Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
  const head = Buffer.alloc(21);
  salt.copy(head, 0);
  head.writeUInt32BE(RECORD_SIZE, 16);
  head[20] = ours.length;
  return Buffer.concat([head, ours, text]);
}

/** A subscription as the browser gives it, checked and reduced to what is needed; null when it isn't one */
function cleanSubscription(s) {
  try {
    const u = new URL(s.endpoint);
    if (u.protocol !== 'https:' || u.port || u.username || !SERVICE_RE.test(u.hostname) || u.href.length > 1200) return null;
    const p256dh = fromB64u(s.keys.p256dh);
    const auth = fromB64u(s.keys.auth);
    if (p256dh.length !== 65 || p256dh[0] !== 4 || auth.length !== 16) return null;
    crypto.ECDH.convertKey(p256dh, 'prime256v1'); // throws when it is no point of the curve
    return { endpoint: u.href, keys: { p256dh: b64u(p256dh), auth: b64u(auth) } };
  } catch {
    return null;
  }
}

/** What is posted to subscription.endpoint */
function pushRequest({ subscription, payload, keys, subject, topic = '', urgent = true, ttl = 6 * 3600 }) {
  const body = encrypt(Buffer.from(JSON.stringify(payload)).subarray(0, MAX_PAYLOAD), subscription.keys);
  return {
    body,
    headers: {
      Authorization: vapidHeader({ keys, endpoint: subscription.endpoint, subject }),
      'Content-Encoding': 'aes128gcm',
      'Content-Type': 'application/octet-stream',
      'Content-Length': body.length,
      TTL: String(ttl),
      Urgency: urgent ? 'high' : 'normal',
      // a newer one about the same conversation replaces one the phone has not received yet
      ...(topic ? { Topic: crypto.createHash('sha256').update(topic).digest('base64url').slice(0, 32) } : {}),
    },
  };
}

const outcome = (status) => ({ ok: status >= 200 && status < 300, status, gone: status === 404 || status === 410 });

/** -> { ok, status, gone }; gone: the browser gave the subscription up */
function sendPush({ timeoutMs = 15000, request = https.request, ...what }) {
  const { subscription } = what;
  return new Promise((resolve) => {
    let body;
    let headers;
    try {
      ({ body, headers } = pushRequest(what));
    } catch (err) {
      resolve({ ok: false, status: 0, gone: false, error: err.message });
      return;
    }
    const r = request(subscription.endpoint, { method: 'POST', headers, timeout: timeoutMs }, (res) => {
      res.resume();
      res.on('end', () => resolve(outcome(res.statusCode)));
    });
    r.on('timeout', () => r.destroy(new Error('timeout')));
    r.on('error', (err) => resolve({ ok: false, status: 0, gone: false, error: err.message }));
    r.end(body);
  });
}

module.exports = { newVapidKeys, vapidHeader, encrypt, cleanSubscription, pushRequest, outcome, sendPush };
