'use strict';

/**
 * Makes cloud/public, what the browser loads: the phone page and the computer's page of server/public, with file names
 * that change with their content, so that a browser keeps them until they change. scripts/cloud.sh deploy runs this.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { createAssets } = require('../server/remote-assets');

const FROM = path.join(__dirname, '../server/public');
let TO = path.join(__dirname, 'public');
const HASHED = '/x'; // files whose name says what is in them

const FOREVER = 'public, max-age=31536000, immutable';
const RULES = `/*
  X-Content-Type-Options: nosniff
  Referrer-Policy: no-referrer
  X-Robots-Tag: noindex, nofollow
  Strict-Transport-Security: max-age=31536000
${HASHED}/*
  ! Cache-Control
  Cache-Control: ${FOREVER}
/m/*
  ! Cache-Control
  Cache-Control: public, max-age=86400
/m/app.*
  ! Cache-Control
  Cache-Control: ${FOREVER}
/vendor/*
  ! Cache-Control
  Cache-Control: public, max-age=604800
`;

const read = (f) => fs.readFileSync(path.join(FROM, f), 'utf8');
const made = new Set();
function put(f, content) {
  const to = path.join(TO, f);
  const buf = Buffer.from(content);
  made.add(to);
  if (fs.existsSync(to) && fs.readFileSync(to).equals(buf)) return;
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.writeFileSync(to, buf);
}
const kept = new Map(); // content -> address

/** Puts a file under a name made from its content -> its address */
function hashed(name, content) {
  const have = kept.get(content);
  if (have) return have;
  const ext = path.extname(name);
  const at = `${HASHED}/${path.basename(name, ext)}.${crypto.createHash('sha256').update(content).digest('hex').slice(0, 12)}${ext}`;
  put(at.slice(1), content);
  kept.set(content, at);
  return at;
}

/** A page with its own files under hashed names and without scripts in the page itself (the pages allow none) */
function page(html, name, where = (f) => f) {
  let n = 0;
  const out = html
    .replace(/<script>([\s\S]*?)<\/script>/g, (_, code) => { n += 1; return `<script src="${hashed(`${name}-${n}.js`, code)}"></script>`; })
    .replace(/<script src="\/(?!x\/)([\w/.-]+)"/g, (_, f) => `<script src="${hashed(f, read(where(f)))}"`)
    .replace(/<link rel="stylesheet" href="\/([\w/.-]+)"/g, (_, f) => `<link rel="stylesheet" href="${hashed(f, read(where(f)))}"`);
  const inline = /<[a-z][^<>]*\son[a-z]+=/i.exec(out);
  if (inline) throw new Error(`${name}: a page in the cloud can't have code in an attribute: ${inline[0]}`);
  return out;
}

async function build(to = TO) {
  TO = to;
  made.clear();
  kept.clear();
  // the phone: one script and one style sheet (server/remote-assets.js), and the files its page and worker name
  const app = await createAssets({ publicDir: FROM }).app();
  for (const kind of ['js', 'css']) put(`m/${app[kind].name}`, app[kind].packed.raw);
  put('pages/phone.html', app.html.raw);
  for (const f of fs.readdirSync(path.join(FROM, 'm'))) {
    if (/\.(?:png|webmanifest)$/.test(f)) put(`m/${f}`, fs.readFileSync(path.join(FROM, 'm', f)));
  }
  for (const f of fs.readdirSync(path.join(FROM, 'vendor'))) put(`vendor/${f}`, fs.readFileSync(path.join(FROM, 'vendor', f)));
  put('sw.js', read('m/sw.js'));
  put('apple-touch-icon.png', fs.readFileSync(path.join(FROM, 'm/icon-180.png')));
  // the names the small pages use are those of server/remote-gateway.js
  const small = { 'm/theme.css': 'chat/theme.css', 'theme.css': 'chat/theme.css', 'm.css': 'm/m.css', 'admin.js': 'm/admin.js', 'qrcode.js': 'vendor/qrcode.js' };
  put('pages/pair.html', page(read('m/pair.html'), 'pair', (f) => small[f] || f));
  put('pages/devices.html', page(read('m/admin.html'), 'devices', (f) => small[f] || f));
  put('pages/desk.html', page(read('index.html'), 'desk'));
  put('_headers', RULES);
  for (const f of fs.readdirSync(TO, { recursive: true, withFileTypes: true })) {
    const at = path.join(f.parentPath, f.name);
    if (f.isFile() && !made.has(at)) fs.rmSync(at); // of an earlier build
  }
}

if (require.main === module) build().catch((err) => { console.error(err.message); process.exit(1); });

module.exports = { build };
