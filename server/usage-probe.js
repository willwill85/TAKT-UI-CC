'use strict';
/**
 * Claude usage per account, read the way a person would: start Claude Code on the node in a hidden tmux
 * server (`tmux -L takt-usage`, separate from every terminal tab), type `/usage`, read the numbers off the
 * screen and `/exit`. Nothing calls Anthropic directly and no credentials are read; the account's email /
 * plan come from Claude Code's own ~/.claude.json, and its usage cache only adds exact reset times when it
 * agrees with what /usage showed.
 */

const fs = require('node:fs');
const path = require('node:path');
const { sshArgsFor } = require('./route-selector');

const USAGE_PROBE_PY = String.raw`
import os, sys, json, time, re, subprocess, base64, fcntl, atexit, signal, shutil

cfg = json.loads(base64.b64decode(CFG_B64).decode("utf-8"))
home = os.path.expanduser("~")
probe_dir = os.path.join(home, ".cache", "takt-usage-probe")
os.makedirs(probe_dir, exist_ok=True)
last_file = os.path.join(probe_dir, "last.json")
SOCK = "takt-usage"
os.environ["PATH"] = os.pathsep.join([os.path.join(home, ".local", "bin"), os.path.join(home, ".npm-global", "bin"), "/usr/local/bin", os.environ.get("PATH", "")])

def out(o):
    sys.stdout.write(json.dumps(o, ensure_ascii=False) + "\n")
    sys.stdout.flush()

def read_last():
    try:
        with open(last_file) as f:
            return json.load(f)
    except Exception:
        return None

prev = read_last()
if prev and not cfg.get("force") and time.time() * 1000 - prev.get("fetchedAt", 0) < int(cfg.get("minAgeSec", 60)) * 1000:
    prev["cached"] = True
    out(prev)
    sys.exit(0)

lock = open(os.path.join(probe_dir, ".lock"), "w")
try:
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
except Exception:
    o = prev or {"ok": False, "error": "busy"}
    o["busy"] = True
    out(o)
    sys.exit(0)

def tmux(*args, timeout=5):
    try:
        r = subprocess.run(["tmux", "-L", SOCK] + list(args), stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, universal_newlines=True, timeout=timeout)
        return r.stdout if r.returncode == 0 else ""
    except Exception:
        return ""

def screen():
    return tmux("capture-pane", "-p", "-t", "=probe:")

def keys(*k):
    tmux("send-keys", "-t", "=probe:", *k)

def is_rule(s):
    s = s.strip()
    return len(s) >= 8 and set(s) <= set("─━▔")

def prompt_ready(scr):
    lines = scr.split("\n")
    for i in range(1, len(lines)):
        if lines[i].lstrip().startswith("❯") and is_rule(lines[i - 1]):
            return True
    return False

def finish(o):
    keys("Escape")
    time.sleep(0.3)
    keys("-l", "/exit")
    keys("Enter")
    for _ in range(15):
        time.sleep(0.2)
        if not tmux("has-session", "-t", "=probe"):
            break
    tmux("kill-server")
    if o.get("ok"):
        try:
            with open(last_file + ".tmp", "w") as f:
                json.dump(o, f, ensure_ascii=False)
            os.replace(last_file + ".tmp", last_file)
        except Exception:
            pass
    out(o)
    sys.exit(0)

def account_info():
    try:
        with open(os.path.join(home, ".claude.json")) as f:
            cj = json.load(f)
    except Exception:
        cj = {}
    a = cj.get("oauthAccount") if isinstance(cj.get("oauthAccount"), dict) else {}
    cache = cj.get("cachedUsageUtilization") if isinstance(cj.get("cachedUsageUtilization"), dict) else {}
    util = cache.get("utilization") if isinstance(cache.get("utilization"), dict) else {}
    return {
        "uuid": a.get("accountUuid") or "",
        "email": a.get("emailAddress") or "",
        "name": a.get("displayName") or "",
        "org": a.get("organizationName") or "",
        "subscription": a.get("subscriptionType") or a.get("billingType") or "",
    }, util

# The hidden Claude never outlives the probe: the tmux server is killed on every way out (normal end, error,
# exception, SIGTERM/SIGHUP when the ssh link drops), and Claude itself runs under timeout(1) as a last resort.
def kill_probe_server(*_args):
    try:
        subprocess.run(["tmux", "-L", SOCK, "kill-server"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=5)
    except Exception:
        pass

def on_signal(_signum, _frame):
    kill_probe_server()
    os._exit(0)

atexit.register(kill_probe_server)
for _sig in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT):
    try:
        signal.signal(_sig, on_signal)
    except Exception:
        pass

def mem_available_pct():
    try:
        info = {}
        with open("/proc/meminfo") as f:
            for line in f:
                k, v = line.split(":", 1)
                info[k.strip()] = int(v.split()[0])
        return 100.0 * info["MemAvailable"] / info["MemTotal"]
    except Exception:
        return None

tmux("kill-server")
mem_pct = mem_available_pct()
if mem_pct is not None and mem_pct < float(cfg.get("minMemPct", 15)):
    out({"ok": False, "skipped": "memory", "memPct": round(mem_pct, 1), "error": "节点可用内存只有 %d%%，跳过用量探测" % int(mem_pct)})
    sys.exit(0)
if not subprocess.run(["sh", "-c", "command -v claude"], stdout=subprocess.DEVNULL).returncode == 0:
    out({"ok": False, "error": "这台机器上找不到 claude 命令"})
    sys.exit(0)
claude_limit = int(float(cfg.get("startTimeout", 40)) + float(cfg.get("usageTimeout", 20)) + 30)
claude_cmd = ("timeout -k 5 %d claude" % claude_limit) if shutil.which("timeout") else "claude"
tmux("new-session", "-d", "-s", "probe", "-x", "140", "-y", "50", "-c", probe_dir, claude_cmd)

# 1. wait for Claude Code's input box (accept the folder-trust question for the probe folder)
ready = False
t0 = time.time()
while time.time() - t0 < float(cfg.get("startTimeout", 40)):
    time.sleep(0.5)
    scr = screen()
    if not scr and not tmux("has-session", "-t", "=probe"):
        out({"ok": False, "error": "Claude Code 启动后立即退出了"})
        sys.exit(0)
    low = scr.lower()
    if "trust this folder" in low or "do you trust" in low:
        sel = [l for l in scr.split("\n") if l.strip().startswith("❯")]
        if sel and ("no" in sel[-1].lower() and "trust" not in sel[-1].lower()):
            keys("Down")
            time.sleep(0.2)
        keys("Enter")
        time.sleep(1)
        continue
    if "select login method" in low or "/login" in low and "not logged in" in low or "please run /login" in low:
        finish({"ok": False, "error": "这台机器的 Claude Code 没有登录"})
    if "press enter to continue" in low:
        keys("Enter")
        continue
    if prompt_ready(scr):
        ready = True
        break
if not ready:
    finish({"ok": False, "error": "等待 Claude Code 启动超时"})

header = screen()
time.sleep(0.4)

# 2. /usage, then read until two identical screens show the "% used" lines
keys("-l", "/usage")
time.sleep(0.3)
keys("Enter")
scr = ""
stable = 0
t0 = time.time()
while time.time() - t0 < float(cfg.get("usageTimeout", 20)):
    time.sleep(0.6)
    nxt = screen()
    if re.search(r"\d+(?:\.\d+)?%\s+used", nxt):
        stable = stable + 1 if nxt == scr else 0
        scr = nxt
        if stable >= 1:
            break
    else:
        stable = stable + 1 if nxt == scr else 0
        scr = nxt
        # API-key / gateway logins: /usage only shows the session cost, never "% used"
        if "esc to close" in scr.lower() and stable >= 2 and time.time() - t0 > 4:
            break

windows = []
cur = None
for line in scr.split("\n"):
    t = line.strip()
    m = re.match(r"^(Current (?:session|week)[^%]*?)\s*$", t)
    if m:
        cur = {"label": m.group(1), "pct": None, "resetsText": ""}
        windows.append(cur)
        continue
    if cur is not None:
        m = re.search(r"(\d+(?:\.\d+)?)%\s+used", t)
        if m and cur["pct"] is None:
            cur["pct"] = float(m.group(1))
            continue
        m = re.match(r"^Resets\s+(.+)$", t)
        if m and not cur["resetsText"]:
            cur["resetsText"] = m.group(1).strip()
            cur = None

def key_of(label):
    l = label.lower()
    if "session" in l:
        return "session"
    if "opus" in l:
        return "week_opus"
    if "sonnet" in l:
        return "week_sonnet"
    return "week"

acct, util = account_info()
cache_key = {"session": "five_hour", "week": "seven_day", "week_opus": "seven_day_opus", "week_sonnet": "seven_day_sonnet"}
res_windows = []
for w in windows:
    if w["pct"] is None:
        continue
    k = key_of(w["label"])
    item = {"key": k, "label": w["label"], "pct": w["pct"], "resetsText": w["resetsText"], "resetsAt": ""}
    c = util.get(cache_key.get(k, ""), None)
    # exact reset time from Claude Code's own cache, only when it agrees with what /usage just showed
    if isinstance(c, dict) and c.get("utilization") is not None and abs(float(c.get("utilization")) - w["pct"]) < 1 and c.get("resets_at"):
        item["resetsAt"] = c.get("resets_at")
    res_windows.append(item)

plan = ""
m = re.search(r"·\s*(Claude (?:Pro|Max|Team|Enterprise)[^\n·│]*)", header)
if m:
    plan = m.group(1).strip()

if not res_windows:
    msg = "/usage 没有显示用量"
    if re.search(r"estimated cost|only available for subscription|api key", scr, re.I):
        msg = "用 API Key 或网关登录，/usage 不显示订阅用量"
    finish({"ok": False, "error": msg, "account": acct, "plan": plan})

finish({"ok": True, "account": acct, "plan": plan, "windows": res_windows, "fetchedAt": int(time.time() * 1000)})
`.trim();

function createUsagePoller({ loadNodes, runCmd, configFile, sshOpts = [], isNodeOnline = () => true, shouldSkipNode = () => false }) {
  const byNode = new Map(); // nodeId -> { ok, error, account, plan, windows, fetchedAt, running, checkedAt }
  let lastViewedAt = 0;
  let timer = null;
  let config = { intervalMin: 15 };
  try {
    const raw = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    if (raw && Number.isFinite(Number(raw.intervalMin))) config.intervalMin = Number(raw.intervalMin);
  } catch {}

  function saveConfig() {
    try {
      fs.mkdirSync(path.dirname(configFile), { recursive: true });
      fs.writeFileSync(configFile, JSON.stringify(config, null, 2));
    } catch {}
  }

  async function probeNode(node, { force = false } = {}) {
    const prev = byNode.get(node.id) || {};
    if (prev.running) return prev;
    // each probe starts a Claude Code process: not while the node is short of memory (the probe checks too)
    let skip = false;
    try { skip = Boolean(shouldSkipNode(node.id)); } catch {}
    if (skip) {
      const next = { ...prev, running: false, checkedAt: Date.now(), skipped: 'memory' };
      if (!prev.windows) {
        next.ok = false;
        next.error = '节点内存不足，暂停用量探测';
      }
      byNode.set(node.id, next);
      return next;
    }
    byNode.set(node.id, { ...prev, running: true });
    const cfg = { force, minAgeSec: 60, startTimeout: 40, usageTimeout: 20, minMemPct: 15 };
    const py = USAGE_PROBE_PY.replace('CFG_B64', JSON.stringify(Buffer.from(JSON.stringify(cfg)).toString('base64')));
    const b64 = Buffer.from(py, 'utf8').toString('base64');
    let result;
    try {
      const r = await runCmd('ssh', [
        ...sshArgsFor(node, { mux: true }),
        ...sshOpts,
        '-o', 'ConnectTimeout=6',
        '-o', 'ClearAllForwardings=yes',
        node.sshHost,
        `python3 -c "import base64;exec(base64.b64decode('${b64}'))"`,
      ], 75000);
      const line = String(r.stdout || '').trim().split('\n').pop();
      result = line ? JSON.parse(line) : { ok: false, error: (r.stderr || '').trim().slice(0, 200) || `SSH 失败 (${r.exitCode})` };
    } catch (err) {
      result = { ok: false, error: err.message };
    }
    const next = {
      // a failed probe keeps the last good numbers (marked with the error)
      ...(result.ok ? {} : prev),
      ...result,
      running: false,
      checkedAt: Date.now(),
    };
    if (!result.ok && prev.windows) {
      next.windows = prev.windows;
      next.fetchedAt = prev.fetchedAt;
      next.account = result.account && result.account.uuid ? result.account : prev.account;
    }
    byNode.set(node.id, next);
    return next;
  }

  function eligibleNodes() {
    return (loadNodes() || []).filter((n) => n.enabled !== false && n.sshHost && isNodeOnline(n.id));
  }

  async function refreshAll({ force = false } = {}) {
    const nodes = eligibleNodes();
    // one node at a time: each probe starts a Claude Code process
    for (const n of nodes) {
      await probeNode(n, { force });
    }
  }

  function schedule() {
    if (timer) clearTimeout(timer);
    timer = null;
    if (!config.intervalMin) return;
    timer = setTimeout(async () => {
      timer = null;
      // only while somebody has TAKT open (the page asks for /api/usage every minute)
      if (Date.now() - lastViewedAt < 5 * 60 * 1000) {
        try { await refreshAll(); } catch {}
      }
      schedule();
    }, config.intervalMin * 60 * 1000);
    if (timer.unref) timer.unref();
  }

  let kick = null;

  function snapshot() {
    lastViewedAt = Date.now();
    const nodes = loadNodes() || [];
    const accounts = new Map();
    const unavailable = [];
    for (const n of nodes) {
      const s = byNode.get(n.id);
      if (!s) continue;
      if (!s.windows && !s.running) {
        unavailable.push({ id: n.id, badge: n.badge || n.id, error: s.error || '' });
        continue;
      }
      const acct = s.account || {};
      const key = acct.uuid || acct.email || `node:${n.id}`;
      let a = accounts.get(key);
      if (!a) {
        a = { id: key, email: acct.email || '', name: acct.name || '', org: acct.org || '', subscription: acct.subscription || '', plan: s.plan || '', nodes: [], windows: [], fetchedAt: 0, error: '', running: false };
        accounts.set(key, a);
      }
      a.nodes.push({ id: n.id, badge: n.badge || n.id, name: n.name || '', ok: Boolean(s.ok), error: s.ok ? '' : (s.error || '') });
      a.running = a.running || Boolean(s.running);
      if (s.windows && (s.fetchedAt || 0) >= a.fetchedAt) {
        a.windows = s.windows;
        a.fetchedAt = s.fetchedAt || 0;
        a.plan = s.plan || a.plan;
        a.error = s.ok ? '' : (s.error || '');
      } else if (!a.windows.length && !s.ok) {
        a.error = s.error || '';
      }
    }
    const pending = eligibleNodes().filter((n) => !byNode.has(n.id)).map((n) => n.id);
    // a node never read yet (fresh start: the timed first round only runs if the page had already asked):
    // read it now instead of leaving "读取用量…" up until the next interval
    if (pending.length && !kick && config.intervalMin) {
      kick = refreshAll().catch(() => {}).finally(() => { kick = null; });
    }
    return { ok: true, intervalMin: config.intervalMin, accounts: Array.from(accounts.values()), unavailable, pending };
  }

  function start() {
    // first round shortly after the page opens; then every intervalMin
    setTimeout(() => {
      if (Date.now() - lastViewedAt < 5 * 60 * 1000) refreshAll().catch(() => {});
    }, 15000).unref?.();
    schedule();
  }

  function setInterval(min) {
    const v = Number(min);
    config.intervalMin = [0, 5, 10, 15, 30, 60].includes(v) ? v : 15;
    saveConfig();
    schedule();
    return config.intervalMin;
  }

  return { start, snapshot, refreshAll, probeNode, setInterval, markViewed: () => { lastViewedAt = Date.now(); } };
}

module.exports = { createUsagePoller, USAGE_PROBE_PY };
