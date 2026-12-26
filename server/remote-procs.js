'use strict';
/**
 * Pure helpers for reading `ps` / `tmux` output taken on a node (no I/O, unit-tested):
 * which process is a Claude Code CLI, which conversation it runs, which tmux pane it lives in.
 *
 * The same rules exist twice: in JavaScript (used on snapshots that come back to the Mac) and as a small
 * POSIX awk program (DUP_AWK) that runs on the node itself, so "is conversation X already running?" and
 * "start it" can happen in one remote command. Both are tested against the same fixtures.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CONV_FLAGS = new Set(['-r', '--resume', '--session-id']);

function isUuid(s) {
  return UUID_RE.test(String(s || ''));
}

function shSingleQuote(str) {
  return `'${String(str).replace(/'/g, `'\\''`)}'`;
}

function baseName(p) {
  const s = String(p || '');
  const i = s.lastIndexOf('/');
  return i >= 0 ? s.slice(i + 1) : s;
}

function splitArgs(args) {
  return String(args || '').trim().split(/\s+/).filter(Boolean);
}

// A Claude Code CLI process: the native `claude` binary (or its versions/ path), or node/bun running the
// npm package. A shell whose command line merely mentions "claude" is not one.
function isClaudeArgs(args) {
  const w = splitArgs(args);
  if (!w.length) return false;
  const b = baseName(w[0]);
  if (b === 'claude') return true;
  if (w[0].includes('/claude/versions/') || w[0].includes('claude-code/')) return true;
  if (/^(node|nodejs|bun)$/.test(b) || /^node[0-9.]*$/.test(b)) {
    const line = w.join(' ');
    return baseName(w[1] || '') === 'claude' || line.includes('claude-code/cli') || line.includes('@anthropic-ai/claude');
  }
  return false;
}

// "claude -r X", "--resume X", "--session-id X" and the "=X" forms
function argsHaveConversation(args, id) {
  if (!id) return false;
  const w = splitArgs(args);
  for (let i = 0; i < w.length; i++) {
    if (CONV_FLAGS.has(w[i]) && w[i + 1] === id) return true;
    if (w[i] === `-r=${id}` || w[i] === `--resume=${id}` || w[i] === `--session-id=${id}`) return true;
  }
  return false;
}

function conversationIdFromArgs(args) {
  const w = splitArgs(args);
  for (let i = 0; i < w.length; i++) {
    if (CONV_FLAGS.has(w[i]) && isUuid(w[i + 1])) return w[i + 1].toLowerCase();
    const m = w[i].match(/^(?:-r|--resume|--session-id)=(.+)$/);
    if (m && isUuid(m[1])) return m[1].toLowerCase();
  }
  return '';
}

/**
 * `ps -eo pid=,ppid=,rss=,etimes=,args=` (withStats) or `ps -eo pid=,ppid=,args=` -> Map pid -> proc
 */
function parsePs(text, { withStats = false } = {}) {
  const procs = new Map();
  for (const raw of String(text || '').split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const parts = line.split(/\s+/);
    const need = withStats ? 4 : 2;
    if (parts.length < need) continue;
    const pid = Number(parts[0]);
    const ppid = Number(parts[1]);
    if (!Number.isInteger(pid) || !Number.isInteger(ppid) || pid <= 0) continue;
    let rssKb = 0;
    let etimes = 0;
    let rest;
    if (withStats) {
      rssKb = Number(parts[2]) || 0;
      etimes = Number(parts[3]) || 0;
      rest = parts.slice(4);
    } else {
      rest = parts.slice(2);
    }
    procs.set(pid, { pid, ppid, rssKb, etimes, args: rest.join(' ') });
  }
  return procs;
}

function childrenMap(procs) {
  const children = new Map();
  for (const p of procs.values()) {
    if (!children.has(p.ppid)) children.set(p.ppid, []);
    children.get(p.ppid).push(p.pid);
  }
  return children;
}

// root and everything below it (breadth first, cycle-safe)
function descendants(rootPid, children, limit = 4000) {
  const out = [];
  const seen = new Set();
  const queue = [rootPid];
  while (queue.length && out.length < limit) {
    const cur = queue.shift();
    if (seen.has(cur)) continue;
    seen.add(cur);
    out.push(cur);
    for (const c of children.get(cur) || []) queue.push(c);
  }
  return out;
}

function treeRssKb(rootPid, procs, children) {
  let sum = 0;
  for (const pid of descendants(rootPid, children)) {
    const p = procs.get(pid);
    if (p) sum += p.rssKb || 0;
  }
  return sum;
}

// pane pid -> session name; walk up from pid (itself first) to the pane it runs in
function paneSessionOf(pid, procs, paneByPid, maxDepth = 64) {
  let cur = pid;
  for (let i = 0; i < maxDepth && cur > 1; i++) {
    if (paneByPid.has(cur)) return paneByPid.get(cur);
    const p = procs.get(cur);
    if (!p) return '';
    cur = p.ppid;
  }
  return '';
}

/**
 * Claude processes running conversation convId, with the tmux session they run in ('' = not in tmux).
 * panes: [{ pid, session }], procs: parsePs() result, pidFilePids: pids whose ~/.claude/sessions/<pid>.json
 * names convId (a plain "claude" that was /resume'd has no id in its arguments).
 */
function findConversationProcesses({ panes, procs, convId, pidFilePids = new Set() }) {
  const id = String(convId || '').trim();
  if (!id) return [];
  const paneByPid = new Map((panes || []).map((p) => [Number(p.pid), String(p.session)]));
  const out = [];
  for (const p of procs.values()) {
    if (!isClaudeArgs(p.args) || !(argsHaveConversation(p.args, id) || pidFilePids.has(p.pid))) continue;
    out.push({ pid: p.pid, session: paneSessionOf(p.pid, procs, paneByPid) });
  }
  return out.sort((a, b) => a.pid - b.pid);
}

/**
 * Input format of the on-node check (DUP_AWK): "P <pane_pid> <session>" lines from
 * `tmux list-panes -a`, "C <pid>" lines (Claude's own ~/.claude/sessions/<pid>.json names the
 * conversation), then `ps -eo pid=,ppid=,args=` lines.
 */
function parseGuardInput(text) {
  const panes = [];
  const psLines = [];
  const pidFilePids = new Set();
  for (const raw of String(text || '').split('\n')) {
    const m = raw.match(/^P\s+(\d+)\s+(\S+)\s*$/);
    const c = raw.match(/^C\s+(\d+)\s*$/);
    if (m) panes.push({ pid: Number(m[1]), session: m[2] });
    else if (c) pidFilePids.add(Number(c[1]));
    else psLines.push(raw);
  }
  return { panes, procs: parsePs(psLines.join('\n')), pidFilePids };
}

// JS twin of DUP_AWK: "<session|-> <pid>" lines, sorted
function findConversationInGuardInput(text, convId) {
  const { panes, procs, pidFilePids } = parseGuardInput(text);
  return findConversationProcesses({ panes, procs, convId, pidFilePids })
    .map((r) => `${r.session || '-'} ${r.pid}`);
}

/**
 * Runs on the node (POSIX awk: works with mawk / busybox / gawk; no {n} intervals, no gawk extensions).
 * -v id=<conversation id> -v self=<tmux session of the tab>.
 * Prints "<session|-> <pid>" for every Claude process of conversation id, and "@SELF <pid>" when the
 * tab's own session already runs some Claude (any conversation).
 */
// awk twin of isClaudeArgs(): w1/w2 = first two words of the command line
const AWK_ISCLAUDE = [
  'function base(p,   n, a) { n = split(p, a, "/"); return a[n] }',
  'function isclaude(w1, w2, line,   b) {',
  '  b = base(w1)',
  '  if (b == "claude") return 1',
  '  if (index(w1, "/claude/versions/") || index(w1, "claude-code/")) return 1',
  '  if (b ~ /^(node|nodejs|bun)$/ || b ~ /^node[0-9.]*$/) {',
  '    if (base(w2) == "claude" || index(line, "claude-code/cli") || index(line, "@anthropic-ai/claude")) return 1',
  '  }',
  '  return 0',
  '}',
].join('\n');

const DUP_AWK = [
  AWK_ISCLAUDE,
  '$1 == "P" && NF == 3 { pane[$2] = $3; next }',
  '$1 == "C" && NF == 2 { named[$2] = 1; next }',
  '{',
  '  nw = split($0, f, " ")',
  '  if (nw < 3) next',
  '  pid = f[1]; pp[pid] = f[2]',
  '  if (!isclaude(f[3], (nw >= 4 ? f[4] : ""), $0)) next',
  '  cl[pid] = 1',
  '  if (id == "") next',
  '  if (pid in named) { cand[pid] = 1; next }',
  '  for (i = 3; i <= nw; i++) {',
  '    if ((f[i] == "-r" || f[i] == "--resume" || f[i] == "--session-id") && i < nw && f[i + 1] == id) { cand[pid] = 1; break }',
  '    if (f[i] == ("-r=" id) || f[i] == ("--resume=" id) || f[i] == ("--session-id=" id)) { cand[pid] = 1; break }',
  '  }',
  '}',
  'function sessof(c,   p, i) {',
  '  p = c',
  '  for (i = 0; i < 64 && p != "" && p + 0 > 1; i++) {',
  '    if (p in pane) return pane[p]',
  '    p = pp[p]',
  '  }',
  '  return "-"',
  '}',
  'END {',
  '  for (c in cand) print sessof(c) " " c',
  '  if (self != "") for (c in cl) if (sessof(c) == self) { print "@SELF " c; break }',
  '}',
].join('\n');

/**
 * Claude Code (2.1.3xx+) keeps ~/.claude/sessions/<pid>.json for every running interactive CLI: the exact
 * conversation (sessionId), its tmux pane, display name and busy/idle status. Only these fields are read
 * (never the *.key files next to them); a file whose pid is gone or was reused (procStart != the
 * process's start time) is skipped. argv: Claude pids. Prints one JSON object per pid. No single quotes:
 * it runs as python3 -c '...'.
 */
const PIDS_PY = [
  'import json, os, sys',
  'd = os.path.expanduser("~/.claude/sessions")',
  'KEYS = ("sessionId", "cwd", "tmux", "name", "nameSource", "status", "statusUpdatedAt", "updatedAt", "kind")',
  'for pid in sys.argv[1:]:',
  '    if not pid.isdigit():',
  '        continue',
  '    try:',
  '        with open(os.path.join(d, pid + ".json")) as f:',
  '            o = json.load(f)',
  '    except Exception:',
  '        continue',
  '    if not isinstance(o, dict) or str(o.get("pid")) != pid:',
  '        continue',
  '    ps = o.get("procStart")',
  '    if ps is not None:',
  '        try:',
  '            with open("/proc/%s/stat" % pid) as f:',
  '                if f.read().rsplit(")", 1)[1].split()[19] != str(ps):',
  '                    continue',
  '        except Exception:',
  '            pass',
  '    r = {"pid": int(pid)}',
  '    for k in KEYS:',
  '        if k in o and (isinstance(o[k], (str, int, float)) and not isinstance(o[k], bool)):',
  '            r[k] = o[k]',
  '    print(json.dumps(r))',
].join('\n');

/** PIDS_PY output -> Map pid -> { sessionId, status, statusUpdatedAt, name, nameSource, tmux, cwd } */
function parsePidFiles(lines) {
  const out = new Map();
  for (const raw of lines || []) {
    const l = String(raw || '').trim();
    if (!l.startsWith('{')) continue;
    try {
      const o = JSON.parse(l);
      const pid = Number(o && o.pid);
      if (!Number.isInteger(pid) || pid <= 0) continue;
      out.set(pid, {
        sessionId: isUuid(o.sessionId) ? String(o.sessionId).toLowerCase() : '',
        status: typeof o.status === 'string' ? o.status : '',
        statusUpdatedAt: Number(o.statusUpdatedAt) || 0,
        name: typeof o.name === 'string' ? o.name.slice(0, 300) : '',
        nameSource: typeof o.nameSource === 'string' ? o.nameSource : '',
        tmux: typeof o.tmux === 'string' ? o.tmux : '',
        cwd: typeof o.cwd === 'string' ? o.cwd : '',
      });
    } catch {}
  }
  return out;
}

/** "takt_x:@4.%4" -> "takt_x" */
function tmuxSessionOfPidFile(tmux) {
  const s = String(tmux || '');
  const i = s.lastIndexOf(':');
  return i > 0 ? s.slice(0, i) : s;
}

module.exports = {
  PIDS_PY,
  parsePidFiles,
  tmuxSessionOfPidFile,
  UUID_RE,
  isUuid,
  shSingleQuote,
  splitArgs,
  isClaudeArgs,
  argsHaveConversation,
  conversationIdFromArgs,
  parsePs,
  childrenMap,
  descendants,
  treeRssKb,
  paneSessionOf,
  findConversationProcesses,
  parseGuardInput,
  findConversationInGuardInput,
  AWK_ISCLAUDE,
  DUP_AWK,
};
