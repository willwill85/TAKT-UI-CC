'use strict';

/**
 * The phone page's files, made for a slow link: all scripts in one file and all styles in another, compressed once,
 * under names that change with their content. A phone downloads them once per version instead of on every visit.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { promisify } = require('node:util');
const zlib = require('node:zlib');

const brotli = promisify(zlib.brotliCompress);
const gzip = promisify(zlib.gzip);
const TAG_RE = {
  js: /[ \t]*<script src="\/((?:chat|m)\/[\w-]+\.js)"><\/script>\n?/g,
  css: /[ \t]*<link rel="stylesheet" href="\/((?:chat|m)\/[\w-]+\.css)" \/>\n?/g,
};

/** "br", "gzip" or "" for a request */
function encodingFor(req) {
  const a = String(req.headers['accept-encoding'] || '');
  return /\bbr\b/.test(a) ? 'br' : /\bgzip\b/.test(a) ? 'gzip' : '';
}

async function pack(buf) {
  const [br, gz] = await Promise.all([
    brotli(buf, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: buf.length } }),
    gzip(buf, { level: 9 }),
  ]);
  return { raw: buf, br, gzip: gz };
}

function createAssets({ publicDir, page = 'm/index.html' }) {
  const files = new Map(); // path -> { sig, packed }
  let current = null; // { sig, html, js, css } with js/css = { name, packed }
  let building = null;
  const older = new Map(); // names of versions a page loaded a moment ago may still ask for

  const sigOf = async (names) => (await Promise.all(names.map(async (n) => {
    const st = await fs.promises.stat(path.join(publicDir, n));
    return `${n}:${st.mtimeMs}:${st.size}`;
  }))).join('|');

  async function build() {
    const html = await fs.promises.readFile(path.join(publicDir, page), 'utf8');
    const names = { js: [], css: [] };
    for (const kind of ['js', 'css']) for (const m of html.matchAll(TAG_RE[kind])) names[kind].push(m[1]);
    const sig = await sigOf([page, ...names.js, ...names.css]);
    if (current && current.sig === sig) return current;
    const out = { sig };
    let text = html;
    for (const kind of ['js', 'css']) {
      const parts = await Promise.all(names[kind].map((n) => fs.promises.readFile(path.join(publicDir, n), 'utf8')));
      const buf = Buffer.from(parts.join(kind === 'js' ? '\n;\n' : '\n'), 'utf8');
      const name = `app.${crypto.createHash('sha256').update(buf).digest('hex').slice(0, 12)}.${kind}`;
      out[kind] = { name, packed: await pack(buf) };
      older.set(name, out[kind].packed);
      let first = true;
      text = text.replace(TAG_RE[kind], () => {
        if (!first) return '';
        first = false;
        return kind === 'js' ? `  <script src="/m/${name}" defer></script>\n` : `  <link rel="stylesheet" href="/m/${name}" />\n`;
      });
    }
    // the script is asked for together with the styles, not after them
    text = text.replace('</title>', `</title>\n  <link rel="preload" href="/m/${out.js.name}" as="script" />`);
    out.html = await pack(Buffer.from(text, 'utf8'));
    while (older.size > 8) older.delete(older.keys().next().value);
    current = out;
    return out;
  }

  /** The page as it is on disk now */
  function app() {
    if (!building) building = build().finally(() => { building = null; });
    return building;
  }

  /** app.<hash>.js / .css, or null */
  async function bundle(name) {
    if (!older.has(name)) await app();
    return older.get(name) || null;
  }

  /** Any other file of the page, compressed once */
  async function plain(rel) {
    const sig = await sigOf([rel]);
    const have = files.get(rel);
    if (have && have.sig === sig) return have.packed;
    const packed = await pack(await fs.promises.readFile(path.join(publicDir, rel)));
    files.set(rel, { sig, packed });
    return packed;
  }

  return { app, bundle, plain };
}

module.exports = { createAssets, encodingFor };
