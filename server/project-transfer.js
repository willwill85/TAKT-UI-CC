'use strict';
/**
 * 项目流转 — copy or move a project directory from one Linux node to another, optionally together with its
 * Claude Code conversation history.
 *
 * The bytes travel through this machine, which can reach every node:
 *   ssh <src> "cd <srcDir> && tar -cvvf - <excludes> . | zstd"  |  ssh <dst> "mkdir -p <dstDir> && cd <dstDir> && zstd -d | tar -xf -"
 * (gzip when one side has no zstd, plain tar when there is no common compressor). The archive is taken from
 * inside the directory, so the target may get another name. tar's verbose listing (stderr of the source)
 * gives file and byte progress; the pipe between the two ssh processes gives the bytes on the wire.
 *
 * A job runs: copy -> history (optional) -> verify -> delete source (move only) -> register in the sidebar.
 * "Move" deletes the source only after the file count and total bytes, counted with find on both sides,
 * match. The source's transcripts are then moved aside to ~/.claude/takt-moved/<time>/ (kept, not deleted).
 *
 * Conversation history: Claude Code keeps ~/.claude/projects/<slug>/<sessionId>.jsonl (+ <sessionId>/ dirs),
 * <slug> being the cwd with every non-alphanumeric char replaced by '-' (same rule as slug() in
 * claude-chat/remote-jsonl.js). The slug dirs of the project and of its subdirectories are copied to the
 * target's slugs and the "cwd" fields are rewritten there, line by line (python3), so 'claude -r <id>' works.
 *
 * Every ssh call has a timeout (short commands) or a stall + overall limit (transfers); cancelling kills both
 * ssh children. All ssh argument lists come from sshArgv(); route selection plugs in via deps.sshArgsFor(node).
 */

const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const { Transform } = require('node:stream');
const posix = require('node:path').posix;

const DEFAULT_EXCLUDES = Object.freeze([
  'node_modules', '.venv', 'venv', '__pycache__', 'build', 'dist', '.next', '.expo', 'Pods', 'DerivedData', '*.pyc', '.DS_Store',
]);
const MAX_EXCLUDES = 64;
const CHECK_TIMEOUT_MS = 45 * 1000;
const SHORT_TIMEOUT_MS = 60 * 1000;
const COUNT_TIMEOUT_MS = 10 * 60 * 1000;
const DELETE_TIMEOUT_MS = 15 * 60 * 1000;
const CLEANUP_TIMEOUT_MS = 5 * 60 * 1000;
const REFRESH_WAIT_MS = 15 * 1000;
const STALL_TIMEOUT_MS = 3 * 60 * 1000;
const MAX_JOB_MS = 12 * 3600 * 1000;
const MAX_RUNNING_JOBS = 3;
const KEEP_FINISHED_MS = 6 * 3600 * 1000;
const MAX_KEPT_JOBS = 30;
const SCAN_CACHE_MS = 20 * 1000;
const MAX_BODY_BYTES = 256 * 1024;

const PHASE_LABELS = {
  copy: '复制项目文件',
  history: '复制对话记录',
  verify: '校验文件数量和大小',
  delete: '删除源目录',
  register: '登记到侧栏',
  done: '完成',
  failed: '失败',
  cancelled: '已取消',
};

// Compressor on the source / decompressor on the target. nice: the nodes also run Claude Code.
const CODECS = {
  zstd: { compress: 'nice -n 10 zstd -q -c -3 -T2', decompress: 'zstd -q -d -c' },
  gzip: { compress: 'nice -n 10 gzip -c -4', decompress: 'gzip -d -c' },
  none: { compress: 'cat', decompress: 'cat' },
};

class TransferError extends Error {
  constructor(message, status = 400, extra = null) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

function shq(s) {
  return "'" + String(s).replace(/'/g, "'\\''") + "'";
}

// ---------------------------------------------------------------------------------------------------------
// Pure helpers (exported for tests)
// ---------------------------------------------------------------------------------------------------------

/** Claude Code's project dir name for a cwd — the same rule as slug() in claude-chat/remote-jsonl.js. */
function claudeProjectSlug(p) {
  const clean = String(p == null ? '' : p).replace(/\/+$/, '') || '/';
  return clean.replace(/[^a-zA-Z0-9]/g, '-');
}

/** Absolute, normalised POSIX path ('//' and trailing '/' removed); rejects '.', '..' and control chars. */
function normalizeRemotePath(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s.startsWith('/')) throw new TransferError('路径必须是绝对路径（以 / 开头）');
  if (/[\x00-\x1f\x7f]/.test(s)) throw new TransferError('路径里不能有控制字符');
  const parts = s.split('/').filter(Boolean);
  if (parts.some((p) => p === '.' || p === '..')) throw new TransferError('路径里不能有 . 或 ..');
  return '/' + parts.join('/');
}

function isInside(p, root) {
  if (root === '/') return p !== '/' && p.startsWith('/');
  return p.startsWith(root + '/');
}

function workRootOf(node) {
  try {
    return normalizeRemotePath((node && node.remoteWorkDir) || '/root/work');
  } catch {
    return '/root/work';
  }
}

/** Default target: the same path relative to the target node's work dir. */
function defaultTargetPath(srcPath, srcRoot, dstRoot) {
  const base = String(dstRoot).replace(/\/+$/, '');
  if (isInside(srcPath, srcRoot)) return base + srcPath.slice(srcRoot === '/' ? 0 : srcRoot.length);
  return base + '/' + posix.basename(srcPath);
}

/** cwd on the source -> cwd on the target (null when it is not inside the project). Same rule as map_cwd(). */
function mapCwd(value, src, dst) {
  if (typeof value !== 'string') return null;
  const sources = Array.isArray(src) ? src : [src];
  for (const s of sources) {
    if (value === s) return dst;
    if (value.startsWith(s + '/')) return dst + value.slice(s.length);
  }
  return null;
}

/** fnmatch-style test (* ? [..]); only used to refuse exclude patterns that would match the root itself. */
function globMatch(pattern, name) {
  let re = '';
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === '*') re += '.*';
    else if (c === '?') re += '.';
    else if (c === '[' && pattern.indexOf(']', i + 2) !== -1) {
      const end = pattern.indexOf(']', i + 2);
      let body = pattern.slice(i + 1, end).replace(/\\/g, '\\\\');
      if (body[0] === '!') body = '^' + body.slice(1);
      re += '[' + body + ']';
      i = end;
    } else re += c.replace(/[.+^$(){}|[\]\\]/g, '\\$&');
  }
  try {
    return new RegExp('^' + re + '$', 's').test(name);
  } catch {
    return false;
  }
}

/**
 * Exclude patterns from the dialog: an array or a comma/newline separated string; undefined = defaults.
 * A pattern without '/' matches a file or directory name at any depth (tar --exclude, find -name);
 * one with '/' matches that sub-path at any depth (find -path '*' + '/pattern').
 */
function normalizeExcludes(input) {
  let list;
  if (input == null) list = DEFAULT_EXCLUDES;
  else if (Array.isArray(input)) list = input;
  else list = String(input).split(/[\n,]+/);
  const out = [];
  const seen = new Set();
  for (const raw of list) {
    let p = String(raw == null ? '' : raw).trim();
    if (!p) continue;
    if (/[\x00-\x1f\x7f]/.test(p)) throw new TransferError('排除规则里不能有控制字符');
    p = p.replace(/^(\.\/)+/, '').replace(/^\/+/, '').replace(/\/+$/, '');
    if (!p) continue;
    if (p.length > 200) throw new TransferError('排除规则过长：' + p.slice(0, 40) + '…');
    if (p.split('/').some((seg) => seg === '.' || seg === '..' || seg === '')) throw new TransferError('排除规则无效：' + p);
    if (globMatch(p, '.')) throw new TransferError('排除规则「' + p + '」会排除整个目录');
    if (!seen.has(p)) {
      seen.add(p);
      out.push(p);
    }
  }
  if (out.length > MAX_EXCLUDES) throw new TransferError('排除规则太多（最多 ' + MAX_EXCLUDES + ' 条）');
  return out;
}

/** --exclude args for GNU tar (shell fragment). */
function tarExcludeArgs(patterns) {
  return (patterns || []).map((p) => '--exclude=' + shq(p)).join(' ');
}

/** find expression pruning what tar excludes (shell fragment; '' when nothing is excluded). */
function findPruneExpr(patterns) {
  const terms = (patterns || []).map((p) => (p.includes('/') ? '-path ' + shq('*/' + p) : '-name ' + shq(p)));
  if (!terms.length) return '';
  return '\\( ' + terms.join(' -o ') + ' \\) -prune -o';
}

/** Remote command printing "<regular files> <total bytes>" of dir, excluded entries pruned. */
function buildCountCommand(dir, patterns) {
  const prune = findPruneExpr(patterns);
  return 'cd -- ' + shq(dir) + ' && LC_ALL=C find . -mindepth 1 ' + (prune ? prune + ' ' : '') +
    "-type f -printf '%s\\n' | awk '{n++; s+=$1} END {printf \"%.0f %.0f\\n\", n, s}'";
}

function parseCount(stdout) {
  const m = /^(\d+) (\d+)\s*$/m.exec(String(stdout || ''));
  return m ? { files: Number(m[1]), bytes: Number(m[2]) } : null;
}

/** Source side of the copy: archive of the directory's content, listing on stderr, tar's exit code as marker. */
function buildSourceTarCommand({ dir, excludes, compression = 'gzip', verbose = true }) {
  const codec = CODECS[compression] || CODECS.gzip;
  const ex = tarExcludeArgs(excludes);
  return 'cd -- ' + shq(dir) + ' || exit 3; { LC_ALL=C tar -c' + (verbose ? 'vv' : '') + 'f - ' + (ex ? ex + ' ' : '') +
    '. ; echo "TAKT_TAR_EXIT=$?" >&2; } | ' + codec.compress;
}

/** Target side of the copy: unpack into dir (created when missing). */
function buildTargetUntarCommand({ dir, compression = 'gzip' }) {
  const codec = CODECS[compression] || CODECS.gzip;
  return 'mkdir -p -- ' + shq(dir) + ' && cd -- ' + shq(dir) + ' || exit 3; { ' + codec.decompress +
    '; echo "TAKT_DEC_EXIT=$?" >&2; } | tar -xf - --warning=no-timestamp; rc=$?; echo "TAKT_UNTAR_EXIT=$rc" >&2; exit $rc';
}

function pickCompression(srcTools, dstTools) {
  const a = srcTools || {};
  const b = dstTools || {};
  if (a.zstd && b.zstd) return 'zstd';
  if (a.gzip && b.gzip) return 'gzip';
  return 'none';
}

// One line of GNU tar -cvv: "-rw-r--r-- user/group 1234 2024-01-02 03:04 ./path"
const TAR_VV_RE = /^([-hdlcbpsC])[-rwxsStTlL]{9}\S*\s+\S+\s+(\d+|\d+,\s*\d+)\s+\d{4}-\d\d-\d\d \d\d:\d\d(?::\d\d)?\s(.*)$/;
function parseTarVerboseLine(line) {
  const m = TAR_VV_RE.exec(String(line || ''));
  if (!m) return null;
  const type = m[1];
  return { type, isFile: type === '-' || type === 'h', size: type === '-' && /^\d+$/.test(m[2]) ? Number(m[2]) : 0, name: m[3] };
}

/** Source transcript dirs -> target dir names (slug of the same relative path under the target dir). */
function mapTranscriptDirs(transcripts, dstPath) {
  const out = [];
  for (const t of transcripts || []) {
    if (!t || typeof t.dir !== 'string' || !/^[A-Za-z0-9-]+$/.test(t.dir)) continue;
    const rel = typeof t.rel === 'string' && (t.rel === '' || t.rel.startsWith('/')) ? t.rel : '';
    out.push({
      from: t.dir,
      to: claudeProjectSlug(dstPath + rel),
      rel,
      cwd: dstPath + rel,
      sessions: Array.isArray(t.sessions) ? t.sessions : [],
      files: Number(t.files) || 0,
      bytes: Number(t.bytes) || 0,
    });
  }
  return out;
}

function shortSize(n) {
  const v = Number(n) || 0;
  if (v >= 1024 ** 3) return (v / 1024 ** 3).toFixed(2) + ' GB';
  if (v >= 1024 ** 2) return (v / 1024 ** 2).toFixed(1) + ' MB';
  if (v >= 1024) return (v / 1024).toFixed(1) + ' KB';
  return v + ' B';
}

// ---------------------------------------------------------------------------------------------------------
// Remote scripts (python3 on the nodes; python 3.6+)
// ---------------------------------------------------------------------------------------------------------

const PY_COMMON = String.raw`
import os, sys, json, base64, re, shutil, time, glob, fnmatch

CFG = json.loads(base64.b64decode("__CFG_B64__").decode("utf-8"))

# Claude Code (JS) replaces every UTF-16 unit that is not [a-zA-Z0-9]: a non-BMP char gives two '-'
def slug(p):
    return re.sub(r"[^a-zA-Z0-9]", lambda m: "-" * (2 if ord(m.group(0)) > 0xFFFF else 1), p)

def out(o):
    sys.stdout.write(json.dumps(o) + "\n")
    sys.stdout.flush()

def tools():
    return dict((t, bool(shutil.which(t))) for t in ("tar", "find", "awk", "zstd", "gzip"))
`;

/** Source check: size with excludes (time-boxed), processes inside the dir, transcript dirs of the project. */
const CHECK_SRC_PY = PY_COMMON + String.raw`
src = CFG["dir"]
pats = CFG.get("excludes") or []
deadline = time.time() + float(CFG.get("budgetSec", 15))
res = {"ok": True, "home": os.path.expanduser("~"), "tools": tools()}
res["exists"] = os.path.lexists(src)
res["isDir"] = os.path.isdir(src)
res["real"] = os.path.realpath(src)

def excluded(name, rel):
    for p in pats:
        if "/" in p:
            if fnmatch.fnmatchcase(rel, p) or fnmatch.fnmatchcase(rel, "*/" + p):
                return True
        elif fnmatch.fnmatchcase(name, p):
            return True
    return False

files = 0
total = 0
truncated = False
if res["isDir"]:
    stack = [""]
    while stack:
        if time.time() > deadline:
            truncated = True
            break
        rel_dir = stack.pop()
        try:
            it = os.scandir(os.path.join(src, rel_dir) if rel_dir else src)
        except OSError:
            continue
        with it:
            for e in it:
                rel = rel_dir + "/" + e.name if rel_dir else e.name
                if excluded(e.name, rel):
                    continue
                try:
                    if e.is_dir(follow_symlinks=False):
                        stack.append(rel)
                    elif e.is_file(follow_symlinks=False):
                        files += 1
                        total += e.stat(follow_symlinks=False).st_size
                except OSError:
                    pass
res["files"] = files
res["bytes"] = total
res["truncated"] = truncated

bases = [src]
if res["real"] != src:
    bases.append(res["real"])

busy = {}
try:
    for pid in os.listdir("/proc"):
        if not pid.isdigit():
            continue
        try:
            cwd = os.readlink("/proc/" + pid + "/cwd")
        except OSError:
            continue
        if not any(cwd == b or cwd.startswith(b + "/") for b in bases):
            continue
        try:
            with open("/proc/" + pid + "/comm") as f:
                comm = f.read().strip() or "?"
        except Exception:
            comm = "?"
        busy[comm] = busy.get(comm, 0) + 1
except Exception:
    pass
res["busy"] = busy

def mtime(p):
    try:
        return os.path.getmtime(p)
    except OSError:
        return 0

def first_cwd(p):
    try:
        with open(p, "rb") as f:
            head = f.read(262144)
    except OSError:
        return None
    for line in head.split(b"\n"):
        if b'"cwd"' not in line:
            continue
        try:
            o = json.loads(line.decode("utf-8", "replace"))
        except Exception:
            continue
        if isinstance(o, dict) and isinstance(o.get("cwd"), str) and o["cwd"]:
            return o["cwd"].rstrip("/") or "/"
    return None

def rel_for(name, cwd):
    # the dir name is the slug of the dir Claude started in; cwd fields can be deeper (cd during a session)
    for b in bases:
        if cwd != b and not cwd.startswith(b + "/"):
            continue
        c = cwd
        while len(c) >= len(b):
            if slug(c) == name:
                return c[len(b):]
            if c == b:
                break
            c = c.rsplit("/", 1)[0] or "/"
    return None

def dir_size(d):
    n = 0
    b = 0
    for dp, dns, fns in os.walk(d):
        for fn in fns:
            try:
                st = os.lstat(os.path.join(dp, fn))
            except OSError:
                continue
            n += 1
            b += st.st_size
    return n, b

found = []
if CFG.get("history"):
    root = os.path.expanduser("~/.claude/projects")
    slugs = [slug(b) for b in bases]
    try:
        names = sorted(os.listdir(root))
    except OSError:
        names = []
    for name in names:
        exact = name in slugs
        if not exact and not any(name.startswith(s + "-") for s in slugs):
            continue
        d = os.path.join(root, name)
        if not os.path.isdir(d) or os.path.islink(d):
            continue
        jsonls = sorted(glob.glob(os.path.join(d, "*.jsonl")), key=mtime, reverse=True)
        cwd = None
        for p in jsonls[:20]:
            cwd = first_cwd(p)
            if cwd:
                break
        rel = rel_for(name, cwd) if cwd else None
        if rel is None:
            if not exact:
                continue
            rel = ""
        sessions = []
        for p in jsonls:
            try:
                st = os.stat(p)
            except OSError:
                continue
            sessions.append({"id": os.path.basename(p)[:-6], "size": st.st_size, "mtime": int(st.st_mtime * 1000)})
        n, b = dir_size(d)
        found.append({"dir": name, "rel": rel, "sessions": sessions, "files": n, "bytes": b})
res["transcripts"] = found
out(res)
`;

/** Target check: what is at the target path, free space, transcript dirs already there. */
const CHECK_DST_PY = PY_COMMON + String.raw`
dst = CFG["dir"]
res = {"ok": True, "home": os.path.expanduser("~"), "tools": tools()}
res["exists"] = os.path.lexists(dst)
res["isDir"] = os.path.isdir(dst)
entries = 0
sample = []
if res["isDir"]:
    try:
        it = os.scandir(dst)
        with it:
            for e in it:
                entries += 1
                if len(sample) < 5:
                    sample.append(e.name)
                if entries >= 1000:
                    break
    except OSError as e:
        res["listError"] = str(e)
res["entries"] = entries
res["sample"] = sample
a = dst
while a != "/" and not os.path.isdir(a):
    a = os.path.dirname(a) or "/"
try:
    st = os.statvfs(a)
    res["freeBytes"] = st.f_bavail * st.f_frsize
except OSError:
    res["freeBytes"] = None
res["writable"] = os.access(a, os.W_OK)
td = {}
root = os.path.expanduser("~/.claude/projects")
s = CFG["slug"]
try:
    names = os.listdir(root)
except OSError:
    names = []
for name in names:
    if name != s and not name.startswith(s + "-"):
        continue
    try:
        td[name] = [f[:-6] for f in os.listdir(os.path.join(root, name)) if f.endswith(".jsonl")][:5000]
    except OSError:
        pass
res["transcriptDirs"] = td
out(res)
`;

/**
 * Target: installs the transcripts unpacked in <stage>/<source slug>/ into ~/.claude/projects/<target slug>/,
 * rewriting the "cwd" field of every JSONL line from the source path to the target path. mtimes are kept
 * (the sidebar sorts by them); existing files are kept unless CFG.overwrite. Argument: the stage dir.
 */
const HISTORY_INSTALL_PY = PY_COMMON + String.raw`
SRCS = CFG["src"] if isinstance(CFG["src"], list) else [CFG["src"]]
DST = CFG["dst"]
OVERWRITE = bool(CFG.get("overwrite"))

def map_cwd(v):
    for s in SRCS:
        if v == s:
            return DST
        if v.startswith(s + "/"):
            return DST + v[len(s):]
    return None

def rewrite_line(raw):
    body = raw
    end = b""
    if body.endswith(b"\r\n"):
        body, end = body[:-2], b"\r\n"
    elif body.endswith(b"\n"):
        body, end = body[:-1], b"\n"
    if b'"cwd"' not in body:
        return raw, False
    try:
        obj = json.loads(body.decode("utf-8"))
    except Exception:
        return raw, False
    if not isinstance(obj, dict) or not isinstance(obj.get("cwd"), str):
        return raw, False
    new = map_cwd(obj["cwd"])
    if new is None or new == obj["cwd"]:
        return raw, False
    obj["cwd"] = new
    try:
        text = json.dumps(obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    except UnicodeEncodeError:
        text = json.dumps(obj, separators=(",", ":")).encode("ascii")
    return text + end, True

def install_jsonl(sp, tp):
    changed = 0
    tmp = tp + ".takt-tmp"
    with open(sp, "rb") as fi, open(tmp, "wb") as fo:
        for raw in fi:
            line, ch = rewrite_line(raw)
            if ch:
                changed += 1
            fo.write(line)
    st = os.stat(sp)
    os.utime(tmp, (st.st_atime, st.st_mtime))
    os.replace(tmp, tp)
    return changed

def main(stage):
    root = os.path.expanduser("~/.claude/projects")
    summary = {"ok": True, "files": 0, "jsonl": 0, "rewritten": 0, "skipped": 0, "sessions": [], "skippedSessions": []}
    for m in CFG["dirs"]:
        s = os.path.join(stage, m["from"])
        if not os.path.isdir(s):
            continue
        t = os.path.join(root, m["to"])
        for dp, dns, fns in os.walk(s):
            rel = os.path.relpath(dp, s)
            td = t if rel == "." else os.path.join(t, rel)
            os.makedirs(td, exist_ok=True)
            for fn in fns:
                sp = os.path.join(dp, fn)
                tp = os.path.join(td, fn)
                top = rel == "." and fn.endswith(".jsonl")
                if os.path.lexists(tp) and not OVERWRITE:
                    summary["skipped"] += 1
                    if top:
                        summary["skippedSessions"].append(fn[:-6])
                    continue
                if fn.endswith(".jsonl"):
                    summary["rewritten"] += install_jsonl(sp, tp)
                    summary["jsonl"] += 1
                    if top:
                        summary["sessions"].append(fn[:-6])
                else:
                    shutil.move(sp, tp)
                summary["files"] += 1
    out(summary)

main(sys.argv[1])
`;

function pythonInvocation(script, cfg) {
  const code = script.replace('__CFG_B64__', () => Buffer.from(JSON.stringify(cfg), 'utf8').toString('base64'));
  return 'python3 -c "import base64;exec(base64.b64decode(\'' + Buffer.from(code, 'utf8').toString('base64') + '\'))"';
}

// ---------------------------------------------------------------------------------------------------------
// Process helpers
// ---------------------------------------------------------------------------------------------------------

function killChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  try { child.kill('SIGTERM'); } catch {}
  const t = setTimeout(() => {
    try {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    } catch {}
  }, 3000);
  if (t.unref) t.unref();
}

function onLines(stream, cb) {
  if (!stream) return;
  let buf = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    buf += chunk;
    const parts = buf.split('\n');
    buf = parts.pop();
    if (buf.length > 65536) buf = '';
    for (const line of parts) {
      try { cb(line); } catch {}
    }
  });
  stream.on('end', () => {
    if (buf) {
      try { cb(buf); } catch {}
    }
    buf = '';
  });
  stream.on('error', () => {});
}

function pushTail(arr, line, max = 20) {
  const s = String(line || '').trim();
  if (!s) return;
  arr.push(s.length > 400 ? s.slice(0, 400) + '…' : s);
  if (arr.length > max) arr.shift();
}

function sshFailureText(r) {
  const lines = String((r && r.stderr) || '').split('\n').map((l) => l.trim()).filter(Boolean);
  if (r && r.timedOut) return '连接超时';
  if (lines.some((l) => /python3: (command )?not found/.test(l))) return '没有 python3';
  const last = lines.slice(-2).join(' ');
  if (r && r.code === 255) return '无法连接' + (last ? '（' + last + '）' : '');
  return last || ('退出码 ' + (r ? r.code : '?'));
}

// ---------------------------------------------------------------------------------------------------------
// Jobs
// ---------------------------------------------------------------------------------------------------------

/**
 * deps:
 *   getNode(id)                    -> the node from nodes.json, or null (never another node as fallback)
 *   sshArgsFor(node)               -> optional route selection: ssh options + destination for the node, ending
 *                                     with the destination; anything else falls back to [node.sshHost]
 *   registerProject(node, path)    -> make the copied project visible in the sidebar (SQLite)
 *   markProjectRemoved(node, path) -> after a move: hide the source project
 *   refreshNode(node)              -> optional async rescan of a node (awaited at most 15 s)
 *   log(msg); spawn (tests only)
 */
function createProjectTransfer(deps = {}) {
  const spawnFn = typeof deps.spawn === 'function' ? deps.spawn : spawn;
  const jobs = new Map();
  const scanCache = new Map();

  function log(msg) {
    try {
      if (typeof deps.log === 'function') deps.log(msg);
    } catch {}
  }

  function getNode(id) {
    const key = String(id == null ? '' : id).trim();
    if (!key || typeof deps.getNode !== 'function') return null;
    try {
      const n = deps.getNode(key);
      return n && typeof n === 'object' && n.id === key ? n : null;
    } catch {
      return null;
    }
  }

  // Destination part of the ssh command line: the one place route selection plugs in.
  function routeArgs(node) {
    if (typeof deps.sshArgsFor === 'function') {
      try {
        const a = deps.sshArgsFor(node);
        // must end with the destination: not an option, nor the value of an option such as -o / -p / -i
        const valid = Array.isArray(a) && a.length && a.every((x) => typeof x === 'string' && x) &&
          !a[a.length - 1].startsWith('-') && !(a.length > 1 && /^-[BbcDEeFIiJLlmOoPpQRSWw]$/.test(a[a.length - 2]));
        if (valid) return a.slice();
      } catch {}
    }
    const host = String((node && node.sshHost) || '').trim();
    if (!host || host.startsWith('-') || /\s/.test(host)) {
      throw new TransferError('机器「' + ((node && (node.badge || node.id)) || '?') + '」的 SSH Host 无效');
    }
    return [host];
  }

  /** The single helper for ssh argument lists: our options (first, so they win) + route + remote command. */
  function sshArgv(node, remoteCmd, { bulk = false } = {}) {
    const opts = [
      '-T',
      '-o', 'BatchMode=yes',
      '-o', 'ConnectTimeout=10',
      '-o', 'ServerAliveInterval=15',
      '-o', 'ServerAliveCountMax=4',
      '-o', 'ClearAllForwardings=yes',
      '-o', 'LogLevel=ERROR',
    ];
    // bulk data gets its own connection (never a shared ControlMaster) and no ssh compression on top of ours
    if (bulk) opts.push('-o', 'ControlMaster=no', '-o', 'ControlPath=none', '-o', 'Compression=no');
    return [...opts, ...routeArgs(node), remoteCmd];
  }

  function spawnSsh(node, remoteCmd, opts, stdio) {
    return spawnFn('ssh', sshArgv(node, remoteCmd, opts), { stdio, env: process.env });
  }

  /** Short remote command with a hard timeout. Never rejects. */
  function runRemote(node, cmd, { timeoutMs = SHORT_TIMEOUT_MS, job = null } = {}) {
    return new Promise((resolve) => {
      let child;
      try {
        child = spawnSsh(node, cmd, {}, ['ignore', 'pipe', 'pipe']);
      } catch (err) {
        resolve({ code: -1, stdout: '', stderr: String((err && err.message) || err), timedOut: false });
        return;
      }
      if (job) job.children.add(child);
      const out = [];
      let outLen = 0;
      let errText = '';
      let timedOut = false;
      let done = false;
      const timer = setTimeout(() => {
        timedOut = true;
        killChild(child);
      }, timeoutMs);
      if (timer.unref) timer.unref();
      child.stdout.on('data', (d) => {
        if (outLen < 8 * 1024 * 1024) {
          out.push(d);
          outLen += d.length;
        }
      });
      child.stderr.on('data', (d) => {
        if (errText.length < 65536) errText += d.toString();
      });
      child.stdout.on('error', () => {});
      child.stderr.on('error', () => {});
      const finish = (code) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (job) job.children.delete(child);
        resolve({ code, stdout: Buffer.concat(out).toString('utf8'), stderr: errText, timedOut });
      };
      child.on('error', (err) => {
        errText += String((err && err.message) || err);
        finish(-1);
      });
      child.on('close', (code) => finish(code == null ? -1 : code));
    });
  }

  async function runPython(node, script, cfg, opts) {
    const r = await runRemote(node, pythonInvocation(script, cfg), opts);
    const line = String(r.stdout || '').trim().split('\n').pop();
    if (r.code === 0 && line) {
      try {
        const data = JSON.parse(line);
        if (data && data.ok) return { ok: true, data };
      } catch {}
    }
    return { ok: false, error: sshFailureText(r) };
  }

  // ------------------------------------------------------------------------------------------------------
  // Check
  // ------------------------------------------------------------------------------------------------------

  function resolveInput(body) {
    const b = body && typeof body === 'object' ? body : {};
    const srcNode = getNode(b.srcNodeId);
    if (!srcNode) throw new TransferError('找不到源机器');
    const dstNode = getNode(b.dstNodeId);
    if (!dstNode) throw new TransferError('请选择目标机器');
    if (srcNode.id === dstNode.id) throw new TransferError('目标机器不能和源机器相同');
    for (const n of [srcNode, dstNode]) {
      if (!n.sshHost) throw new TransferError('机器「' + (n.badge || n.id) + '」还没有绑定 SSH Host');
      if (n.enabled === false) throw new TransferError('机器「' + (n.badge || n.id) + '」未启用');
      routeArgs(n); // validates the host
    }
    const srcRoot = workRootOf(srcNode);
    const dstRoot = workRootOf(dstNode);
    const srcPath = normalizeRemotePath(b.srcPath);
    if (!isInside(srcPath, srcRoot)) throw new TransferError('只能流转 ' + srcRoot + ' 里的项目（不能是整个工作区）');
    const rawDst = String(b.dstPath == null ? '' : b.dstPath).trim();
    const dstPath = rawDst ? normalizeRemotePath(rawDst) : defaultTargetPath(srcPath, srcRoot, dstRoot);
    if (!isInside(dstPath, dstRoot)) throw new TransferError('目标路径必须在目标机器的工作区 ' + dstRoot + ' 之内');
    return {
      srcNode,
      dstNode,
      srcRoot,
      dstRoot,
      srcPath,
      dstPath,
      excludes: normalizeExcludes(b.excludes),
      includeHistory: b.includeHistory !== false,
      move: Boolean(b.move),
      overwrite: Boolean(b.overwrite),
    };
  }

  async function scanSource(inp, fresh) {
    const key = JSON.stringify([inp.srcNode.id, inp.srcNode.sshHost, inp.srcPath, inp.excludes, inp.includeHistory]);
    const now = Date.now();
    for (const [k, v] of scanCache) if (now - v.at > SCAN_CACHE_MS) scanCache.delete(k);
    const hit = scanCache.get(key);
    if (!fresh && hit) return hit.result;
    const result = await runPython(inp.srcNode, CHECK_SRC_PY, {
      dir: inp.srcPath,
      excludes: inp.excludes,
      history: inp.includeHistory,
      budgetSec: 15,
    }, { timeoutMs: CHECK_TIMEOUT_MS });
    if (result.ok) scanCache.set(key, { at: Date.now(), result });
    return result;
  }

  /** Runs both checks; returns { report (for the UI), plan (for a job) }. Invalid input throws. */
  async function evaluate(body, { fresh = false } = {}) {
    const inp = resolveInput(body);
    const [srcRes, dstRes] = await Promise.all([
      scanSource(inp, fresh),
      runPython(inp.dstNode, CHECK_DST_PY, { dir: inp.dstPath, slug: claudeProjectSlug(inp.dstPath) }, { timeoutMs: CHECK_TIMEOUT_MS }),
    ]);
    const errors = [];
    const warnings = [];
    const s = srcRes.ok ? srcRes.data : {};
    const d = dstRes.ok ? dstRes.data : {};
    const srcName = inp.srcNode.badge || inp.srcNode.id;
    const dstName = inp.dstNode.badge || inp.dstNode.id;
    if (!srcRes.ok) errors.push('源机器 ' + srcName + ' 检查失败：' + srcRes.error);
    else if (!s.isDir) errors.push('源目录不存在：' + inp.srcPath);
    if (!dstRes.ok) errors.push('目标机器 ' + dstName + ' 检查失败：' + dstRes.error);
    for (const [res, name] of [[srcRes, srcName], [dstRes, dstName]]) {
      if (!res.ok) continue;
      const t = res.data.tools || {};
      const missing = ['tar', 'find', 'awk'].filter((x) => !t[x]);
      if (missing.length) errors.push(name + ' 缺少命令：' + missing.join(', '));
    }
    const compression = pickCompression(s.tools, d.tools);
    const exists = Boolean(d.exists);
    const nonEmpty = Boolean(d.isDir) && Number(d.entries) > 0;
    if (dstRes.ok) {
      if (exists && !d.isDir) errors.push('目标路径已存在，但不是目录');
      if (inp.move && nonEmpty) errors.push('移动只能到不存在或空的目标目录');
      if (d.writable === false) errors.push('目标位置没有写权限');
      if (srcRes.ok && typeof d.freeBytes === 'number') {
        if (!s.truncated && s.bytes > d.freeBytes) errors.push('目标磁盘空间不足：需要约 ' + shortSize(s.bytes) + '，可用 ' + shortSize(d.freeBytes));
        else if (s.bytes > d.freeBytes * 0.8) warnings.push('目标磁盘空间紧张（可用 ' + shortSize(d.freeBytes) + '）');
      }
    }
    const busy = s.busy && typeof s.busy === 'object' ? s.busy : {};
    const busyNames = Object.keys(busy);
    if (busyNames.length) {
      const list = busyNames.slice(0, 6).map((k) => k + ' ×' + busy[k]).join('、');
      warnings.push('源目录里有进程在运行（' + list + '）' +
        (inp.move ? '：移动会删除它们正在用的目录，建议先退出 Claude 和终端' : '：复制的是此刻的状态'));
    }
    if (s.truncated) warnings.push('源目录很大，文件数和大小是估算值');
    if (compression === 'none' && srcRes.ok && dstRes.ok) warnings.push('两台机器没有共同的 zstd / gzip，将不压缩传输');

    const transcriptDirs = inp.includeHistory && Array.isArray(s.transcripts) ? mapTranscriptDirs(s.transcripts, inp.dstPath) : [];
    const existing = d.transcriptDirs && typeof d.transcriptDirs === 'object' ? d.transcriptDirs : {};
    const sessions = [];
    const seen = new Set();
    const conflictIds = [];
    let historyFiles = 0;
    let historyBytes = 0;
    for (const t of transcriptDirs) {
      historyFiles += t.files;
      historyBytes += t.bytes;
      const there = new Set(Array.isArray(existing[t.to]) ? existing[t.to] : []);
      for (const sess of t.sessions) {
        if (!sess || typeof sess.id !== 'string' || seen.has(sess.id)) continue;
        seen.add(sess.id);
        if (there.has(sess.id)) conflictIds.push(sess.id);
        sessions.push({ id: sess.id, cwd: t.cwd, size: Number(sess.size) || 0, mtime: Number(sess.mtime) || 0 });
      }
    }
    sessions.sort((a, b) => b.mtime - a.mtime);
    if (conflictIds.length) {
      warnings.push('目标机器上已有 ' + conflictIds.length + ' 个同 ID 的对话记录：' +
        (inp.overwrite ? '会被覆盖' : '保留目标机器上的版本（勾选覆盖则替换）'));
    }

    const report = {
      ok: true,
      canStart: errors.length === 0,
      errors,
      warnings,
      conflict: nonEmpty,
      confirmName: posix.basename(inp.srcPath),
      compression,
      excludes: inp.excludes,
      defaults: DEFAULT_EXCLUDES.slice(),
      src: {
        nodeId: inp.srcNode.id,
        badge: srcName,
        path: inp.srcPath,
        files: Number(s.files) || 0,
        bytes: Number(s.bytes) || 0,
        estimate: Boolean(s.truncated),
        busy,
      },
      dst: {
        nodeId: inp.dstNode.id,
        badge: dstName,
        path: inp.dstPath,
        root: inp.dstRoot,
        localWorkAlias: inp.dstNode.localWorkAlias || '',
        exists,
        isDir: Boolean(d.isDir),
        entries: Number(d.entries) || 0,
        sample: Array.isArray(d.sample) ? d.sample : [],
        freeBytes: typeof d.freeBytes === 'number' ? d.freeBytes : null,
      },
      history: {
        included: inp.includeHistory,
        dirs: transcriptDirs.length,
        sessions: sessions.slice(0, 300),
        sessionCount: sessions.length,
        files: historyFiles,
        bytes: historyBytes,
        conflicts: conflictIds.length,
      },
    };
    const srcAliases = [inp.srcPath];
    if (typeof s.real === 'string' && s.real.startsWith('/') && s.real !== inp.srcPath) srcAliases.push(s.real);
    const plan = {
      inp,
      compression,
      expected: { files: Number(s.files) || 0, bytes: Number(s.bytes) || 0, estimate: Boolean(s.truncated) },
      dstExisted: exists,
      dstNonEmpty: nonEmpty,
      transcriptDirs,
      sessions,
      srcAliases,
    };
    return { report, plan };
  }

  async function check(body) {
    const { report } = await evaluate(body);
    return report;
  }

  // ------------------------------------------------------------------------------------------------------
  // Running a job
  // ------------------------------------------------------------------------------------------------------

  function sameOrNested(a, b) {
    return a.nodeId === b.nodeId && (a.path === b.path || isInside(a.path, b.path) || isInside(b.path, a.path));
  }

  function publicJob(job) {
    const p = job.progress;
    const now = job.endedAt || Date.now();
    const lastSample = job.samples.length ? job.samples[job.samples.length - 1].t : 0;
    const live = job.state === 'running' && now - lastSample < 4000;
    const speed = live ? p.speed : 0;
    const rawSpeed = live ? p.rawSpeed : 0;
    const etaSec = job.phase === 'copy' && rawSpeed > 0 && p.expectedBytes > p.rawBytes
      ? Math.round((p.expectedBytes - p.rawBytes) / rawSpeed)
      : 0;
    return {
      id: job.id,
      state: job.state,
      phase: job.phase,
      phaseLabel: PHASE_LABELS[job.phase] || job.phase,
      cancellable: job.state === 'running' && !job.cancelled && job.phase !== 'delete' && job.phase !== 'register',
      move: job.move,
      includeHistory: job.includeHistory,
      compression: job.compression,
      excludes: job.excludes,
      src: job.src,
      dst: job.dst,
      startedAt: job.startedAt,
      endedAt: job.endedAt,
      elapsedMs: now - job.startedAt,
      progress: {
        wireBytes: p.wireBytes,
        rawBytes: p.rawBytes,
        files: p.files,
        expectedFiles: p.expectedFiles,
        expectedBytes: p.expectedBytes,
        estimate: p.estimate,
        speed,
        rawSpeed,
        etaSec,
      },
      verify: job.verify,
      history: job.history,
      sourceDeleted: job.sourceDeleted,
      warnings: job.warnings.slice(),
      error: job.error,
    };
  }

  function warn(job, msg) {
    if (msg && !job.warnings.includes(msg)) job.warnings.push(msg);
    log(job.id + ' warning: ' + msg);
  }

  function setPhase(job, phase) {
    if (job.cancelled) throw new TransferError('已取消', 499);
    job.phase = phase;
    log(job.id + ' ' + phase);
  }

  function sampleProgress(job) {
    const now = Date.now();
    const s = job.samples;
    if (s.length && now - s[s.length - 1].t < 1000) return;
    s.push({ t: now, w: job.progress.wireBytes, r: job.progress.rawBytes });
    while (s.length > 2 && now - s[0].t > 8000) s.shift();
    const a = s[0];
    const b = s[s.length - 1];
    const dt = (b.t - a.t) / 1000;
    if (dt >= 0.9) {
      job.progress.speed = Math.max(0, Math.round((b.w - a.w) / dt));
      job.progress.rawSpeed = Math.max(0, Math.round((b.r - a.r) / dt));
    }
  }

  /**
   * ssh src <srcCmd> | (byte counter) | ssh dst <dstCmd>. Resolves when both ends exited cleanly, rejects
   * otherwise. A stalled pipe (no bytes, no listing for STALL_TIMEOUT_MS) or a job past MAX_JOB_MS is killed.
   */
  function streamPipe(job, { srcCmd, dstCmd, onSrcLine }) {
    const { srcNode, dstNode } = job.plan.inp;
    return new Promise((resolve, reject) => {
      let src = null;
      let dst = null;
      try {
        src = spawnSsh(srcNode, srcCmd, { bulk: true }, ['ignore', 'pipe', 'pipe']);
        dst = spawnSsh(dstNode, dstCmd, { bulk: true }, ['pipe', 'pipe', 'pipe']);
      } catch (err) {
        killChild(src);
        reject(new Error('无法启动 ssh：' + ((err && err.message) || err)));
        return;
      }
      job.children.add(src);
      job.children.add(dst);
      const st = {
        srcCode: undefined,
        dstCode: undefined,
        srcErr: [],
        dstErr: [],
        dstOut: '',
        tarExit: null,
        decExit: null,
        stalled: false,
        overtime: false,
      };
      let lastActivity = Date.now();
      const counter = new Transform({
        transform(chunk, _enc, cb) {
          job.progress.wireBytes += chunk.length;
          lastActivity = Date.now();
          sampleProgress(job);
          cb(null, chunk);
        },
      });
      const ignore = () => {};
      src.stdout.on('error', ignore);
      counter.on('error', ignore);
      dst.stdin.on('error', ignore);
      dst.stdout.on('error', ignore);
      src.stdout.pipe(counter).pipe(dst.stdin);
      onLines(src.stderr, (line) => {
        lastActivity = Date.now();
        const m = /^TAKT_TAR_EXIT=(\d+)/.exec(line);
        if (m) {
          st.tarExit = Number(m[1]);
          return;
        }
        if (onSrcLine && onSrcLine(line)) return;
        pushTail(st.srcErr, line);
      });
      onLines(dst.stderr, (line) => {
        const m = /^TAKT_DEC_EXIT=(\d+)/.exec(line);
        if (m) {
          st.decExit = Number(m[1]);
          return;
        }
        if (/^TAKT_UNTAR_EXIT=\d+/.test(line)) return;
        pushTail(st.dstErr, line);
      });
      dst.stdout.on('data', (chunk) => {
        if (st.dstOut.length < 1024 * 1024) st.dstOut += chunk.toString();
      });
      const watchdog = setInterval(() => {
        const now = Date.now();
        if (now - lastActivity > STALL_TIMEOUT_MS) st.stalled = true;
        else if (now - job.startedAt > MAX_JOB_MS) st.overtime = true;
        else return;
        killChild(src);
        killChild(dst);
      }, 5000);
      if (watchdog.unref) watchdog.unref();
      let graceTimer = null;

      const settle = () => {
        clearInterval(watchdog);
        if (graceTimer) clearTimeout(graceTimer);
        if (job.cancelled) {
          reject(new TransferError('已取消', 499));
          return;
        }
        if (st.stalled) {
          reject(new Error('传输停滞超过 ' + Math.round(STALL_TIMEOUT_MS / 60000) + ' 分钟，已中止'));
          return;
        }
        if (st.overtime) {
          reject(new Error('传输超过 ' + Math.round(MAX_JOB_MS / 3600000) + ' 小时，已中止'));
          return;
        }
        // tar exit 1 = a file changed while read, 2 = some files unreadable: the archive itself is complete
        const ok = st.srcCode === 0 && st.dstCode === 0 && st.tarExit !== null && st.tarExit <= 2 &&
          (st.decExit === null || st.decExit === 0);
        if (ok) {
          resolve({ tarExit: st.tarExit, srcErr: st.srcErr, dstErr: st.dstErr, dstOut: st.dstOut });
          return;
        }
        const parts = [];
        if (st.dstErr.length) parts.push('目标机器：' + st.dstErr.slice(-3).join('；'));
        if (st.srcErr.length) parts.push('源机器：' + st.srcErr.slice(-3).join('；'));
        if (!parts.length) {
          parts.push('ssh 退出码 源=' + st.srcCode + ' 目标=' + st.dstCode + (st.tarExit === null ? '（源机器 tar 未运行）' : ''));
        }
        reject(new Error(parts.join(' ')));
      };

      const closed = (which, code) => {
        const key = which === 'src' ? 'srcCode' : 'dstCode';
        if (st[key] !== undefined) return;
        st[key] = code == null ? -1 : code;
        job.children.delete(which === 'src' ? src : dst);
        // the other end cannot finish by itself once this one failed
        if (which === 'dst' && st.dstCode !== 0 && st.srcCode === undefined) killChild(src);
        if (which === 'src' && st.srcCode !== 0 && st.dstCode === undefined) {
          graceTimer = setTimeout(() => killChild(dst), 15000);
          if (graceTimer.unref) graceTimer.unref();
        }
        if (st.srcCode !== undefined && st.dstCode !== undefined) settle();
      };
      src.on('error', (err) => {
        pushTail(st.srcErr, (err && err.message) || String(err));
        closed('src', -1);
      });
      dst.on('error', (err) => {
        pushTail(st.dstErr, (err && err.message) || String(err));
        closed('dst', -1);
      });
      src.on('close', (code) => closed('src', code));
      dst.on('close', (code) => closed('dst', code));
    });
  }

  async function copyProject(job) {
    const { inp, compression } = job.plan;
    const r = await streamPipe(job, {
      srcCmd: buildSourceTarCommand({ dir: inp.srcPath, excludes: inp.excludes, compression }),
      dstCmd: buildTargetUntarCommand({ dir: inp.dstPath, compression }),
      onSrcLine: (line) => {
        const e = parseTarVerboseLine(line);
        if (!e) return false;
        if (e.isFile) {
          job.progress.files += 1;
          job.progress.rawBytes += e.size;
          sampleProgress(job);
        }
        return true;
      },
    });
    if (r.tarExit === 1) warn(job, '有文件在复制过程中发生了变化（复制的是读取时的内容）');
    if (r.tarExit === 2) warn(job, '部分文件读取失败：' + (r.srcErr.slice(-3).join('；') || 'tar 退出码 2'));
  }

  async function copyHistory(job) {
    const { inp, compression, transcriptDirs } = job.plan;
    const codec = CODECS[compression] || CODECS.gzip;
    const names = transcriptDirs.map((t) => shq('./' + t.from)).join(' ');
    const srcCmd = 'cd -- "$HOME/.claude/projects" || exit 3; { LC_ALL=C tar -cf - ' + names +
      ' ; echo "TAKT_TAR_EXIT=$?" >&2; } | ' + codec.compress;
    const py = pythonInvocation(HISTORY_INSTALL_PY, {
      src: job.plan.srcAliases,
      dst: inp.dstPath,
      overwrite: inp.overwrite,
      dirs: transcriptDirs.map((t) => ({ from: t.from, to: t.to })),
    });
    // staging dir next to ~/.claude (not /tmp, often RAM-backed); leftovers of killed runs are swept
    const dstCmd = 'S="$HOME/.cache/takt-transfer"; mkdir -p "$S" && find "$S" -mindepth 1 -maxdepth 1 -mmin +120 -exec rm -rf {} + ; ' +
      'D=$(mktemp -d "$S/hist.XXXXXX") || exit 3; { ' + codec.decompress + '; echo "TAKT_DEC_EXIT=$?" >&2; } | ' +
      'tar -C "$D" -xf - --warning=no-timestamp; rc=$?; echo "TAKT_UNTAR_EXIT=$rc" >&2; ' +
      'if [ "$rc" -eq 0 ]; then ' + py + ' "$D"; rc=$?; fi; rm -rf -- "$D"; exit $rc';
    const r = await streamPipe(job, { srcCmd, dstCmd });
    let summary = null;
    try {
      summary = JSON.parse(String(r.dstOut || '').trim().split('\n').pop());
    } catch {}
    if (!summary || !summary.ok) throw new Error('目标机器没有返回结果');
    if (r.tarExit >= 1) warn(job, '部分对话记录读取失败：' + (r.srcErr.slice(-2).join('；') || 'tar 退出码 ' + r.tarExit));
    const skipped = Array.isArray(summary.skippedSessions) ? summary.skippedSessions.length : 0;
    if (skipped) warn(job, skipped + ' 个对话在目标机器上已存在，保留了目标机器上的版本');
    job.history = {
      ok: true,
      files: Number(summary.files) || 0,
      rewritten: Number(summary.rewritten) || 0,
      skipped: Number(summary.skipped) || 0,
      sessions: job.plan.sessions.slice(0, 300),
      sessionCount: job.plan.sessions.length,
      archivedTo: '',
    };
  }

  async function verify(job) {
    const { inp } = job.plan;
    const [ra, rb] = await Promise.all([
      runRemote(inp.srcNode, buildCountCommand(inp.srcPath, inp.excludes), { timeoutMs: COUNT_TIMEOUT_MS, job }),
      runRemote(inp.dstNode, buildCountCommand(inp.dstPath, inp.excludes), { timeoutMs: COUNT_TIMEOUT_MS, job }),
    ]);
    if (job.cancelled) throw new TransferError('已取消', 499);
    const a = parseCount(ra.stdout);
    const b = parseCount(rb.stdout);
    const strict = !job.plan.dstNonEmpty;
    const ok = Boolean(a && b && a.files === b.files && a.bytes === b.bytes);
    job.verify = { ok, strict, src: a, dst: b };
    if (!a || !b) {
      const why = !a ? '源机器：' + sshFailureText(ra) : '目标机器：' + sshFailureText(rb);
      if (inp.move) throw new Error('无法校验（' + why + '），源目录未删除');
      warn(job, '无法校验（' + why + '）');
      return;
    }
    if (ok) return;
    const detail = '源 ' + a.files + ' 个文件 / ' + shortSize(a.bytes) + '，目标 ' + b.files + ' 个文件 / ' + shortSize(b.bytes);
    if (inp.move) throw new Error('校验不一致（' + detail + '），源目录未删除');
    if (strict) warn(job, '校验不一致：' + detail);
    else warn(job, '目标目录原本就有内容，数量不同属正常（' + detail + '）');
  }

  async function deleteSource(job) {
    const { inp, transcriptDirs } = job.plan;
    // 1. the source's transcripts move aside: kept, but no longer listed under the old path
    if (inp.includeHistory && transcriptDirs.length && job.history && job.history.ok) {
      const stamp = new Date().toISOString().replace(/[^0-9TZ]/g, '-');
      const names = transcriptDirs.map((t) => shq('./' + t.from)).join(' ');
      const cmd = 'A="$HOME/.claude/takt-moved/' + stamp + '" && mkdir -p "$A" && cd -- "$HOME/.claude/projects" && mv -- ' + names + ' "$A"/';
      const r = await runRemote(inp.srcNode, cmd, { timeoutMs: SHORT_TIMEOUT_MS, job });
      if (r.code === 0) job.history.archivedTo = '~/.claude/takt-moved/' + stamp;
      else warn(job, '源机器上的对话记录未能移走：' + sshFailureText(r));
    }
    // 2. the project directory
    const q = shq(inp.srcPath);
    const r = await runRemote(inp.srcNode, 'rm -rf -- ' + q + '; if [ -e ' + q + ' ]; then echo TAKT_RM_LEFT; exit 1; fi; echo TAKT_RM_OK', {
      timeoutMs: DELETE_TIMEOUT_MS,
      job,
    });
    if (!/TAKT_RM_OK/.test(r.stdout)) {
      throw new Error('删除源目录失败（' + sshFailureText(r) + '）；目标机器上的副本已校验完整');
    }
    job.sourceDeleted = true;
    try {
      if (typeof deps.markProjectRemoved === 'function') deps.markProjectRemoved(inp.srcNode, inp.srcPath);
    } catch (err) {
      log(job.id + ' markProjectRemoved: ' + ((err && err.message) || err));
    }
  }

  async function refresh(node) {
    if (typeof deps.refreshNode !== 'function') return;
    let timer = null;
    await Promise.race([
      Promise.resolve().then(() => deps.refreshNode(node)).catch(() => {}),
      new Promise((r) => {
        timer = setTimeout(r, REFRESH_WAIT_MS);
        if (timer.unref) timer.unref();
      }),
    ]);
    clearTimeout(timer);
  }

  async function register(job) {
    const { inp } = job.plan;
    try {
      if (typeof deps.registerProject === 'function') deps.registerProject(inp.dstNode, inp.dstPath);
    } catch (err) {
      warn(job, '登记到侧栏失败：' + ((err && err.message) || err));
    }
    await Promise.all([refresh(inp.dstNode), inp.move ? refresh(inp.srcNode) : null]);
  }

  // Removes a partial copy, but only of a directory this job created (it did not exist at the check).
  async function cleanupTarget(job) {
    const { inp } = job.plan;
    const r = await runRemote(inp.dstNode, 'sleep 2; rm -rf -- ' + shq(inp.dstPath), { timeoutMs: CLEANUP_TIMEOUT_MS });
    if (r.code === 0) log(job.id + ' removed partial copy ' + inp.dstPath);
    else warn(job, '未能清理目标机器上的部分副本 ' + inp.dstPath + '：' + sshFailureText(r));
  }

  function finishJob(job, state, error = '') {
    job.state = state;
    job.phase = state;
    job.error = error;
    job.endedAt = Date.now();
    for (const c of job.children) killChild(c);
    job.children.clear();
    log(job.id + ' ' + state + (error ? ': ' + error : ''));
  }

  async function runJob(job) {
    let copied = false;
    try {
      setPhase(job, 'copy');
      await copyProject(job);
      copied = true;
      if (job.includeHistory && job.plan.transcriptDirs.length) {
        setPhase(job, 'history');
        try {
          await copyHistory(job);
        } catch (err) {
          if (job.cancelled) throw err;
          const msg = '对话记录复制失败：' + ((err && err.message) || err);
          if (job.move) throw new Error(msg + '（项目文件已复制，源目录未删除）');
          warn(job, msg);
        }
      }
      setPhase(job, 'verify');
      await verify(job);
      if (job.move) {
        setPhase(job, 'delete');
        await deleteSource(job);
      }
      setPhase(job, 'register');
      await register(job);
      finishJob(job, 'done');
    } catch (err) {
      if (job.cancelled) finishJob(job, 'cancelled', '已取消');
      else finishJob(job, 'failed', (err && err.message) || String(err));
      if (!job.plan.dstExisted && (job.cancelled || !copied)) {
        await cleanupTarget(job).catch(() => {});
      }
    }
  }

  function pruneJobs() {
    const now = Date.now();
    const finished = [...jobs.values()].filter((j) => j.state !== 'running').sort((a, b) => a.endedAt - b.endedAt);
    for (const j of finished) {
      if (now - j.endedAt > KEEP_FINISHED_MS || jobs.size > MAX_KEPT_JOBS) jobs.delete(j.id);
    }
  }

  async function start(body) {
    const b = body && typeof body === 'object' ? body : {};
    const running = () => [...jobs.values()].filter((j) => j.state === 'running');
    if (running().length >= MAX_RUNNING_JOBS) throw new TransferError('同时进行的流转太多，请等其他任务完成', 429);
    const { report, plan } = await evaluate(b, { fresh: true });
    if (!report.canStart) throw new TransferError(report.errors[0] || '检查未通过', 400, { check: report });
    if (report.conflict && !plan.inp.overwrite) {
      throw new TransferError('目标目录已存在且不为空，需要先确认覆盖', 409, { conflict: true, check: report });
    }
    if (plan.inp.move && String(b.confirmName == null ? '' : b.confirmName).trim() !== report.confirmName) {
      throw new TransferError('移动需要输入项目名「' + report.confirmName + '」确认', 400, { check: report });
    }
    const srcLoc = { nodeId: plan.inp.srcNode.id, path: plan.inp.srcPath };
    const dstLoc = { nodeId: plan.inp.dstNode.id, path: plan.inp.dstPath };
    // checked again after the await above; from here to jobs.set() nothing else can run (single thread)
    const busy = running();
    if (busy.length >= MAX_RUNNING_JOBS) throw new TransferError('同时进行的流转太多，请等其他任务完成', 429);
    for (const j of busy) {
      if ([j.src, j.dst].some((loc) => sameOrNested(loc, srcLoc) || sameOrNested(loc, dstLoc))) {
        throw new TransferError('这个项目（或目标目录）正在流转中', 409);
      }
    }
    pruneJobs();
    const job = {
      id: crypto.randomBytes(9).toString('base64url'),
      state: 'running',
      phase: 'copy',
      startedAt: Date.now(),
      endedAt: 0,
      move: plan.inp.move,
      includeHistory: plan.inp.includeHistory,
      compression: plan.compression,
      excludes: plan.inp.excludes,
      src: { ...srcLoc, badge: report.src.badge },
      dst: { ...dstLoc, badge: report.dst.badge, localWorkAlias: report.dst.localWorkAlias },
      progress: {
        wireBytes: 0,
        rawBytes: 0,
        files: 0,
        expectedFiles: plan.expected.files,
        expectedBytes: plan.expected.bytes,
        estimate: plan.expected.estimate,
        speed: 0,
        rawSpeed: 0,
      },
      samples: [],
      verify: null,
      history: null,
      sourceDeleted: false,
      warnings: report.warnings.slice(),
      error: '',
      children: new Set(),
      cancelled: false,
      plan,
    };
    jobs.set(job.id, job);
    log(job.id + ' start ' + (job.move ? 'move ' : 'copy ') + srcLoc.nodeId + ':' + srcLoc.path + ' -> ' + dstLoc.nodeId + ':' + dstLoc.path +
      ' (' + plan.compression + (job.includeHistory ? ', with history' : '') + ')');
    runJob(job).catch((err) => {
      if (job.state === 'running') finishJob(job, 'failed', (err && err.message) || String(err));
    });
    return publicJob(job);
  }

  function get(id) {
    const job = jobs.get(String(id || ''));
    return job ? publicJob(job) : null;
  }

  function list() {
    pruneJobs();
    return [...jobs.values()].sort((a, b) => b.startedAt - a.startedAt).map(publicJob);
  }

  function cancel(id) {
    const job = jobs.get(String(id || ''));
    if (!job) return null;
    if (job.state !== 'running') return publicJob(job);
    if (job.phase === 'delete' || job.phase === 'register') throw new TransferError('正在删除源目录 / 登记，不能取消', 409);
    job.cancelled = true;
    for (const c of job.children) killChild(c);
    return publicJob(job);
  }

  /** Kills every running transfer (for a server shutdown hook). */
  function stopAll() {
    for (const job of jobs.values()) {
      if (job.state !== 'running') continue;
      job.cancelled = true;
      for (const c of job.children) killChild(c);
    }
  }

  // ------------------------------------------------------------------------------------------------------
  // HTTP: POST /api/transfer/check, POST /api/transfer, GET /api/transfer[/:id], DELETE /api/transfer/:id
  // ------------------------------------------------------------------------------------------------------

  function readBody(req) {
    return new Promise((resolve) => {
      const chunks = [];
      let size = 0;
      req.on('data', (c) => {
        size += c.length;
        if (size <= MAX_BODY_BYTES) chunks.push(c);
      });
      req.on('end', () => {
        if (size > MAX_BODY_BYTES) {
          resolve(null);
          return;
        }
        try {
          const v = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
          resolve(v && typeof v === 'object' && !Array.isArray(v) ? v : null);
        } catch {
          resolve(null);
        }
      });
      req.on('error', () => resolve(null));
    });
  }

  function send(res, status, obj) {
    if (res.headersSent) return;
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(obj));
  }

  /** Handles /api/transfer and /api/transfer/...; resolves false for any other path. Never rejects. */
  async function handleHttp(req, res, u) {
    const p = u.pathname;
    if (p !== '/api/transfer' && !p.startsWith('/api/transfer/')) return false;
    const rest = p.slice('/api/transfer'.length).replace(/\/+$/, '');
    const m = /^\/([A-Za-z0-9_-]{6,64})$/.exec(rest);
    try {
      if (rest === '/check' && req.method === 'POST') {
        const body = await readBody(req);
        if (!body) send(res, 400, { ok: false, error: '请求格式错误' });
        else send(res, 200, await check(body));
      } else if (rest === '' && req.method === 'POST') {
        const body = await readBody(req);
        if (!body) {
          send(res, 400, { ok: false, error: '请求格式错误' });
        } else {
          const job = await start(body);
          send(res, 200, { ok: true, id: job.id, job });
        }
      } else if (rest === '' && req.method === 'GET') {
        send(res, 200, { ok: true, jobs: list() });
      } else if (m && rest !== '/check' && (req.method === 'GET' || req.method === 'DELETE')) {
        const job = req.method === 'GET' ? get(m[1]) : cancel(m[1]);
        send(res, job ? 200 : 404, job ? { ok: true, job } : { ok: false, error: '没有这个任务' });
      } else {
        send(res, rest === '' || rest === '/check' || m ? 405 : 404, { ok: false, error: 'Not supported' });
      }
    } catch (err) {
      const status = err instanceof TransferError ? err.status : 500;
      send(res, status === 499 ? 409 : status, { ...((err && err.extra) || {}), ok: false, error: (err && err.message) || String(err) });
    }
    return true;
  }

  return { handleHttp, check, start, get, list, cancel, stopAll, sshArgv };
}

module.exports = {
  createProjectTransfer,
  DEFAULT_EXCLUDES,
  CODECS,
  CHECK_SRC_PY,
  CHECK_DST_PY,
  HISTORY_INSTALL_PY,
  TransferError,
  claudeProjectSlug,
  normalizeRemotePath,
  isInside,
  defaultTargetPath,
  mapCwd,
  globMatch,
  normalizeExcludes,
  tarExcludeArgs,
  findPruneExpr,
  buildCountCommand,
  parseCount,
  buildSourceTarCommand,
  buildTargetUntarCommand,
  pickCompression,
  parseTarVerboseLine,
  mapTranscriptDirs,
  pythonInvocation,
};
