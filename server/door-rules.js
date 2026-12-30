'use strict';

/** What a paired device may do and how its answers are marked: for remote-gateway.js and the TAKT in Cloudflare (cloud/). */

const path = require('node:path');

const COOKIE = '__Host-takt';
const COOKIE_AGE_S = 90 * 24 * 3600;
const CSP = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; manifest-src 'self'; font-src 'self'; frame-src 'self'; worker-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

// what a paired device may reach on the workbench
const API = {
  GET: new Set(['/api/session-state', '/api/session-state/stream', '/api/claude-meta', '/api/chat-image', '/api/raw-file',
    '/api/tree', '/api/files', '/api/file-content', '/api/usage', '/api/status', '/api/sessions-health', '/api/chat-search', '/api/prefs']),
  POST: new Set(['/api/session-state/viewed', '/api/session-state/act', '/api/prefs', '/api/session-state/mute', '/api/ui/focus', '/api/chat-upload', '/api/sessions/register', '/api/sessions/rename',
    '/api/projects', '/api/files/upload', '/api/files/mkdir', '/api/usage/refresh', '/api/heal', '/api/tags']),
  PUT: new Set(['/api/project-tag']),
  PATCH: new Set(['/api/tags']),
};
const NODE_API = { GET: /^\/api\/nodes\/[\w.%-]+\/sessions-health$/, POST: /^\/api\/nodes\/[\w.%-]+\/sessions(?:\/close|-settings)$/ };
const FILE_API = new Set(['/api/raw-file', '/api/files', '/api/file-content']);

function allowedApi(method, u) {
  // files are named by their place on a machine; the workbench also checks where the name leads (closedToPhone)
  if (FILE_API.has(u.pathname) && ['path', 'cwd'].some((k) => /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(u.searchParams.get(k) || ''))) return false;
  return Boolean((API[method] && API[method].has(u.pathname)) || (NODE_API[method] && NODE_API[method].test(u.pathname)));
}

/** How a file of the work folders may be shown: a page or script in it must never run as part of the phone page */
function fileHeaders(type, u) {
  const t = String(type || '');
  const name = path.posix.basename(u.searchParams.get('path') || 'file');
  const out = {};
  if (u.searchParams.get('dl') === '1') out['content-disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent(name)}`;
  if (/^(?:text\/html|application\/xhtml|image\/svg)/.test(t)) out['content-security-policy'] = "sandbox allow-scripts allow-forms allow-popups allow-modals; frame-ancestors 'self'";
  else if (!/^(?:image|audio|video)\/|^application\/pdf/.test(t)) {
    out['content-type'] = 'text/plain; charset=utf-8';
    out['content-security-policy'] = "sandbox; default-src 'none'; frame-ancestors 'self'";
  }
  return out;
}

/** The device cookie in a Cookie header */
function deviceCookie(header) {
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === COOKIE) return part.slice(i + 1).trim();
  }
  return '';
}

const keepCookie = (value) => `${COOKIE}=${value}; Path=/; Max-Age=${value ? COOKIE_AGE_S : 0}; Secure; HttpOnly; SameSite=Lax`;

/** "iPhone · Safari" from a user agent */
function deviceName(ua) {
  const s = String(ua || '');
  const what = /iPhone/.test(s) ? 'iPhone' : /iPad/.test(s) ? 'iPad' : /Android/.test(s) ? 'Android' : /Macintosh/.test(s) ? 'Mac' : /Windows/.test(s) ? 'Windows' : '设备';
  const by = /MicroMessenger/.test(s) ? '微信' : /EdgA?\//.test(s) ? 'Edge' : /CriOS|Chrome\//.test(s) ? 'Chrome' : /FxiOS|Firefox/.test(s) ? 'Firefox' : /Safari\//.test(s) ? 'Safari' : '';
  return by ? `${what} · ${by}` : what;
}

module.exports = { CSP, allowedApi, fileHeaders, deviceCookie, keepCookie, deviceName };
