'use strict';

/**
 * The work folders of the machines, read and changed over SSH.
 *
 * Used where TAKT runs without copies of them (role "hub", see docs/HUB.md): the file panel, the preview and uploads
 * then work on the machine itself, and nothing has to be synced to where TAKT runs. Everything is one short python3 run
 * over the machine's shared background connection.
 */

const path = require('node:path');

const MAX_ENTRIES = 6000;
const LOST_MS = 20000;

const LIB = String.raw`
import base64, json, os, shutil, sys, time
cfg = json.loads(base64.b64decode("CFG_B64").decode("utf-8"))
SKIP = {".git", "node_modules", "__pycache__", ".DS_Store", ".stfolder", ".stversions", "dist", "build", ".next"}

def out(o):
    sys.stdout.write(json.dumps(o) + "\n")
    sys.stdout.flush()

def fail(msg):
    out({"ok": False, "error": msg})
    sys.exit(0)

def entries(d):
    try:
        with os.scandir(d) as it:
            return [e for e in it if e.name not in SKIP and not e.name.startswith(".st")]
    except OSError:
        return []

def inside(p):
    # where the name really leads, also for one that does not exist yet
    root, real = os.path.realpath(os.path.expanduser(cfg["root"])), os.path.realpath(os.path.expanduser(p))
    if real != root and not real.startswith(root.rstrip("/") + "/"):
        fail("只能改工作目录里的文件")
    return real
`.trim();

const ACTIONS = {
  list: String.raw`
base, left = cfg["dir"], [cfg["max"]]
if not os.path.isdir(base):
    fail("没有这个目录" if not os.path.exists(base) else "这不是目录")
def walk(d, depth):
    items = []
    for e in entries(d):
        if left[0] <= 0:
            break
        try:
            st, isdir = e.stat(), e.is_dir()
        except OSError:
            continue
        left[0] -= 1
        if isdir:
            items.append([e.name, int(st.st_mtime * 1000), walk(e.path, depth + 1) if depth < cfg["depth"] else []])
        elif e.is_file():
            items.append([e.name, int(st.st_mtime * 1000), st.st_size])
    return items
items = walk(base, 1)
out({"ok": True, "items": items, "cut": left[0] <= 0})
`,
  mkdir: String.raw`
p = inside(cfg["path"])
os.makedirs(p, exist_ok=True)
out({"ok": True})
`,
  move: String.raw`
src, to = inside(cfg["from"]), inside(cfg["to"])
new = os.path.join(to, os.path.basename(src))
if not os.path.lexists(src):
    fail("源路径不存在")
if new == src or (new + "/").startswith(src + "/"):
    fail("不能将目录移动到其自身或子目录中")
if os.path.lexists(new):
    fail("目标目录里已经有同名的文件")
os.makedirs(to, exist_ok=True)
shutil.move(src, new)
out({"ok": True})
`,
  write: String.raw`
p = inside(cfg["path"])
os.makedirs(os.path.dirname(p), exist_ok=True)
tmp = "%s.takt-%d.part" % (p, os.getpid())
n = 0
with open(tmp, "wb") as f:
    while True:
        b = sys.stdin.buffer.read(1 << 20)
        if not b:
            break
        n += len(b)
        f.write(b)
if n != cfg["size"]:
    os.unlink(tmp)
    fail("上传中断")
os.replace(tmp, p)
out({"ok": True})
`,
  // says "change" when something in the folder changed, and something every few seconds, so that a lost line ends it
  watch: String.raw`
def look():
    seen, todo = [], [(cfg["dir"], 1)]
    while todo and len(seen) < cfg["max"]:
        d, depth = todo.pop()
        for e in entries(d):
            try:
                st, isdir = e.stat(), e.is_dir()
            except OSError:
                continue
            seen.append((e.path, st.st_mtime_ns, 0 if isdir else st.st_size))
            if isdir and depth < 4:
                todo.append((e.path, depth + 1))
    return hash(tuple(sorted(seen)))
last, said = look(), 0
out({"ready": True})
while True:
    t0 = time.time()
    now = look()
    if now != last or time.time() - said > 8:
        out({"change": now != last})
        last, said = now, time.time()
    time.sleep(max(2.0, 10 * (time.time() - t0)))
`,
};

const quote = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;

/** The shell command that runs one action on a machine */
function commandFor(action, cfg) {
  const py = `${LIB}\n${ACTIONS[action].trim()}`.replace('CFG_B64', Buffer.from(JSON.stringify(cfg), 'utf8').toString('base64'));
  return `python3 -c ${quote(`import base64;exec(base64.b64decode("${Buffer.from(py, 'utf8').toString('base64')}"))`)}`;
}

/** Where a name from a conversation or the file panel leads on the machine, without asking it */
function placeOnNode(raw, cwd, node) {
  const root = rootOf(node);
  const name = String(raw || '').trim();
  if (name === '~' || name.startsWith('~/')) return name;
  if (name.startsWith('/')) return trimEnd(path.posix.normalize(name));
  const from = String(cwd || '').trim();
  return trimEnd(path.posix.join(from.startsWith('/') ? from : root, name));
}
const trimEnd = (p) => p.replace(/(.)\/+$/, '$1');
const rootOf = (node) => trimEnd(String((node && node.remoteWorkDir) || '/root/work'));

/** The short lists of the machine -> the items the file panel knows */
function toItems(list, dir, rel = '') {
  return list.map(([name, mtime, more]) => {
    const at = path.posix.join(dir, name);
    const relPath = rel ? `${rel}/${name}` : name;
    const base = { name, path: at, localPath: '', remotePath: at, relPath, mtime };
    return Array.isArray(more)
      ? { ...base, type: 'dir', children: toItems(more, at, relPath) }
      : { ...base, type: 'file', size: more, ext: path.extname(name).toLowerCase() };
  }).sort((a, b) => (a.type !== b.type ? (a.type === 'dir' ? -1 : 1) : a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })));
}

/**
 * run(node, command, { timeoutMs, input }) -> { exitCode, stdout, stderr }
 * open(node, command) -> child process (its stdout is read line by line)
 */
function createRemoteFiles({ run, open }) {
  async function act(node, action, cfg, opts = {}) {
    if (!node || !node.sshHost) return { ok: false, error: '这台机器没有配置 SSH' };
    const r = await run(node, commandFor(action, { root: rootOf(node), ...cfg }), { timeoutMs: 15000, ...opts });
    try { return JSON.parse(r.stdout.trim().split('\n').pop()); } catch {}
    const why = String(r.stderr || '').trim().split('\n').pop();
    return { ok: false, error: r.exitCode === 255 || r.exitCode === -1 ? '连不上这台机器' : why || '机器没有回答' };
  }

  async function list(node, dir, depth = 4) {
    const r = await act(node, 'list', { dir, depth, max: MAX_ENTRIES });
    if (!r.ok) return { ok: false, error: r.error, items: [] };
    return { ok: true, items: toItems(r.items, dir), cut: Boolean(r.cut) };
  }

  // one watch per folder, however many pages show it
  const watches = new Map(); // "<node id>:<dir>" -> { child, subs, timer }
  function watch(node, dir, onChange) {
    const key = `${node.id}:${dir}`;
    let w = watches.get(key);
    if (!w) {
      w = { child: null, subs: new Set(), timer: null };
      watches.set(key, w);
      const start = () => {
        w.timer = null;
        let buf = '';
        const child = w.child = open(node, commandFor('watch', { root: rootOf(node), dir, max: MAX_ENTRIES }));
        const quiet = setTimeout(() => child.kill('SIGKILL'), LOST_MS);
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', (d) => {
          quiet.refresh();
          buf += d;
          const lines = buf.split('\n');
          buf = lines.pop();
          if (lines.some((l) => l.includes('"change": true'))) for (const fn of w.subs) fn();
        });
        child.on('error', () => {});
        child.on('close', () => {
          clearTimeout(quiet);
          if (watches.get(key) === w) w.timer = setTimeout(() => { for (const fn of w.subs) fn(); start(); }, 5000);
        });
      };
      start();
    }
    w.subs.add(onChange);
    return () => {
      w.subs.delete(onChange);
      if (w.subs.size || watches.get(key) !== w) return;
      watches.delete(key);
      clearTimeout(w.timer);
      if (w.child) w.child.kill();
    };
  }

  return {
    list,
    watch,
    mkdir: (node, at) => act(node, 'mkdir', { path: at }),
    move: (node, from, to) => act(node, 'move', { from, to }),
    write: (node, at, buf) => act(node, 'write', { path: at, size: buf.length }, { input: buf, timeoutMs: 30000 + Math.ceil(buf.length / 1048576) * 4000 }),
  };
}

module.exports = { createRemoteFiles, commandFor, placeOnNode, rootOf, toItems };
