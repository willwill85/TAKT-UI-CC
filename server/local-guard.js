'use strict';

// Local-only guard (see SECURITY.md): a loopback Host blocks DNS rebinding, the same-origin check blocks requests that
// web pages of other sites make.

function isLoopbackHost(hostHeader) {
  const h = String(hostHeader || '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '').toLowerCase();
  return h === '127.0.0.1' || h === 'localhost' || h === '::1';
}

function isLocalOrigin(origin, port) {
  try {
    const o = new URL(origin);
    return isLoopbackHost(o.host) && Number(o.port || 80) === port;
  } catch {
    return false;
  }
}

module.exports = { isLoopbackHost, isLocalOrigin };
