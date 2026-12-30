'use strict';
/**
 * Idle reaper for the takt_* tmux sessions on every node (keeps node memory under control).
 *
 * Every 5 minutes per enabled node ONE ssh command (over the shared ControlMaster connection the server
 * already uses for the conversation view) takes a snapshot: MemTotal/MemAvailable, each takt_* tmux
 * session (attached clients, last activity, pane process tree, the Claude process with its RSS and
 * conversation id, the visible screen) and the hidden usage-probe tmux server (tmux -L takt-usage).
 *
 * The decision is a pure function (decideClosures, unit-tested). A session is closed only when ALL hold:
 * name takt_*, no tmux client attached, no TAKT tab open for it, not busy (Claude "working" on screen, or
 * another job running in the pane), idle longer than the node's threshold (settings: 2h/6h/12h/24h/3d/off,
 * default 24h). Under memory pressure (MemAvailable < 15 %) detached sessions idle > 2 h are closed oldest
 * first until the projected MemAvailable is above 25 %. Right before kill-session the node re-checks that
 * nobody attached and nothing happened since the snapshot. Non-takt sessions and Claude processes
 * outside takt_* sessions are never touched.
 */

const { classifyClaudeScreen } = require('./claude-chat/tmux-bridge');
const P = require('./remote-procs');

const IDLE_OPTIONS = { '2h': 2 * 3600, '6h': 6 * 3600, '12h': 12 * 3600, '24h': 24 * 3600, '3d': 3 * 86400, off: null };
const DEFAULT_IDLE = '24h';
const PRESSURE_LOW_PCT = 15;
const PRESSURE_TARGET_PCT = 25;
const PRESSURE_MIN_IDLE_SEC = 2 * 3600;
const TAKT_SESSION_RE = /^takt_[A-Za-z0-9_-]{1,64}$/;

/** ssh options: a fixed list, or a function of the node / ssh host (route + shared connection) */
function optsFor(sshOpts, target) {
  const o = typeof sshOpts === 'function' ? sshOpts(target) : sshOpts;
  return Array.isArray(o) ? o : [];
}

function normalizeIdleSetting(v) {
  const s = String(v == null ? '' : v).trim();
  return Object.prototype.hasOwnProperty.call(IDLE_OPTIONS, s) ? s : DEFAULT_IDLE;
}

function idleThresholdSec(v) {
  return IDLE_OPTIONS[normalizeIdleSetting(v)];
}

// ---------------------------------------------------------------------------------------------------------
// Snapshot: one POSIX sh script, raw sections back to the Mac, parsed here (testable without a node)
// ---------------------------------------------------------------------------------------------------------
const TAB = '\t';
const BASH_TOOL_RE = /\/shell-snapshots\/snapshot-/; // how Claude Code's Bash tool starts every command
// newest transcripts in each Claude process's project dir: "<pid>\t<session id>\t<mtime>"
const JSONL_PY = [
  'import os, re, sys, glob',
  'root = os.path.expanduser("~/.claude/projects")',
  'for pid in sys.argv[1:]:',
  '    try:',
  '        cwd = os.readlink("/proc/%s/cwd" % pid)',
  '        d = os.path.join(root, re.sub(r"[^a-zA-Z0-9]", "-", cwd))',
  '        files = sorted(glob.glob(os.path.join(d, "*.jsonl")), key=os.path.getmtime, reverse=True)[:4]',
  '        for f in files:',
  '            print("%s\\t%s\\t%d" % (pid, os.path.basename(f)[:-6], int(os.path.getmtime(f))))',
  '    except Exception:',
  '        pass',
].join('\n');
/**
 * The snapshot script. The reaper uses the defaults; the session-state feed (session-state.js) asks for more:
 *   screenHistory  also capture this many lines of scrollback above the visible screen (tmux -S -N)
 *   screenLines    last N lines of each takt_* screen (trailing blank lines dropped when screenHistory is set)
 *   screenCols     cut every screen line to this many bytes (0 = no cut)
 *   paneCommands   add "@@PANECMD" lines: session, pane_active, window_active, pane_current_command
 *   jsonlCmd       replaces the transcript lookup that fills "@@JSONL"; runs with $CL = the Claude pids
 *   pidsCmd        the same for "@@PIDS"; '' when jsonlCmd prints that section too
 */
function buildSnapshotScript({ screenHistory = 0, screenLines = 40, screenCols = 0, paneCommands = false, jsonlCmd = '', pidsCmd = null } = {}) {
  const hist = Math.max(0, Math.trunc(Number(screenHistory) || 0));
  const n = Math.max(1, Math.trunc(Number(screenLines) || 40));
  const cols = Math.max(0, Math.trunc(Number(screenCols) || 0));
  const capture = hist
    ? `  tmux capture-pane -p -J -t "=$s:" -S -${hist} 2>/dev/null | awk -v n=${n} -v w=${cols} '{ a[NR] = $0 } END { e = NR; while (e > 0 && a[e] ~ /^[ \t]*$/) e--; b = e - n + 1; if (b < 1) b = 1; for (i = b; i <= e; i++) print "|" (w > 0 ? substr(a[i], 1, w) : a[i]) }'`
    : `  tmux capture-pane -p -J -t "=$s:" 2>/dev/null | tail -n ${n} | sed 's/^/|/'`;
  return [
    'export PATH="$HOME/.local/bin:$HOME/.npm-global/bin:/usr/local/bin:$PATH"',
    'echo "@@TAKT_SNAPSHOT 1"',
    'echo "@@NOW $(date +%s)"',
    'echo "@@MEM"',
    "grep -E '^(MemTotal|MemAvailable):' /proc/meminfo 2>/dev/null",
    'if command -v tmux >/dev/null 2>&1; then echo "@@TMUX 1"; else echo "@@TMUX 0"; fi',
    'echo "@@SESSIONS"',
    `tmux list-sessions -F '#{session_name}${TAB}#{session_attached}${TAB}#{session_activity}${TAB}#{session_created}' 2>/dev/null`,
    'echo "@@PANES"',
    `tmux list-panes -a -F '#{session_name}${TAB}#{pane_pid}${TAB}#{window_activity}${TAB}#{pane_active}${TAB}#{window_active}${TAB}#{pane_current_path}' 2>/dev/null`,
    ...(paneCommands ? [
      'echo "@@PANECMD"',
      `tmux list-panes -a -F '#{session_name}${TAB}#{pane_active}${TAB}#{window_active}${TAB}#{pane_current_command}' 2>/dev/null`,
    ] : []),
    'echo "@@PS"',
    'PS=$(ps -eo pid=,ppid=,rss=,etimes=,args= 2>/dev/null | cut -c1-600)',
    "printf '%s\\n' \"$PS\"",
    'echo "@@PROBE"',
    `tmux -L takt-usage list-panes -a -F '#{pane_pid}${TAB}#{session_created}' 2>/dev/null`,
    // Claude processes: their cwd, and the newest transcripts of that project (conversation id of a plain
    // "claude" launch, see resolveConversationIds)
    `CL=$(printf '%s\\n' "$PS" | awk '${P.AWK_ISCLAUDE}
{ if (isclaude($5, $6, $0)) print $1 }')`,
    'echo "@@CWD"',
    'for p in $CL; do',
    `  printf '%s\\t%s\\n' "$p" "$(readlink "/proc/$p/cwd" 2>/dev/null)"`,
    'done',
    'echo "@@JSONL"',
    ...(jsonlCmd ? [jsonlCmd] : [
      'if [ -n "$CL" ] && command -v python3 >/dev/null 2>&1; then',
      `  python3 -c '${JSONL_PY}' $CL 2>/dev/null`,
      'fi',
    ]),
    // Claude Code's own record of each running CLI (exact conversation id, busy/idle, name)
    ...(pidsCmd === null ? [
      'echo "@@PIDS"',
      'if [ -n "$CL" ] && [ -d "$HOME/.claude/sessions" ] && command -v python3 >/dev/null 2>&1; then',
      `  python3 -c '${P.PIDS_PY}' $CL 2>/dev/null`,
      'fi',
    ] : [pidsCmd]),
    `for s in $(tmux list-sessions -F '#{session_name}' 2>/dev/null | grep '^takt_'); do`,
    '  echo "@@SCREEN $s"',
    capture,
    'done',
    'echo "@@END"',
  ].join('\n');
}
const SNAPSHOT_SH = buildSnapshotScript();

function buildSnapshotCommand() {
  return `sh -c ${P.shSingleQuote(SNAPSHOT_SH)}`;
}

function toInt(v, dflt = 0) {
  const n = Number(String(v == null ? '' : v).trim());
  return Number.isFinite(n) ? Math.trunc(n) : dflt;
}

function parseSnapshot(text, { classify = classifyClaudeScreen } = {}) {
  const sections = { MEM: [], SESSIONS: [], PANES: [], PS: [], PROBE: [], CWD: [], JSONL: [], PANECMD: [], PIDS: [] };
  const extra = {}; // any other "@@NAME" section (raw lines), e.g. the session-state feed's transcripts
  const screens = new Map();
  let cur = null;
  let screenName = '';
  let header = false;
  let end = false;
  let now = 0;
  let tmuxAvailable = true;
  for (const raw of String(text || '').split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (line.startsWith('@@')) {
      if (line.startsWith('@@TAKT_SNAPSHOT')) { header = true; cur = null; continue; }
      if (line.startsWith('@@NOW ')) { now = toInt(line.slice(6)); cur = null; continue; }
      if (line.startsWith('@@TMUX ')) { tmuxAvailable = line.slice(7).trim() === '1'; cur = null; continue; }
      if (line.startsWith('@@SCREEN ')) {
        screenName = line.slice(9).trim();
        screens.set(screenName, []);
        cur = 'SCREEN';
        continue;
      }
      if (line.trim() === '@@END') { end = true; cur = null; continue; }
      const name = line.slice(2).trim();
      if (Object.prototype.hasOwnProperty.call(sections, name)) { cur = name; continue; }
      if (/^[A-Z][A-Z0-9_]{0,31}$/.test(name)) {
        if (!extra[name]) extra[name] = [];
        cur = `+${name}`;
        continue;
      }
    }
    if (cur === 'SCREEN') {
      if (line.startsWith('|')) screens.get(screenName).push(line.slice(1));
      continue;
    }
    if (cur && cur[0] === '+') {
      extra[cur.slice(1)].push(line);
      continue;
    }
    if (cur) sections[cur].push(line);
  }

  const mem = { totalKb: 0, availableKb: 0, availablePct: null };
  for (const l of sections.MEM) {
    const m = l.match(/^(MemTotal|MemAvailable):\s+(\d+)/);
    if (m && m[1] === 'MemTotal') mem.totalKb = Number(m[2]);
    if (m && m[1] === 'MemAvailable') mem.availableKb = Number(m[2]);
  }
  if (mem.totalKb > 0) mem.availablePct = Math.round((mem.availableKb * 1000) / mem.totalKb) / 10;

  const procs = P.parsePs(sections.PS.join('\n'), { withStats: true });
  const pidFiles = P.parsePidFiles(sections.PIDS);
  const children = P.childrenMap(procs);
  const cwdByPid = new Map();
  for (const l of sections.CWD) {
    const i = l.indexOf('\t');
    if (i > 0) cwdByPid.set(toInt(l.slice(0, i)), l.slice(i + 1));
  }

  const panesBySession = new Map();
  const paneByPid = new Map();
  for (const l of sections.PANES) {
    const f = l.split('\t');
    if (f.length < 6 || !f[0]) continue;
    const pane = {
      session: f[0],
      pid: toInt(f[1]),
      windowActivity: toInt(f[2]),
      active: f[3] === '1' && f[4] === '1',
      cwd: f.slice(5).join('\t'),
    };
    if (!pane.pid) continue;
    if (!panesBySession.has(pane.session)) panesBySession.set(pane.session, []);
    panesBySession.get(pane.session).push(pane);
    paneByPid.set(pane.pid, pane.session);
  }

  // pane_current_command of each session's active pane (only when the script asked for it)
  const paneCmdBySession = new Map();
  for (const l of sections.PANECMD) {
    const f = l.split('\t');
    if (f.length < 4 || !f[0]) continue;
    const active = f[1] === '1' && f[2] === '1';
    if (active || !paneCmdBySession.has(f[0])) paneCmdBySession.set(f[0], f.slice(3).join('\t').trim());
  }

  const sessions = [];
  let otherSessionCount = 0;
  for (const l of sections.SESSIONS) {
    const f = l.split('\t');
    if (f.length < 4 || !f[0]) continue;
    const name = f[0];
    if (!TAKT_SESSION_RE.test(name)) {
      otherSessionCount += 1;
      continue;
    }
    const panes = (panesBySession.get(name) || []).slice().sort((a, b) => Number(b.active) - Number(a.active));
    const activity = toInt(f[2]);
    const lastActivity = Math.max(activity, ...panes.map((p) => p.windowActivity || 0));
    const panePids = new Set(panes.map((p) => p.pid));
    const all = new Set();
    for (const p of panes) for (const pid of P.descendants(p.pid, children)) all.add(pid);
    let rssKb = 0;
    for (const pid of all) rssKb += (procs.get(pid) || {}).rssKb || 0;

    let claudePid = 0;
    let claudePane = null;
    for (const p of panes) {
      for (const pid of P.descendants(p.pid, children)) {
        const pr = procs.get(pid);
        if (pr && P.isClaudeArgs(pr.args)) { claudePid = pid; break; }
      }
      if (claudePid) { claudePane = p; break; }
    }
    let claude = null;
    const claudeTree = new Set();
    const claudeAncestors = new Set();
    if (claudePid) {
      const pr = procs.get(claudePid);
      for (const pid of P.descendants(claudePid, children)) claudeTree.add(pid);
      let up = pr.ppid;
      for (let i = 0; i < 64 && up > 1 && !panePids.has(up); i++) {
        claudeAncestors.add(up);
        up = (procs.get(up) || {}).ppid || 0;
      }
      const pf = pidFiles.get(claudePid) || null;
      claude = {
        pid: claudePid,
        // the CLI's own record wins (a /resume or /clear changes the conversation, the arguments stay)
        conversationId: (pf && pf.sessionId) || P.conversationIdFromArgs(pr.args),
        conversationSource: pf && pf.sessionId ? 'pidfile' : '',
        pidFile: pf,
        rssKb: P.treeRssKb(claudePid, procs, children),
        cwd: cwdByPid.get(claudePid) || (claudePane && claudePane.cwd) || '',
        uptimeSec: pr.etimes || 0,
        args: pr.args.slice(0, 240),
      };
    }
    // anything else running in the pane (a build, a dev server ...) counts as busy
    const otherJobs = [];
    for (const pid of all) {
      if (panePids.has(pid) || claudeTree.has(pid) || claudeAncestors.has(pid)) continue;
      const pr = procs.get(pid);
      if (pr) otherJobs.push({ pid, args: pr.args.slice(0, 120) });
    }
    const screenLines = screens.get(name) || [];
    const screenText = screenLines.join('\n');
    let status = '';
    if (claude) {
      try {
        status = (classify(screenText) || {}).status || 'idle';
      } catch {
        status = 'idle';
      }
    }
    // a command Claude left running in the background (a build, a dev server) would end with the session. Its own
    // helpers (MCP servers, git's file watcher) have no shell of the Bash tool above them and don't count
    const background = Array.from(claudeTree).some((pid) => BASH_TOOL_RE.test((procs.get(pid) || {}).args || ''));
    const busy = status === 'working' || otherJobs.length > 0 || background;
    sessions.push({
      name,
      attached: toInt(f[1]),
      created: toInt(f[3]),
      activity,
      lastActivity,
      idleSec: now && lastActivity ? Math.max(0, now - lastActivity) : null,
      cwd: (panes[0] && panes[0].cwd) || '',
      panes: panes.map((p) => p.pid),
      rssKb,
      claude,
      status,
      busy,
      busyReason: status === 'working' ? 'claude-working' : otherJobs.length ? 'jobs' : background ? 'background' : '',
      otherJobs: otherJobs.slice(0, 5),
      screenTail: screenLines.filter((x) => x.trim()).slice(-3).join('\n').slice(0, 400),
      paneCommand: paneCmdBySession.get(name) || '',
    });
  }

  // A plain "claude" launch (or one switched with /resume, /clear) has no usable id in its arguments. Its
  // transcript is the newest one of its project written after it started and not after the pane's last
  // output (every transcript write shows on screen), not claimed by another Claude process. A transcript
  // whose id starts with the tab id (takt_<tab id>) wins; most recently active sessions pick first.
  const jsonlByPid = new Map();
  for (const l of sections.JSONL) {
    const f = l.split('\t');
    const pid = toInt(f[0]);
    if (!pid || !P.isUuid(f[1])) continue;
    if (!jsonlByPid.has(pid)) jsonlByPid.set(pid, []);
    jsonlByPid.get(pid).push({ id: f[1].toLowerCase(), mtime: toInt(f[2]) });
  }
  const claimed = new Set();
  for (const pr of procs.values()) {
    if (!P.isClaudeArgs(pr.args)) continue;
    const conv = P.conversationIdFromArgs(pr.args);
    if (conv) claimed.add(conv);
  }
  const needId = sessions
    .filter((s) => s.claude && !s.claude.conversationId)
    .sort((a, b) => (b.lastActivity || 0) - (a.lastActivity || 0));
  for (const s of sessions) if (s.claude && s.claude.conversationId && !s.claude.conversationSource) s.claude.conversationSource = 'args';
  for (const pf of pidFiles.values()) if (pf.sessionId) claimed.add(pf.sessionId);
  for (const s of needId) {
    const startedAt = now - (s.claude.uptimeSec || 0);
    const tabPrefix = s.name.slice('takt_'.length).toLowerCase();
    const cands = (jsonlByPid.get(s.claude.pid) || [])
      .filter((c) => !claimed.has(c.id) && c.mtime >= startedAt - 5 && (!s.lastActivity || c.mtime <= s.lastActivity + 60))
      .sort((a, b) => (Number(b.id.startsWith(tabPrefix)) - Number(a.id.startsWith(tabPrefix))) || (b.mtime - a.mtime));
    if (cands.length) {
      s.claude.conversationId = cands[0].id;
      s.claude.conversationSource = 'transcript';
      claimed.add(cands[0].id);
    }
  }

  const probePids = [];
  let probeCreated = 0;
  for (const l of sections.PROBE) {
    const f = l.split('\t');
    const pid = toInt(f[0]);
    if (pid > 0) {
      probePids.push(pid);
      probeCreated = probeCreated || toInt(f[1]);
    }
  }
  let probeRssKb = 0;
  for (const pid of probePids) probeRssKb += P.treeRssKb(pid, procs, children);
  const probeTree = new Set();
  for (const pid of probePids) for (const d of P.descendants(pid, children)) probeTree.add(d);

  // Claude processes outside takt_* sessions (and outside the usage probe): reported, never touched
  const runningConversations = new Set();
  for (const s of sessions) if (s.claude && s.claude.conversationId) runningConversations.add(s.claude.conversationId);
  let outsideClaudeCount = 0;
  let outsideClaudeRssKb = 0;
  for (const pr of procs.values()) {
    if (!P.isClaudeArgs(pr.args)) continue;
    const conv = P.conversationIdFromArgs(pr.args);
    if (conv) runningConversations.add(conv);
    // a claude below another claude (subagent / tool) belongs to its parent
    const parent = procs.get(pr.ppid);
    if (parent && P.isClaudeArgs(parent.args)) continue;
    if (probeTree.has(pr.pid)) continue;
    const sess = P.paneSessionOf(pr.pid, procs, paneByPid);
    if (!TAKT_SESSION_RE.test(sess)) {
      outsideClaudeCount += 1;
      outsideClaudeRssKb += P.treeRssKb(pr.pid, procs, children);
    }
  }


  return {
    ok: header && end && now > 0,
    now,
    tmuxAvailable,
    mem,
    sessions: sessions.sort((a, b) => (a.lastActivity || 0) - (b.lastActivity || 0)),
    otherSessionCount,
    outsideClaude: { count: outsideClaudeCount, rssKb: outsideClaudeRssKb },
    runningConversations: Array.from(runningConversations),
    screens,
    extra,
    usageProbe: {
      running: probePids.length > 0,
      pids: probePids,
      rssKb: probeRssKb,
      ageSec: probeCreated && now ? Math.max(0, now - probeCreated) : 0,
    },
  };
}

// ---------------------------------------------------------------------------------------------------------
// Decision (pure)
// ---------------------------------------------------------------------------------------------------------
function keepReason(s, openTmux) {
  if (!TAKT_SESSION_RE.test(String(s.name || ''))) return 'not-takt';
  if (Number(s.attached) > 0) return 'attached';
  if (openTmux.has(s.name)) return 'open-tab';
  if (s.busy) return 'busy';
  if (!Number.isFinite(s.idleSec)) return 'unknown-idle';
  return '';
}

/**
 * snapshot: parseSnapshot() result. autoClose: '2h'|'6h'|'12h'|'24h'|'3d'|'off'.
 * openTmux: Set of tmux session names a TAKT tab has open (activePtyTabs, chat view sockets, the UI).
 * -> { closures: [{ name, reason: 'idle'|'memory', idleSec, freedKb }], keep: [{ name, why }],
 *      pressure, memPct, projectedPct }
 */
function decideClosures(snapshot, { autoClose = DEFAULT_IDLE, openTmux = new Set(), lowPct = PRESSURE_LOW_PCT, targetPct = PRESSURE_TARGET_PCT, pressureMinIdleSec = PRESSURE_MIN_IDLE_SEC } = {}) {
  const res = { closures: [], keep: [], pressure: false, memPct: null, projectedPct: null };
  if (!snapshot || !snapshot.ok) return res;
  const open = openTmux instanceof Set ? openTmux : new Set(openTmux || []);
  const totalKb = Number((snapshot.mem || {}).totalKb) || 0;
  const availKb = Number((snapshot.mem || {}).availableKb) || 0;
  if (totalKb > 0) {
    res.memPct = Math.round((availKb * 1000) / totalKb) / 10;
    res.pressure = availKb * 100 < lowPct * totalKb;
  }
  const threshold = idleThresholdSec(autoClose);
  const sessions = Array.isArray(snapshot.sessions) ? snapshot.sessions : [];
  if (threshold === null) {
    for (const s of sessions) res.keep.push({ name: s.name, why: 'auto-close-off' });
    res.projectedPct = res.memPct;
    return res;
  }
  const eligible = [];
  for (const s of sessions) {
    const why = keepReason(s, open);
    if (why) res.keep.push({ name: s.name, why });
    else eligible.push(s);
  }
  const chosen = new Set();
  let freedKb = 0;
  for (const s of eligible) {
    if (s.idleSec > threshold) {
      res.closures.push({ name: s.name, reason: 'idle', idleSec: s.idleSec, freedKb: Number(s.rssKb) || 0 });
      chosen.add(s.name);
      freedKb += Number(s.rssKb) || 0;
    }
  }
  if (res.pressure) {
    const targetKb = (totalKb * targetPct) / 100;
    const pool = eligible
      .filter((s) => !chosen.has(s.name) && s.idleSec > pressureMinIdleSec)
      .sort((a, b) => (b.idleSec - a.idleSec) || String(a.name).localeCompare(String(b.name)));
    for (const s of pool) {
      if (availKb + freedKb >= targetKb) break;
      res.closures.push({ name: s.name, reason: 'memory', idleSec: s.idleSec, freedKb: Number(s.rssKb) || 0 });
      chosen.add(s.name);
      freedKb += Number(s.rssKb) || 0;
    }
  }
  for (const s of eligible) if (!chosen.has(s.name)) res.keep.push({ name: s.name, why: 'recent' });
  res.projectedPct = totalKb > 0 ? Math.round(((availKb + freedKb) * 1000) / totalKb) / 10 : null;
  return res;
}

// Remote kill: re-check on the node right before kill-session (still nobody attached, no activity since
// the snapshot), then make sure the Claude process is gone.
function buildCloseScript(items, { force = false } = {}) {
  const lines = ['KILLED=""'];
  for (const it of items) {
    if (!TAKT_SESSION_RE.test(String(it.name || ''))) continue;
    const name = it.name;
    const act = Math.max(0, toInt(it.lastActivity));
    const pid = toInt(it.claudePid);
    lines.push(
      `if tmux has-session -t '=${name}' 2>/dev/null; then`,
      `  set -- $(tmux display-message -p -t '=${name}:' '#{session_attached} #{session_activity} #{window_activity}' 2>/dev/null)`,
      force
        ? '  if true; then'
        : `  if [ "\${1:-1}" -eq 0 ] 2>/dev/null && [ "\${2:-0}" -le ${act} ] 2>/dev/null && [ "\${3:-0}" -le ${act} ] 2>/dev/null; then`,
      `    if tmux kill-session -t '=${name}' 2>/dev/null; then echo "@@CLOSED ${name}"; KILLED="$KILLED ${pid > 1 ? pid : ''}"; else echo "@@FAILED ${name}"; fi`,
      `  else echo "@@CHANGED ${name} $*"; fi`,
      `else echo "@@GONE ${name}"; fi`,
    );
  }
  lines.push(
    'if [ -n "$(echo $KILLED)" ]; then',
    '  sleep 2',
    '  for p in $KILLED; do',
    '    if kill -0 "$p" 2>/dev/null; then',
    '      case "$(ps -o args= -p "$p" 2>/dev/null)" in *claude*) kill -TERM "$p" 2>/dev/null && echo "@@TERM $p";; esac',
    '    fi',
    '  done',
    'fi',
    'echo "@@END"',
  );
  return lines.join('\n');
}

function parseCloseOutput(text) {
  const out = { closed: [], changed: [], gone: [], failed: [], terminated: [], complete: false };
  for (const line of String(text || '').split('\n')) {
    const m = line.trim().match(/^@@(CLOSED|CHANGED|GONE|FAILED|TERM|END)\b\s*(\S*)/);
    if (!m) continue;
    if (m[1] === 'END') out.complete = true;
    else if (m[1] === 'TERM') out.terminated.push(toInt(m[2]));
    else out[m[1].toLowerCase()].push(m[2]);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------
// Reaper (I/O): snapshots, auto close, SQLite records, settings
// ---------------------------------------------------------------------------------------------------------
function createSessionReaper({
  db,
  loadNodes,
  runCmd,
  sshOpts = [],
  isNodeOnline = () => true,
  openTmuxSessions = () => new Set(),
  describeSession = () => ({}),
  onSessionsClosed = () => {},
  handsOff = false, // looks, but closes nothing by itself: another TAKT looks after these machines
  intervalMs = 5 * 60 * 1000,
  firstRunDelayMs = 60 * 1000,
  warmupMs = 10 * 60 * 1000,
  snapshotTimeoutMs = 20000,
  freshSnapshotMs = 30 * 1000,
  closeTimeoutMs = 30000,
  log = (msg) => console.log(`[reaper] ${msg}`),
} = {}) {
  const startedAt = Date.now();
  const states = new Map(); // nodeId -> { snapshot, takenAt, error, inflight, lastDecision, lastAutoRunAt }
  let timer = null;
  let firstTimer = null;
  let ticking = false;

  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS session_closures (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        node_id TEXT NOT NULL,
        tmux_session TEXT NOT NULL,
        conversation_id TEXT NOT NULL DEFAULT '',
        cwd TEXT NOT NULL DEFAULT '',
        title TEXT NOT NULL DEFAULT '',
        freed_rss_kb INTEGER NOT NULL DEFAULT 0,
        reason TEXT NOT NULL DEFAULT '',
        idle_sec INTEGER NOT NULL DEFAULT 0,
        closed_at INTEGER NOT NULL,
        reopened_at INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_session_closures_conv ON session_closures (node_id, conversation_id, reopened_at);
      CREATE TABLE IF NOT EXISTS session_reaper_settings (
        node_id TEXT PRIMARY KEY,
        auto_close TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
  } catch (err) {
    log(`cannot prepare tables: ${err && err.message}`);
  }

  function dbAll(sql, ...args) {
    try { return db.prepare(sql).all(...args); } catch { return []; }
  }
  function dbGet(sql, ...args) {
    try { return db.prepare(sql).get(...args); } catch { return undefined; }
  }
  function dbRun(sql, ...args) {
    try { return db.prepare(sql).run(...args); } catch { return null; }
  }

  function state(nodeId) {
    if (!states.has(nodeId)) states.set(nodeId, { snapshot: null, takenAt: 0, error: '', inflight: null, lastDecision: null, lastAutoRunAt: 0 });
    return states.get(nodeId);
  }

  function getSettings(nodeId) {
    const row = dbGet('SELECT auto_close FROM session_reaper_settings WHERE node_id = ?', String(nodeId));
    return { autoClose: normalizeIdleSetting(row && row.auto_close) };
  }

  function setSettings(nodeId, { autoClose } = {}) {
    const v = normalizeIdleSetting(autoClose);
    dbRun(`INSERT INTO session_reaper_settings (node_id, auto_close, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(node_id) DO UPDATE SET auto_close = excluded.auto_close, updated_at = excluded.updated_at`, String(nodeId), v, Date.now());
    return getSettings(nodeId);
  }

  function enabledNodes() {
    let nodes = [];
    try { nodes = loadNodes() || []; } catch {}
    return nodes.filter((n) => n && n.enabled !== false && n.sshHost);
  }

  function nodeById(nodeId) {
    return enabledNodes().find((n) => n.id === nodeId) || null;
  }

  async function takeSnapshot(node) {
    const st = state(node.id);
    if (st.inflight) return st.inflight;
    st.inflight = (async () => {
      try {
        const r = await runCmd('ssh', [...optsFor(sshOpts, node), node.sshHost, buildSnapshotCommand()], snapshotTimeoutMs);
        const snap = parseSnapshot(r.stdout || '');
        if (!snap.ok) {
          st.error = r.exitCode === 0 ? '节点返回的数据不完整' : (String(r.stderr || '').trim().split('\n').pop() || `SSH 失败 (${r.exitCode})`).slice(0, 200);
          return st;
        }
        st.snapshot = snap;
        st.takenAt = Date.now();
        st.ingested = false;
        st.error = snap.tmuxAvailable ? '' : '节点上没有 tmux';
        // a conversation that runs again is no longer "dormant"
        if (snap.runningConversations.length) markRunning(node.id, snap.runningConversations);
      } catch (err) {
        st.error = String((err && err.message) || err).slice(0, 200);
      } finally {
        st.inflight = null;
      }
      return st;
    })();
    return st.inflight;
  }

  async function refresh(nodeId, { maxAgeMs = 15000 } = {}) {
    const node = nodeById(nodeId);
    if (!node) return null;
    const st = state(node.id);
    if (st.snapshot && Date.now() - st.takenAt < maxAgeMs && !st.inflight) return st;
    return takeSnapshot(node);
  }

  function cached(nodeId) {
    return states.get(nodeId) || null;
  }

  function isMemoryLow(nodeId, { maxAgeMs = 15 * 60 * 1000 } = {}) {
    const st = states.get(nodeId);
    if (!st || !st.snapshot || Date.now() - st.takenAt > maxAgeMs) return false;
    const m = st.snapshot.mem || {};
    return m.totalKb > 0 && m.availableKb * 100 < PRESSURE_LOW_PCT * m.totalKb;
  }

  function decide(nodeId) {
    const st = states.get(nodeId);
    if (handsOff || !st || !st.snapshot) return null;
    let open = new Set();
    try { open = openTmuxSessions(nodeId) || new Set(); } catch {}
    return decideClosures(st.snapshot, { autoClose: getSettings(nodeId).autoClose, openTmux: open });
  }

  function recordClosure(nodeId, sess, reason) {
    const claude = sess.claude || {};
    let title = '';
    try { title = String((describeSession(nodeId, sess) || {}).title || ''); } catch {}
    const rec = {
      nodeId,
      tmuxSession: sess.name,
      conversationId: claude.conversationId || '',
      cwd: claude.cwd || sess.cwd || '',
      title,
      freedRssKb: Number(sess.rssKb) || 0,
      reason,
      idleSec: Number(sess.idleSec) || 0,
      closedAt: Date.now(),
    };
    dbRun(
      `INSERT INTO session_closures (node_id, tmux_session, conversation_id, cwd, title, freed_rss_kb, reason, idle_sec, closed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      rec.nodeId, rec.tmuxSession, rec.conversationId, rec.cwd, rec.title, rec.freedRssKb, rec.reason, rec.idleSec, rec.closedAt,
    );
    return rec;
  }

  // items: [{ session (snapshot entry), reason }]
  async function closeOnNode(node, items, { force = false } = {}) {
    const valid = items.filter((it) => it && it.session && TAKT_SESSION_RE.test(it.session.name));
    if (!valid.length) return { closed: [], records: [] };
    const script = buildCloseScript(valid.map((it) => ({
      name: it.session.name,
      lastActivity: it.session.lastActivity,
      claudePid: it.session.claude ? it.session.claude.pid : 0,
    })), { force });
    const r = await runCmd('ssh', [...optsFor(sshOpts, node), node.sshHost, `sh -c ${P.shSingleQuote(script)}`], closeTimeoutMs);
    const parsed = parseCloseOutput(r.stdout || '');
    const records = [];
    for (const it of valid) {
      if (!parsed.closed.includes(it.session.name)) continue;
      records.push(recordClosure(node.id, it.session, it.reason));
    }
    const st = state(node.id);
    if (st.snapshot && (parsed.closed.length || parsed.gone.length)) {
      const gone = new Set([...parsed.closed, ...parsed.gone]);
      st.snapshot = { ...st.snapshot, sessions: st.snapshot.sessions.filter((s) => !gone.has(s.name)) };
    }
    if (records.length) {
      const freed = records.reduce((a, x) => a + x.freedRssKb, 0);
      log(`${node.id}: closed ${records.map((x) => `${x.tmuxSession}(${x.reason}${x.conversationId ? ' ' + x.conversationId.slice(0, 8) : ''})`).join(', ')} ~${Math.round(freed / 1024)} MB`);
      try { onSessionsClosed({ node, records }); } catch {}
    }
    if (parsed.changed.length) log(`${node.id}: skipped (changed since snapshot) ${parsed.changed.join(', ')}`);
    return { ...parsed, records, exitCode: r.exitCode, error: parsed.complete ? '' : (String(r.stderr || '').trim().slice(0, 200) || 'SSH 失败') };
  }

  // a snapshot taken by someone else on this node (the session-state feed takes one every few seconds)
  function ingest(nodeId, snap, takenAt = Date.now()) {
    if (!snap || !snap.ok) return;
    const st = state(nodeId);
    st.snapshot = snap;
    st.takenAt = takenAt;
    st.ingested = true;
    st.error = snap.tmuxAvailable ? '' : '节点上没有 tmux';
    if (snap.runningConversations && snap.runningConversations.length) markRunning(nodeId, snap.runningConversations);
  }

  async function runNode(node) {
    const cur = state(node.id);
    const fresh = cur.ingested && cur.snapshot && !cur.error && !cur.inflight && Date.now() - cur.takenAt < freshSnapshotMs;
    const st = fresh ? cur : await takeSnapshot(node);
    if (!st || !st.snapshot || st.error === '节点上没有 tmux') return;
    const decision = decide(node.id);
    st.lastDecision = decision;
    if (!decision || !decision.closures.length) return;
    // right after a TAKT restart the open tabs have not reconnected yet: look, but don't close
    if (Date.now() - startedAt < warmupMs) return;
    // TAKT_SESSION_REAPER=0: never close on its own (a second TAKT instance on the same nodes cannot see the
    // first one's tabs). The 会话管理 dialog and manual "close" keep working.
    if (process.env.TAKT_SESSION_REAPER === '0') return;
    const byName = new Map(st.snapshot.sessions.map((s) => [s.name, s]));
    const items = decision.closures.map((c) => ({ session: byName.get(c.name), reason: c.reason })).filter((x) => x.session);
    st.lastAutoRunAt = Date.now();
    await closeOnNode(node, items);
  }

  async function tick() {
    if (ticking) return;
    ticking = true;
    try {
      const nodes = enabledNodes().filter((n) => {
        try { return isNodeOnline(n.id); } catch { return true; }
      });
      await Promise.all(nodes.map((n) => runNode(n).catch((err) => log(`${n.id}: ${err && err.message}`))));
    } finally {
      ticking = false;
    }
  }

  // manual "close now" from the UI
  async function closeNow(nodeId, name, { force = false, evenOpen = false } = {}) {
    const node = nodeById(nodeId);
    if (!node) return { ok: false, status: 404, error: '没有这台机器' };
    if (!TAKT_SESSION_RE.test(String(name || ''))) return { ok: false, status: 400, error: '只能关闭 takt_* 会话' };
    const st = await refresh(node.id, { maxAgeMs: 5000 });
    const sess = st && st.snapshot ? st.snapshot.sessions.find((s) => s.name === name) : null;
    if (!sess) return { ok: false, status: 404, error: (st && st.error) || '会话已经不存在' };
    let open = new Set();
    try { open = openTmuxSessions(node.id) || new Set(); } catch {}
    if (open.has(name) && !evenOpen) return { ok: false, status: 409, openTab: true, error: '这个会话在 TAKT 标签页里打开着，请直接关闭标签页' };
    if (!force && (sess.attached > 0 || sess.busy)) {
      return { ok: false, status: 409, needsForce: true, error: sess.busyReason === 'background' ? 'Claude 有后台命令在运行' : sess.busy ? 'Claude 正在工作' : '有终端连在这个会话上' };
    }
    const r = await closeOnNode(node, [{ session: sess, reason: 'manual' }], { force: true });
    if (!r.closed.includes(name)) return { ok: false, status: 502, error: r.error || '关闭失败' };
    return { ok: true, record: r.records[0] || null };
  }

  function rowToClosure(r) {
    return {
      id: r.id,
      nodeId: r.node_id,
      tmuxSession: r.tmux_session,
      conversationId: r.conversation_id,
      cwd: r.cwd,
      title: r.title,
      freedRssKb: r.freed_rss_kb,
      reason: r.reason,
      idleSec: r.idle_sec,
      closedAt: r.closed_at,
      reopenedAt: r.reopened_at,
    };
  }

  function recentClosures(nodeId, limit = 20) {
    return dbAll('SELECT * FROM session_closures WHERE node_id = ? ORDER BY closed_at DESC LIMIT ?', String(nodeId), Number(limit) || 20).map(rowToClosure);
  }

  // conversations closed by the reaper and not reopened since ("已休眠" in the sidebar)
  function dormantList({ maxAgeDays = 30 } = {}) {
    const since = Date.now() - maxAgeDays * 86400 * 1000;
    return dbAll(
      `SELECT node_id, conversation_id, MAX(closed_at) AS closed_at, MAX(cwd) AS cwd, MAX(title) AS title, MAX(reason) AS reason
       FROM session_closures
       WHERE reopened_at = 0 AND conversation_id != '' AND closed_at > ?
       GROUP BY node_id, conversation_id`,
      since,
    ).map((r) => ({ nodeId: r.node_id, id: r.conversation_id, closedAt: r.closed_at, cwd: r.cwd, title: r.title, reason: r.reason }));
  }

  function dormantRecord(nodeId, convId) {
    const r = dbGet(
      'SELECT * FROM session_closures WHERE node_id = ? AND conversation_id = ? AND reopened_at = 0 ORDER BY closed_at DESC LIMIT 1',
      String(nodeId), String(convId || ''),
    );
    return r ? rowToClosure(r) : null;
  }

  function markReopened(nodeId, convId) {
    if (!convId) return;
    dbRun('UPDATE session_closures SET reopened_at = ? WHERE node_id = ? AND conversation_id = ? AND reopened_at = 0', Date.now(), String(nodeId), String(convId));
  }

  function markRunning(nodeId, convIds) {
    for (const id of convIds) markReopened(nodeId, id);
  }

  function start() {
    if (timer) return;
    firstTimer = setTimeout(() => { tick().catch(() => {}); }, firstRunDelayMs);
    if (firstTimer.unref) firstTimer.unref();
    timer = setInterval(() => { tick().catch(() => {}); }, intervalMs);
    if (timer.unref) timer.unref();
  }

  function stop() {
    if (timer) clearInterval(timer);
    if (firstTimer) clearTimeout(firstTimer);
    timer = null;
    firstTimer = null;
  }

  return {
    start,
    stop,
    tick,
    refresh,
    cached,
    ingest,
    decide,
    isMemoryLow,
    getSettings,
    setSettings,
    closeNow,
    recentClosures,
    dormantList,
    dormantRecord,
    markReopened,
    nodeById,
  };
}

module.exports = {
  IDLE_OPTIONS,
  DEFAULT_IDLE,
  PRESSURE_LOW_PCT,
  PRESSURE_TARGET_PCT,
  PRESSURE_MIN_IDLE_SEC,
  TAKT_SESSION_RE,
  normalizeIdleSetting,
  idleThresholdSec,
  SNAPSHOT_SH,
  buildSnapshotScript,
  buildSnapshotCommand,
  parseSnapshot,
  decideClosures,
  buildCloseScript,
  parseCloseOutput,
  createSessionReaper,
};
