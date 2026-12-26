'use strict';

// What runs beside a conversation: subagents and background commands (the tasks pane of the conversation view).
//
// Read from what Claude Code itself writes: the conversation's transcript (launches, task notifications), the
// subagents' own transcripts next to it, and the output files of background commands. Stopping one goes through
// Claude Code's own /tasks panel, the way it is done by hand.

const zlib = require('zlib');
const { sshArgsFor } = require('../route-selector');
const { shSingleQuote } = require('./shell-quote');
const { COMPOSE_PY } = require('./compose-send');

const TASKS_PY = String.raw`
import base64, glob, hashlib, json, os, re, sys, time
cfg = json.loads(base64.b64decode(CFG_B64).decode("utf-8"))
home = os.path.expanduser("~")
proj_root = os.path.realpath(os.path.join(home, ".claude", "projects"))

def out(o):
    print(json.dumps(o, ensure_ascii=False))
    sys.exit(0)

fp = os.path.realpath(cfg.get("path") or "")
if not fp.startswith(proj_root + os.sep) or not fp.endswith(".jsonl") or not os.path.isfile(fp):
    out({"ok": False, "error": "会话记录路径无效"})
sid = os.path.basename(fp)[:-6]
V = 2
IDX_DIR = os.path.join(home, ".cache", "takt")
idx_path = os.path.join(IDX_DIR, "tasks-%s.json" % hashlib.sha1(fp.encode("utf-8")).hexdigest()[:16])
ino = os.stat(fp).st_ino
deadline = time.time() + float(cfg.get("budgetS", 6))

def blank():
    return {"v": V, "path": fp, "ino": ino, "end": 0, "uses": {}, "order": [], "tasks": {}, "ends": {}, "notes": {}, "bash": "", "agents": {}}

def load():
    try:
        with open(idx_path, encoding="utf-8") as g:
            ix = json.load(g)
        if ix.get("v") == V and ix.get("path") == fp and ix.get("ino") == ino and ix["end"] <= os.path.getsize(fp):
            return ix
    except Exception:
        pass
    return blank()

def save(ix):
    tmp = idx_path + ".%d.tmp" % os.getpid()
    try:
        if not os.path.isdir(IDX_DIR):
            os.makedirs(IDX_DIR)
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as g:
            json.dump(ix, g, ensure_ascii=False, separators=(",", ":"))
        os.replace(tmp, idx_path)
    except Exception:
        try:
            os.unlink(tmp)
        except Exception:
            pass

def ms(ts):
    # "2026-12-25T12:38:56.459Z" -> epoch ms
    try:
        import calendar
        return calendar.timegm(time.strptime(ts[:19], "%Y-%m-%dT%H:%M:%S")) * 1000 + int((ts[20:23] or "0").rstrip("Z") or 0)
    except Exception:
        return 0

def cut(s, n):
    s = str(s or "")
    return s if len(s) <= n else s[:n] + "…"

KEYS = (b'"backgroundTaskId"', b'async_launched', b'<task-notification>', b'manually backgrounded', b'"totalToolUseCount"',
        b'"name":"Bash"', b'"name":"Monitor"', b'"persistent":', b'<bash-input>', b'"name":"Agent"', b'"name":"Task"', b'"task_type"')
SKIP = (b'{"type":"api-request', b'{"type":"call-started"', b'{"type":"data-flow', b'{"type":"file-history')
NOTE_RE = re.compile(r"<task-notification>(.*?)</task-notification>", re.S)

def tag(s, name):
    m = re.search(r"<%s>(.*?)</%s>" % (name, name), s, re.S)
    return m.group(1).strip() if m else ""

def unesc(s):
    return s.replace("&lt;", "<").replace("&gt;", ">").replace("&quot;", '"').replace("&amp;", "&")

def notifications(ix, text, ts, usage=None):
    for m in NOTE_RE.finditer(text):
        b = m.group(1)
        head = b.split("<result>", 1)[0]
        status = tag(head, "status")
        event = tag(head, "event")
        for tid in re.findall(r"<task-id>(.*?)</task-id>", head):
            if tid.startswith("__"):
                continue
            if not status and event:
                ix["notes"][tid] = {"ts": ts, "text": cut(unesc(event), 300)}
                if re.search(r"^\[?Monitor (?:expired|ended|stopped)|stream ended", event):
                    status = "completed"
            if status:
                old = ix["ends"].get(tid) or {}
                e = {"status": status, "ts": ts, "summary": cut(unesc(tag(head, "summary")), 400)}
                u = usage if isinstance(usage, dict) else old.get("usage") if abs(old.get("ts", 0) - ts) < 60000 else None
                if u:
                    e["usage"] = {k: u.get(k) for k in ("totalTokens", "toolUses", "durationMs") if isinstance(u.get(k), (int, float))}
                if ts >= old.get("ts", 0):
                    ix["ends"][tid] = e

def text_of(c):
    if isinstance(c, str):
        return c
    if isinstance(c, list):
        return "\n".join(b.get("text", "") for b in c if isinstance(b, dict) and b.get("type") == "text" and isinstance(b.get("text"), str))
    return ""

def feed(ix, o):
    t = o.get("type")
    ts = ms(o.get("timestamp") or "")
    if t == "queue-operation":
        if o.get("operation") == "enqueue" and isinstance(o.get("content"), str):
            notifications(ix, o["content"], ts)
        return
    if o.get("isSidechain"):
        return
    if t == "attachment":
        a = o.get("attachment") or {}
        if a.get("type") == "queued_command" and a.get("commandMode") == "task-notification":
            notifications(ix, text_of(a.get("prompt")), ms(a.get("timestamp") or "") or ts, a.get("usage"))
        return
    c = (o.get("message") or {}).get("content") if isinstance(o.get("message"), dict) else None
    if t == "assistant":
        for b in c if isinstance(c, list) else []:
            if isinstance(b, dict) and b.get("type") == "tool_use" and b.get("name") in ("Bash", "Monitor", "Agent", "Task") and isinstance(b.get("input"), dict):
                i = b["input"]
                ix["uses"][b["id"]] = {"n": b["name"], "c": cut(i.get("command"), 600), "d": cut(i.get("description"), 200), "a": cut(i.get("subagent_type"), 60)}
                ix["order"].append(b["id"])
        while len(ix["order"]) > 120:
            ix["uses"].pop(ix["order"].pop(0), None)
        return
    if t != "user":
        return
    txt = text_of(c)
    if "<bash-input>" in txt:
        ix["bash"] = cut(tag(txt, "bash-input"), 600)
    m = re.search(r"manually backgrounded by user with ID: (\w+)\. Output is being written to: (\S+?\.output)", txt) if "<bash-stdout>" in txt else None
    if m:
        ix["tasks"][m.group(1)] = {"kind": "shell", "command": ix["bash"], "desc": "", "ts": ts, "out": m.group(2), "use": ""}
    if "<task-notification>" in txt:
        notifications(ix, txt, ts)
    tur = o.get("toolUseResult")
    if not isinstance(tur, dict):
        return
    use = next((b.get("tool_use_id") for b in c if isinstance(b, dict) and b.get("type") == "tool_result"), "") if isinstance(c, list) else ""
    u = ix["uses"].get(use) or {}
    if tur.get("backgroundTaskId"):
        ix["tasks"][str(tur["backgroundTaskId"])] = {"kind": "shell", "command": u.get("c", ""), "desc": u.get("d", ""), "ts": ts,
                                                     "out": str(tur.get("backgroundOutputPath") or ""), "use": use}
    elif tur.get("taskId") and "persistent" in tur:
        ix["tasks"][str(tur["taskId"])] = {"kind": "monitor", "command": u.get("c", ""), "desc": u.get("d", ""), "ts": ts, "out": "", "use": use,
                                           "until": 0 if tur.get("persistent") else ts + int(tur.get("timeoutMs") or 0)}
    elif tur.get("agentId") and tur.get("status") == "completed":
        ix["ends"][str(tur["agentId"])] = {"status": "completed", "ts": ts, "summary": "", "usage": {
            "totalTokens": tur.get("totalTokens"), "toolUses": tur.get("totalToolUseCount"), "durationMs": tur.get("totalDurationMs")}}
    elif tur.get("task_type") and tur.get("task_id"):
        ix["ends"].setdefault(str(tur["task_id"]), {"status": "killed", "ts": ts, "summary": ""})

def scan(ix):
    size = os.path.getsize(fp)
    pos = ix["end"]
    n = 0
    with open(fp, "rb") as f:
        f.seek(pos)
        while pos < size:
            n += 1
            if (n & 63) == 0 and time.time() > deadline:
                return False
            line = f.readline()
            if not line.endswith(b"\n"):
                break
            pos += len(line)
            ix["end"] = pos
            if line.startswith(SKIP) or not any(k in line for k in KEYS):
                continue
            try:
                o = json.loads(line.decode("utf-8", "ignore"))
            except Exception:
                continue
            if isinstance(o, dict):
                feed(ix, o)
    return True

STEP_KEYS = ("description", "command", "file_path", "pattern", "path", "query", "url", "subagent_type", "skill", "summary", "notebook_path")
PLUMBING = ("REPL", "Poll", "SubagentHandback", "ToolSearch")

def scan_agent(a, path, size):
    pos = a.get("end", 0)
    if pos > size:
        a.clear()
        pos = 0
    n = 0
    with open(path, "rb") as f:
        f.seek(pos)
        while pos < size:
            n += 1
            if (n & 63) == 0 and time.time() > deadline:
                break
            line = f.readline()
            if not line.endswith(b"\n"):
                break
            pos += len(line)
            a["end"] = pos
            if line.startswith(SKIP) or b'"timestamp":"' not in line or not (b'"role":"assistant"' in line or b'"role":"user"' in line):
                continue
            try:
                o = json.loads(line.decode("utf-8", "ignore"))
            except Exception:
                continue
            ts = ms(o.get("timestamp") or "")
            if o.get("type") not in ("assistant", "user") or not ts:
                continue
            a.setdefault("first", ts)
            a["last"] = ts
            msg = o.get("message") or {}
            if o["type"] != "assistant":
                continue
            if isinstance(msg.get("model"), str) and msg["model"].startswith("claude"):
                a["model"] = msg["model"]
            for b in msg.get("content") if isinstance(msg.get("content"), list) else []:
                if not isinstance(b, dict):
                    continue
                if b.get("type") == "tool_use" and b.get("name") not in PLUMBING:
                    a["tools"] = a.get("tools", 0) + 1
                    i = b.get("input") if isinstance(b.get("input"), dict) else {}
                    a["step"] = {"name": b.get("name"), "input": {k: cut(i[k], 160) for k in STEP_KEYS if isinstance(i.get(k), str)}}
                elif b.get("type") == "tool_use" and b.get("name") == "REPL" and isinstance(b.get("input"), dict):
                    i = b["input"]
                    code = next((l.strip() for l in str(i.get("code") or "").split("\n") if l.strip()), "")
                    a["step"] = {"name": "REPL", "input": {"description": cut(i.get("description") or code, 160)}}
                elif b.get("type") == "text" and str(b.get("text") or "").strip():
                    a["text"] = cut(b["text"].strip(), 300)

def listing(ix, done):
    proc = cfg.get("proc") or {}
    alive = bool(cfg.get("alive"))
    since = int(proc.get("startedAt") or 0) - 5000
    now = int(time.time() * 1000)
    word = {"completed": "completed", "failed": "failed", "killed": "stopped", "stopped": "stopped"}
    rows = []
    sub = os.path.join(fp[:-6], "subagents")
    metas = glob.glob(os.path.join(glob.escape(sub), "agent-*.meta.json"))
    files = []
    for mp in metas:
        jp = mp[:-10] + ".jsonl"
        try:
            st = os.stat(jp)
            files.append((st.st_mtime, st.st_size, mp, jp))
        except OSError:
            continue
    files.sort(reverse=True)
    for mtime, size, mp, jp in files[:80]:
        aid = os.path.basename(jp)[6:-6]
        a = ix["agents"].setdefault(aid, {})
        if a.get("end") != size:
            scan_agent(a, jp, size)
        try:
            with open(mp, encoding="utf-8") as g:
                meta = json.load(g)
        except Exception:
            meta = {}
        end = ix["ends"].get(aid)
        first, last = a.get("first") or int(mtime * 1000), a.get("last") or int(mtime * 1000)
        # sent another message after it had finished: it runs again until the next notification
        again = bool(end) and last > end["ts"] + 10000 and now - int(mtime * 1000) < 120000
        if end and not again:
            status = word.get(end["status"], "completed")
        elif meta.get("finished") and not again:
            status = "completed"
        elif meta.get("stoppedByUser") and not again:
            status = "stopped"
        else:
            status = "running" if alive and last >= since else "stopped"
        launch = ix["tasks"].get(aid) or {}
        u = (end or {}).get("usage") or {}
        rows.append({"id": aid, "kind": "agent", "title": cut(meta.get("description") or "子代理", 200), "agentType": cut(meta.get("agentType"), 60),
                     "model": a.get("model") or cut(meta.get("model"), 60), "status": status, "startedAt": first,
                     "finishedAt": 0 if status == "running" else (end["ts"] if end and not again else last), "tools": a.get("tools", 0),
                     "tokens": u.get("totalTokens") or 0, "step": a.get("step"), "text": a.get("text", ""), "summary": (end or {}).get("summary", ""),
                     "useId": meta.get("toolUseId") or "", "outerUseId": meta.get("enclosingToolUseId") or "", "parent": meta.get("parentAgentId") or "",
                     "background": meta.get("requestShape") != "foreground"})
    for tid, k in ix["tasks"].items():
        end = ix["ends"].get(tid)
        if end:
            status = word.get(end["status"], "completed")
        elif alive and k["ts"] >= since and not (k.get("until") and now > k["until"] + 5000):
            status = "running"
        else:
            status = "stopped"
        code = re.search(r"exit code (-?\d+)", (end or {}).get("summary", ""))
        rows.append({"id": tid, "kind": k["kind"], "title": k["desc"] or k["command"].strip().split("\n")[0][:200] or tid, "command": k["command"], "status": status,
                     "startedAt": k["ts"], "finishedAt": 0 if status == "running" else (end["ts"] if end else 0), "exitCode": int(code.group(1)) if code else None,
                     "summary": (end or {}).get("summary", ""), "note": (ix["notes"].get(tid) or {}).get("text", ""), "useId": k["use"], "hasOutput": bool(k["out"])})
    rows.sort(key=lambda r: (r["status"] == "running", r["startedAt"]), reverse=True)
    out({"ok": True, "tasks": rows[:120], "now": now, "partial": not done})

mode = cfg.get("mode")
ix = load()
if mode == "list":
    before = json.dumps(ix, ensure_ascii=False)
    done = scan(ix)
    try:
        listing(ix, done)
    finally:
        if json.dumps(ix, ensure_ascii=False) != before:
            save(ix)

if mode == "output":
    tid = str(cfg.get("id") or "")
    p = (ix["tasks"].get(tid) or {}).get("out") or ""
    # only the output file Claude Code named for this task; not a link to somewhere else
    if not p or os.path.basename(p) != tid + ".output" or os.path.basename(os.path.dirname(p)) != "tasks" or os.path.islink(p) or not os.path.isfile(p):
        out({"ok": False, "error": "输出文件已经不在了"})
    size = os.path.getsize(p)
    want = 64 * 1024
    with open(p, "rb") as f:
        f.seek(max(0, size - want))
        data = f.read(want)
    out({"ok": True, "output": data.decode("utf-8", "replace"), "size": size, "clipped": size > want})
out({"ok": False, "error": "参数无效"})
`.trim();

// Runs after /tasks was sent: finds the task's own row, puts the marker on it, presses x and closes the panel.
// The marker is checked right before the key, so a list that changed meanwhile can't stop another task.
const STOP_PY = COMPOSE_PY.split('\nif tm("has-session"')[0] + String.raw`

want = [squash(w) for w in cfg["names"] if squash(w)]
ROW = re.compile(r"^\s*(❯?)\s*●\s+(.*?)(?:\s{2,}(?:running|starting|pending)\b.*)?$")

def panel_rows():
    p = screen()[1]
    top = max([i for i, l in enumerate(p) if is_panel_rule(l)] + [-1])
    if top < 0 or find_box(p) is not None:
        return None
    rows = []
    for l in p[top + 1:]:
        m = ROW.match(l)
        if m:
            rows.append((bool(m.group(1)), squash(m.group(2))))
        elif re.match(r"^\s*❯\s*\S", l):
            rows.append((True, ""))
    return rows

def is_it(label):
    cutoff = label.endswith("…")
    label = label.rstrip("…")
    return bool(label) and any(w == label or (cutoff and len(label) >= 6 and w.startswith(label)) for w in want)

def leave(ok, error=""):
    for _ in range(3):
        if panel_rows() is None:
            break
        tm("send-keys", "-t", sess, "Escape")
        time.sleep(0.3)
    done(ok, error)

rows = None
for _ in range(25):
    rows = panel_rows()
    if rows:
        break
    time.sleep(0.12)
if not rows:
    leave(False, "no_panel")
hits = [i for i, r in enumerate(rows) if is_it(r[1])]
if not hits:
    leave(False, "gone")
if len(hits) > 1:
    leave(False, "ambiguous")
for _ in range(60):
    rows = panel_rows() or []
    at = next((i for i, r in enumerate(rows) if r[0]), -1)
    to = next((i for i, r in enumerate(rows) if is_it(r[1])), -1)
    if to < 0:
        leave(False, "gone")
    if at == to:
        break
    tm("send-keys", "-t", sess, "Down" if at < to else "Up")
    time.sleep(0.09)
else:
    leave(False, "no_panel")
tm("send-keys", "-t", sess, "-l", "x")
for _ in range(20):
    time.sleep(0.15)
    if not any(is_it(r[1]) for r in (panel_rows() or [])):
        leave(True)
leave(False, "still")
`;

const STOP_ERRORS = {
  no_panel: '没能打开 Claude 的后台任务列表，请在终端里用 /tasks 停止',
  gone: '它已经结束了',
  ambiguous: '有几个同名的任务，分不清是哪一个，请在终端里用 /tasks 停止',
  still: '已经按了停止，但它还在运行，请在终端里用 /tasks 看一下',
};

function pyCommand(py, cfg) {
  const z = zlib.deflateSync(Buffer.from(py, 'utf8'), { level: 9 }).toString('base64');
  const c = Buffer.from(JSON.stringify(cfg), 'utf8').toString('base64');
  return 'python3 -c ' + shSingleQuote(`import base64,zlib;CFG_B64="${c}";exec(zlib.decompress(base64.b64decode("${z}")).decode("utf-8"))`);
}

async function runPy({ sshHost, py, cfg, runCmd, sshOpts = [], timeoutMs = 12000 }) {
  if (!sshHost) return { ok: false, error: '未配置 SSH 主机' };
  const r = await runCmd('ssh', [...sshArgsFor(sshHost, { mux: true }), ...sshOpts, sshHost, pyCommand(py, cfg)], timeoutMs);
  try {
    const o = JSON.parse(String((r && r.stdout) || '').trim().split('\n').pop());
    if (o && typeof o === 'object') return o;
  } catch {}
  return { ok: false, error: '没有连上节点' };
}

/** Subagents and background commands of a conversation; proc: its Claude process ({ startedAt }), alive: it runs */
function readSessionTasks({ sshHost, jsonlPath, proc = null, alive = false, runCmd, sshOpts }) {
  return runPy({ sshHost, py: TASKS_PY, cfg: { mode: 'list', path: jsonlPath, proc, alive }, runCmd, sshOpts });
}

/** The end of what a background command printed */
function readTaskOutput({ sshHost, jsonlPath, id, runCmd, sshOpts }) {
  return runPy({ sshHost, py: TASKS_PY, cfg: { mode: 'output', path: jsonlPath, id: String(id || '') }, runCmd, sshOpts });
}

/** Stops a task in the /tasks panel that is open in the pane; names: how its row may read */
async function stopTaskInPanel({ sshHost, tmuxSess, names, runCmd, sshOpts }) {
  const py = STOP_PY.replace('base64.b64decode("CFG_B64")', 'base64.b64decode(CFG_B64)');
  const r = await runPy({ sshHost, py, cfg: { sess: tmuxSess, text: '', names }, runCmd, sshOpts, timeoutMs: 25000 });
  return r.ok ? { ok: true } : { ok: false, code: r.error, error: STOP_ERRORS[r.error] || r.error || '没能停止' };
}

module.exports = { TASKS_PY, STOP_PY, pyCommand, readSessionTasks, readTaskOutput, stopTaskInPanel };
