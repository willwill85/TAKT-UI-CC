'use strict';

const { spawn } = require('child_process');
const { sshArgsFor } = require('../route-selector');

// Reads remote ~/.claude/projects/<slug>/<session>.jsonl bytes and captures the visible
// tmux pane + running interactive `claude` process metadata without writing anything to the node.
const REMOTE_JSONL_PY = String.raw`
import os, sys, json, glob, re, time, base64, subprocess, hashlib, select

cfg = json.loads(base64.b64decode(CFG_B64).decode("utf-8"))
mode = cfg.get("mode", "chunk")
home = os.path.expanduser("~")
proj_root = os.path.join(home, ".claude", "projects")
proj_root_real = os.path.realpath(proj_root)
MAX_TEXT_STR = 60000
MAX_TOOL_STR = 16000
MAX_INPUT_STR = 12000
MAX_LARGE_INPUT_STR = 120000
UUID_RE = re.compile(r"(?:--resume|--session-id|-r)[ =]([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})")
CLAUDE_RE = re.compile(r"(^|/)claude(\s|$)|claude-code/cli|@anthropic-ai/claude")

def out(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()

def safe_jsonl(p):
    if not p:
        return ""
    real = os.path.realpath(p)
    if not real.startswith(proj_root_real + os.sep) or not real.endswith(".jsonl") or not os.path.isfile(real):
        return ""
    return real

def clip_str(s, limit=MAX_TEXT_STR):
    if not isinstance(s, str) or len(s) <= limit:
        return s
    head = int(limit * 0.65)
    tail = limit - head
    return s[:head] + "\n… [已截断 %d 字符] …\n" % (len(s) - limit) + s[-tail:]

def img_ref(b, off, k, uuid):
    src = b.get("source") if isinstance(b.get("source"), dict) else {}
    if src.get("type") == "base64" and isinstance(src.get("data"), str) and off is not None:
        return {
            "type": "image",
            "source": {
                "type": "takt_ref",
                "off": off,
                "idx": k,
                "mt": src.get("media_type") or "image/png",
                "u": uuid or "",
            },
        }
    return {"type": "image", "source": {"type": "unknown"}}

def queued_prompt(obj):
    a = obj.get("attachment") if isinstance(obj.get("attachment"), dict) else {}
    if a.get("type") != "queued_command" or a.get("commandMode", "prompt") != "prompt" or a.get("isMeta"):
        return None
    origin = a.get("origin") if isinstance(a.get("origin"), dict) else {}
    if origin.get("kind") != "human" and not a.get("humanTurn"):
        return None
    p = a.get("prompt")
    return p if isinstance(p, (str, list)) else None

def compact_input(inp, tool_name=""):
    if not isinstance(inp, dict):
        return {}
    is_large = (tool_name in ("Edit", "MultiEdit", "ExitPlanMode")) or (
        tool_name == "Write"
        and isinstance(inp.get("file_path"), str)
        and "/.claude/plans/" in inp["file_path"]
    )
    limit = MAX_LARGE_INPUT_STR if is_large else MAX_INPUT_STR
    out_d = {}
    for key, val in inp.items():
        if isinstance(val, str):
            out_d[key] = clip_str(val, limit)
        elif isinstance(val, (int, float, bool)) or val is None:
            out_d[key] = val
        elif isinstance(val, list) or isinstance(val, dict):
            try:
                raw = json.dumps(val, ensure_ascii=False)
                if len(raw) <= limit:
                    out_d[key] = val
                else:
                    out_d[key] = clip_str(raw, limit)
            except Exception:
                pass
    return out_d

# Results whose model-facing content is empty (Code Mode's virtual tool calls keep their data only here):
# MCP text blocks, a "text" field, or the structure itself as short JSON
TUR_SKIP_KEYS = ("originalFile", "structuredPatch", "contentNotInModelContext", "userModified", "isImage",
                 "noOutputExpected", "interrupted", "memdirStamped", "staysPartialView", "prompt")

def tur_generic(tur):
    if isinstance(tur, list):
        texts = [b.get("text") for b in tur if isinstance(b, dict) and b.get("type") == "text" and isinstance(b.get("text"), str)]
        if texts:
            return clip_str("\n".join(texts), MAX_TOOL_STR)
    if isinstance(tur, dict):
        if isinstance(tur.get("text"), str) and tur["text"].strip():
            return clip_str(tur["text"], MAX_TOOL_STR)
        if isinstance(tur.get("filePath"), str) and "structuredPatch" in tur:
            return ("已修改 " if tur.get("oldString") is not None or tur.get("type") == "update" else "已写入 ") + tur["filePath"]
        if isinstance(tur.get("jobs"), list):
            rows = []
            for j in tur["jobs"][:50]:
                if isinstance(j, dict):
                    rows.append("%s  %s  %s" % (j.get("id", ""), j.get("humanSchedule") or j.get("cron") or "", str(j.get("prompt") or "")[:160].replace("\n", " ")))
            return "\n".join(rows) if rows else "（没有定时任务）"
        tur = {k: v for k, v in tur.items() if k not in TUR_SKIP_KEYS}
    if tur in (None, "", [], {}):
        return ""
    try:
        return clip_str(json.dumps(tur, ensure_ascii=False, indent=1), 6000)
    except Exception:
        return ""

def extract_tur_text(tur):
    if isinstance(tur, str):
        return clip_str(tur, MAX_TOOL_STR)
    if isinstance(tur, dict):
        if "stdout" in tur or "stderr" in tur:
            parts = []
            if tur.get("stdout"):
                parts.append(str(tur["stdout"]))
            if tur.get("stderr"):
                err = str(tur["stderr"])
                parts.append(("[stderr]\n" + err) if parts else err)
            return clip_str("\n".join(parts), MAX_TOOL_STR) if parts else ""
        if isinstance(tur.get("file"), dict) and isinstance(tur["file"].get("content"), str):
            return clip_str(tur["file"]["content"], MAX_TOOL_STR)
        if isinstance(tur.get("content"), str):
            return clip_str(tur["content"], MAX_TOOL_STR)
        if isinstance(tur.get("filenames"), list) and tur["filenames"]:
            return clip_str("\n".join(str(x) for x in tur["filenames"]), MAX_TOOL_STR)
        if isinstance(tur.get("message"), str):
            return clip_str(tur["message"], MAX_TOOL_STR)
        if tur.get("commandName"):
            return "已加载技能 " + str(tur["commandName"])
        if tur.get("status") == "async_launched" and tur.get("description"):
            return "子代理已启动：" + str(tur["description"])
    return tur_generic(tur)

# Every record keeps its place in the conversation tree (parentUuid; compaction links through
# logicalParentUuid) and the process run that wrote it (session_id), so the server can follow the branch
# the terminal shows. Records that are not displayed travel as small "link" stubs for the same reason.
def link_fields(obj, rec):
    if obj.get("parentUuid"):
        rec["parentUuid"] = obj["parentUuid"]
    if obj.get("logicalParentUuid"):
        rec["lp"] = obj["logicalParentUuid"]
    if obj.get("session_id"):
        rec["sid"] = obj["session_id"]
    return rec

def link_stub(obj):
    u = obj.get("uuid")
    if not u or not isinstance(u, str) or obj.get("isSidechain"):
        return None
    return link_fields(obj, {"type": "link", "uuid": u, "timestamp": obj.get("timestamp")})

def compact_record(obj, off=None):
    t = obj.get("type")
    uuid = obj.get("uuid") or ""
    if t == "attachment" and not obj.get("isSidechain"):
        p = queued_prompt(obj)
        if p is None:
            return link_stub(obj)
        obj = link_fields(obj, {"type": "user", "uuid": uuid, "timestamp": obj.get("timestamp"), "message": {"content": p}, "origin": {"kind": "human"}})
        if "lp" in obj:
            obj["logicalParentUuid"] = obj.pop("lp")
        if "sid" in obj:
            obj["session_id"] = obj.pop("sid")
        t = "user"

    if t in ("file-history-snapshot", "file-history-delta", "progress", "queue-operation",
             "api-request-blob", "api-request-shape", "api-request", "data-flow-records",
             "atis-latch", "session-owner", "tools-used", "last-prompt"):
        return link_stub(obj)

    if t in ("permission-mode", "mode", "repl-mode", "ai-title", "custom-title", "cost-state"):
        return obj

    if obj.get("isSidechain"):
        return None
    if obj.get("isCompactSummary") or obj.get("isVisibleInTranscriptOnly"):
        return link_stub(obj)

    if t == "system":
        return obj

    if t not in ("user", "assistant"):
        return link_stub(obj)

    msg = obj.get("message")
    if not isinstance(msg, dict):
        return link_stub(obj)
    c = msg.get("content")
    k = 0
    if isinstance(c, str):
        cc = clip_str(c, MAX_TEXT_STR)
    elif isinstance(c, list):
        cc = []
        for b in c:
            if not isinstance(b, dict):
                continue
            bt = b.get("type")
            if bt == "text" and isinstance(b.get("text"), str):
                cc.append({"type": "text", "text": clip_str(b["text"], MAX_TEXT_STR)})
            elif bt == "thinking" and isinstance(b.get("thinking"), str):
                cc.append({"type": "thinking", "thinking": clip_str(b["thinking"], 40000)})
            elif bt == "tool_use":
                tool_name = b.get("name") or ""
                cc.append({
                    "type": "tool_use",
                    "id": b.get("id"),
                    "name": b.get("name"),
                    "input": compact_input(b.get("input"), tool_name),
                })
            elif bt == "tool_result":
                r = {"type": "tool_result", "tool_use_id": b.get("tool_use_id"), "is_error": bool(b.get("is_error"))}
                inner = b.get("content")
                if isinstance(inner, str):
                    r["content"] = clip_str(inner, MAX_TOOL_STR)
                elif isinstance(inner, list):
                    rc = []
                    for ib in inner:
                        if not isinstance(ib, dict):
                            continue
                        ibt = ib.get("type")
                        if ibt == "text" and isinstance(ib.get("text"), str):
                            rc.append({"type": "text", "text": clip_str(ib["text"], MAX_TOOL_STR)})
                        elif ibt == "image":
                            rc.append(img_ref(ib, off, k, uuid))
                            k += 1
                    r["content"] = rc
                if not r.get("content") and obj.get("toolUseResult") is not None:
                    tur_txt = extract_tur_text(obj["toolUseResult"])
                    if tur_txt:
                        r["content"] = tur_txt
                cc.append(r)
            elif bt == "image":
                cc.append(img_ref(b, off, k, uuid))
                k += 1
    else:
        return link_stub(obj)

    rec = {
        "type": t,
        "uuid": uuid,
        "timestamp": obj.get("timestamp"),
        "isMeta": bool(obj.get("isMeta")),
        "message": {
            "id": msg.get("id"),
            "role": msg.get("role"),
            "model": msg.get("model"),
            "usage": msg.get("usage"),
            "content": cc,
        },
    }
    link_fields(obj, rec)
    for key in ("thinkingDisplay", "apiError", "isApiErrorMessage", "isVirtual", "promptSource"):
        if obj.get(key):
            rec[key] = obj[key]
    if isinstance(obj.get("origin"), dict) and obj["origin"].get("kind"):
        rec["originKind"] = str(obj["origin"]["kind"])
    if obj.get("requestedModel"):
        rec["requestedModel"] = obj.get("requestedModel")
    if obj.get("effort"):
        rec["effort"] = obj.get("effort")
    if obj.get("perTurnEffort"):
        rec["perTurnEffort"] = obj.get("perTurnEffort")
    if isinstance(obj.get("toolUseResult"), dict):
        tur = {}
        if isinstance(obj["toolUseResult"].get("answers"), dict):
            tur["answers"] = obj["toolUseResult"]["answers"]
        if isinstance(obj["toolUseResult"].get("plan"), str):
            tur["plan"] = clip_str(obj["toolUseResult"]["plan"], MAX_LARGE_INPUT_STR)
        if tur:
            rec["toolUseResult"] = tur
    return rec

def records_from(data, base=0):
    recs = []
    pos = 0
    n = len(data)
    while pos < n:
        nl = data.find(b"\n", pos)
        if nl < 0:
            nl = n
        line = data[pos:nl]
        off = base + pos
        pos = nl + 1
        if line[:1] != b"{":
            line = line.strip()
            if line[:1] != b"{":
                continue
            off = None
        try:
            obj = json.loads(line.decode("utf-8", "ignore"))
        except Exception:
            continue
        if isinstance(obj, dict):
            r = compact_record(obj, off)
            if r:
                recs.append(r)
    return recs

def next_line_start(f, pos):
    if pos <= 0:
        return 0
    f.seek(pos - 1)
    base = pos - 1
    while True:
        block = f.read(65536)
        if not block:
            return None
        i = block.find(b"\n")
        if i >= 0:
            return base + i + 1
        base += len(block)

def prev_line_start(f, pos):
    p = pos - 1
    while p > 0:
        step = min(65536, p)
        f.seek(p - step)
        block = f.read(step)
        i = block.rfind(b"\n")
        if i >= 0:
            return p - step + i + 1
        p -= step
    return 0

def read_lines(f, start, stop):
    f.seek(start)
    data = f.read(max(0, stop - start))
    i = data.rfind(b"\n")
    if i < 0:
        return b"", start
    return data[:i + 1], start + i + 1

if mode == "older":
    fp = safe_jsonl(cfg.get("path", ""))
    before = int(cfg.get("before", 0))
    chunk = int(cfg.get("chunkBytes", 2097152))
    if not fp or before <= 0:
        out({"ok": False, "error": "没有更早的对话记录"})
        sys.exit(0)
    with open(fp, "rb") as f:
        start = 0 if before - chunk <= 0 else next_line_start(f, before - chunk)
        if start is None or start >= before:
            start = prev_line_start(f, before)
        data, _ = read_lines(f, start, before)
    out({"ok": True, "jsonlPath": fp, "chunkStart": start, "chunkEnd": before, "hasOlder": start > 0, "records": records_from(data, start)})
    sys.exit(0)

def run_q(args, timeout=2):
    try:
        r = subprocess.run(args, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, universal_newlines=True, timeout=timeout)
        return r.stdout if r.returncode == 0 else ""
    except Exception:
        return ""

def slug(p):
    return re.sub(r"[^a-zA-Z0-9]", "-", p)

def mtime(p):
    try:
        return os.path.getmtime(p)
    except Exception:
        return 0

def first_ts(p):
    try:
        with open(p, "rb") as f:
            head = f.read(65536)
        for line in head.split(b"\n"):
            try:
                ts = json.loads(line.decode("utf-8", "ignore")).get("timestamp")
            except Exception:
                continue
            if isinstance(ts, str) and len(ts) >= 19:
                import calendar
                return calendar.timegm(time.strptime(ts[:19], "%Y-%m-%dT%H:%M:%S"))
    except Exception:
        pass
    return mtime(p)

def follow_clear(current, pool):
    best = current
    for p in sorted(pool, key=mtime, reverse=True):
        if p == current or mtime(p) <= mtime(current):
            continue
        if first_ts(p) >= mtime(current) - 5:
            best = p
            break
    return best

# Claude Code's prompt suggestion ("Tab to accept") only exists on screen: the input row "❯ " right
# under the box's top border, holding nothing but dim text (the first cell may be the inverse cursor).
# Its own placeholders are drawn the same way and are skipped.
SGR_RE = re.compile(r"\x1b\[([0-9;:]*)m")
OSC_RE = re.compile(r"\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)")
ESC_RE = re.compile(r"\x1b[^a-zA-Z]*[a-zA-Z]?")
SUGG_SKIP_RE = re.compile(r'^(?:Try ".*"|Press (?:up|Enter) .*|Message @.*|Your next message.*|Type your message .*|Type something.*)$')

def styled_cells(line):
    line = OSC_RE.sub("", line)
    cells, dim, inv, pos = [], False, False, 0
    for m in list(SGR_RE.finditer(line)) + [None]:
        end = m.start() if m else len(line)
        for ch in ESC_RE.sub("", line[pos:end]):
            cells.append((ch, dim, inv))
        if not m:
            break
        codes = re.split(r"[;:]", m.group(1)) if m.group(1) else ["0"]
        i = 0
        while i < len(codes):
            c = codes[i] or "0"
            if c == "0":
                dim = inv = False
            elif c == "2":
                dim = True
            elif c == "22":
                dim = False
            elif c == "7":
                inv = True
            elif c == "27":
                inv = False
            elif c in ("38", "48", "58") and i + 1 < len(codes):
                i += 2 if codes[i + 1] == "5" else (4 if codes[i + 1] == "2" else 0)
            i += 1
        pos = m.end()
    return cells

def dim_text(cells, allow_cursor):
    text = []
    for ch, dim, inv in cells:
        if ch.isspace() or ch == " ":
            text.append(" ")
            continue
        if not dim and not (allow_cursor and inv and not "".join(text).strip()):
            return None
        text.append(ch)
    return "".join(text).strip()

def is_border(plain):
    t = plain.strip()
    return len(t) >= 8 and set(t) <= set("─━╭╮╰╯│")

def prompt_suggestion(raw):
    lines = raw.rstrip("\n").split("\n")
    plain = [ESC_RE.sub("", OSC_RE.sub("", l)) for l in lines]
    row = -1
    for i in range(len(lines) - 1, max(0, len(lines) - 40), -1):
        if plain[i].lstrip("│ ").startswith("❯") and is_border(plain[i - 1]):
            row = i
            break
    if row < 0:
        return ""
    cells = styled_cells(lines[row])
    lead = 0
    while lead < len(cells) and cells[lead][0] in "│ ❯ ":
        lead += 1
    first = dim_text(cells[lead:], True)
    if not first:
        return ""
    parts = [first]
    for j in range(row + 1, min(len(lines), row + 6)):
        if is_border(plain[j]):
            break
        more = dim_text([c for c in styled_cells(lines[j]) if c[0] != "│"], False)
        if more is None:
            return ""
        if more:
            parts.append(more)
    text = parts[0]
    for q in parts[1:]:
        text += (" " if re.match(r"[\x21-\x7e]", text[-1]) and re.match(r"[\x21-\x7e]", q[0]) else "") + q
    if SUGG_SKIP_RE.match(text) or len(text) > 400:
        return ""
    return text

def screen_suggestion(tmux_sess, pane_text, claude_running):
    # only while Claude waits for input: no spinner / "esc to interrupt" / permission dialog
    if not tmux_sess or not claude_running or not pane_text:
        return ""
    low = pane_text.lower()
    if "esc to interrupt" in low or "esc to cancel" in low:
        return ""
    try:
        return prompt_suggestion(run_q(["tmux", "capture-pane", "-p", "-e", "-t", "=" + tmux_sess + ":"], timeout=1.5))
    except Exception:
        return ""

# Claude Code keeps a small status file per running process: ~/.claude/sessions/<pid>.json. Only these
# fields are read from it; the *.key files next to it and any socket it names are never touched.
SESS_DIR = os.path.join(home, ".claude", "sessions")
SESS_KEYS = ("pid", "sessionId", "cwd", "tmux", "status", "statusUpdatedAt", "name", "procStart", "startedAt")
UUID_ONLY_RE = re.compile(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")
RUN_DIR_RE = re.compile(r"/claude-\d+/[^/]+/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})/tasks(?:/|$)")

def proc_start_ticks(pid):
    try:
        with open("/proc/%d/stat" % pid) as f:
            s = f.read()
        return s[s.rfind(")") + 2:].split()[19]
    except Exception:
        return ""

def cli_session_file(path, want_pid=0, want_tmux=""):
    try:
        with open(path, "r", encoding="utf-8") as f:
            raw = json.load(f)
    except Exception:
        return None
    if not isinstance(raw, dict):
        return None
    d = {k: raw.get(k) for k in SESS_KEYS if k in raw}
    raw = None
    try:
        pid = int(d.get("pid") or 0)
    except Exception:
        return None
    if not pid or (want_pid and pid != want_pid):
        return None
    if want_tmux and str(d.get("tmux") or "").split(":")[0] != want_tmux:
        return None
    if not os.path.isdir("/proc/%d" % pid):
        return None
    ps = str(d.get("procStart") or "")
    if ps and proc_start_ticks(pid) != ps:
        return None  # left behind by a process that is gone (the pid may belong to another one now)
    sid_ = str(d.get("sessionId") or "")
    if not UUID_ONLY_RE.match(sid_):
        return None
    d["pid"] = pid
    return d

def read_cli_session(pid=0, tmux_name=""):
    if pid:
        return cli_session_file(os.path.join(SESS_DIR, "%d.json" % pid), want_pid=pid)
    if not tmux_name:
        return None
    try:
        names = [n for n in os.listdir(SESS_DIR) if re.match(r"^\d+\.json$", n)]
    except Exception:
        return None
    best = None
    for n in names:
        d = cli_session_file(os.path.join(SESS_DIR, n), want_tmux=tmux_name)
        if d and (not best or (d.get("statusUpdatedAt") or 0) > (best.get("statusUpdatedAt") or 0)):
            best = d
    return best

# The run id a process writes into every record ("session_id"): the name of its task directory, which it
# keeps open (only the link names are read)
def run_id_of(pid):
    try:
        fds = os.listdir("/proc/%d/fd" % pid)
    except Exception:
        return ""
    for fd in fds[:512]:
        try:
            m = RUN_DIR_RE.search(os.readlink("/proc/%d/fd/%s" % (pid, fd)))
        except Exception:
            continue
        if m:
            return m.group(1)
    return ""

def iso_ms(ms):
    ms = int(ms)
    return time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(ms // 1000)) + ".%03dZ" % (ms % 1000)

TS_KEY = b'"timestamp":"'

def line_ts(line):
    i = line.rfind(TS_KEY)
    if i < 0:
        return ""
    j = line.find(b'"', i + len(TS_KEY))
    return line[i + len(TS_KEY):j].decode("ascii", "ignore") if j > 0 else ""

def aligned_end(f, size):
    if size <= 0:
        return 0
    f.seek(size - 1)
    return size if f.read(1) == b"\n" else prev_line_start(f, size)

# Lines right after it that carry no run id and were written in the same moment (turn_duration and other
# system lines, metadata) are its own
def extend_view_end(f, end, size, needle, last_ts):
    limit = iso_ms(iso_to_ms(last_ts) + 120000) if last_ts else ""
    f.seek(end)
    data = f.read(min(size - end, 4 << 20))
    pos = 0
    while pos < len(data):
        nl = data.find(b"\n", pos)
        if nl < 0:
            break
        ln = data[pos:nl]
        if b'"session_id":"' in ln and needle not in ln:
            break
        ts = line_ts(ln)
        if ts and limit and ts > limit:
            break
        pos = nl + 1
    return end + pos

def iso_to_ms(ts):
    try:
        import calendar
        return calendar.timegm(time.strptime(ts[:19], "%Y-%m-%dT%H:%M:%S")) * 1000
    except Exception:
        return 0

# End offset of the newest line this process wrote (session_id == run, timestamp inside the process's
# lifetime). Another process may have appended to the same file since (two windows on one conversation,
# a later --resume): those lines belong to its own branch. None: not found within the scan budget.
def find_view_end(f, size, run, since_ms, until_ms, budget=768 << 20):
    if not run:
        return None
    needle = b'"session_id":"' + run.encode() + b'"'
    since = iso_ms(since_ms - 5000)
    until = iso_ms(until_ms) if until_ms else "9999"
    pos = size
    tail = b""
    scanned = 0
    before_start = None
    past = 0
    while pos > 0 and scanned < budget:
        step = min(4 << 20, pos)
        pos -= step
        f.seek(pos)
        data = f.read(step) + tail
        scanned += step
        if pos > 0:
            i = data.find(b"\n")
            if i < 0:
                tail = data
                continue
            tail = data[:i + 1]
            base = pos + i + 1
            body = data[i + 1:]
        else:
            tail = b""
            base = 0
            body = data
        lines = body.split(b"\n")
        offs = []
        o = base
        for ln in lines:
            o += len(ln) + 1
            offs.append(min(o, size))
        for k in range(len(lines) - 1, -1, -1):
            ln = lines[k]
            if not ln.strip():
                continue
            ts = line_ts(ln)
            if needle in ln and (not ts or since <= ts <= until):
                return extend_view_end(f, offs[k], size, needle, ts)
            if ts and ts < since and before_start is None:
                before_start = offs[k]
        if before_start is not None:
            past += step
            if past > (8 << 20):
                return before_start  # resumed, and has not written anything yet
    return before_start if pos <= 0 else None

def discover_state(tmux_sess, tab_cwd, sid, known_path, claimed_paths):
    pane_pid = 0
    pane_cwd = ""
    pane_text = ""
    if tmux_sess:
        target = "=" + tmux_sess + ":"
        info = run_q(["tmux", "display-message", "-p", "-t", target, "#{pane_pid}\t#{pane_current_path}"]).strip()
        if info:
            parts = info.split("\t")
            try:
                pane_pid = int(parts[0])
            except Exception:
                pane_pid = 0
            pane_cwd = parts[1] if len(parts) > 1 else ""
        if pane_pid:
            pane_text = run_q(["tmux", "capture-pane", "-p", "-J", "-S", "-120", "-t", target])

    procs = {}
    children = {}
    for line in run_q(["ps", "-eo", "pid=,ppid=,etimes=,args="]).splitlines():
        p = line.strip().split(None, 3)
        if len(p) < 3:
            continue
        try:
            pid, ppid, et = int(p[0]), int(p[1]), int(p[2])
        except Exception:
            continue
        args = p[3] if len(p) > 3 else ""
        procs[pid] = (ppid, et, args)
        children.setdefault(ppid, []).append(pid)

    claude_pid = 0
    if pane_pid:
        queue = [pane_pid]
        seen = set()
        while queue and not claude_pid:
            cur = queue.pop(0)
            if cur in seen:
                continue
            seen.add(cur)
            pr = procs.get(cur)
            if pr and CLAUDE_RE.search(pr[2]):
                claude_pid = cur
                break
            queue.extend(children.get(cur, []))

    cli = read_cli_session(pid=claude_pid) if claude_pid else None
    if not cli and tmux_sess:
        cli = read_cli_session(tmux_name=tmux_sess)
        if cli and not claude_pid and cli["pid"] in procs:
            claude_pid = cli["pid"]
    run = run_id_of(claude_pid) if (cli and claude_pid) else ""

    claimed_by_others = set()
    for pid, pr in procs.items():
        if pid != claude_pid and CLAUDE_RE.search(pr[2]):
            m = UUID_RE.search(pr[2])
            if m:
                claimed_by_others.add(m.group(1))

    claude_running = bool(claude_pid)
    claude_start = 0
    claude_cwd = ""
    hint_ids = []
    launch_model = ""
    launch_effort = ""
    if claude_pid:
        ppid, et, args = procs[claude_pid]
        claude_start = time.time() - et
        try:
            claude_cwd = os.readlink("/proc/%d/cwd" % claude_pid)
        except Exception:
            claude_cwd = ""
        m = UUID_RE.search(args)
        if m:
            hint_ids.append(m.group(1))
        m = re.search(r"--model[ =](\S+)", args)
        launch_model = m.group(1) if m else ""
        m = re.search(r"--effort[ =](\S+)", args)
        launch_effort = m.group(1) if m else ""
    elif pane_text and ("esc to interrupt" in pane_text.lower() or "? for shortcuts" in pane_text):
        claude_running = True
    if sid and sid not in hint_ids:
        hint_ids.append(sid)
    if cli:
        hint_ids = [cli["sessionId"]]

    cwd_opts = []
    for c in (claude_cwd, str((cli or {}).get("cwd") or ""), pane_cwd, tab_cwd):
        if c and c not in cwd_opts:
            cwd_opts.append(c)
    if tab_cwd.startswith("/root/") and home != "/root":
        cwd_opts.append(os.path.join(home, tab_cwd[6:]))
    dirs = []
    for c in cwd_opts:
        d = os.path.join(proj_root, slug(c.rstrip("/") or "/"))
        if os.path.isdir(d) and d not in dirs:
            dirs.append(d)

    hinted = ""
    for hid in hint_ids:
        for d in dirs:
            p = os.path.join(d, hid + ".jsonl")
            if os.path.isfile(p):
                hinted = p
                break
        if not hinted:
            g = glob.glob(os.path.join(proj_root, "*", hid + ".jsonl"))
            if g:
                hinted = max(g, key=mtime)
        if hinted:
            break

    chosen = ""
    if cli:
        # The CLI says which conversation this process has open; after /clear it may write a newer file
        # before the status file catches up: take the newest file in the folder that carries its run id
        chosen = hinted
        if run:
            for d in dirs:
                for p in glob.glob(os.path.join(d, "*.jsonl")):
                    if p == chosen or mtime(p) < claude_start - 5 or (chosen and mtime(p) <= mtime(chosen)):
                        continue
                    try:
                        with open(p, "rb") as f:
                            sz = os.path.getsize(p)
                            f.seek(max(0, sz - 262144))
                            if (b'"session_id":"' + run.encode() + b'"') in f.read():
                                chosen = p
                    except Exception:
                        pass
    elif claude_pid:
        window = claude_start - 5
        pool = []
        for d in dirs:
            for p in glob.glob(os.path.join(d, "*.jsonl")):
                if mtime(p) < window:
                    continue
                if os.path.splitext(os.path.basename(p))[0] in claimed_by_others or os.path.realpath(p) in claimed_paths:
                    continue
                pool.append(p)
        if hinted and mtime(hinted) >= window:
            chosen = follow_clear(hinted, pool)
        elif known_path and known_path in pool:
            chosen = follow_clear(known_path, pool)
        elif pool:
            chosen = max(pool, key=mtime)
        elif hinted:
            chosen = hinted
    elif hinted:
        chosen = hinted
    elif known_path:
        chosen = known_path
    chosen = safe_jsonl(chosen)

    return {
        "claudeRunning": claude_running,
        "paneText": pane_text,
        "paneCwd": claude_cwd or pane_cwd,
        "tmuxAlive": bool(pane_pid),
        "chosen": chosen,
        "launchModel": launch_model,
        "launchEffort": launch_effort,
        "proc": {
            "pid": claude_pid,
            "sessionId": cli["sessionId"],
            "runId": run,
            "status": str(cli.get("status") or ""),
            "statusUpdatedAt": cli.get("statusUpdatedAt") or 0,
            "startedAt": cli.get("startedAt") or int(claude_start * 1000),
            "name": str(cli.get("name") or "")[:200],
        } if cli else None,
    }

def initial_read(f, size, proc):
    view_end = None
    if proc and proc.get("runId"):
        until = int(proc.get("statusUpdatedAt") or 0) + 120000 if proc.get("status") == "idle" else 0
        view_end = find_view_end(f, size, proc["runId"], int(proc.get("startedAt") or 0), until)
    stop = size if view_end is None else view_end
    start = 0 if stop <= initial_bytes else next_line_start(f, stop - initial_bytes)
    if start is None or start >= stop:
        start = prev_line_start(f, stop)
    data, end = read_lines(f, start, stop)
    ahead = 0
    if view_end is not None and view_end < size:
        end = aligned_end(f, size)
        ahead = size - view_end
    return data, start, end, ahead

def run_of(st):
    return ((st or {}).get("proc") or {}).get("runId") or ""

tmux_sess = cfg.get("tmuxSess", "")
tab_cwd = (cfg.get("cwd") or "").rstrip("/") or home
sid = (cfg.get("sessionId") or "").strip()
known_path = safe_jsonl(cfg.get("knownPath", ""))
known_end = int(cfg.get("knownEnd", 0))
claimed_paths = set(os.path.realpath(p) for p in (cfg.get("claimedPaths") or []) if p)
max_bytes = int(cfg.get("maxBytes", 8388608))
initial_bytes = int(cfg.get("initialBytes", 1048576))
known_run = str(cfg.get("knownRun") or "")

if mode == "watch":
    SPINNER_WATCH_RE = re.compile(r"^\s*[·✢✳✶✻✽∗*]\s+\S", re.M)
    # Spinner glyph frames, the spinner verb and its "(12s · ↓ 1.2k tokens)" counter change on every tick
    # while Claude works; they are cosmetic, so they alone are sent at most once per second
    SPINNER_LINE_NORM_RE = re.compile(r"^(\s*)[·✢✳✶✻✽∗*](\s+)(?:[^\s…]+ ){0,3}[^\s…]+…[^\n(]*", re.M)
    COUNTER_NORM_RE = re.compile(r"\(\d+[smh][^)\n]*\)")
    def norm_pane(t):
        return COUNTER_NORM_RE.sub("()", SPINNER_LINE_NORM_RE.sub(r"\1*\2~", t))
    COSMETIC_EMIT_S = 1.0
    last_pane_hash = ""
    last_norm_hash = ""
    last_pane_emit = 0.0
    last_meta_sig = None
    last_discover_ts = 0.0
    wake_requested = True
    first_tick = True
    fast_until = time.monotonic() + 4.0
    st = None
    stdin_fd = sys.stdin.fileno()
    try:
        while True:
            now = time.monotonic()
            if wake_requested or st is None or not known_path or (now - last_discover_ts >= 2.0):
                st = discover_state(tmux_sess, tab_cwd, sid, known_path, claimed_paths)
                last_discover_ts = now
                wake_requested = False
            else:
                pane_text_fast = run_q(["tmux", "capture-pane", "-p", "-J", "-S", "-120", "-t", "=" + tmux_sess + ":"], timeout=1.5) if tmux_sess else ""
                st = dict(st)
                st["paneText"] = pane_text_fast
                if not st.get("claudeRunning") and pane_text_fast and ("esc to interrupt" in pane_text_fast.lower() or "? for shortcuts" in pane_text_fast):
                    st["claudeRunning"] = True

            pane_text = st.get("paneText") or ""
            pane_hash = hashlib.md5(pane_text.encode("utf-8", "ignore")).hexdigest()
            norm_hash = hashlib.md5(norm_pane(pane_text).encode("utf-8", "ignore")).hexdigest()
            pane_changed = first_tick or (norm_hash != last_norm_hash) or (
                pane_hash != last_pane_hash and now - last_pane_emit >= COSMETIC_EMIT_S
            )
            pane_busy = ("esc to interrupt" in pane_text.lower()) or bool(SPINNER_WATCH_RE.search(pane_text))
            if pane_busy or pane_hash != last_pane_hash:
                fast_until = max(fast_until, now + 3.0)

            chosen = st.get("chosen") or ""
            records = []
            reset = False
            chunk_start = known_end
            chunk_end = known_end
            has_older = False
            size = 0
            jsonl_changed = False
            ahead = 0

            if chosen:
                try:
                    size = os.path.getsize(chosen)
                except Exception:
                    size = 0
                run_now = run_of(st)
                if chosen != known_path or size < known_end or (first_tick and known_end == 0) or (run_now and run_now != known_run):
                    with open(chosen, "rb") as f:
                        data, start, end, ahead = initial_read(f, size, st.get("proc"))
                    known_run = run_now
                    reset = True
                    chunk_start = start
                    chunk_end = end
                    has_older = start > 0
                    records = records_from(data, start)
                    known_path = chosen
                    known_end = end
                    jsonl_changed = True
                    fast_until = max(fast_until, now + 3.0)
                elif size > known_end:
                    stop = min(size, known_end + max_bytes)
                    with open(chosen, "rb") as f:
                        data, end = read_lines(f, known_end, stop)
                        if not data and size - known_end > max_bytes:
                            nxt = next_line_start(f, known_end + 1)
                            end = nxt if nxt is not None else known_end
                    records = records_from(data, known_end)
                    chunk_start = known_end
                    chunk_end = end
                    known_end = end
                    if records or end > chunk_start:
                        jsonl_changed = True
                        fast_until = max(fast_until, now + 3.0)
            elif known_path:
                known_path = ""
                known_end = 0
                reset = True
                jsonl_changed = True

            meta_sig = (
                bool(st.get("claudeRunning")),
                bool(st.get("tmuxAlive")),
                st.get("paneCwd") or "",
                known_path,
                st.get("launchModel") or "",
                st.get("launchEffort") or "",
                json.dumps(st.get("proc"), sort_keys=True),
            )
            meta_changed = first_tick or (meta_sig != last_meta_sig)

            if first_tick or jsonl_changed or pane_changed or meta_changed:
                evt = {
                    "ok": True,
                    "claudeRunning": bool(st.get("claudeRunning")),
                    "paneChanged": bool(pane_changed),
                    "paneCwd": st.get("paneCwd") or "",
                    "tmuxAlive": bool(st.get("tmuxAlive")),
                    "jsonlPath": known_path,
                    "resolvedSessionId": os.path.splitext(os.path.basename(known_path))[0] if known_path else "",
                    "launchModel": st.get("launchModel") or "",
                    "launchEffort": st.get("launchEffort") or "",
                    "reset": bool(reset),
                    "chunkStart": chunk_start,
                    "chunkEnd": chunk_end,
                    "hasOlder": bool(has_older),
                    "size": size,
                    "records": records,
                    "proc": st.get("proc"),
                }
                if reset:
                    evt["aheadBytes"] = ahead
                if pane_changed:
                    evt["paneText"] = pane_text
                    # (pane_busy also matches a finished "✻ … done" line left on screen; screen_suggestion checks idle itself)
                    evt["suggestion"] = screen_suggestion(tmux_sess, pane_text, st.get("claudeRunning"))
                out(evt)
                if pane_changed:
                    last_pane_hash = pane_hash
                    last_norm_hash = norm_hash
                    last_pane_emit = now
                last_meta_sig = meta_sig
                first_tick = False

            sleep_s = 0.25 if (pane_busy or now < fast_until) else 0.6
            rlist, _, _ = select.select([stdin_fd], [], [], sleep_s)
            if rlist:
                chunk_in = os.read(stdin_fd, 4096)
                if not chunk_in:
                    break
                wake_requested = True
                fast_until = max(fast_until, time.monotonic() + 5.0)
    except BrokenPipeError:
        pass
    sys.exit(0)

# mode == "chunk": one-shot tmux screen + running claude process + incremental transcript read
st = discover_state(tmux_sess, tab_cwd, sid, known_path, claimed_paths)
chosen = st["chosen"]

res = {
    "ok": True,
    "claudeRunning": st["claudeRunning"],
    "paneText": st["paneText"],
    "paneCwd": st["paneCwd"],
    "tmuxAlive": st["tmuxAlive"],
    "jsonlPath": chosen,
    "resolvedSessionId": os.path.splitext(os.path.basename(chosen))[0] if chosen else "",
    "launchModel": st["launchModel"],
    "launchEffort": st["launchEffort"],
    "proc": st.get("proc"),
    "suggestion": screen_suggestion(tmux_sess, st["paneText"], st["claudeRunning"]),
    "reset": True,
    "chunkStart": 0,
    "chunkEnd": 0,
    "hasOlder": False,
    "size": 0,
    "records": [],
}

if chosen:
    size = os.path.getsize(chosen)
    res["size"] = size
    with open(chosen, "rb") as f:
        if chosen == known_path and size >= known_end > 0 and (not known_run or run_of(st) == known_run):
            stop = min(size, known_end + max_bytes)
            data, end = read_lines(f, known_end, stop)
            if not data and size - known_end > max_bytes:
                nxt = next_line_start(f, known_end + 1)
                end = nxt if nxt is not None else known_end
            res.update({
                "reset": False,
                "chunkStart": known_end,
                "chunkEnd": end,
                "records": records_from(data, known_end),
            })
        else:
            data, start, end, ahead = initial_read(f, size, st.get("proc"))
            res.update({
                "reset": True,
                "chunkStart": start,
                "chunkEnd": end,
                "hasOlder": start > 0,
                "aheadBytes": ahead,
                "records": records_from(data, start),
            })

out(res)
`.trim();

async function runRemoteJsonlPy({ sshHost, cfg, runCmd, sshOpts, timeoutMs = 9000 }) {
  if (!sshHost) return { ok: false, error: '未配置 SSH 主机' };
  const cfgB64 = Buffer.from(JSON.stringify(cfg), 'utf8').toString('base64');
  const py = REMOTE_JSONL_PY.replace('CFG_B64', JSON.stringify(cfgB64));
  const pyB64 = Buffer.from(py, 'utf8').toString('base64');
  const r = await runCmd('ssh', [
    ...sshArgsFor(sshHost, { mux: true }),
    ...(Array.isArray(sshOpts) ? sshOpts : []),
    sshHost,
    `python3 -c "import base64;exec(base64.b64decode('${pyB64}'))"`,
  ], timeoutMs);
  if (r.exitCode !== 0 || !r.stdout.trim()) {
    return { ok: false, error: (r.stderr || '').trim() || `SSH 执行失败 (${r.exitCode})` };
  }
  try {
    return JSON.parse(r.stdout.trim().split('\n').pop());
  } catch (err) {
    return { ok: false, error: `解析远端记录失败: ${err.message}` };
  }
}

async function readRemoteTranscriptChunk({
  sshHost,
  sessionId,
  cwd,
  knownPath = '',
  knownEnd = 0,
  knownRun = '',
  claimedPaths = [],
  initialBytes = 1024 * 1024,
  maxBytes = 8 * 1024 * 1024,
  tmuxSess = '',
  runCmd,
  sshOpts,
}) {
  return runRemoteJsonlPy({
    sshHost,
    cfg: {
      mode: 'chunk',
      sessionId,
      cwd,
      knownPath,
      knownEnd,
      knownRun,
      claimedPaths,
      initialBytes,
      maxBytes,
      tmuxSess,
    },
    runCmd,
    sshOpts,
    timeoutMs: 9000,
  });
}

async function readRemoteTranscriptOlder({
  sshHost,
  jsonlPath,
  beforeOffset,
  historyBytes = 2 * 1024 * 1024,
  runCmd,
  sshOpts,
}) {
  if (!/\/\.claude\/projects\/[^/]+\/[^/]+\.jsonl$/.test(String(jsonlPath || ''))) {
    return { ok: false, error: '会话记录路径无效' };
  }
  return runRemoteJsonlPy({
    sshHost,
    cfg: {
      mode: 'older',
      path: jsonlPath,
      before: beforeOffset,
      chunkBytes: historyBytes,
    },
    runCmd,
    sshOpts,
    timeoutMs: 15000,
  });
}

function startRemoteStreamWatcher({
  sshHost,
  sessionId,
  cwd,
  knownPath = '',
  knownEnd = 0,
  knownRun = '',
  claimedPaths = [],
  initialBytes = 1024 * 1024,
  maxBytes = 8 * 1024 * 1024,
  tmuxSess = '',
  sshOpts = [],
  onChunk,
  onClose,
}) {
  if (!sshHost) return null;
  const cfg = {
    mode: 'watch',
    sessionId,
    cwd,
    knownPath,
    knownEnd,
    knownRun,
    claimedPaths,
    initialBytes,
    maxBytes,
    tmuxSess,
  };
  const cfgB64 = Buffer.from(JSON.stringify(cfg), 'utf8').toString('base64');
  const py = REMOTE_JSONL_PY.replace('CFG_B64', JSON.stringify(cfgB64));
  const pyB64 = Buffer.from(py, 'utf8').toString('base64');

  const child = spawn('ssh', [
    ...sshArgsFor(sshHost, { mux: true }),
    ...(Array.isArray(sshOpts) ? sshOpts : []),
    '-T',
    sshHost,
    `python3 -u -c "import base64;exec(base64.b64decode('${pyB64}'))"`,
  ], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let stdoutBuf = '';
  let stderrBuf = '';
  let stopped = false;
  let alive = true;
  let killTimer = null;

  if (child.stdin) {
    child.stdin.on('error', () => {});
  }

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    if (stopped) return;
    stdoutBuf += chunk;
    let idx;
    while ((idx = stdoutBuf.indexOf('\n')) >= 0) {
      const line = stdoutBuf.slice(0, idx).trim();
      stdoutBuf = stdoutBuf.slice(idx + 1);
      if (!line) continue;
      try {
        const obj = JSON.parse(line);
        if (obj && typeof obj === 'object' && typeof onChunk === 'function') {
          onChunk(obj);
        }
      } catch {}
    }
  });

  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    if (stderrBuf.length < 2048) {
      stderrBuf += chunk.slice(0, 2048 - stderrBuf.length);
    }
  });

  child.on('error', (err) => {
    alive = false;
    if (stderrBuf.length < 2048) stderrBuf += String((err && err.message) || err || '');
  });

  child.on('close', (code, signal) => {
    alive = false;
    if (killTimer) {
      clearTimeout(killTimer);
      killTimer = null;
    }
    if (typeof onClose === 'function') {
      onClose({ code, signal, stderr: stderrBuf.trim(), expected: stopped });
    }
  });

  return {
    isAlive: () => alive && !stopped && child.exitCode === null,
    wake: () => {
      if (stopped || !alive || !child.stdin || child.stdin.destroyed) return false;
      try {
        child.stdin.write('{"cmd":"wake"}\n');
        return true;
      } catch {
        return false;
      }
    },
    stop: () => {
      if (stopped) return;
      stopped = true;
      alive = false;
      try {
        if (child.stdin && !child.stdin.destroyed) child.stdin.end();
      } catch {}
      if (!killTimer && child.exitCode === null && !child.killed) {
        killTimer = setTimeout(() => {
          killTimer = null;
          try {
            if (child.exitCode === null) child.kill('SIGTERM');
          } catch {}
        }, 400);
        if (typeof killTimer.unref === 'function') killTimer.unref();
      }
    },
  };
}

module.exports = {
  readRemoteTranscriptChunk,
  readRemoteTranscriptOlder,
  startRemoteStreamWatcher,
  REMOTE_JSONL_PY,
};
