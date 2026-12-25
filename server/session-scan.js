'use strict';
/**
 * Sidebar session scan
 * --------------------------------------------------------------------------------------
 * - buildRemoteScanPy(): the python run on a node over the node's shared background SSH connection. It lists
 *   the transcripts (~/.claude/projects/<project>/<session>.jsonl) with size + mtime and keeps a small cache on the node
 *   (~/.cache/takt/scan-<hash>.json, keyed by path + size + mtime), so an unchanged transcript costs one stat
 *   and a grown one only the appended bytes. Titles come from the LATEST custom-title / ai-title / summary
 *   record of the whole file (found from the end, without parsing anything else). The server passes the
 *   fingerprint of its last result; when nothing changed the node answers {"unchanged": true}.
 * - chooseSessionTitle(): the one title rule used for the sidebar, SQLite and tabs.
 * - Scan schedule: interval by UI state (in front / in the background / closed), failure backoff per node,
 *   one scan per node at a time (createSingleFlight).
 * - decideNodeOnline(): node reachability from the workbench's own signals (scan, route probe, MCP probe).
 */

const REMOTE_SCAN_PY = String.raw`
import glob, hashlib, json, mmap, os, re, sys, time

T0 = time.time()
# whole-file title searches stop after this many seconds; the rest is finished by the next scans
BUDGET_S = 3.0
CHUNK = 256 * 1024
CACHE_V = 4
prev_fp = sys.argv[1] if len(sys.argv) > 1 else ""

work_root = __WORK_ROOT__
try:
    os.makedirs(work_root, exist_ok=True)
except Exception:
    alt_doc = os.path.expanduser("~/Documents/work")
    alt_home = os.path.expanduser("~/work")
    work_root = alt_doc if os.path.isdir(alt_doc) else alt_home
    os.makedirs(work_root, exist_ok=True)

encoded_exact = work_root.replace("/", "-")
encoded_prefix = encoded_exact + "-"

root_label = os.path.basename(work_root) or "work"
folders = {work_root: {"path": work_root, "name": root_label + " (主工作区)", "sessions": []}}
for entry in sorted(os.listdir(work_root)):
    if entry.startswith(".") or entry in ("uploads", "node_modules", "__pycache__"):
        continue
    full = os.path.join(work_root, entry)
    if os.path.isdir(full):
        folders[full] = {"path": full, "name": entry, "sessions": []}

def normalize_to_top_project(raw_path):
    c = (raw_path or "").rstrip("/") or work_root
    if c == work_root:
        return work_root
    if c.startswith(work_root + "/"):
        rel = c[len(work_root) + 1:]
        top_seg = rel.split("/")[0]
        if top_seg:
            return os.path.join(work_root, top_seg)
    return work_root

def decode_project_dir(dir_name):
    if dir_name == encoded_exact or dir_name == (encoded_exact + "---"):
        return work_root
    if dir_name.startswith(encoded_prefix):
        sub = dir_name[len(encoded_prefix):]
        cand = os.path.join(work_root, sub)
        if os.path.isdir(cand):
            return normalize_to_top_project(cand)
        for existing_full in list(folders.keys()):
            if existing_full == work_root:
                continue
            existing_sub = os.path.basename(existing_full).replace("_", "-").replace(" ", "-")
            if sub == existing_sub or sub.startswith(existing_sub + "-"):
                return existing_full
    return work_root

CONTINUED_PREFIX = "This session is being continued from a previous conversation"
TITLE_PROMPT_PREFIX = "Name this chat from the user"
# (record type, value key), highest priority first: Claude's /rename, the name /resume shows, legacy summary
TITLE_RECORDS = (("custom-title", "customTitle"), ("ai-title", "aiTitle"), ("summary", "summary"))
CWD_RE = re.compile(r'"cwd":("(?:[^"\\]|\\.)*")')

cache_dir = os.path.join(os.path.expanduser("~"), ".cache", "takt")
cache_file = os.path.join(cache_dir, "scan-%s.json" % hashlib.sha1(work_root.encode("utf-8")).hexdigest()[:12])

def load_cache():
    try:
        with open(cache_file, "r", encoding="utf-8") as f:
            c = json.load(f)
        if isinstance(c, dict) and c.get("v") == CACHE_V and isinstance(c.get("files"), dict):
            return c["files"]
    except Exception:
        pass
    return {}

def save_cache(files):
    tmp = cache_file + ".%d.tmp" % os.getpid()
    try:
        os.makedirs(cache_dir, exist_ok=True)
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump({"v": CACHE_V, "files": files}, f, ensure_ascii=False, separators=(",", ":"))
        os.replace(tmp, cache_file)
    except Exception:
        try:
            os.unlink(tmp)
        except Exception:
            pass

def budget_left():
    return time.time() - T0 < BUDGET_S

def region_lines(mm, start, end):
    """Complete lines in [start, end) (start is a line start): all of them when the region is small, else the
    ones in its first and last CHUNK. Returns (lines, offset just after the last complete line)."""
    last_nl = mm.rfind(b"\n", start, end)
    if last_nl < 0:
        return [], start
    stop = last_nl + 1
    if stop - start <= 2 * CHUNK:
        return mm[start:stop].decode("utf-8", "replace").splitlines(), stop
    head = mm[start:start + CHUNK]
    hl = head.rfind(b"\n")
    lines = head[:hl + 1].decode("utf-8", "replace").splitlines() if hl >= 0 else []
    tail = mm[stop - CHUNK:stop]
    first = tail.find(b"\n")
    if 0 <= first < len(tail) - 1:
        lines += tail[first + 1:].decode("utf-8", "replace").splitlines()
    return lines, stop

def latest_record(mm, start, end, typ, key):
    """Value of the last {"type": typ, key: ...} record in [start, end), found from the end without parsing
    anything else (the marker cannot match inside a JSON string, where its quotes are escaped)."""
    marker = ('"type":"%s"' % typ).encode("utf-8")
    pos = end
    while pos > start:
        i = mm.rfind(marker, start, pos)
        if i < 0:
            return None
        ls = max(start, mm.rfind(b"\n", start, i) + 1)
        le = mm.find(b"\n", i, end)
        if le < 0:
            le = end
        try:
            obj = json.loads(mm[ls:le].decode("utf-8", "replace"))
            if isinstance(obj, dict) and obj.get("type") == typ:
                v = obj.get(key)
                if isinstance(v, str) and v.strip():
                    return " ".join(v.split())[:200]
        except Exception:
            pass
        pos = i
    return None

def search_titles(rec, mm, start, end):
    """Latest title records in [start, end); a later record replaces an earlier one. Lower-priority kinds are
    not searched once a higher one is known (a /rename record never goes away)."""
    for typ, key in TITLE_RECORDS:
        v = latest_record(mm, start, end, typ, key)
        if v:
            rec[key] = v
        if rec.get(key):
            break

def apply_lines(rec, lines):
    last_raw = None
    under_root = None
    for line in lines:
        if '"entrypoint":"sdk' in line:
            rec["headless"] = True
        m = CWD_RE.search(line)
        if m and m.group(1) != last_raw:
            last_raw = m.group(1)
            try:
                c = json.loads(last_raw)
                c = (c.rstrip("/") or work_root) if isinstance(c, str) else ""
                if c.startswith(work_root):
                    under_root = c
            except Exception:
                pass
        # only real prompts are parsed: tool results are user records too, but they carry a tool_use_id
        if '"type":"user"' not in line or '"tool_use_id"' in line:
            continue
        try:
            obj = json.loads(line)
        except Exception:
            continue
        if not isinstance(obj, dict) or obj.get("type") != "user":
            continue
        msg = obj.get("message") or {}
        content = msg.get("content") if isinstance(msg, dict) else None
        txt = ""
        if isinstance(content, str):
            txt = content.strip()
        elif isinstance(content, list):
            for part in content:
                if isinstance(part, dict) and part.get("type") == "text":
                    txt += str(part.get("text") or "")
            txt = txt.strip()
        if obj.get("isCompactSummary") or obj.get("isMeta") or txt.startswith(CONTINUED_PREFIX):
            continue
        # injected, tag-wrapped messages (<local-command…>, <command-name>, <wake …>, <task-notification>, …) are not prompts
        if txt and not (txt.startswith("<") and txt[1:2].isalpha() and txt[1:2].islower()):
            rec["turns"] += 1
            clean = " ".join(txt.split())
            if not rec["firstUser"]:
                rec["firstUser"] = clean[:80]
            rec["lastUser"] = clean[:80]
    if under_root:
        rec["cwd"] = under_root

def blank_rec():
    return {"customTitle": None, "aiTitle": None, "summary": None, "firstUser": "", "lastUser": "",
            "turns": 0, "headless": False, "cwd": None, "full": False}

def scan_file(p, st, old):
    """(rec, changed) for one transcript; reuses the cached rec, or only reads what was appended to it."""
    size, mtime = st.st_size, st.st_mtime_ns
    if old and old.get("size") == size and old.get("mtime") == mtime and (old.get("full") or not budget_left()):
        return old, False
    with open(p, "rb") as fb:
        mm = mmap.mmap(fb.fileno(), 0, access=mmap.ACCESS_READ)
        try:
            sig = hashlib.sha1(mm[:4096]).hexdigest()[:16]
            same_head = bool(old) and old.get("sig") == sig
            if same_head and old.get("size") == size and old.get("mtime") == mtime:
                # unchanged, titles were only searched near the head/tail so far: search the whole file now
                rec = dict(old)
                search_titles(rec, mm, 0, size)
                rec["full"] = True
            elif same_head and size > old.get("size", 0) and 0 < old.get("off", 0) <= size:
                # appended to: read only the new lines
                rec = dict(old)
                lines, off = region_lines(mm, old["off"], size)
                apply_lines(rec, lines)
                if rec.get("full") or not budget_left():
                    search_titles(rec, mm, old["off"], size)
                else:
                    search_titles(rec, mm, 0, size)
                    rec["full"] = True
                rec["off"] = off
            else:
                rec = blank_rec()
                lines, off = region_lines(mm, 0, size)
                apply_lines(rec, lines)
                if budget_left():
                    search_titles(rec, mm, 0, size)
                    rec["full"] = True
                else:
                    # out of time: titles from the head and tail only, the whole file on a later scan
                    search_titles(rec, mm, max(0, size - CHUNK), size)
                    if not any(rec.get(k) for _, k in TITLE_RECORDS):
                        search_titles(rec, mm, 0, min(size, CHUNK))
                rec["off"] = off
        finally:
            mm.close()
    rec["size"] = size
    rec["mtime"] = mtime
    rec["sig"] = sig
    return rec, True

cache = load_cache()
new_cache = {}
dirty = False
skipped = []
partial = 0
entries = []
for p in glob.glob(os.path.expanduser("~/.claude/projects/*/*.jsonl")):
    try:
        st = os.stat(p)
    except Exception:
        continue
    if st.st_size < 20:
        continue
    entries.append((st.st_mtime, p, st))
# newest first: the conversations people look at get the time budget
entries.sort(key=lambda e: e[0], reverse=True)

for _, p, st in entries:
    try:
        rec, changed = scan_file(p, st, cache.get(p))
    except Exception:
        continue
    new_cache[p] = rec
    if changed:
        dirty = True
    if not rec.get("full"):
        partial += 1
    sid = os.path.splitext(os.path.basename(p))[0]
    # Headless runs (claude -p / SDK: title generators, scripted checks) are not conversations to resume
    if rec.get("headless") or rec.get("firstUser", "").startswith(TITLE_PROMPT_PREFIX):
        skipped.append(sid)
        continue
    cwd = decode_project_dir(os.path.basename(os.path.dirname(p)))
    if rec.get("cwd"):
        cwd = rec["cwd"]
    cwd = normalize_to_top_project(cwd)
    if cwd not in folders:
        folders[cwd] = {"path": cwd, "name": os.path.basename(cwd) or root_label, "sessions": []}
    sess = {
        "id": sid,
        "title": rec.get("customTitle") or rec.get("aiTitle") or rec.get("summary") or rec.get("firstUser") or ("会话 " + sid[:8]),
        "lastPrompt": rec.get("lastUser") or "",
        "cwd": cwd,
        "updatedAt": int(st.st_mtime * 1000),
        "sizeBytes": st.st_size,
        "turns": max(1, int(rec.get("turns") or 0)),
        "existsOnDisk": True,
    }
    for _, k in TITLE_RECORDS:
        if rec.get(k):
            sess[k] = rec[k]
    if rec.get("firstUser"):
        sess["firstPrompt"] = rec["firstUser"]
    folders[cwd]["sessions"].append(sess)

if dirty or len(new_cache) != len(cache):
    save_cache(new_cache)

res = list(folders.values())
for f in res:
    f["sessions"].sort(key=lambda x: (x["updatedAt"], x["id"]), reverse=True)
res.sort(key=lambda x: (0 if x["path"] == work_root else 1, x["name"].lower()))
fp = hashlib.sha1(json.dumps([work_root, res, sorted(skipped)], sort_keys=True, ensure_ascii=False).encode("utf-8")).hexdigest()[:20]
ms = int((time.time() - T0) * 1000)
if prev_fp and prev_fp == fp:
    print(json.dumps({"ok": True, "unchanged": True, "fingerprint": fp, "resolvedWorkRoot": work_root, "partial": partial, "ms": ms}))
else:
    print(json.dumps({"ok": True, "resolvedWorkRoot": work_root, "folders": res, "skipped": skipped,
                      "fingerprint": fp, "partial": partial, "ms": ms}))
`;

/** Python source of the scan for one node's remote work dir; run it with the previous fingerprint as argv[1] */
function buildRemoteScanPy(remoteWorkDir = '/root/work') {
  const cleanRoot = String(remoteWorkDir || '/root/work').replace(/\/+$/, '') || '/root/work';
  return REMOTE_SCAN_PY.replace('__WORK_ROOT__', () => JSON.stringify(cleanRoot)).trim();
}

function cleanTitle(v) {
  return typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '';
}

/**
 * Session title, highest priority first:
 *   1. renamed      the user's rename in TAKT (session-titles.json / sessions.custom_title)
 *   2. customTitle  the latest custom-title record of the transcript (Claude Code's /rename)
 *   3. aiTitle      the latest ai-title record (the name Claude Code shows in /resume)
 *   4. summary      a legacy summary record
 *   5. firstPrompt  the first real prompt
 *   6. "会话 <id8>"
 * `title` is the scan's own pick, used only when a scan from an older script sent no separate fields.
 */
function chooseSessionTitle({ renamed, customTitle, aiTitle, summary, firstPrompt, title, id } = {}) {
  for (const v of [renamed, customTitle, aiTitle, summary, firstPrompt]) {
    const t = cleanTitle(v);
    if (t) return t;
  }
  const t = cleanTitle(title);
  if (t) return t;
  return `会话 ${String(id || '').slice(0, 8)}`;
}

// ---------------------------------------------------------------------------------------------------------
// Schedule
// ---------------------------------------------------------------------------------------------------------

const SCAN_DEFAULTS = {
  visibleMs: 15000, // the window is in front
  hiddenMs: 60000, // open, in the background
  awayMs: 5 * 60000, // nobody has polled for a while (window closed, Mac asleep)
  failBaseMs: 15000, // a failing node: 15 s, 30 s, 60 s, then every 2 min (never faster than the UI interval)
  failMaxMs: 120000,
  frontGapMs: 8000, // the page polls /api/status every 4 s in front and every 15 s otherwise
  seenWindowMs: 45000,
};

/**
 * 'visible' | 'hidden' | 'away' from the times of the page's recent /api/status polls (ascending): the page
 * polls every 4 s while it is in front and every 15 s while it is not.
 */
function uiModeFrom(pollTimes, now = Date.now(), o = SCAN_DEFAULTS) {
  const c = { ...SCAN_DEFAULTS, ...(o || {}) };
  const list = Array.isArray(pollTimes) ? pollTimes : [];
  const last = list.length ? list[list.length - 1] : 0;
  if (!last || now - last > c.seenWindowMs) return 'away';
  const prev = list.length > 1 ? list[list.length - 2] : 0;
  if (!prev) return now - last <= c.frontGapMs ? 'visible' : 'hidden';
  return last - prev <= c.frontGapMs && now - last <= c.frontGapMs + 2000 ? 'visible' : 'hidden';
}

/** Delay between two scans of one node */
function nextScanDelay({ mode = 'visible', fails = 0 } = {}, o = SCAN_DEFAULTS) {
  const c = { ...SCAN_DEFAULTS, ...(o || {}) };
  const base = mode === 'visible' ? c.visibleMs : mode === 'hidden' ? c.hiddenMs : c.awayMs;
  const n = Math.max(0, Number(fails) || 0);
  if (!n) return base;
  return Math.max(base, Math.min(c.failMaxMs, c.failBaseMs * 2 ** (n - 1)));
}

/**
 * One run per key at a time. request(key) joins the running one; request(key, { fresh: true }) wants a result
 * that started after the call, so it gets one more run after the current one (shared by everybody who asks
 * meanwhile).
 */
function createSingleFlight(run) {
  const flights = new Map(); // key -> { promise, next }
  function request(key, { fresh = false } = {}) {
    const cur = flights.get(key);
    if (cur) {
      if (!fresh) return cur.promise;
      if (!cur.next) cur.next = cur.promise.catch(() => {}).then(() => request(key));
      return cur.next;
    }
    const entry = { promise: null, next: null };
    entry.promise = Promise.resolve()
      .then(() => run(key))
      .finally(() => {
        if (flights.get(key) === entry) flights.delete(key);
      });
    flights.set(key, entry);
    return entry.promise;
  }
  request.running = (key) => flights.has(key);
  return request;
}

/**
 * Is the node reachable? From the freshest of the workbench's own signals:
 *   scan  { lastOkAt, lastFailAt, fails }       the sidebar scan (a real SSH command)
 *   route { lastAt, ok, consecFails }           the route selector's TCP probe of the current route
 *   mcp   { at, online }                        the MCP watchdog's probe (optional)
 * A single failed probe does not take a node offline while another signal saw it later; with no fresh signal
 * the answer is `fallback` (null = unknown).
 */
function decideNodeOnline({ scan, route, mcp, now = Date.now(), freshMs = 3 * 60000, fallback = null } = {}) {
  const fresh = (at) => Number(at) > 0 && now - Number(at) <= freshMs;
  let okAt = 0;
  let failAt = 0;
  let hardFailAt = 0;
  const ok = (at) => { if (fresh(at)) okAt = Math.max(okAt, Number(at)); };
  const fail = (at, streak) => {
    if (!fresh(at)) return;
    failAt = Math.max(failAt, Number(at));
    if (streak >= 2) hardFailAt = Math.max(hardFailAt, Number(at));
  };
  if (scan) {
    ok(scan.lastOkAt);
    fail(scan.lastFailAt, Number(scan.fails) || 0);
  }
  if (route && route.lastAt) {
    if (route.ok) ok(route.lastAt);
    else fail(route.lastAt, Number(route.consecFails) || 1);
  }
  if (mcp && mcp.at) {
    if (mcp.online) ok(mcp.at);
    else fail(mcp.at, 1);
  }
  if (okAt) return okAt > hardFailAt;
  if (failAt) return false;
  return fallback;
}

module.exports = {
  REMOTE_SCAN_PY,
  buildRemoteScanPy,
  chooseSessionTitle,
  SCAN_DEFAULTS,
  uiModeFrom,
  nextScanDelay,
  createSingleFlight,
  decideNodeOnline,
};
