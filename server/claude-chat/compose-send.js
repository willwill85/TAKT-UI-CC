'use strict';

// Sending a message from the conversation view into the Claude Code that runs in a tmux pane.
//
// Pasting and pressing Enter is not enough: a slash command's panel (/status, /config …) swallows what is
// typed next (Enter there even changes settings), tmux copy mode eats keys, text left in Claude's own input
// box joins the message, and a missing session fails silently. So the node looks at the screen first, makes
// room, sends, and then checks that the input box really let go of the text.

const { shSingleQuote } = require('./shell-quote');
const { FAINT_PY } = require('./faint-text');

const COMPOSE_PY = String.raw`
import base64, fcntl, json, os, re, subprocess, sys, tempfile, time
cfg = json.loads(base64.b64decode("CFG_B64").decode("utf-8"))
sess = "=" + cfg["sess"] + ":"
text = cfg["text"]
delay = float(cfg.get("delay", 0.12))
PASTE_WAIT = 8.0

def tm(*a, **k):
    return subprocess.run(["tmux"] + list(a), capture_output=True, text=True, timeout=3, **k)

def done(ok, error="", **more):
    out = {"ok": ok, "error": error}
    out.update(more)
    print(json.dumps(out))
    sys.exit(0)

SGR = re.compile(r"\x1b\[([0-9;:]*)m")
ESC = re.compile(r"\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[^a-zA-Z]*[a-zA-Z]?")

def plain(l):
    return ESC.sub("", l)

def is_rule(l):
    t = l.strip()
    return len(t) >= 6 and set(t) <= set("─━")

def is_panel_rule(l):
    t = l.strip()
    return len(t) >= 20 and set(t) == {"▔"}

def screen():
    raw = tm("capture-pane", "-p", "-e", "-t", sess).stdout.rstrip("\n").split("\n")
    return raw, [plain(l) for l in raw]

def find_box(p):
    # the input box: a prompt row right under a rule, below any panel
    for i in range(len(p) - 1, 0, -1):
        if is_panel_rule(p[i]):
            return None
        if re.match(r"^\s*[❯!]", p[i]) and is_rule(p[i - 1]):
            end = i + 1
            while end < len(p) and not is_rule(p[end]):
                end += 1
            return (i, end) if end < len(p) else None
    return None

def has_panel(p):
    for i in range(len(p) - 1, -1, -1):
        if is_panel_rule(p[i]):
            return find_box(p) is None
    return False

FAINT_PY

def box_text(raw, p, box):
    # what the user typed there, without Claude Code's own placeholder or suggestion
    out = []
    state = (False, False, False)
    for i in range(box[0], box[1]):
        line, pos = raw[i], 0
        for m in list(SGR.finditer(line)) + [None]:
            seg = ESC.sub("", line[pos:m.start() if m else len(line)])
            if not any(state):
                out.append(seg)
            if not m:
                break
            state = sgr_state(m.group(1), state)
            pos = m.end()
    return re.sub(r"^\s*[❯!]", "", "".join(out)).strip()

def squash(s):
    return re.sub(r"\s+", "", s)

CLAUDE_RE = re.compile(r"(^|/)claude(\s|$)|claude-code/cli|@anthropic-ai/claude")  # as in remote-jsonl.js
SHELLS = ("bash", "zsh", "sh", "dash", "fish", "ash", "ksh", "tcsh", "csh")

def is_asking(p):
    low = "\n".join(p[-16:]).lower()
    return "esc to cancel" in low or any(re.match(r"^\s*❯\s*\d+\.\s", l) for l in p[-20:])

def pane_runs():
    # what runs in the pane: "claude" (also while it is starting and has drawn nothing), "shell", or a program's name
    f = tm("display-message", "-p", "-t", sess, "#{pane_pid} #{pane_current_command}").stdout.strip().split(" ", 1)
    root, cmd = f[0], (f[1] if len(f) > 1 else "")
    kids, args = {}, {}
    try:
        ps = subprocess.run(["ps", "-axo", "pid=,ppid=,args="], capture_output=True, text=True, timeout=3).stdout
    except Exception:
        ps = ""
    for l in ps.splitlines():
        a = l.split(None, 2)
        if len(a) == 3:
            args[a[0]] = a[2]
            kids.setdefault(a[1], []).append(a[0])
    todo, seen = ([root] if root not in ("", "0", "1") else []), set()
    while todo:
        c = todo.pop()
        if c in seen:
            continue
        seen.add(c)
        if CLAUDE_RE.search(args.get(c, "")):
            return "claude"
        todo.extend(kids.get(c, []))
    return "shell" if cmd.lstrip("-") in SHELLS or not cmd else cmd

if tm("has-session", "-t", "=" + cfg["sess"]).returncode != 0:
    done(False, "no_session")
if cfg.get("id"):
    # A retry after a dropped connection: the first try may still be at work here, or have sent the message already
    try:
        lock = os.open(os.path.join(tempfile.gettempdir(), "takt-compose-%d-%s.lock" % (os.getuid(), re.sub(r"[^\w-]", "", cfg["sess"]))), os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    except OSError:
        lock = None
    t0 = time.time()
    while lock is not None:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            break
        except OSError:
            if time.time() - t0 > float(cfg.get("wait", 20)):
                done(False, "starting")
            time.sleep(0.2)
    if tm("show-options", "-qv", "-t", sess, "@takt_sent").stdout.strip() == cfg["id"]:
        done(True, "", verified=False, again=True)
if tm("display-message", "-p", "-t", sess, "#{pane_in_mode}").stdout.strip() not in ("", "0"):
    tm("send-keys", "-t", sess, "-X", "cancel")
    time.sleep(0.08)

raw, p = screen()
closed = 0
# Claude may still be starting (new tab, claude -r): wait for its input box. Without Claude the text would run in the shell
t0 = time.time()
waited = False
while find_box(p) is None and not has_panel(p) and not is_asking(p):
    runs = pane_runs()
    if runs != "claude":
        typed = [l for l in p if l.strip()][-1:]
        starting = cfg.get("booting") or (typed and re.search(r"[#$%>❯➜] claude( |$)", typed[0]))
        if runs != "shell":
            if cfg.get("claude"):                      # e.g. inside a container: the workbench saw Claude's screen
                break
            done(False, "busy", program=runs)
        if not starting or time.time() - t0 > 20:
            done(False, "not_running")
    if time.time() - t0 > float(cfg.get("wait", 20)):
        if cfg.get("claude"):
            break
        done(False, "starting")
    waited = True
    time.sleep(0.4)
    raw, p = screen()
if waited:
    time.sleep(0.5)
    raw, p = screen()
cfg["claude"] = True
while has_panel(p) and closed < 4:
    if cfg.get("isAsk"):
        done(False, "asking")
    tm("send-keys", "-t", sess, "Escape")
    closed += 1
    time.sleep(0.35)
    raw, p = screen()
if has_panel(p):
    done(False, "panel")

box = find_box(p)
if box is None and is_asking(p):
    done(False, "asking")

stashed = False
# after /rewind the message gone back to is in the box: the one sent now takes its place
if box and cfg.get("drop") and squash(box_text(raw, p, box)) and squash(cfg["drop"]).startswith(squash(box_text(raw, p, box))[:24]):
    for _ in range(2 * (cfg["drop"].count("\n") + 1) + 2):
        tm("send-keys", "-t", sess, "C-u")
        time.sleep(0.08)
        raw, p = screen()
        box = find_box(p)
        if not box or not box_text(raw, p, box):
            break
if box and box_text(raw, p, box):
    # Claude Code's own stash: the draft comes back by itself after the next message
    tm("send-keys", "-t", sess, "C-s")
    for _ in range(8):
        time.sleep(0.08)
        raw, p = screen()
        box = find_box(p)
        if box and not box_text(raw, p, box):
            stashed = True
            break
    if not stashed:
        done(False, "draft")

if text.startswith("!") and "\n" not in text:
    tm("send-keys", "-t", sess, "-l", "--", text)     # "!" switches to shell mode only when it is typed
else:
    if tm("load-buffer", "-b", "takt_compose", "-", input=text).returncode != 0:
        done(False, "paste")
    if tm("paste-buffer", "-p", "-d", "-b", "takt_compose", "-t", sess).returncode != 0:
        done(False, "paste")
time.sleep(delay)

t0 = time.time()
while any(l.strip().startswith(("Pasting…", "Pasting...")) for l in [x for x in screen()[1] if x.strip()][-4:]):
    if time.time() - t0 > PASTE_WAIT:
        done(False, "pasting", stuck=True)
    time.sleep(0.12)

def still_there():
    raw, p = screen()
    box = find_box(p)
    if not box:
        return False
    cur = squash(box_text(raw, p, box))
    if not cur:
        return False
    head = squash(text.lstrip("!"))[:24]
    return cur.startswith(head) or cur.startswith("[Pastedtext")

had_box = box is not None
seen = False
if had_box:
    for _ in range(12):                                # the text shows up before Enter is pressed
        if still_there():
            seen = True
            break
        time.sleep(0.05)

if cfg.get("id"):
    tm("set-option", "-t", sess, "@takt_sent", cfg["id"])
tm("send-keys", "-t", sess, "Enter")
if not (had_box and seen):
    done(True, "", verified=False, stashed=stashed, closedPanels=closed)
for attempt in range(2):
    for _ in range(12):
        time.sleep(0.09)
        if not still_there():
            done(True, "", verified=True, stashed=stashed, closedPanels=closed, retried=attempt)
    if attempt == 0:
        tm("send-keys", "-t", sess, "Enter")           # the first Enter went to a completion list
done(False, "not_submitted")
`.trim().replace('FAINT_PY', () => FAINT_PY);

const COMPOSE_ERRORS = {
  no_session: '这个标签页的终端会话已经不在了，没能重新打开',
  not_running: 'Claude 没能启动，请切到终端看看原因',
  starting: 'Claude 一直没有显示输入框，请切到终端看看',
  busy: '终端里正在运行别的程序，请先退出它再发',
  asking: 'Claude 正在等你确认，请先回答上面的问题再发消息',
  panel: '终端里开着的面板关不掉，请切到终端处理后再发',
  draft: '终端输入框里有没发完的内容，请先切到终端处理',
  paste: '没能把内容写进终端，请重试',
  pasting: 'Claude Code 一直显示「Pasting…」，消息没有提交，可切到终端查看',
  not_submitted: '内容停在终端的输入框里，没有提交，请切到终端查看',
};

function buildComposeCommand(cfg) {
  const py = COMPOSE_PY.replace('CFG_B64', () => Buffer.from(JSON.stringify(cfg), 'utf8').toString('base64'));
  return 'python3 -c ' + shSingleQuote("import base64;exec(base64.b64decode('" + Buffer.from(py, 'utf8').toString('base64') + "'))");
}

function parseComposeResult(r) {
  let info = null;
  try { info = JSON.parse(String((r && r.stdout) || '').trim().split('\n').pop() || 'null'); } catch {}
  if (!info || typeof info !== 'object') {
    return { ok: false, code: 'ssh', error: '没有连上节点，消息可能没有发出，请看一下对话再决定是否重发' };
  }
  if (info.ok) return { ok: true, verified: info.verified === true, stashed: Boolean(info.stashed), closedPanels: info.closedPanels || 0 };
  return { ok: false, code: info.error, stuck: info.error === 'pasting', error: info.error === 'busy' && info.program ? `终端里正在运行 ${String(info.program).slice(0, 40)}，请先退出它再发` : COMPOSE_ERRORS[info.error] || '发送失败' };
}

module.exports = { COMPOSE_PY, COMPOSE_ERRORS, buildComposeCommand, parseComposeResult };
