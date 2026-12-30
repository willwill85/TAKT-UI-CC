'use strict';
/**
 * One running Claude per conversation.
 *
 * - Guarded launch: "is a claude with conversation id X already running in some takt_* tmux pane?" and the
 *   launch (or the attach to the running one) happen in ONE remote command, so two tabs can't both start
 *   `claude -r X` in the gap between a check and a launch.
 * - Tab -> tmux aliases: a tab normally lives in takt_<tab id>. When its conversation is already running in
 *   another takt_* session, the tab's tmux client is switched there (tmux switch-client) and an alias file
 *   remembers it, so reconnects (native-ssh-session.sh reads the alias), the conversation view and
 *   closing the tab all use that session.
 */

const fs = require('node:fs');
const path = require('node:path');
const P = require('./remote-procs');

// pids whose ~/.claude/sessions/<pid>.json names conversation $ID, as "C <pid>" lines for DUP_AWK
const PIDFILE_GREP = String.raw`grep -l "\"sessionId\":\"$ID\"" "$HOME"/.claude/sessions/*.json 2>/dev/null | sed -n 's#.*/\([0-9][0-9]*\)\.json$#C \1#p'`;

// The same for a conversation that runs in the background (/fork, claude --bg): the terminals that show it ("C <pid>")
// and its job id ("J <job>"). It can't be resumed while it runs; "claude attach <job>" opens it.
const BG_FIND = `[ -n "$ID" ] && command -v python3 >/dev/null 2>&1 && python3 -I -S -c ${P.shSingleQuote(P.BG_FIND_PY)} "$ID" 2>/dev/null`;

const TMUX_NAME_RE = /^takt_[A-Za-z0-9_-]{1,64}$/;

// same characters native-ssh-session.sh keeps (tr -cd 'a-zA-Z0-9_-'), not truncated
/** ssh options: a fixed list, or a function of the node / ssh host (route + shared connection) */
function optsFor(sshOpts, target) {
  const o = typeof sshOpts === 'function' ? sshOpts(target) : sshOpts;
  return Array.isArray(o) ? o : [];
}

function aliasKey(tabId) {
  return String(tabId || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 120);
}

function createTmuxAliasStore(dir, { maxAgeDays = 30 } = {}) {
  const map = new Map();
  let loaded = false;

  function load() {
    if (loaded) return;
    loaded = true;
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const cutoff = Date.now() - maxAgeDays * 86400 * 1000;
      for (const name of fs.readdirSync(dir)) {
        const fp = path.join(dir, name);
        try {
          const st = fs.statSync(fp);
          if (!st.isFile()) continue;
          const v = fs.readFileSync(fp, 'utf8').trim();
          if (st.mtimeMs < cutoff || !TMUX_NAME_RE.test(v) || aliasKey(name) !== name) {
            fs.unlinkSync(fp);
            continue;
          }
          map.set(name, v);
        } catch {}
      }
    } catch {}
  }

  function write(key, value) {
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const tmp = path.join(dir, `.${key}.tmp`);
      fs.writeFileSync(tmp, `${value}\n`, { mode: 0o600 });
      fs.renameSync(tmp, path.join(dir, key));
    } catch {}
  }

  return {
    dir,
    get(tabId) {
      load();
      return map.get(aliasKey(tabId)) || '';
    },
    set(tabId, tmuxName) {
      load();
      const key = aliasKey(tabId);
      if (!key || !TMUX_NAME_RE.test(String(tmuxName || ''))) return false;
      map.set(key, tmuxName);
      write(key, tmuxName);
      return true;
    },
    delete(tabId) {
      load();
      const key = aliasKey(tabId);
      if (!key || !map.has(key)) return false;
      map.delete(key);
      try { fs.unlinkSync(path.join(dir, key)); } catch {}
      return true;
    },
    // a tmux session is gone: every tab aliased to it goes back to its own takt_<tab id>
    deleteTarget(tmuxName) {
      load();
      const removed = [];
      for (const [key, v] of map) {
        if (v !== tmuxName) continue;
        map.delete(key);
        try { fs.unlinkSync(path.join(dir, key)); } catch {}
        removed.push(key);
      }
      return removed;
    },
    entries() {
      load();
      return Array.from(map.entries());
    },
  };
}

/**
 * The remote half. Arguments are passed as shell variables (single-quoted), the awk program is the shared
 * DUP_AWK. Output: exactly one result line
 *   @@ALREADY <self>        conversation already runs in this tab's own session (nothing typed)
 *   @@DUP <session>         runs in another takt_* session: this tab's clients were switched there
 *   @@SELF_BUSY <self>      this tab's session already runs another Claude (nothing typed)
 *   @@FREE [elsewhere]      not running in TAKT (no command given)
 *   @@LAUNCHED <self> [elsewhere]
 *   @@ERR <why>
 * "elsewhere": a Claude with this conversation runs outside takt_* sessions (reported, never touched).
 */
function buildGuardScript({ convId = '', self, cwd = '', launchCmd = '', launchChoice = '', waitSec = 0 } = {}) {
  const q = P.shSingleQuote;
  const wait = Math.max(0, Math.min(15, Math.trunc(Number(waitSec) || 0)));
  return [
    `ID=${q(convId)}; SELF=${q(self)}; CWD=${q(cwd || '')}; CMD=${q(launchCmd || '')}; WAIT=${wait}`,
    `AWK=${q(P.DUP_AWK)}`,
    // launchChoice: shell lines from tmux-bridge launchChoiceShell() that set $CMD to the one command to run
    ...(launchChoice && launchCmd ? [launchChoice] : []),
    'export PATH="$HOME/.local/bin:$HOME/.npm-global/bin:/usr/local/bin:$PATH"',
    'command -v tmux >/dev/null 2>&1 || { echo "@@ERR no-tmux"; exit 0; }',
    // Claude's own ~/.claude/sessions/<pid>.json names the conversation of a plain "claude" too ("C <pid>")
    `BG=$(${BG_FIND})`,
    `JOB=$(printf '%s\\n' "$BG" | awk '$1 == "J" { print $2; exit }')`,
    `FOUND=$({ tmux list-panes -a -F 'P #{pane_pid} #{session_name}' 2>/dev/null; ${PIDFILE_GREP}; printf '%s\\n' "$BG" | grep '^C '; ps -eo pid=,ppid=,args= 2>/dev/null; } | awk -v id="$ID" -v self="$SELF" "$AWK")`,
    `MINE=$(printf '%s\\n' "$FOUND" | awk -v s="$SELF" '$1 == s && NF == 2 { print $2; exit }')`,
    `OTHER=$(printf '%s\\n' "$FOUND" | awk -v s="$SELF" '$1 != s && $1 ~ /^takt_/ && NF == 2 { print $1; exit }')`,
    `ELSEWHERE=$(printf '%s\\n' "$FOUND" | awk '$1 !~ /^takt_/ && $1 != "@SELF" && NF == 2 { print "elsewhere"; exit }')`,
    `SELFCL=$(printf '%s\\n' "$FOUND" | awk '$1 == "@SELF" { print $2; exit }')`,
    'if [ -n "$JOB" ]; then ELSEWHERE=; [ -z "$CMD" ] || CMD="claude attach $JOB"; fi',
    'if [ -n "$MINE" ]; then echo "@@ALREADY $SELF"; exit 0; fi',
    'if [ -n "$OTHER" ]; then',
    '  i=0',
    `  while [ "$i" -lt "$WAIT" ] && [ -z "$(tmux list-clients -t "=$SELF" -F x 2>/dev/null)" ]; do sleep 1; i=$((i + 1)); done`,
    `  for c in $(tmux list-clients -t "=$SELF" -F '#{client_tty}' 2>/dev/null); do tmux switch-client -c "$c" -t "=$OTHER" 2>/dev/null; done`,
    // the tab's own session is left empty: drop it when it is just a fresh shell
    `  if tmux has-session -t "=$SELF" 2>/dev/null && [ -z "$(tmux list-clients -t "=$SELF" -F x 2>/dev/null)" ]; then`,
    `    PP=$(tmux display-message -p -t "=$SELF:" '#{pane_pid}' 2>/dev/null)`,
    `    if [ -n "$PP" ] && [ -z "$(ps -eo ppid= 2>/dev/null | awk -v p="$PP" '$1 == p { print; exit }')" ]; then tmux kill-session -t "=$SELF" 2>/dev/null; fi`,
    '  fi',
    '  echo "@@DUP $OTHER"; exit 0',
    'fi',
    'if [ -n "$SELFCL" ]; then echo "@@SELF_BUSY $SELF"; exit 0; fi',
    'if [ -z "$CMD" ]; then echo "@@FREE $ELSEWHERE"; exit 0; fi',
    'if [ -n "$CWD" ]; then mkdir -p "$CWD" 2>/dev/null; fi',
    `tmux has-session -t "=$SELF" 2>/dev/null || tmux new-session -d -s "$SELF" -c "${'$'}{CWD:-$HOME}" 'bash -l' 2>/dev/null`,
    `tmux send-keys -t "=$SELF:" C-u 2>/dev/null; if tmux send-keys -t "=$SELF:" -l -- "$CMD" 2>/dev/null && tmux send-keys -t "=$SELF:" Enter 2>/dev/null; then printf '@@CMD %s\\n' "$CMD"; echo "@@LAUNCHED $SELF $ELSEWHERE"; else echo "@@ERR send-keys"; fi`,
  ].join('\n');
}

function parseGuardOutput(text) {
  const lines = String(text || '').split('\n').map((l) => l.trim()).filter((l) => l.startsWith('@@'));
  const last = lines[lines.length - 1] || '';
  const m = last.match(/^@@(ALREADY|DUP|SELF_BUSY|FREE|LAUNCHED|ERR)\b\s*(\S*)\s*(\S*)/);
  if (!m) return { state: 'error', error: 'no-result' };
  const map = { ALREADY: 'already', DUP: 'dup', SELF_BUSY: 'self-busy', FREE: 'free', LAUNCHED: 'launched', ERR: 'error' };
  const state = map[m[1]];
  if (state === 'error') return { state, error: m[2] || 'error' };
  if (state === 'free') return { state, session: '', elsewhere: m[2] === 'elsewhere' };
  if (state === 'dup' && !TMUX_NAME_RE.test(m[2])) return { state: 'error', error: 'bad-session' };
  return { state, session: m[2], elsewhere: m[3] === 'elsewhere' };
}

async function runGuard({ runCmd, sshOpts = [], sshHost, convId, self, cwd, launchCmd, launchChoice = '', waitSec = 0, timeoutMs = 15000 }) {
  if (!sshHost) return { state: 'error', error: 'no-ssh-host' };
  if (!TMUX_NAME_RE.test(String(self || ''))) return { state: 'error', error: 'bad-tmux-name' };
  const script = buildGuardScript({ convId, self, cwd, launchCmd, launchChoice, waitSec });
  let r;
  try {
    r = await runCmd('ssh', [...optsFor(sshOpts, sshHost), sshHost, `sh -c ${P.shSingleQuote(script)}`], timeoutMs + (Number(waitSec) || 0) * 1000);
  } catch (err) {
    return { state: 'error', unreachable: true, error: String((err && err.message) || err) };
  }
  const parsed = parseGuardOutput(r && r.stdout);
  const ranLine = String((r && r.stdout) || '').split('\n').map((l) => l.trim()).find((l) => l.startsWith('@@CMD '));
  if (ranLine && parsed.state === 'launched') parsed.cmd = ranLine.slice(6);
  if (parsed.state === 'error' && parsed.error === 'no-result') {
    parsed.unreachable = true; // the script always prints a result, so it did not run or its answer was lost
    parsed.error = String((r && r.stderr) || '').trim().split('\n').pop() || `SSH 失败 (${r && r.exitCode})`;
  }
  return parsed;
}

module.exports = {
  TMUX_NAME_RE,
  aliasKey,
  createTmuxAliasStore,
  buildGuardScript,
  parseGuardOutput,
  runGuard,
};
