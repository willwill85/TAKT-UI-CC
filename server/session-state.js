'use strict';
/**
 * Session state feed: what every takt_* tmux session on every node is doing right now (tab dots, the
 * 「需要你」 group, ⌘J, server-side notifications).
 *
 * One batched ssh per node and round, over the node's shared background connection (never more than one in
 * flight per node; nodes the route selector reports down are skipped). The round reuses the idle reaper's
 * snapshot script (session-reaper.js: tmux sessions, panes, ps, Claude pid -> conversation id) with a
 * longer screen capture, pane_current_command, and a small python program that reads each running
 * conversation's transcript cheaply: size/mtime, the last few user/assistant/system records (tail read),
 * and the title records appended since the last round (mmap + rfind; the head once for the first prompt).
 * The reaper is handed the same snapshot, so it no longer needs its own ssh.
 *
 * Everything that decides is a pure function (unit-tested with synthetic screens and transcripts):
 *   classifyScreen / transcriptSignal / classifySession  -> asking | working | idle | exited | unknown
 *   advance          hysteresis (working -> idle needs a few seconds, or the transcript's turn end) and
 *                    done-unread (finished while nobody looked at the tab)
 *   chooseTitle      TAKT rename > custom-title > ai-title > summary > first real prompt > "会话 <id>"
 *   diffSessions     what changed since the last push (SSE)
 *   decideNotifications / buildNotification / buildNotifyCommand
 *
 * HTTP:
 *   GET  /api/session-state                 snapshot (JSON)
 *   GET  /api/session-state/stream          SSE: "snapshot" on connect, then "change" { upserts, removed, nodes };
 *                                           "note" { events, needsYou }: something to notify about (phone-push.js)
 *   POST /api/session-state/viewed          { tabId | session, nodeId }  clears done-unread
 *   GET|POST /api/session-state/settings    { notifyAsking, notifyDone, sound }
 *   POST /api/session-state/mute            { id: conversation id or session key, muted }  no notifications about it
 *   POST /api/ui/focus                      { clientId, tabId, nodeId, visible }  what the UI is showing
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const P = require('./remote-procs');
const R = require('./session-reaper');

const HOT_MS = 2000;
const AWAY_MS = 5000; // Claude works but nobody looks: soon enough for a notification, less than half the work for the node
const COLD_MS = 10000;
const ROUND_TIMEOUT_MS = 15000;
const IDLE_CONFIRM_MS = 4500;
const EXIT_CONFIRM_MS = 3000;
const UNKNOWN_HOLD_MS = 60000;
const TX_FRESH_SEC = 8;
const TX_RECENT_SEC = 30;
const OFFLINE_AFTER_FAILS = 2;
const NOTIFY_MIN_GAP_MS = 30000;
const COALESCE_MS = 1500;
const UI_CLIENT_TTL_MS = 90000;
const TITLE_MAX = 60;
const SCREEN_LINES = 40;
const SCREEN_COLS = 400;
const DEFAULT_SETTINGS = Object.freeze({ notifyAsking: true, notifyDone: true, sound: false });
const CTRL_RE = /[\x00-\x1f\x7f]+/g;

// ---------------------------------------------------------------------------------------------------------
// Screen
// ---------------------------------------------------------------------------------------------------------
const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][A-Z0-9]|\r/g;
const RULE_RE = /^\s*[─━]{8,}\s*$/;
const PROMPT_RE = /^\s*❯(?:\s|$)/;
const BOX_TOP_RE = /^\s*╭[─━]{4,}/;
const BOX_BOTTOM_RE = /^\s*╰[─━]{4,}/;
const BOXED_PROMPT_RE = /^\s*│\s*>(?:\s|$)/; // older Claude Code: "│ > … │" inside ╭─╮ … ╰─╯
const NUMBERED_CURSOR_RE = /^\s*(?:│\s*)?❯\s*\d+\.\s+\S/;
const ASK_HINT_RE = /\bEsc to (?:cancel|go back|exit)\b|\bEnter to (?:select|confirm|submit)\b|↑\/↓ to (?:navigate|select)|\bTab to amend\b/i;
const ASK_QUESTION_RE = /\b(?:Do you want to|Would you like to|Do you trust the files|Trust this (?:folder|workspace))\b[^\n]*\?/i;
const INTERRUPT_RE = /\besc to interrupt\b/i;
const SPINNER_GLYPH = '[·✢✳✶✻✽∗*]';
const SPINNER_RE = new RegExp('^\\s?' + SPINNER_GLYPH + '\\s+\\S.{0,80}?…');
const SPINNER_START_RE = new RegExp('^\\s?' + SPINNER_GLYPH + '\\s+');
const DONE_TURN_RE = new RegExp('^\\s?' + SPINNER_GLYPH + '\\s+\\S+ for \\d');
const PREV_PROMPT_RE = /^(?:❯|>)\s+\S/;

function screenLines(raw) {
  const text = Array.isArray(raw) ? raw.join('\n') : String(raw || '');
  const lines = text.replace(ANSI_RE, '').split('\n').map((l) => l.replace(/\s+$/, ''));
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  return lines;
}

// Claude Code's input box, searched from the bottom: a "❯" line right under a full-width rule, closed by
// another rule a few lines down (multi-line input). Previous prompts in the transcript have no rule above.
function findInputBox(lines) {
  for (let i = lines.length - 1; i >= 1; i--) {
    const l = lines[i];
    if (PROMPT_RE.test(l) && RULE_RE.test(lines[i - 1])) {
      let bottom = -1;
      for (let j = i + 1; j < Math.min(lines.length, i + 30); j++) {
        if (RULE_RE.test(lines[j])) { bottom = j; break; }
      }
      if (bottom < 0 && lines.length - i <= 2) bottom = lines.length - 1;
      if (bottom >= 0) return { top: i - 1, prompt: i, bottom, numbered: NUMBERED_CURSOR_RE.test(l) };
    }
    if (BOXED_PROMPT_RE.test(l) && BOX_TOP_RE.test(lines[i - 1])) {
      for (let j = i + 1; j < Math.min(lines.length, i + 16); j++) {
        if (BOX_BOTTOM_RE.test(lines[j])) return { top: i - 1, prompt: i, bottom: j, numbered: false };
      }
    }
  }
  return null;
}

// The running turn's spinner sits above the input box ("✶ Actioning… (3m 8s · ↓ 1.2k tokens)"); a todo
// list, tips or a notice can sit in between. Stop at the previous turn ("✻ Worked for 2m", "❯ prompt").
function spinnerAbove(lines, top) {
  for (let i = top - 1; i >= Math.max(0, top - 40); i--) {
    const t = lines[i];
    if (!t.trim()) continue;
    if (DONE_TURN_RE.test(t) || PREV_PROMPT_RE.test(t)) return null;
    if (SPINNER_RE.test(t) || (INTERRUPT_RE.test(t) && SPINNER_START_RE.test(t))) {
      return t.replace(SPINNER_START_RE, '').replace(/\s*\(.*$/, '').trim();
    }
  }
  return null;
}

function askSummary(lines) {
  let question = '';
  for (let i = lines.length - 1; i >= 0; i--) {
    const t = lines[i].replace(/^\s*│\s?/, '').replace(/\s*│\s*$/, '').trim();
    if (ASK_QUESTION_RE.test(t) || (/\?\s*$/.test(t) && !/^\d+\.|^❯/.test(t))) { question = t; break; }
  }
  return { question: question.slice(0, 160) };
}

/**
 * The visible screen (last ~40 lines) -> { state: 'asking'|'working'|'idle'|'unknown', reason, ask, activity }.
 * Only the bottom of the screen counts: text in the conversation that quotes a prompt or "esc to interrupt"
 * sits above the input box and is ignored.
 */
function classifyScreen(raw) {
  const lines = screenLines(raw);
  if (!lines.length) return { state: 'unknown', reason: 'blank' };
  const box = findInputBox(lines);
  const below = box ? lines.slice(box.bottom + 1) : [];
  if (box && !(box.numbered && below.some((l) => ASK_HINT_RE.test(l)))) {
    const footer = below.filter((l) => l.trim()).slice(0, 2);
    const act = spinnerAbove(lines, box.top);
    if (footer.some((l) => INTERRUPT_RE.test(l))) return { state: 'working', reason: 'footer', activity: act || '' };
    if (act !== null) return { state: 'working', reason: 'spinner', activity: act };
    return { state: 'idle', reason: 'prompt' };
  }
  // no input box: a dialog replaced it (permission, AskUserQuestion, plan approval, a picker) or we don't know
  const tail = lines.slice(-30);
  const bottom = tail.filter((l) => l.trim()).slice(-4);
  const hint = bottom.some((l) => ASK_HINT_RE.test(l));
  const cursor = tail.some((l) => NUMBERED_CURSOR_RE.test(l));
  const question = tail.some((l) => ASK_QUESTION_RE.test(l));
  if ((cursor && (hint || question)) || (hint && question)) {
    return { state: 'asking', reason: cursor ? 'options' : 'dialog', ask: askSummary(tail) };
  }
  if (bottom.some((l) => INTERRUPT_RE.test(l))) return { state: 'working', reason: 'interrupt-hint' };
  return { state: 'unknown', reason: 'no-prompt' };
}

// ---------------------------------------------------------------------------------------------------------
// Transcript (last few user / assistant / system records, newest first, as the node's python sends them:
// { t: type, s: subtype, r: stop_reason, k: content kinds, ts, m: isMeta, x: user text (cut) })
// ---------------------------------------------------------------------------------------------------------
const TURN_END_SUBTYPES = new Set(['turn_duration', 'stop_hook_summary', 'local_command']);
const END_STOP_REASONS = new Set(['end_turn', 'stop_sequence', 'max_tokens', 'refusal']);

function tsSec(ts) {
  const n = Date.parse(String(ts || ''));
  return Number.isFinite(n) ? n / 1000 : null;
}

/** -> { kind: 'turn-end'|'tool'|'tool-result'|'prompt'|'streaming'|'', ageSec, atSec } */
function transcriptSignal(tx, nowSec) {
  const recs = tx && Array.isArray(tx.last) ? tx.last : [];
  for (const r of recs) {
    if (!r || typeof r !== 'object') continue;
    let kind = '';
    if (r.t === 'system') {
      if (!TURN_END_SUBTYPES.has(r.s)) continue;
      kind = 'turn-end';
    } else if (r.t === 'assistant') {
      kind = r.r === 'tool_use' ? 'tool' : END_STOP_REASONS.has(r.r) ? 'turn-end' : 'streaming';
    } else if (r.t === 'user') {
      if (r.m) continue;
      const x = String(r.x || '');
      if (/^\[Request interrupted by user/.test(x) || /^<(?:command-name|local-command)/.test(x)) kind = 'turn-end';
      else if (Array.isArray(r.k) && r.k.includes('tool_result')) kind = 'tool-result';
      else if (x) kind = 'prompt';
      else continue;
    } else {
      continue;
    }
    const at = tsSec(r.ts) || (Number(tx.mtime) || null);
    const ageSec = at && Number.isFinite(nowSec) ? Math.max(0, nowSec - at) : null;
    return { kind, ageSec, atSec: at };
  }
  return { kind: '', ageSec: null, atSec: null };
}

/**
 * One session -> raw state for this round.
 * { hasClaude, screen (text or lines), transcript ({ last, mtime } or null), nowSec (node clock) }
 * -> { state, reason, ask?, turnEndAtMs? }
 */
function classifySession({ hasClaude, screen, transcript, nowSec, pidFile = null } = {}) {
  if (!hasClaude) return { state: 'exited', reason: 'no-claude' };
  const sc = classifyScreen(screen);
  // Claude Code's own busy/idle (~/.claude/sessions/<pid>.json); the screen still tells "asking"
  const st = pidFile && pidFile.status;
  if (sc.state === 'asking') return sc;
  if (st === 'busy') return { state: 'working', reason: 'pidfile', activity: sc.activity || '' };
  if (st === 'idle') return { state: 'idle', reason: 'pidfile', turnEndAtMs: Number(pidFile.statusUpdatedAt) || 0 };
  const sig = transcriptSignal(transcript, nowSec);
  const fresh = sig.ageSec !== null && sig.ageSec <= TX_FRESH_SEC;
  const turnEndAtMs = sig.kind === 'turn-end' && sig.atSec ? Math.round(sig.atSec * 1000) : 0;
  if (sc.state === 'asking' || sc.state === 'working') return sc;
  if (sc.state === 'idle') {
    if (fresh && (sig.kind === 'prompt' || sig.kind === 'tool-result')) return { state: 'working', reason: 'transcript' };
    return { state: 'idle', reason: sc.reason, turnEndAtMs };
  }
  if (sig.kind === 'turn-end') return { state: 'idle', reason: 'transcript', turnEndAtMs };
  if (sig.ageSec !== null && sig.ageSec <= TX_RECENT_SEC && sig.kind) return { state: 'working', reason: 'transcript' };
  return { state: 'unknown', reason: sc.reason };
}

// ---------------------------------------------------------------------------------------------------------
// Hysteresis + done-unread (pure). prev/next: { state, since, pending, unread, doneAt, knownAt }
// ---------------------------------------------------------------------------------------------------------
function advance(prev, obs, nowMs, { looking = false, idleConfirmMs = IDLE_CONFIRM_MS, exitConfirmMs = EXIT_CONFIRM_MS, unknownHoldMs = UNKNOWN_HOLD_MS } = {}) {
  const raw = (obs && obs.state) || 'unknown';
  const events = [];
  if (!prev) {
    return { next: { state: raw, since: nowMs, pending: null, unread: false, doneAt: 0, knownAt: raw === 'unknown' ? 0 : nowMs }, events };
  }
  const next = { ...prev };
  const switchTo = (to) => {
    const from = prev.state;
    next.state = to;
    next.since = nowMs;
    next.pending = null;
    if (to === 'working' || to === 'asking') next.unread = false;
    if (to === 'asking' && from !== 'asking') events.push('asking');
    if (from === 'working' && to === 'idle') {
      events.push('done');
      if (!looking) {
        next.unread = true;
        next.doneAt = nowMs;
      }
    }
  };
  if (raw === 'unknown') {
    // keep the last known state for a while (a picker, a redraw, Claude starting up)
    if (prev.state !== 'unknown' && prev.state !== 'offline' && nowMs - (prev.knownAt || prev.since) > unknownHoldMs) switchTo('unknown');
    return { next, events };
  }
  next.knownAt = nowMs;
  if (raw === prev.state) {
    next.pending = null;
  } else if (raw === 'idle' && prev.state === 'working') {
    const definitive = obs.turnEndAtMs && obs.turnEndAtMs >= prev.since - 2000;
    if (definitive) switchTo('idle');
    else if (prev.pending && prev.pending.state === 'idle') {
      if (nowMs - prev.pending.at >= idleConfirmMs) switchTo('idle');
    } else next.pending = { state: 'idle', at: nowMs };
  } else if (raw === 'exited' && (prev.state === 'working' || prev.state === 'idle' || prev.state === 'asking')) {
    if (prev.pending && prev.pending.state === 'exited') {
      if (nowMs - prev.pending.at >= exitConfirmMs) switchTo('exited');
    } else next.pending = { state: 'exited', at: nowMs };
  } else {
    switchTo(raw);
  }
  return { next, events };
}

// what the dot shows: a finished turn nobody has looked at yet is "done"
function dotState(s) {
  if (!s) return 'unknown';
  return s.unread && s.state === 'idle' ? 'done' : s.state;
}

function needsYou(s) {
  const d = dotState(s);
  return d === 'asking' || d === 'done';
}

// ---------------------------------------------------------------------------------------------------------
// Titles
// ---------------------------------------------------------------------------------------------------------
const CONTINUED_PREFIX = 'This session is being continued from a previous conversation';
const TITLE_PROMPT_PREFIX = 'Name this chat from the user';
const NOT_A_PROMPT_RE = /^(?:<[a-z][\w-]*[\s>/]|<(?:local-command|command-name|command-message|command-args|relay|bash-input|bash-stdout|bash-stderr|system-reminder|task-notification|user-memory-input)|\[Request interrupted by user|Caveat: The messages below were generated)/;

function isRealUserPrompt(text) {
  const t = String(text || '').trim();
  if (!t) return false;
  if (t.startsWith(CONTINUED_PREFIX) || t.startsWith(TITLE_PROMPT_PREFIX)) return false;
  return !NOT_A_PROMPT_RE.test(t);
}

function cleanTitle(s, max = TITLE_MAX) {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  const chars = Array.from(t);
  return chars.length > max ? chars.slice(0, max - 1).join('').trimEnd() + '…' : t;
}

/**
 * The same order as the sidebar: the user's TAKT rename > the latest custom-title (Claude's /rename) >
 * the latest ai-title (what /resume shows) > a legacy summary > the first real prompt > "会话 <id8>".
 */
function chooseTitle({ userTitle = '', customTitle = '', aiTitle = '', summary = '', prompts = [], id = '' } = {}) {
  const pick = [['user', userTitle], ['custom', customTitle], ['ai', aiTitle], ['summary', summary]];
  for (const [source, v] of pick) {
    const t = cleanTitle(v);
    if (t) return { title: t, source };
  }
  const p = (Array.isArray(prompts) ? prompts : []).find(isRealUserPrompt);
  if (p) return { title: cleanTitle(p), source: 'prompt' };
  if (id) return { title: '会话 ' + String(id).slice(0, 8), source: 'id' };
  return { title: '', source: '' };
}

/**
 * The running CLI's display name (~/.claude/sessions/<pid>.json): "auto" = the generated name /resume
 * shows (ai-title level), "derived" = a placeholder like "claude-47" (ignored), anything else is a name
 * somebody gave it (custom-title level).
 */
function liveName(pf) {
  const name = pf && typeof pf.name === 'string' ? pf.name.trim() : '';
  if (!name) return { custom: '', ai: '' };
  const src = String(pf.nameSource || '');
  if (src === 'derived') return { custom: '', ai: '' };
  if (src === 'auto' || src === '') return { custom: '', ai: name };
  return { custom: name, ai: '' };
}

/** The newest turn so far + what was added to it: { q, at, added, removed, files } */
function mergeTurn(prev, w) {
  const was = w.n || !prev ? { q: '', at: '', added: 0, removed: 0, files: [] } : prev;
  return {
    q: w.n ? String(w.q || '') : was.q,
    at: w.n ? String(w.at || '') : was.at,
    added: was.added + (Number(w.a) || 0),
    removed: was.removed + (Number(w.d) || 0),
    files: Array.from(new Set(was.files.concat(Array.isArray(w.f) ? w.f : []))),
  };
}

/** What a list says about a conversation besides its state: the step it is on, its turn, what Claude said last */
function describeTurn(tx, state) {
  if (!tx) return { step: null, turn: null, said: '' };
  const t = tx.turn;
  // newest first: a tool call from before the message being worked on is not the current step
  const last = Array.isArray(tx.last) ? tx.last.find((r) => r && (r.t === 'assistant' || (r.t === 'user' && r.x))) : null;
  const step = state === 'working' && last && last.u ? { name: last.u[0], input: last.u[1] || {} } : null;
  return {
    step,
    turn: t && (t.q || t.files.length) ? { prompt: cleanTitle(t.q, 160), at: Date.parse(t.at) || 0, added: t.added, removed: t.removed, files: t.files.length } : null,
    said: lastWords(tx),
  };
}

/** cached transcript info + one "@@TX" line of this round -> new cached info */
function mergeTx(cache, tx) {
  if (!tx || tx.error) return cache || null;
  if (tx.missing) return null;
  const c = !cache || tx.reset ? { prompts: [] } : { ...cache };
  if (tx.dir) c.dir = tx.dir;
  c.size = Number(tx.size) || 0;
  c.mtime = Number(tx.mtime) || 0;
  if (!tx.same) {
    if (Array.isArray(tx.last)) c.last = tx.last;
    if (tx.w) c.turn = mergeTurn(tx.reset ? null : c.turn, tx.w);
    if (tx.c) c.customTitle = tx.c;
    if (tx.a) c.aiTitle = tx.a;
    if (tx.s) c.summary = tx.s;
    if (Array.isArray(tx.f)) c.prompts = tx.f;
    if (Number.isFinite(Number(tx.off))) c.offset = Number(tx.off);
  }
  return c;
}

// ---------------------------------------------------------------------------------------------------------
// Remote round
// ---------------------------------------------------------------------------------------------------------
// Runs on the node (python3, stdlib only). argv: hints ("<pid>\t<conversation id>\t<bytes already scanned>
// \t<project dir>" lines), then the Claude pids. Prints the reaper's "@@JSONL" candidate lines, then "@@TX"
// and one JSON object per hinted transcript.
const STATE_PY = String.raw`import os, sys, re, glob, json, mmap
root = os.path.expanduser("~/.claude/projects")
hints = []
for ln in (sys.argv[1] if len(sys.argv) > 1 else "").split("\n"):
    f = ln.split("\t")
    if len(f) >= 3 and f[0].isdigit():
        try:
            hints.append((f[0], f[1], int(f[2]), f[3] if len(f) > 3 else ""))
        except ValueError:
            pass
pids = [p for p in sys.argv[2:] if p.isdigit()]
dirs = {}
def proj(pid):
    if pid not in dirs:
        try:
            dirs[pid] = os.path.join(root, re.sub(r"[^a-zA-Z0-9]", "-", os.readlink("/proc/%s/cwd" % pid)))
        except Exception:
            dirs[pid] = ""
    return dirs[pid]
for pid in pids:
    if not proj(pid):
        continue
    try:
        for f in sorted(glob.glob(os.path.join(proj(pid), "*.jsonl")), key=os.path.getmtime, reverse=True)[:4]:
            print("%s\t%s\t%d" % (pid, os.path.basename(f)[:-6], int(os.path.getmtime(f))))
    except Exception:
        pass
STEP_KEYS = ("description", "file_path", "notebook_path", "path", "command", "pattern", "query", "url", "skill", "subagent_type", "summary")
KEEP = ("user", "assistant", "system")
SKIP_FAST = (b'{"type":"user"', b'{"type":"assistant"', b'{"type":"system"')
def text_of(c):
    if isinstance(c, str):
        return c
    out = ""
    if isinstance(c, list):
        for x in c:
            if isinstance(x, dict) and x.get("type") == "text":
                out += str(x.get("text") or "")
    return out
def rec(o):
    m = o.get("message")
    m = m if isinstance(m, dict) else {}
    r = {"t": o.get("type"), "ts": o.get("timestamp") or ""}
    if o.get("subtype"):
        r["s"] = o.get("subtype")
    if m.get("stop_reason"):
        r["r"] = m.get("stop_reason")
    if o.get("isMeta"):
        r["m"] = 1
    c = m.get("content")
    if isinstance(c, list):
        r["k"] = [str(x.get("type") or "") for x in c if isinstance(x, dict)][:6]
    if r["t"] == "user":
        x = text_of(c).strip()
        if x:
            r["x"] = x[:200]
    elif r["t"] == "assistant":
        y = text_of(c).strip()
        if y:
            r["y"] = y[:400]
        for x in reversed(c if isinstance(c, list) else []):
            if isinstance(x, dict) and x.get("type") == "tool_use":
                i = x.get("input") if isinstance(x.get("input"), dict) else {}
                r["u"] = [str(x.get("name") or ""), {k: i[k][:160] for k in STEP_KEYS if isinstance(i.get(k), str)}]
                break
    return r
def tail(fh, size):
    for span in (65536, 1048576):
        start = max(0, size - span)
        fh.seek(start)
        lines = fh.read(size - start).split(b"\n")
        if start > 0:
            lines = lines[1:]
        out = []
        for raw in reversed(lines):
            raw = raw.strip()
            if not raw.startswith(b"{"):
                continue
            if raw.startswith(b'{"type":"') and not raw.startswith(SKIP_FAST):
                continue
            try:
                o = json.loads(raw.decode("utf-8", "replace"))
            except Exception:
                continue
            if not isinstance(o, dict) or o.get("type") not in KEEP or o.get("isSidechain"):
                continue
            out.append(rec(o))
            if len(out) >= 4:
                break
        if out or start == 0:
            return out
    return []
MARKS = (("c", b'"type":"custom-title"', "custom-title", "customTitle"), ("a", b'"type":"ai-title"', "ai-title", "aiTitle"), ("s", b'"type":"summary"', "summary", "summary"))
def prompts(mm, size):
    out = []
    pos = 0
    n = 0
    limit = min(size, 4194304)
    while pos < limit and len(out) < 6 and n < 5000:
        n += 1
        e = mm.find(b"\n", pos)
        if e < 0:
            e = size
        seg = mm[pos:e]
        if b'"type":"user"' in seg:
            try:
                o = json.loads(seg.decode("utf-8", "replace"))
            except Exception:
                o = None
            if isinstance(o, dict) and o.get("type") == "user" and not o.get("isMeta") and not o.get("isSidechain") and not o.get("isCompactSummary"):
                t = text_of((o.get("message") or {}).get("content") if isinstance(o.get("message"), dict) else None).strip()
                if t:
                    out.append(t[:300])
        pos = e + 1
    return out
def titles(fh, size, off):
    res = {}
    if off > size:
        off = 0
        res["reset"] = 1
    if off >= size or size == 0:
        return res
    mm = mmap.mmap(fh.fileno(), 0, access=mmap.ACCESS_READ)
    try:
        lo = max(0, off - 512)
        for key, mark, typ, field in MARKS:
            end = size
            for _ in range(6):
                i = mm.rfind(mark, lo, end)
                if i < 0:
                    break
                end = i
                a = mm.rfind(b"\n", 0, i) + 1
                b = mm.find(b"\n", i)
                if b < 0:
                    b = size
                if b - a > 262144:
                    continue
                try:
                    o = json.loads(mm[a:b].decode("utf-8", "replace"))
                except Exception:
                    continue
                v = o.get(field) if isinstance(o, dict) and o.get("type") == typ else None
                if isinstance(v, str) and v.strip():
                    res[key] = v.strip()[:300]
                    break
        if off == 0:
            res["f"] = prompts(mm, size)
    finally:
        mm.close()
    return res
# What the newest turn is about (the message that started it) and the lines it changed so far. Only what was
# added since the last look is read, at first the last 8 MB. "n": a new turn began, count from zero.
NOT_PROMPT = re.compile(r"^(?:<[a-z][\w-]*[\s>/]|\[Request interrupted by user|Caveat: The messages below|This session is being continued from a previous|Name this chat from the user)")
def turn(fh, size, off):
    lo = max(off if 0 < off <= size else 0, size - 8388608)
    if lo > 0:
        back = max(0, lo - 65536)
        fh.seek(back)
        nl = fh.read(lo - back).rfind(b"\n")
        lo = back + nl + 1 if nl >= 0 else lo
    fh.seek(lo)
    w = {"n": 0, "a": 0, "d": 0, "f": []}
    for ln in fh.read(size - lo).split(b"\n"):
        patch = b'"structuredPatch"' in ln
        if not patch and (b'"type":"user"' not in ln or b'"tool_result"' in ln):
            continue
        try:
            o = json.loads(ln.decode("utf-8", "replace"))
        except Exception:
            continue
        if not isinstance(o, dict) or o.get("isSidechain") or o.get("type") != "user":
            continue
        t = o.get("toolUseResult")
        if isinstance(t, dict) and isinstance(t.get("structuredPatch"), list):
            for h in t["structuredPatch"]:
                for x in (h.get("lines") or []) if isinstance(h, dict) else []:
                    if str(x).startswith("+"):
                        w["a"] += 1
                    elif str(x).startswith("-"):
                        w["d"] += 1
            if not t["structuredPatch"] and t.get("type") == "create" and isinstance(t.get("content"), str) and t["content"]:
                w["a"] += len(t["content"].rstrip("\n").split("\n"))
            p = str(t.get("filePath") or "")
            if p and p not in w["f"] and len(w["f"]) < 200:
                w["f"].append(p)
            continue
        if o.get("isMeta") or o.get("isCompactSummary"):
            continue
        m = o.get("message")
        x = text_of(m.get("content") if isinstance(m, dict) else None).strip()
        if x and not NOT_PROMPT.match(x):
            w = {"n": 1, "a": 0, "d": 0, "f": [], "q": x[:240], "at": o.get("timestamp") or ""}
    return w
UUID = re.compile(r"^[0-9a-fA-F-]{36}$")
targets = []
own = {}
for pid in pids:
    try:
        with open(os.path.join(os.path.expanduser("~/.claude/sessions"), pid + ".json")) as f:
            o = json.load(f)
        sid = o.get("sessionId") if isinstance(o, dict) and str(o.get("pid")) == pid else None
        if isinstance(sid, str) and UUID.match(sid):
            own[pid] = sid.lower()
    except Exception:
        pass
for pid, cid, off, d in hints:
    if pid in pids and UUID.match(cid) and own.get(pid, cid) == cid:
        targets.append((pid, cid, off, d))
for pid, sid in own.items():
    if not any(t[0] == pid and t[1] == sid for t in targets):
        targets.append((pid, sid, 0, ""))
print("@@TX")
for pid, cid, off, d in targets:
    p = ""
    for cand in ([os.path.join(root, d, cid + ".jsonl")] if re.match(r"^[A-Za-z0-9_-][A-Za-z0-9._-]*$", d) else []) + ([os.path.join(proj(pid), cid + ".jsonl")] if proj(pid) else []):
        if os.path.isfile(cand):
            p = cand
            break
    if not p:
        g = glob.glob(os.path.join(root, "*", cid + ".jsonl"))
        p = g[0] if g else ""
    if not p:
        print(json.dumps({"id": cid, "missing": 1}))
        continue
    try:
        st = os.stat(p)
        o = {"id": cid, "pid": int(pid), "dir": os.path.basename(os.path.dirname(p)), "size": st.st_size, "mtime": int(st.st_mtime)}
        if off > 0 and off == st.st_size:
            o["same"] = 1
        else:
            with open(p, "rb") as fh:
                o["last"] = tail(fh, st.st_size)
                o.update(titles(fh, st.st_size, off))
                o["w"] = turn(fh, st.st_size, off)
            o["off"] = st.st_size
        print(json.dumps(o))
    except Exception as e:
        print(json.dumps({"id": cid, "error": str(e)[:120]}))
`;

/** hints: [{ pid, id, offset, dir }] (the conversation each Claude process ran last round) */
function buildStateScript({ hints = [] } = {}) {
  const hintText = hints
    .filter((h) => h && Number(h.pid) > 0 && P.isUuid(h.id))
    .map((h) => [Math.trunc(Number(h.pid)), h.id, Math.max(0, Math.trunc(Number(h.offset) || 0)), String(h.dir || '').replace(/[^A-Za-z0-9._-]/g, '')].join('\t'))
    .join('\n');
  const py = Buffer.from(STATE_PY, 'utf8').toString('base64');
  const jsonlCmd = [
    'if [ -n "$CL" ] && command -v python3 >/dev/null 2>&1; then',
    '  HINTS=' + P.shSingleQuote(hintText),
    // one interpreter for both programs (starting it costs more than they do); -I -S: only the standard library
    '  python3 -I -S -c "import sys,base64',
    'try: exec(base64.b64decode(\'' + py + '\'),{})',
    'except Exception: pass',
    'print(\'@@PIDS\')',
    'sys.argv[1:]=sys.argv[2:]',
    'exec(base64.b64decode(\'' + Buffer.from(P.PIDS_PY, 'utf8').toString('base64') + '\'),{})" "$HINTS" $CL 2>/dev/null',
    'fi',
  ].join('\n');
  return R.buildSnapshotScript({ screenHistory: SCREEN_LINES, screenLines: SCREEN_LINES, screenCols: SCREEN_COLS, paneCommands: true, jsonlCmd, pidsCmd: '' });
}

/** -> { ok, snapshot, screens: Map name -> lines, tx: Map conversation id -> record } */
function parseStateOutput(text) {
  const snapshot = R.parseSnapshot(text);
  const tx = new Map();
  for (const line of (snapshot.extra && snapshot.extra.TX) || []) {
    const l = line.trim();
    if (!l.startsWith('{')) continue;
    try {
      const o = JSON.parse(l);
      if (o && P.isUuid(o.id)) tx.set(String(o.id).toLowerCase(), o);
    } catch {}
  }
  return { ok: snapshot.ok, snapshot, screens: snapshot.screens || new Map(), tx };
}

/** route selector status of a node -> down when every known route failed its last probes */
function routeLooksDown(status, failStreak = 2) {
  const c = status && Array.isArray(status.candidates) ? status.candidates : [];
  if (!c.length) return false;
  return c.every((x) => Number(x.samples) > 0 && Number(x.consecFails) >= failStreak);
}

// ---------------------------------------------------------------------------------------------------------
// Diffing (pure): published signatures vs the current list
// ---------------------------------------------------------------------------------------------------------
function diffSessions(prevSigs, list) {
  const nextSigs = new Map();
  const upserts = [];
  for (const s of list) {
    const sig = JSON.stringify(s);
    nextSigs.set(s.key, sig);
    if (prevSigs.get(s.key) !== sig) upserts.push(s);
  }
  const removed = [];
  for (const k of prevSigs.keys()) if (!nextSigs.has(k)) removed.push(k);
  return { upserts, removed, nextSigs };
}

// ---------------------------------------------------------------------------------------------------------
// Notifications (pure parts)
// ---------------------------------------------------------------------------------------------------------
function normalizeSettings(o) {
  const s = { ...DEFAULT_SETTINGS };
  if (o && typeof o === 'object') {
    for (const k of Object.keys(DEFAULT_SETTINGS)) if (typeof o[k] === 'boolean') s[k] = o[k];
  }
  return s;
}

/**
 * events: [{ key, kind: 'asking'|'done', looking, ... }] -> the ones to notify now; lastSent (Map
 * "key|kind" -> ms) is updated. Off in the settings, looked at, or the same session/kind within 30 s: no.
 */
function decideNotifications(events, { settings = DEFAULT_SETTINGS, lastSent = new Map(), now = Date.now(), minGapMs = NOTIFY_MIN_GAP_MS } = {}) {
  const out = [];
  const taken = new Set();
  for (const ev of events || []) {
    if (!ev || !ev.key) continue;
    if (ev.kind !== 'asking' && ev.kind !== 'done') continue;
    if (ev.kind === 'asking' && !settings.notifyAsking) continue;
    if (ev.kind === 'done' && !settings.notifyDone) continue;
    if (ev.looking || ev.muted) continue;
    const k = ev.key + '|' + ev.kind;
    if (taken.has(k)) continue;
    if (lastSent.has(k) && now - lastSent.get(k) < minGapMs) continue;
    taken.add(k);
    out.push(ev);
  }
  for (const ev of out) lastSent.set(ev.key + '|' + ev.kind, now);
  return out;
}

/** What Claude said last, as one plain line for a notification */
function lastWords(tx) {
  const r = tx && Array.isArray(tx.last) ? tx.last.find((x) => x && x.t === 'assistant' && x.y) : null;
  if (!r) return '';
  return cleanTitle(String(r.y).replace(/```[\s\S]*?(?:```|$)/g, ' ').replace(/^[#>\-*\s]+/gm, '').replace(/[*`]+/g, '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1'), 160);
}

function tabUrl(port, tabId) {
  return 'http://localhost:' + port + '/' + (tabId ? '?tab=' + encodeURIComponent(tabId) : '');
}

/** a burst of events -> one notification { title, subtitle, message, url, group } */
function buildNotification(events, { port = 3080 } = {}) {
  const list = (events || []).filter(Boolean);
  if (!list.length) return null;
  const name = (e) => e.title || e.session || '会话';
  if (list.length === 1) {
    const e = list[0];
    return {
      title: e.kind === 'asking' ? 'Claude 等你确认' : 'Claude 已完成',
      subtitle: e.nodeBadge || '',
      message: cleanTitle(name(e), 80) + (e.kind === 'asking' && e.question ? '：' + cleanTitle(e.question, 80) : e.kind === 'done' && e.said ? '：' + cleanTitle(e.said, 80) : ''),
      url: tabUrl(port, e.tabId),
      group: 'takt-' + String(e.key).replace(/[^A-Za-z0-9_-]/g, '_'),
    };
  }
  const asking = list.filter((e) => e.kind === 'asking');
  const parts = [];
  if (asking.length) parts.push(asking.length + ' 个等你确认');
  if (list.length - asking.length) parts.push((list.length - asking.length) + ' 个已完成');
  const first = asking[0] || list[0];
  return {
    title: 'Claude：' + parts.join('，'),
    subtitle: '',
    message: list.slice(0, 4).map((e) => cleanTitle(name(e), 30)).join('、') + (list.length > 4 ? ' …' : ''),
    url: tabUrl(port, first.tabId),
    group: 'takt-batch',
  };
}

function appleScriptString(s) {
  return '"' + String(s == null ? '' : s).replace(CTRL_RE, ' ').replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
}

// terminal-notifier / notify-send read a leading "-" as an option
function plainArg(s) {
  return String(s == null ? '' : s).replace(CTRL_RE, ' ').replace(/^[-[]/, ' $&');
}

/** -> { cmd, args } run with execFile (no shell), or null when this machine has no way to notify */
function buildNotifyCommand(note, { platform = process.platform, which = () => '', sound = false } = {}) {
  if (!note) return null;
  if (platform === 'darwin') {
    const tn = which('terminal-notifier');
    if (tn) {
      const args = ['-title', plainArg(note.title), '-message', plainArg(note.message || ' '), '-group', plainArg(note.group || 'takt')];
      if (note.subtitle) args.push('-subtitle', plainArg(note.subtitle));
      if (note.url) args.push('-open', note.url);
      if (sound) args.push('-sound', 'default');
      return { cmd: tn, args };
    }
    const osa = which('osascript');
    if (!osa) return null;
    let script = 'display notification ' + appleScriptString(note.message || ' ') + ' with title ' + appleScriptString(note.title);
    if (note.subtitle) script += ' subtitle ' + appleScriptString(note.subtitle);
    if (sound) script += ' sound name "Glass"';
    return { cmd: osa, args: ['-e', script] };
  }
  if (platform === 'linux') {
    const ns = which('notify-send');
    if (!ns) return null;
    const args = ['-a', 'TAKT'];
    if (sound) args.push('-h', 'string:sound-name:message-new-instant');
    args.push('--', plainArg(note.subtitle ? note.title + ' · ' + note.subtitle : note.title), plainArg(note.message || ''));
    return { cmd: ns, args };
  }
  return null;
}

function makeWhich({ extraDirs = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'], ttlMs = 5 * 60 * 1000 } = {}) {
  const cache = new Map();
  return (bin) => {
    const hit = cache.get(bin);
    if (hit && Date.now() - hit.at < ttlMs) return hit.path;
    let found = '';
    const dirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean).concat(extraDirs);
    for (const d of dirs) {
      const p = path.join(d, bin);
      try {
        fs.accessSync(p, fs.constants.X_OK);
        found = p;
        break;
      } catch {}
    }
    cache.set(bin, { path: found, at: Date.now() });
    return found;
  };
}

// ---------------------------------------------------------------------------------------------------------
// The feed (I/O)
// ---------------------------------------------------------------------------------------------------------
function optsFor(sshOpts, target) {
  const o = typeof sshOpts === 'function' ? sshOpts(target) : sshOpts;
  return Array.isArray(o) ? o : [];
}

function defaultTmuxNameOf(tabId) {
  return 'takt_' + (String(tabId || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 28) || 'main');
}

function createSessionState({
  loadNodes,
  runCmd,
  sshOpts = [],
  routeStatus = () => [],
  openTabsOnNode = () => [],
  aliasEntries = () => [],
  tmuxNameOf = defaultTmuxNameOf,
  userTitleFor = () => '',
  reaper = null,
  settingsFile = '',
  port = 3080,
  platform = process.platform,
  which = makeWhich(),
  notifyExec = (cmd, args, cb) => execFile(cmd, args, { timeout: 10000 }, cb),
  sendJson,
  readJsonBody,
  // optional: the lines of a screen that asks -> the question with its options (tmux-bridge.js), to answer it from a list
  readAsk = null,
  // optional: after each round, ({ nodeId, sessions, uiOpen }) with the sessions Claude runs in (chat-preload.js)
  onRound = null,
  tickMs = 1000,
  coalesceMs = COALESCE_MS,
  log = (msg) => console.log('[session-state] ' + msg),
} = {}) {
  const nodes = new Map(); // nodeId -> { inflight, lastStart, fails, online, error, down, at, badge }
  const entries = new Map(); // "<nodeId>/<session>" -> entry
  const txCache = new Map(); // "<nodeId>|<conversation id>" -> mergeTx() result
  const notedLast = new Map(); // like lastSent, for the "note" event
  const clients = new Map(); // UI clientId -> { tabId, nodeId, visible, at }
  const sse = new Set();
  const lastSent = new Map();
  let published = new Map();
  let publishedNodes = '';
  let pendingNotes = [];
  let noteTimer = null;
  let timer = null;
  let keepAlive = null;
  const muted = new Set(); // conversation ids (session keys without one)
  let settings = loadSettings();
  let warnedNoNotifier = false;

  function loadSettings() {
    if (!settingsFile) return normalizeSettings(null);
    try {
      const o = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
      for (const id of Array.isArray(o.muted) ? o.muted : []) muted.add(String(id));
      return normalizeSettings(o);
    } catch {
      return normalizeSettings(null);
    }
  }

  function saveSettings(patch) {
    settings = normalizeSettings({ ...settings, ...(patch || {}) });
    if (settingsFile) {
      try {
        fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
        const tmp = settingsFile + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify({ ...settings, muted: Array.from(muted) }, null, 2) + '\n');
        fs.renameSync(tmp, settingsFile);
      } catch (err) {
        log('cannot save settings: ' + (err && err.message));
      }
    }
    return settings;
  }

  function enabledNodes() {
    let list = [];
    try { list = loadNodes() || []; } catch {}
    return list.filter((n) => n && n.id && n.enabled !== false && n.sshHost);
  }

  function nodeState(id) {
    if (!nodes.has(id)) nodes.set(id, { inflight: false, lastStart: 0, fails: 0, online: null, error: '', down: false, at: 0, badge: id });
    return nodes.get(id);
  }

  // ----- UI clients --------------------------------------------------------------------------------------
  function liveClients() {
    const now = Date.now();
    const out = [];
    for (const [id, c] of clients) {
      if (now - c.at > UI_CLIENT_TTL_MS) clients.delete(id);
      else out.push(c);
    }
    return out;
  }

  function anyUiVisible() {
    return liveClients().some((c) => c.visible);
  }

  function tabMatches(entry, tabId, nodeId) {
    if (!tabId) return false;
    if (nodeId && entry.nodeId !== nodeId) return false;
    if (entry.tabIds.includes(tabId)) return true;
    let name = '';
    try { name = tmuxNameOf(tabId); } catch {}
    return name === entry.name;
  }

  function isLooking(entry) {
    return liveClients().some((c) => c.visible && tabMatches(entry, c.tabId, c.nodeId));
  }

  // ----- rounds ------------------------------------------------------------------------------------------
  function hintsFor(nodeId) {
    const out = [];
    for (const e of entries.values()) {
      if (e.nodeId !== nodeId || !e.claudePid || !e.conversationId) continue;
      const c = txCache.get(nodeId + '|' + e.conversationId);
      out.push({ pid: e.claudePid, id: e.conversationId, offset: c && c.offset ? c.offset : 0, dir: c && c.dir ? c.dir : '' });
    }
    return out;
  }

  function nodeHot(nodeId) {
    for (const e of entries.values()) {
      if (e.nodeId !== nodeId) continue;
      if (e.sm.state === 'working' || e.sm.state === 'asking' || e.sm.pending) return true;
    }
    return false;
  }

  function intervalFor(node) {
    const ns = nodeState(node.id);
    if (ns.fails >= OFFLINE_AFTER_FAILS) return Math.min(60000, COLD_MS * 2 ** Math.min(3, ns.fails - OFFLINE_AFTER_FAILS));
    return anyUiVisible() ? HOT_MS : nodeHot(node.id) ? AWAY_MS : COLD_MS;
  }

  function setNodeOffline(nodeId, why) {
    const ns = nodeState(nodeId);
    ns.online = false;
    ns.error = why;
    const now = Date.now();
    for (const e of entries.values()) {
      if (e.nodeId !== nodeId || e.sm.state === 'offline') continue;
      e.sm = { ...e.sm, state: 'offline', since: now, pending: null };
    }
  }

  async function round(node) {
    const ns = nodeState(node.id);
    if (ns.inflight) return;
    ns.badge = node.badge || node.id;
    ns.inflight = true;
    ns.lastStart = Date.now();
    try {
      const script = buildStateScript({ hints: hintsFor(node.id) });
      const r = await runCmd('ssh', [...optsFor(sshOpts, node), node.sshHost, 'sh -c ' + P.shSingleQuote(script)], ROUND_TIMEOUT_MS);
      const parsed = parseStateOutput((r && r.stdout) || '');
      if (!parsed.ok) {
        ns.fails += 1;
        const why = (String((r && r.stderr) || '').trim().split('\n').pop() || 'SSH 失败').slice(0, 200);
        if (ns.fails >= OFFLINE_AFTER_FAILS) setNodeOffline(node.id, why);
        return;
      }
      ns.fails = 0;
      ns.online = true;
      ns.error = parsed.snapshot.tmuxAvailable ? '' : '节点上没有 tmux';
      ns.at = Date.now();
      applyRound(node, parsed);
      if (typeof onRound === 'function') {
        const sessions = Array.from(entries.values())
          .filter((e) => e.nodeId === node.id && e.claudePid && e.conversationId)
          .map((e) => {
            const tx = txCache.get(node.id + '|' + e.conversationId);
            return { tabIds: e.tabIds, conversationId: e.conversationId, cwd: e.cwd, title: e.title, state: e.sm.state, size: (tx && tx.size) || 0, mtime: (tx && tx.mtime) || 0 };
          });
        try { Promise.resolve(onRound({ nodeId: node.id, sessions, uiOpen: liveClients().length > 0 })).catch(() => {}); } catch {}
      }
      if (reaper && typeof reaper.ingest === 'function') {
        try { reaper.ingest(node.id, parsed.snapshot); } catch {}
      }
    } catch (err) {
      ns.fails += 1;
      if (ns.fails >= OFFLINE_AFTER_FAILS) setNodeOffline(node.id, String((err && err.message) || err).slice(0, 200));
    } finally {
      ns.inflight = false;
      publish();
    }
  }

  function tabIdsFor(name, openTabs, aliases) {
    const ids = [];
    for (const t of openTabs) if (t && t.tmux === name && t.tabId && !ids.includes(t.tabId)) ids.push(t.tabId);
    for (const [tabId, tmux] of aliases) if (tmux === name && tabId && !ids.includes(tabId)) ids.push(tabId);
    return ids;
  }

  function applyRound(node, parsed) {
    const now = Date.now();
    const snap = parsed.snapshot;
    let openTabs = [];
    let aliases = [];
    try { openTabs = openTabsOnNode(node.id) || []; } catch {}
    try { aliases = aliasEntries() || []; } catch {}
    const seen = new Set();
    for (const s of snap.sessions) {
      const key = node.id + '/' + s.name;
      seen.add(key);
      const prev = entries.get(key);
      const claude = s.claude || null;
      let conv = (claude && claude.conversationId) || '';
      if (!conv && claude && prev && prev.claudePid === claude.pid && prev.conversationId) {
        // same Claude process as last round: keep the conversation it was resolved to (the reaper gets it too)
        conv = prev.conversationId;
        claude.conversationId = conv;
        claude.conversationSource = 'previous';
        if (Array.isArray(snap.runningConversations) && !snap.runningConversations.includes(conv)) snap.runningConversations.push(conv);
      }
      let tx = null;
      if (conv) {
        const ck = node.id + '|' + conv;
        const line = parsed.tx.get(conv);
        tx = line ? mergeTx(txCache.get(ck), line) : txCache.get(ck) || null;
        if (tx) txCache.set(ck, tx);
        else txCache.delete(ck);
      }
      const pf = (claude && claude.pidFile) || null;
      const obs = classifySession({ hasClaude: Boolean(claude), screen: parsed.screens.get(s.name) || [], transcript: tx, nowSec: snap.now, pidFile: pf });
      const tabIds = tabIdsFor(s.name, openTabs, aliases);
      const entry = prev ? { ...prev } : { key, nodeId: node.id, name: s.name, sm: null, ask: null };
      entry.tabIds = tabIds;
      entry.claudePid = claude ? claude.pid : 0;
      entry.conversationId = conv;
      entry.attached = Number(s.attached) || 0;
      entry.cwd = (claude && claude.cwd) || s.cwd || '';
      entry.paneCommand = s.paneCommand || '';
      if (obs.state === 'asking') entry.ask = askOf(obs, parsed.screens.get(s.name));
      else if (obs.state !== 'unknown') entry.ask = null;
      let userTitle = '';
      try { userTitle = userTitleFor({ nodeId: node.id, conversationId: conv, tabIds, session: s.name }) || ''; } catch {}
      const live = liveName(pf);
      const t = conv || userTitle
        ? chooseTitle({
          userTitle,
          customTitle: (tx && tx.customTitle) || live.custom,
          aiTitle: live.ai || (tx && tx.aiTitle),
          summary: tx && tx.summary,
          prompts: tx && tx.prompts,
          id: conv,
        })
        : { title: '', source: '' };
      entry.title = t.title;
      entry.titleSource = t.source;
      const looking = isLooking(entry);
      // back from offline: start over from what we see (no "done" for a turn that ended while we were away)
      const prevSm = entry.sm && entry.sm.state === 'offline' ? { ...entry.sm, state: 'unknown' } : entry.sm;
      const { next, events } = advance(prevSm, obs, now, { looking });
      entry.sm = next;
      entries.set(key, entry);
      for (const kind of events) queueNote({ kind, entry, looking });
    }
    for (const [key, e] of entries) {
      if (e.nodeId === node.id && !seen.has(key)) entries.delete(key);
    }
    // forget transcripts no session follows any more
    const live = new Set();
    for (const e of entries.values()) if (e.nodeId === node.id && e.conversationId) live.add(node.id + '|' + e.conversationId);
    for (const k of txCache.keys()) if (k.startsWith(node.id + '|') && !live.has(k)) txCache.delete(k);
  }

  function askOf(obs, screen) {
    let full = null;
    try { full = readAsk && readAsk(screen || []); } catch {}
    return full ? { ...(obs.ask || {}), ...full } : obs.ask || null;
  }

  async function tick() {
    const list = enabledNodes();
    const ids = new Set(list.map((n) => n.id));
    let changed = false;
    for (const [key, e] of entries) {
      if (!ids.has(e.nodeId)) {
        entries.delete(key);
        changed = true;
      }
    }
    for (const id of nodes.keys()) if (!ids.has(id)) nodes.delete(id);
    const now = Date.now();
    const due = list.filter((n) => {
      const ns = nodeState(n.id);
      ns.badge = n.badge || n.id;
      return !ns.inflight && now - ns.lastStart >= intervalFor(n);
    });
    if (due.length) {
      let statuses = [];
      try { statuses = routeStatus() || []; } catch {}
      const byId = new Map(statuses.filter(Boolean).map((s) => [s.nodeId, s]));
      for (const n of due) {
        const ns = nodeState(n.id);
        if (routeLooksDown(byId.get(n.id))) {
          ns.lastStart = now;
          if (!ns.down) {
            ns.down = true;
            setNodeOffline(n.id, '线路不通');
            changed = true;
          }
          continue;
        }
        ns.down = false;
        round(n).catch(() => {});
      }
    }
    if (changed) publish();
  }

  // ----- public view -------------------------------------------------------------------------------------
  function pub(e) {
    const ns = nodes.get(e.nodeId);
    return {
      key: e.key,
      nodeId: e.nodeId,
      nodeBadge: (ns && ns.badge) || e.nodeId,
      session: e.name,
      tabIds: e.tabIds,
      state: e.sm.state,
      dot: dotState(e.sm),
      since: e.sm.since,
      unread: Boolean(e.sm.unread),
      doneAt: e.sm.doneAt || 0,
      title: e.title,
      titleSource: e.titleSource,
      conversationId: e.conversationId,
      attached: e.attached,
      paneCommand: e.paneCommand,
      cwd: e.cwd,
      ask: e.ask || null,
      ...describeTurn(txCache.get(e.nodeId + '|' + e.conversationId), e.sm.state),
      muted: isMuted(e),
    };
  }

  const isMuted = (e) => muted.has(e.conversationId || e.key) || muted.has(e.key);

  function setMuted(id, on) {
    if (!id || id.length > 200) return;
    if (on) {
      while (muted.size >= 500) muted.delete(muted.values().next().value);
      muted.add(id);
    } else {
      // also by its other name: muted before its conversation was known
      for (const e of entries.values()) if (e.conversationId === id) muted.delete(e.key);
      muted.delete(id);
    }
    saveSettings();
    publish();
  }

  function nodesView() {
    return Array.from(nodes.entries()).map(([id, ns]) => ({ id, badge: ns.badge || id, online: ns.online, error: ns.error, at: ns.at }));
  }

  function snapshot() {
    const sessions = Array.from(entries.values()).map(pub).sort((a, b) => a.key.localeCompare(b.key));
    return { sessions, nodes: nodesView(), settings, needsYou: sessions.filter((s) => s.dot === 'asking' || s.dot === 'done').length, serverNow: Date.now() };
  }

  function sseWrite(res, event, data) {
    try { res.write('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n'); } catch {}
  }

  function publish() {
    const snap = snapshot();
    const { upserts, removed, nextSigs } = diffSessions(published, snap.sessions);
    published = nextSigs;
    const nodesSig = JSON.stringify(snap.nodes.map((n) => [n.id, n.online, n.error]));
    const nodesChanged = nodesSig !== publishedNodes;
    publishedNodes = nodesSig;
    if (!upserts.length && !removed.length && !nodesChanged) return;
    const msg = { upserts, removed, needsYou: snap.needsYou };
    if (nodesChanged) msg.nodes = snap.nodes;
    for (const res of sse) sseWrite(res, 'change', msg);
  }

  // ----- notifications -----------------------------------------------------------------------------------
  function queueNote({ kind, entry, looking }) {
    pendingNotes.push({
      kind,
      key: entry.key,
      looking,
      title: entry.title,
      session: entry.name,
      nodeBadge: (nodes.get(entry.nodeId) || {}).badge || entry.nodeId,
      tabId: entry.tabIds[0] || '',
      question: entry.ask && entry.ask.question,
      said: kind === 'done' ? lastWords(txCache.get(entry.nodeId + '|' + entry.conversationId)) : '',
      muted: isMuted(entry),
    });
    if (!noteTimer) {
      noteTimer = setTimeout(flushNotes, coalesceMs);
      if (noteTimer.unref) noteTimer.unref();
    }
  }

  function flushNotes() {
    noteTimer = null;
    const batch = pendingNotes;
    pendingNotes = [];
    // still true now? (answered in a terminal meanwhile, or the tab got looked at)
    const current = batch.filter((ev) => {
      const e = entries.get(ev.key);
      if (!e) return false;
      if (ev.kind === 'asking') return e.sm.state === 'asking' && !isLooking(e);
      return e.sm.state === 'idle' && e.sm.unread;
    });
    // the phones choose for themselves what they want to hear about
    const noted = sse.size ? decideNotifications(current, { lastSent: notedLast }) : [];
    if (noted.length) {
      const events = noted.map(({ kind, key, title, session, nodeBadge, tabId, question, said }) => ({ kind, key, title, session, nodeBadge, tabId, question: question || '', said }));
      const needsYou = snapshot().needsYou;
      for (const res of sse) sseWrite(res, 'note', { events, needsYou });
    }
    const send = decideNotifications(current, { settings, lastSent });
    if (!send.length) return null;
    const note = buildNotification(send, { port });
    const cmd = buildNotifyCommand(note, { platform, which, sound: settings.sound });
    if (!cmd) {
      if (!warnedNoNotifier) log('no notifier on this machine (terminal-notifier / osascript / notify-send): notifications skipped');
      warnedNoNotifier = true;
      return null;
    }
    try {
      notifyExec(cmd.cmd, cmd.args, (err) => {
        if (err) log('notify failed: ' + String(err.message || err).split('\n')[0]);
      });
    } catch (err) {
      log('notify failed: ' + (err && err.message));
    }
    return cmd;
  }

  // ----- from the UI -------------------------------------------------------------------------------------
  function markViewed({ tabId = '', session = '', nodeId = '' } = {}) {
    let n = 0;
    for (const e of entries.values()) {
      const hit = (session && e.name === session && (!nodeId || e.nodeId === nodeId)) || tabMatches(e, tabId, nodeId);
      if (hit && e.sm.unread) {
        e.sm = { ...e.sm, unread: false };
        n += 1;
      }
    }
    if (n) publish();
    return n;
  }

  function noteFocus({ clientId = '', tabId = '', nodeId = '', visible = false } = {}) {
    const id = String(clientId || '').slice(0, 64);
    if (!id) return;
    const wasVisible = anyUiVisible();
    clients.set(id, { tabId: String(tabId || ''), nodeId: String(nodeId || ''), visible: Boolean(visible), at: Date.now() });
    if (visible && tabId) markViewed({ tabId, nodeId });
    // the page came to the front: refresh soon instead of waiting for the slow cadence
    if (visible && !wasVisible) {
      for (const ns of nodes.values()) ns.lastStart = Math.min(ns.lastStart, Date.now() - HOT_MS);
    }
  }

  // a TAKT rename (POST /api/sessions/rename): show it right away, the next round confirms it
  function noteRename(id, title) {
    const t = cleanTitle(title);
    if (!id || !t) return;
    let n = 0;
    for (const e of entries.values()) {
      if (e.conversationId === id || tabMatches(e, id, '')) {
        e.title = t;
        e.titleSource = 'user';
        n += 1;
      }
    }
    if (n) publish();
  }

  // ----- HTTP --------------------------------------------------------------------------------------------
  async function handleHttp(req, res, u) {
    const p = u.pathname;
    if (p === '/api/session-state' && req.method === 'GET') {
      sendJson(res, 200, { ok: true, ...snapshot() });
      return true;
    }
    if (p === '/api/session-state/stream' && req.method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.write('retry: 3000\n\n');
      sseWrite(res, 'snapshot', snapshot());
      sse.add(res);
      req.on('close', () => sse.delete(res));
      return true;
    }
    if (p === '/api/session-state/settings' && req.method === 'GET') {
      sendJson(res, 200, { ok: true, settings });
      return true;
    }
    if (p === '/api/session-state/settings' && req.method === 'POST') {
      const body = (await readJsonBody(req)) || {};
      sendJson(res, 200, { ok: true, settings: saveSettings(body) });
      for (const r of sse) sseWrite(r, 'settings', settings);
      return true;
    }
    if (p === '/api/session-state/viewed' && req.method === 'POST') {
      const body = (await readJsonBody(req)) || {};
      const n = markViewed({ tabId: String(body.tabId || ''), session: String(body.session || ''), nodeId: String(body.nodeId || '') });
      sendJson(res, 200, { ok: true, cleared: n });
      return true;
    }
    if (p === '/api/session-state/mute' && req.method === 'POST') {
      const body = (await readJsonBody(req)) || {};
      setMuted(String(body.id || ''), body.muted === true);
      sendJson(res, 200, { ok: true });
      return true;
    }
    if (p === '/api/ui/focus' && req.method === 'POST') {
      const body = (await readJsonBody(req)) || {};
      noteFocus({ clientId: body.clientId, tabId: body.tabId, nodeId: body.nodeId, visible: body.visible === true });
      sendJson(res, 200, { ok: true });
      return true;
    }
    if (p.startsWith('/api/session-state') || p === '/api/ui/focus') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' });
      return true;
    }
    return false;
  }

  function start() {
    if (timer) return api;
    timer = setInterval(() => { tick().catch(() => {}); }, tickMs);
    if (timer.unref) timer.unref();
    keepAlive = setInterval(() => {
      for (const res of sse) {
        try { res.write(': ka\n\n'); } catch {}
      }
    }, 20000);
    if (keepAlive.unref) keepAlive.unref();
    return api;
  }

  function stop() {
    if (timer) clearInterval(timer);
    if (keepAlive) clearInterval(keepAlive);
    if (noteTimer) clearTimeout(noteTimer);
    timer = null;
    keepAlive = null;
    noteTimer = null;
    for (const res of sse) {
      try { res.end(); } catch {}
    }
    sse.clear();
  }

  const api = {
    start,
    stop,
    tick,
    round,
    handleHttp,
    snapshot,
    markViewed,
    noteFocus,
    noteRename,
    entry: (key) => entries.get(key) || null,
    /** Something was just done there: look again now instead of at the next interval */
    lookSoon: (nodeId) => { if (nodes.has(nodeId)) nodes.get(nodeId).lastStart = 0; },
    flushNotes,
    getSettings: () => settings,
    setSettings: saveSettings,
  };
  return api;
}

module.exports = {
  createSessionState,
  // pure helpers (tests)
  classifyScreen,
  findInputBox,
  transcriptSignal,
  classifySession,
  advance,
  dotState,
  needsYou,
  isRealUserPrompt,
  cleanTitle,
  chooseTitle,
  liveName,
  mergeTx,
  mergeTurn,
  describeTurn,
  STATE_PY,
  buildStateScript,
  parseStateOutput,
  routeLooksDown,
  diffSessions,
  normalizeSettings,
  decideNotifications,
  lastWords,
  buildNotification,
  appleScriptString,
  buildNotifyCommand,
  makeWhich,
  SCREEN_LINES,
  SCREEN_COLS,
  DEFAULT_SETTINGS,
  IDLE_CONFIRM_MS,
  HOT_MS,
  AWAY_MS,
  COLD_MS,
};
