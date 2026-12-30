'use strict';

/** The commands of scripts/cloud.sh (docs/CLOUD.md). Runs on a computer that is signed in to Cloudflare with wrangler. */

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const HOME = path.resolve(process.env.TAKT_HOME || path.join(os.homedir(), '.takt-ai'));
const CONF = path.join(HOME, 'cloud.json'); // { host, key, place }: the key can set up this TAKT, nothing else
const SSH = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-o', 'ClearAllForwardings=yes'];
const APP = '.takt-cloud/app';

const ok = (s) => console.log(`  \x1b[32m✔\x1b[0m ${s}`);
const warn = (s) => console.log(`  \x1b[33m!\x1b[0m ${s}`);
const stop = (s) => { console.error(`  \x1b[31m✘\x1b[0m ${s}`); process.exit(1); };
const read = (f, otherwise = {}) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return otherwise; } };
const conf = read(CONF);
const save = () => { fs.mkdirSync(HOME, { recursive: true }); fs.writeFileSync(CONF, JSON.stringify(conf, null, 2) + '\n', { mode: 0o600 }); };
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const url = () => (/^(?:localhost|127\.0\.0\.1)(?::|$)/.test(conf.host) ? `http://${conf.host}` : `https://${conf.host}`);
// two TAKTs look after the same machines until this computer uses the one in the cloud: that one then closes nothing
const trial = () => !read(path.join(HOME, 'config.json')).cloud;

const [, , command, ...rest] = process.argv;
const args = [];
const opts = {};
for (let i = 0; i < rest.length; i++) {
  if (rest[i].startsWith('--')) { opts[rest[i].slice(2)] = rest[i + 1] === undefined ? '' : rest[i + 1]; i += 1; } else args.push(rest[i]);
}

async function admin(what, body) {
  if (!conf.host || !conf.key) stop('TAKT is not in Cloudflare yet: bash scripts/cloud.sh deploy <address>');
  const r = await fetch(`${url()}/admin/${what}`, {
    method: body ? 'POST' : 'GET',
    headers: { authorization: `Bearer ${conf.key}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30000),
  });
  if (!r.ok) throw new Error(`${conf.host}: HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
  return r.json();
}

const run = (cmd, a, o = {}) => spawnSync(cmd, a, { cwd: ROOT, stdio: 'inherit', ...o }).status === 0;
const remote = (host, script, o = {}) => run('ssh', [...SSH, host, script], o);
const isHost = (h) => /^[A-Za-z0-9][A-Za-z0-9._@-]*$/.test(h || '');

async function deploy() {
  const host = args[0] || conf.host || '';
  if (!/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(host)) stop('which address? For example takt.example.com, with example.com in your Cloudflare account');
  await require('./build').build();
  if (opts.place) conf.place = opts.place; // where it is kept: only counts the first time, near this computer otherwise
  conf.key = conf.key || crypto.randomBytes(32).toString('base64url');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'takt-cloud-'));
  const secrets = path.join(dir, 'secrets.json');
  try {
    fs.writeFileSync(secrets, JSON.stringify({ ADMIN_KEY: conf.key }), { mode: 0o600 });
    const own = spawnSync('wrangler', ['--version'], { encoding: 'utf8' });
    const [cmd, first] = own.status === 0 && Number(/(\d+)\./.exec(own.stdout)?.[1]) >= 4 ? ['wrangler', []] : ['npx', ['--yes', 'wrangler@4']];
    const a = [...first, 'deploy', '--config', path.join(__dirname, 'wrangler.jsonc'), '--domain', host, '--var', `HOST:${host}`, ...(conf.place ? ['--var', `PLACE:${conf.place}`] : []), '--secrets-file', secrets];
    if (!run(cmd, a, { cwd: __dirname })) stop('Cloudflare did not take it (see above)');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  conf.host = host;
  save();
  // a new address needs a moment for its name and certificate
  for (let i = 0; ; i++) {
    try { await admin('state'); break; } catch (err) { if (i > 60) stop(`${host} does not answer yet: ${err.message}`); }
    await sleep(5000);
  }
  ok(`TAKT is at ${url()}`);
}

/** What this computer's TAKT knows and the cloud keeps */
function local() {
  const { DatabaseSync } = require('node:sqlite');
  const nodes = read(path.join(HOME, 'nodes.json'), { nodes: [] }).nodes || [];
  const names = {};
  const of = (id) => (names[id] = names[id] || { titles: [], projects: [], gone: [] });
  const out = { nodes, tags: [], projectTags: {}, names };
  const file = path.join(HOME, 'takt-workbench.sqlite');
  if (fs.existsSync(file)) {
    const db = new DatabaseSync(file, { readOnly: true });
    for (const r of db.prepare("SELECT id, node_id, custom_title FROM sessions WHERE custom_title != ''").all()) of(r.node_id).titles.push({ id: r.id, title: r.custom_title });
    for (const r of db.prepare('SELECT id, node_id FROM sessions WHERE deleted = 1').all()) of(r.node_id).gone.push(r.id);
    for (const r of db.prepare('SELECT node_id, path, pinned_visible, deleted FROM projects WHERE pinned_visible = 1 OR deleted = 1').all()) of(r.node_id).projects.push({ path: r.path, pinned: r.pinned_visible === 1, deleted: r.deleted === 1 });
    out.tags = db.prepare('SELECT id, name, color, sort FROM tags ORDER BY sort, created_at').all();
    for (const r of db.prepare('SELECT project_key, tag_id FROM project_tags').all()) out.projectTags[r.project_key] = r.tag_id;
    db.close();
  }
  const known = new Set(nodes.map((n) => n.id));
  for (const id of Object.keys(names)) if (!known.has(id)) delete names[id];
  const prefs = read(path.join(HOME, 'prefs.json'), null);
  const settings = read(path.join(HOME, 'notify.json'), null);
  const usage = read(path.join(HOME, 'usage.json'), {});
  if (prefs) out.prefs = prefs;
  if (settings) out.settings = settings;
  if (Number.isFinite(usage.intervalMin)) out.usageMin = usage.intervalMin;
  return out;
}

async function importAll() {
  const data = local();
  if (!data.nodes.length) stop(`no TAKT data in ${HOME}`);
  const r = await admin('import', data);
  const n = Object.values(data.names).reduce((a, x) => [a[0] + x.titles.length, a[1] + x.projects.length], [0, 0]);
  ok(`copied: ${r.nodes} machines, ${r.tags} labels, ${n[0]} names of conversations, ${n[1]} projects`);
}

const MACHINE_OK = 'n=$(command -v node) && "$n" -e "const [a,b]=process.versions.node.split(\\".\\").map(Number);process.exit(a>22||(a===22&&b>=13)?0:1)" || { echo "needs Node.js 22.13 or newer"; exit 1; }; for c in tmux python3 ssh ssh-keygen npm curl; do command -v $c >/dev/null || { echo "needs $c"; exit 1; }; done';

/** The program of this folder on a machine; the one that is there runs until the new one is complete */
async function copyProgram(host) {
  const tar = spawn('tar', ['--no-xattrs', '-C', ROOT, '--exclude', './node_modules', '--exclude', './.git', '--exclude', './desktop', '--exclude', './build', '--exclude', './cloud/public', '--exclude', './cloud/.wrangler', '-cf', '-', '.'], { stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, COPYFILE_DISABLE: '1' } });
  const ssh = spawn('ssh', [...SSH, host, `umask 077; mkdir -p ~/.takt-cloud && rm -rf ~/${APP}.new && mkdir ~/${APP}.new && tar -xf - -C ~/${APP}.new`], { stdio: ['pipe', 'inherit', 'inherit'] });
  tar.stdout.pipe(ssh.stdin);
  const ends = await Promise.all([tar, ssh].map((c) => new Promise((done) => c.on('close', done))));
  return ends.every((c) => c === 0) && remote(host, `cd ~/${APP}.new && { npm ci --omit=dev --no-audit --no-fund >~/.takt-cloud/npm.log 2>&1 || { tail -15 ~/.takt-cloud/npm.log; exit 1; }; } && node -e 'require("node-pty")' && cd ~/.takt-cloud && rm -rf app.old && { [ ! -d app ] || mv app app.old; } && mv app.new app && rm -rf app.old`);
}

const install = (host, settings) => remote(host, `bash ~/${APP}/scripts/cloud-machine.sh install`, { input: JSON.stringify(settings), stdio: ['pipe', 'inherit', 'inherit'] });

async function add() {
  const host = args[0];
  if (!isHost(host)) stop('which machine? (a name from ~/.ssh/config)');
  const { nodes } = await admin('state');
  const have = nodes.find((n) => (opts.id ? n.id === opts.id : n.sshHost === host));
  if (!remote(host, MACHINE_OK)) stop(`${host} is not ready`);
  let dir = opts.dir || (have && have.remoteWorkDir) || '';
  if (!dir) dir = String(spawnSync('ssh', [...SSH, host, 'printf %s "$HOME/work"'], { encoding: 'utf8' }).stdout || '').trim();
  if (!dir.startsWith('/')) stop(`no work folder: --dir /home/you/work`);
  if (!await copyProgram(host)) stop(`could not install on ${host}`);
  ok(`program on ${host}`);
  const id = (have && have.id) || opts.id || host.toLowerCase().replace(/[^a-z0-9-]+/g, '-');
  const r = await admin('machine', { id, sshHost: host, remoteWorkDir: dir, ...(opts.name ? { name: opts.name } : have ? {} : { name: host }) });
  if (!install(host, { cloud: url(), trial: trial(), token: r.token, node: r.node })) stop(`TAKT does not run on ${host}`);
  await online(id, host);
}

async function online(id, host) {
  for (let i = 0; i < 20; i++) {
    const n = (await admin('state')).nodes.find((x) => x.id === id);
    if (n && n.online) { ok(`${host} is connected`); return; }
    await sleep(1500);
  }
  stop(`${host} does not reach ${url()} (there: journalctl --user -u takt-machine)`);
}

async function status() {
  const s = await admin('state');
  ok(`${url()}: ${s.nodes.length} machines, ${s.tags} labels, ${s.devices.length} paired devices`);
  for (const n of s.nodes) (n.online ? ok : warn)(`${n.badge || n.id} (${n.sshHost || '-'}) ${n.online ? 'connected' : 'not connected'}`);
  for (const d of s.devices) console.log(`    ${d.full ? '电脑' : '手机'} · ${d.name}`);
}

async function pair() {
  const full = args[0] === 'computer';
  const c = await admin('code', { full });
  ok(`${full ? 'open on the computer' : 'open on the phone'} within 5 minutes:  ${url()}/#p=${c.code}`);
  console.log(`    or open ${url()} and type  ${c.code}`);
}

async function update() {
  await deploy();
  for (const n of (await admin('state')).nodes) {
    if (!isHost(n.sshHost) || !n.online) { warn(`${n.badge || n.id} is not connected, left as it is`); continue; }
    if (!await copyProgram(n.sshHost) || !install(n.sshHost, { cloud: url(), trial: trial() })) { warn(`could not update ${n.sshHost}`); continue; }
    await online(n.id, n.sshHost);
  }
}

async function remove() {
  const host = args[0];
  if (!isHost(host)) stop('which machine? (a name from ~/.ssh/config)');
  if (!remote(host, `[ ! -d ~/${APP} ] || bash ~/${APP}/scripts/cloud-machine.sh remove`)) stop(`could not reach ${host}`);
  ok(`${host}: its names stay in the cloud; delete the machine there to drop them`);
}

const COMMANDS = { deploy, import: importAll, add, pair, status, update, remove };
module.exports = { local };
if (require.main === module) COMMANDS[command]().catch((err) => stop(err.cause ? `${err.message}: ${err.cause.message}` : err.message));
