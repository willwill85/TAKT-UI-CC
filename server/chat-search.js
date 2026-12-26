'use strict';

/**
 * Search in what was said, over all conversations of all machines.
 *
 * Transcripts are large (gigabytes, nearly all of it tool output), the words in them are not. Each machine keeps
 * the words of its own conversations in ~/.cache/takt-search (readable by the user only) and adds what was written
 * since the last search; nothing is copied to this computer but the hits. The first search on a machine reads the
 * newest conversations first and stops after a few seconds: "pending" says how many are left, and asking again
 * goes on from there.
 */

const INDEX_SEC = 5;
const TIMEOUT_MS = 25000;
const MAX_HITS = 30;
const MIN_CHARS = 2;
const MAX_CHARS = 100;

// python3, standard library only. argv[1]: base64 of {"q": query, "sec": seconds to spend on reading, "max": hits}
const SEARCH_PY = String.raw`import base64, fcntl, glob, json, os, re, sys, time
arg = json.loads(base64.b64decode(sys.argv[1]).decode("utf-8"))
root = os.path.expanduser("~/.claude/projects")
home = os.path.join(os.environ.get("XDG_CACHE_HOME") or os.path.expanduser("~/.cache"), "takt-search")
os.umask(0o077)
os.makedirs(home, exist_ok=True)
try:
    os.nice(10)
except Exception:
    pass
UUID = re.compile(r"^[0-9a-f]{8}-[0-9a-f-]{27}$")
NOISE = re.compile(r"^\s*(?:<(?:command-name|command-message|local-command|bash-|task-notification|system-reminder|teammate-message)|\[Request interrupted|Caveat: The messages below)")
def texts(o):
    t = o.get("type")
    if o.get("isSidechain") or o.get("isMeta") or o.get("isCompactSummary"):
        return "", ""
    if t == "attachment":
        a = o.get("attachment")
        c = a.get("prompt") if isinstance(a, dict) and a.get("type") == "queued_command" and a.get("commandMode", "prompt") == "prompt" else None
        t = "user"
    else:
        m = o.get("message")
        c = m.get("content") if isinstance(m, dict) else None
    if isinstance(c, list):
        c = "\n".join(str(x.get("text") or "") for x in c if isinstance(x, dict) and x.get("type") == "text")
    if not isinstance(c, str) or (t == "user" and NOISE.match(c)):
        return "", ""
    return ("U" if t == "user" else "A"), re.sub(r"\s+", " ", c).strip()[:8000]
def add(path, off, out):
    with open(path, "rb") as fh:
        fh.seek(off)
        for raw in fh:
            if not raw.endswith(b"\n"):
                break
            off += len(raw)
            if b'"type":"user"' in raw:
                if b'"type":"tool_result"' in raw:
                    continue
            elif b'"type":"assistant"' in raw:
                if b'"type":"text"' not in raw:
                    continue
            elif b'"queued_command"' not in raw:
                continue
            try:
                o = json.loads(raw.decode("utf-8", "replace"))
            except Exception:
                continue
            if not isinstance(o, dict) or o.get("type") not in ("user", "assistant", "attachment"):
                continue
            who, text = texts(o)
            if text:
                out.write(("%s\t%s\t%s\n" % (who, str(o.get("timestamp") or "")[:30], text)).encode("utf-8", "replace"))
    return off
files = []
for p in glob.glob(os.path.join(root, "*", "*.jsonl")):
    cid = os.path.basename(p)[:-6].lower()
    if UUID.match(cid):
        try:
            st = os.stat(p)
            files.append((st.st_mtime, st.st_size, cid, p))
        except OSError:
            pass
files.sort(reverse=True)
listf = os.path.join(home, "index.json")
def load():
    try:
        with open(listf) as f:
            o = json.load(f)
        return o["files"] if o.get("v") == 1 else {}
    except Exception:
        return {}
lock = open(os.path.join(home, "lock"), "w")
try:
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    mine = True
except OSError:
    mine = False
idx = load()
pending = 0
if mine:
    until = time.time() + float(arg.get("sec") or 0)
    changed = False
    for mtime, size, cid, p in files:
        e = idx.get(cid)
        if e and e["p"] == p and e["off"] <= size and (e["off"] == size or e["m"] == mtime):
            continue
        if time.time() > until:
            pending += 1
            continue
        if not e or e["p"] != p or e["off"] > size:
            e = {"p": p, "off": 0, "len": 0}
        try:
            with open(os.path.join(home, cid), "ab") as out:
                out.truncate(e["len"])
                e["off"] = add(p, e["off"], out)
                out.flush()
                e["len"] = out.tell()
            e["m"] = mtime
            idx[cid] = e
            changed = True
        except OSError:
            pass
    have = set(f[2] for f in files)
    for cid in [c for c in idx if c not in have]:
        del idx[cid]
        changed = True
        try:
            os.unlink(os.path.join(home, cid))
        except OSError:
            pass
    if changed:
        tmp = listf + ".tmp"
        with open(tmp, "w") as f:
            json.dump({"v": 1, "files": idx}, f)
        os.replace(tmp, listf)
else:
    pending = sum(1 for f in files if f[2] not in idx)
q = " ".join(arg["q"].lower().split())
terms = q.split(" ")
hits = []
for mtime, size, cid, p in files:
    if cid not in idx:
        continue
    try:
        with open(os.path.join(home, cid), "rb") as f:
            text = f.read(idx[cid]["len"]).decode("utf-8", "replace")
    except OSError:
        continue
    low = text.lower()
    if not all(t in low for t in terms):
        continue
    n = 0
    best = None
    for line in text.split("\n"):
        f = line.split("\t", 2)
        if len(f) < 3:
            continue
        l = f[2].lower()
        if all(t in l for t in terms):
            n += 1
            # the newest one, but one with the words side by side goes first
            whole = q in l
            if best is None or whole or not best[0]:
                best = (whole, f, l)
    if not best:
        continue
    whole, f, l = best
    word = q if whole else max(terms, key=len)
    at = l.find(word) if len(l) == len(f[2]) else 0
    a = max(0, at - 30)
    b = min(len(f[2]), a + 140)
    hits.append({"id": cid, "who": "user" if f[0] == "U" else "claude", "ts": f[1], "n": n, "word": word,
                 "text": ("…" if a else "") + f[2][a:b].strip() + ("…" if b < len(f[2]) else "")})
    if len(hits) >= int(arg.get("max") or 30):
        break
print(json.dumps({"ok": 1, "hits": hits, "pending": pending, "total": len(files)}))
`;
const PY_B64 = Buffer.from(SEARCH_PY, 'utf8').toString('base64');

function cleanQuery(q) {
  const s = Array.from(String(q || '').replace(/\s+/g, ' ').trim()).slice(0, MAX_CHARS).join('');
  return Array.from(s).length >= MIN_CHARS ? s : '';
}

function searchCommand({ q, sec = INDEX_SEC, max = MAX_HITS }) {
  const arg = Buffer.from(JSON.stringify({ q, sec, max }), 'utf8').toString('base64');
  return `python3 -I -S -c "import base64;exec(base64.b64decode('${PY_B64}'))" ${arg}`;
}

function createChatSearch({ loadNodes, runCmd, sshOpts, isNodeOnline = () => true }) {
  const lines = new Map(); // node id -> { running, next }: one search at a time per machine, only the newest one waits

  async function ask(node, q) {
    const r = await runCmd('ssh', [...sshOpts(node), node.sshHost, searchCommand({ q })], TIMEOUT_MS);
    try {
      const o = JSON.parse(String(r.stdout || '').trim().split('\n').pop());
      if (o && o.ok) return { hits: o.hits, pending: o.pending, total: o.total };
    } catch {}
    return { hits: [], pending: 0, total: 0, error: /python3.*not found/.test(r.stderr || '') ? '这台机器没有 python3' : '没有读到结果' };
  }

  function inLine(node, q) {
    const line = lines.get(node.id) || { running: null, next: null };
    lines.set(node.id, line);
    const start = (query) => {
      line.running = ask(node, query).finally(() => {
        line.running = null;
        const n = line.next;
        line.next = null;
        if (n) start(n.q).then(n.done);
      });
      return line.running;
    };
    if (!line.running) return start(q);
    if (line.next) line.next.done({ hits: [], pending: 0, total: 0, replaced: true });
    return new Promise((done) => { line.next = { q, done }; });
  }

  /** -> { q, hits: [{ nodeId, id, who, ts, n, word, text }], nodes: [{ id, badge, pending, total, error }] } */
  async function search(query) {
    const q = cleanQuery(query);
    if (!q) return { q: '', hits: [], nodes: [] };
    const nodes = (loadNodes() || []).filter((n) => n && n.enabled !== false && n.sshHost);
    const parts = await Promise.all(nodes.map(async (n) => {
      const base = { id: n.id, badge: n.badge || n.id };
      if (!isNodeOnline(n.id)) return { ...base, hits: [], pending: 0, total: 0, error: '离线' };
      return { ...base, ...await inLine(n, q) };
    }));
    const hits = parts.flatMap((p) => p.hits.map((h) => ({ nodeId: p.id, ...h }))).sort((a, b) => (a.ts < b.ts ? 1 : a.ts > b.ts ? -1 : 0));
    return { q, hits, nodes: parts.map(({ id, badge, pending, total, error = '', replaced }) => ({ id, badge, pending, total, error, ...(replaced ? { replaced } : {}) })) };
  }

  return { search };
}

module.exports = { createChatSearch, cleanQuery, searchCommand };
