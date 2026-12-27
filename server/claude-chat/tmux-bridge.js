'use strict';

const { sshArgsFor } = require('../route-selector');
const { shSingleQuote } = require('./shell-quote');
const { buildComposeCommand, parseComposeResult } = require('./compose-send');

const CLAUDE_SPINNER_LINE_RE = /^\s*[·✢✳✶✻✽∗*]\s+\S[^\n]{0,80}…/;
const CLAUDE_NUMBERED_OPT_RE = /^\s*(❯)?\s*(\d+)\.\s*(?:\[(x| )\]\s*)?(.+?)\s*$/;
const CLAUDE_UNNUMBERED_OPT_RE = /^\s*(❯)\s+(?:\[(x| )\]\s*)?(.+?)\s*$/;
const CLAUDE_STEP_CHIP_RE = /[☐✔☒]\s+[^\s☐✔☒]+/g;
const CLAUDE_HINT_LINE_RE = /^(Enter to |↑\/↓|Tab\/Arrow|Esc to cancel)/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function stripAnsiCodes(str) {
  return String(str || '').replace(/\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][A-Z0-9]|\r/g, '');
}

function isClaudeRuleLine(t) {
  return t.length >= 6 && /^[─━═╌╍┈┉\-]{6,}$/.test(t);
}

function isClaudeBoxEdge(t) {
  return /^[╭╰┌└][─━]/.test(t) || /[─━][╮╯┐┘]$/.test(t);
}

function unframeLine(line) {
  return String(line || '').replace(/^\s*│ ?/, '').replace(/\s*│\s*$/, '');
}

function isBinaryAllowDeny(options) {
  if (options.length < 2) return false;
  const first = options[0].toLowerCase();
  const last = options[options.length - 1].toLowerCase();
  if (!/^yes\b|^allow\b/.test(first) || !/^no\b|^deny\b/.test(last)) return false;
  return options.slice(1, -1).every((o) => /^yes\b|^allow\b/i.test(o));
}

function parseClaudeAsk(screenText) {
  const framedLines = String(screenText || '').split('\n');
  const rawLines = framedLines.map(unframeLine);
  let footerIdx = -1;
  for (let i = rawLines.length - 1; i >= 0; i--) {
    if (/esc to cancel/i.test(rawLines[i])) {
      footerIdx = i;
      break;
    }
  }
  const endIdx = footerIdx >= 0 ? footerIdx : rawLines.length;

  let cursorLine = -1;
  for (let i = endIdx - 1; i >= 0; i--) {
    if (/^\s*❯/.test(rawLines[i])) {
      cursorLine = i;
      break;
    }
  }
  let blockStart = 0;
  const anchor = cursorLine >= 0 ? cursorLine : endIdx - 1;
  const frame = anchor >= 0 ? (framedLines[anchor] || '').match(/^(\s*)│/) : null;
  for (let i = anchor - 1; i >= 0; i--) {
    const r = framedLines[i] || '';
    if (frame) {
      const ind = frame[1].length;
      if (r[ind] === '╭' && !r.slice(0, ind).trim()) {
        blockStart = i + 1;
        break;
      }
    } else if (/^\s*[─━]{20,}\s*$/.test(r)) {
      blockStart = i + 1;
      break;
    }
  }

  const parsed = [];
  let cursorPos = 0;
  for (let i = blockStart; i < endIdx; i++) {
    const nm = rawLines[i].match(CLAUDE_NUMBERED_OPT_RE);
    if (nm) {
      const n = Number(nm[2]);
      if (n === 1 && parsed.length > 0 && parsed[0].numbered) {
        parsed.length = 0;
        cursorPos = 0;
      }
      if (n === parsed.length + 1) {
        if (nm[1]) cursorPos = parsed.length;
        parsed.push({
          row: i,
          label: nm[4],
          numbered: true,
          check: nm[3] === 'x' ? true : nm[3] === ' ' ? false : null,
        });
      }
      continue;
    }
    const um = rawLines[i].match(CLAUDE_UNNUMBERED_OPT_RE);
    if (um && parsed.length === 0) {
      cursorPos = 0;
      parsed.push({ row: i, label: um[3], numbered: false, check: um[2] === 'x' ? true : um[2] === ' ' ? false : null });
      for (let j = i + 1; j < endIdx && parsed.length < 12; j++) {
        const raw = rawLines[j];
        const t = raw.trim();
        if (!t || isClaudeRuleLine(t) || isClaudeBoxEdge(t)) break;
        if (CLAUDE_HINT_LINE_RE.test(t)) break;
        const indent = (raw.match(/^\s*/) || [''])[0].length;
        if (indent < 2 || indent > 5) break;
        const cm = t.match(/^\[(x| )\]\s*(.+)$/);
        parsed.push({ row: j, label: cm ? cm[2] : t, numbered: false, check: cm ? cm[1] === 'x' : null });
      }
      break;
    }
  }

  let options = parsed.map((p) => p.label);
  const numbered = parsed.length > 0 ? parsed[0].numbered : true;
  let checkable = parsed.map((p) => p.check !== null);
  let checked = parsed.map((p) => p.check === true);

  let submitIndex = null;
  if (checkable.some(Boolean)) {
    for (let k = parsed.length - 1; k >= 0; k--) {
      if (!checkable[k] && /^(submit|done|continue|confirm|finish)\b/i.test(options[k])) {
        submitIndex = k;
        break;
      }
    }
    if (submitIndex === null) {
      const lastOptRow = parsed[parsed.length - 1].row;
      for (let r = lastOptRow + 1; r < endIdx; r++) {
        const t = rawLines[r].trim().replace(/^❯\s*/, '');
        if (!t || isClaudeRuleLine(t)) continue;
        if (/^(submit|done|continue|confirm|finish)\b/i.test(t) && t.length < 40) {
          if (/^\s*❯/.test(rawLines[r])) cursorPos = options.length;
          submitIndex = options.length;
          options.push(t);
          checkable.push(false);
          checked.push(false);
          parsed.push({ row: r, label: t, numbered: false, check: null });
          break;
        }
      }
    }
  }

  const descriptions = options.map((_, k) => {
    const start = parsed[k].row + 1;
    const stop = k + 1 < parsed.length ? parsed[k + 1].row : endIdx;
    const parts = [];
    for (let r = start; r < stop; r++) {
      const t = rawLines[r].trim();
      if (!t || isClaudeRuleLine(t) || isClaudeBoxEdge(t)) break;
      if (CLAUDE_HINT_LINE_RE.test(t)) break;
      parts.push(t);
    }
    return parts.join(' ');
  });

  if (options.length === 0) {
    options = ['Allow', 'Deny'];
    descriptions.push('', '');
    checkable = [false, false];
    checked = [false, false];
  }

  const firstOptRow = parsed.length > 0 ? parsed[0].row : endIdx;
  let steps = [];
  const above = [];
  for (let i = firstOptRow - 1; i >= blockStart && above.length < 60; i--) {
    const t = rawLines[i].trimEnd();
    const tt = t.trim();
    if (!blockStart && (isClaudeRuleLine(tt) || isClaudeBoxEdge(tt))) break;
    if (/^[·✢✳✶✻✽●⏺]\s/.test(tt)) break;
    const chips = tt.match(CLAUDE_STEP_CHIP_RE);
    if (chips && chips.length >= 1 && (tt.includes('←') || tt.includes('→') || chips.length >= 2)) {
      steps = chips.map((c) => ({ done: c[0] === '✔' || c[0] === '☒', label: c.slice(1).trim() }));
      break;
    }
    above.unshift(t);
  }

  const nonEmpty = above.filter((l) => l.trim());
  const minIndent = nonEmpty.length ? Math.min(...nonEmpty.map((l) => (l.match(/^\s*/) || [''])[0].length)) : 0;
  const bodyLines = [];
  for (const l of above) {
    const v = l.slice(minIndent);
    if (!v.trim() && (!bodyLines.length || !bodyLines[bodyLines.length - 1].trim())) continue;
    bodyLines.push(v);
  }
  while (bodyLines.length && !bodyLines[bodyLines.length - 1].trim()) bodyLines.pop();
  const title = bodyLines.join('\n') || 'Claude 正在等待你的输入';
  const footer = footerIdx >= 0 ? rawLines.slice(Math.max(0, footerIdx - 1), footerIdx + 1).join(' ') : '';
  const multiSelect = checkable.some(Boolean) || /space to select/i.test(footer);
  const freeTextIndex = options.findIndex((o) => /^(type something|other\b|chat about this)/i.test(o));

  return {
    title,
    options,
    descriptions,
    steps,
    binary: !multiSelect && isBinaryAllowDeny(options),
    multiSelect,
    checkable,
    checked,
    submitIndex,
    freeTextIndex,
    cursorRow: cursorPos,
    numbered,
  };
}

// A slash command's own screen (/status, /config, /model, /resume …): it opens under a "▔▔▔" rule, takes the
// place of the input box and ends with a line of key hints. It is not a question from Claude, so it must not
// be read as one (/effort used to show up as "Allow / Deny").
function isPanelRule(t) {
  return t.length >= 20 && /^▔+$/.test(t);
}

function parseClaudePanel(lines) {
  let top = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (isPanelRule(String(lines[i] || '').trim())) { top = i; break; }
  }
  if (top < 0) return null;
  const below = lines.slice(top + 1);
  if (findInputBox(['', ...below])) return null; // the box is back: that rule is old output
  while (below.length && !below[0].trim()) below.shift();
  while (below.length && !below[below.length - 1].trim()) below.pop();
  if (!below.length) return null;
  const all = below.join('\n');
  // permission prompts and Claude's own questions stay with parseClaudeAsk
  if (/^\s*❯?\s*1\.\s+(?:Yes|Allow)\b/im.test(all) || /^\s*❯?\s*\d+\.\s+(?:Type something|Chat about this)/im.test(all)) return null;
  if (/\bDo you want to\b|\bWould you like to\b/i.test(all)) return null;

  // the hints are the last paragraph, when it names a key
  let hintFrom = below.length;
  for (let i = below.length - 1; i >= Math.max(0, below.length - 3); i--) {
    if (!below[i].trim()) break;
    hintFrom = i;
  }
  let hint = below.slice(hintFrom).map((l) => l.trim()).join(' ');
  if (!/\b(?:esc|enter|space|tab)\b[^·]*\bto\b/i.test(hint)) {
    hint = '';
    hintFrom = below.length;
  }
  const first = below[0].trim();
  const tabs = first.split(/\s{2,}/).filter(Boolean);
  const body = below.slice(1, hintFrom);
  while (body.length && !body[0].trim()) body.shift();
  while (body.length && !body[body.length - 1].trim()) body.pop();
  const indents = body.filter((l) => l.trim()).map((l) => (l.match(/^\s*/) || [''])[0].length);
  const cut = indents.length ? Math.min(...indents) : 0;
  return {
    title: tabs[0] || first,
    tabs: tabs.length > 2 ? tabs.slice(1) : [],
    lines: body.map((l) => l.slice(cut)).slice(0, 80),
    hint,
  };
}

// Claude Code's input box: the "❯" row under a rule line, closed by another rule. In the full-screen
// layout the background-task panel sits below it, so it is searched for well above the last line.
function findInputBox(lines) {
  for (let i = lines.length - 1; i >= Math.max(1, lines.length - 45); i--) {
    if (/^\s*❯/.test(unframeLine(lines[i])) && isClaudeRuleLine(String(lines[i - 1] || '').trim())) {
      let bottom = -1;
      for (let j = i + 1; j < Math.min(lines.length, i + 14); j++) {
        if (isClaudeRuleLine(String(lines[j] || '').trim())) { bottom = j; break; }
      }
      return { top: i - 1, prompt: i, bottom };
    }
  }
  return null;
}

function detectFooterPermissionMode(rawLines) {
  const box = findInputBox(rawLines);
  // the footer is the first lines under the box; without a box, the last lines of the screen
  const bottom = (box && box.bottom >= 0
    ? rawLines.slice(box.bottom + 1, box.bottom + 6)
    : rawLines).filter((l) => l.trim()).slice(box && box.bottom >= 0 ? 0 : -4, box && box.bottom >= 0 ? 3 : undefined).join('\n');
  if (/\bplan mode on\b/i.test(bottom)) return 'plan';
  if (/accept edits on|auto-accept edits/i.test(bottom)) return 'acceptEdits';
  if (/bypass permissions/i.test(bottom)) return 'bypassPermissions';
  if (/auto mode\b|⏵⏵.*auto\b/i.test(bottom)) return 'auto';
  return '';
}

function extractSpinnerActivity(lines) {
  const spinnerAt = findRunningSpinner(lines);
  const from = spinnerAt >= 0 ? spinnerAt : lines.length - 1;
  for (let i = from; i >= Math.max(0, from - 16); i--) {
    const trimmed = String(lines[i] || '').trim();
    if (!trimmed) continue;
    const m = trimmed.match(/^[·✢✳✶✻✽∗*]\s+(.+?)\s*$/);
    if (!m) continue;
    const act = m[1]
      .replace(/\s*\(?\besc to interrupt\b[^)]*\)?$/i, '')
      .replace(/\s*[·•]\s*$/, '')
      .replace(/\s*\([^)]*$/, '') // "(12s · ↓ 1.2k tokens" left over once "esc to interrupt)" is cut
      .trim();
    if (act) return act;
  }
  return '';
}

const CLAUDE_DONE_TURN_RE = /^\s*[✻✽✶✳✢·]\s+(?:Worked|Cooked|Brewed|Baked|Churned|Crunched|Saut[eé]ed|Cogitated|Thought|Simmered|Stewed|Marinated)\s+for\b/i;
const CLAUDE_FOOTER_HINT_RE = /\? for shortcuts|shift\+tab|⏵⏵|bypass permissions|auto-accept edits|plan mode on|new task\?|update installed|\/restart to apply|^esc to interrupt\b/i;
const CLAUDE_TOOL_BULLET_RE = /^\s?[●⏺]\s+(?:Bash|Read|Edit|Write|Update|MultiEdit|Create|Delete|Search|Grep|Glob|LS|List|Agent|Task|Explore|Plan|Skill|Monitor|WebSearch|WebFetch|NotebookEdit|TodoWrite|AskUserQuestion|ExitPlanMode|EnterPlanMode|EnterWorktree|ToolSearch|REPL|Poll|mcp__[\w-]+)\s*\(/i;
const CLAUDE_TOOL_COUNT_RE = /^\s?[●⏺]\s+(?:(?:Read|Wrote|Edited|Updated|Created|Deleted|Searched|Listed|Ran|Called|Fetched|Loaded)\s+\d+\s+|(?:Calling|Running|Reading|Writing|Editing|Updating|Searching|Listing|Fetching|Loading|Polling|Waiting)\b.*…\s*$)/i;
const CLAUDE_TOOL_OUTPUT_RE = /^\s*⎿/;
// Code Mode's one-line summary of a script's tool calls ("Ran 2 shell commands", "Listed 1 directory, wrote
// 3 memories · 1 failed", "Pushed to feat/x, called project-hub 6 times")
const CLAUDE_CODE_MODE_SUMMARY_RE = /^\s{2}(?:(?:Called|Ran|Read|Edited|Wrote|Searched|Listed|Fetched|Loaded|Used|Recalled|Pushed|Pulled|Committed|Created|Updated|Deleted|Saved|Sent|Posted|Opened|Checked|Queried|Polled|Waited|Started|Stopped|Scheduled|Installed|Cloned|Merged|Moved|Copied)\b.*(?:\b(?:times?|commands?|files?|lines?|tools?|director(?:y|ies)|memor(?:y|ies)|tasks?|agents?|messages?|searches|pages?)\b|,|\s·\s\d+\s+failed)|Called\s+[\w-]+)/i;
// the user scrolled Claude Code's full-screen view up: what is on screen is older output
const CLAUDE_SCROLLED_RE = /Jump to bottom|ctrl\+end/i;
const SUMMARY_TAG_RE = /\s+·\s*summary\s*$/i;
const LIVE_PROGRESS_RE = /^\s*(?:Working|Running|Waiting|Polling|Thinking)\b[^\n]{0,40}…/i;

function normalizeForStreamCompare(str) {
  return String(str || '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/(\*\*|__|~~|`)/g, '')
    .replace(/(?:^|\n)[ \t]*[#>]+\s*/g, '\n')
    .replace(/[#>`*_]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function displayWidth(s) {
  let w = 0;
  for (const ch of String(s || '')) {
    const code = ch.codePointAt(0) || 0;
    if (
      code >= 0x1100
      && (
        (code <= 0x115f)
        || (code >= 0x2e80 && code <= 0xa4cf && code !== 0x303f)
        || (code >= 0xac00 && code <= 0xd7a3)
        || (code >= 0xf900 && code <= 0xfaff)
        || (code >= 0xfe10 && code <= 0xfe19)
        || (code >= 0xfe30 && code <= 0xfe6f)
        || (code >= 0xff00 && code <= 0xff60)
        || (code >= 0xffe0 && code <= 0xffe6)
        || code >= 0x1f300
      )
    ) {
      w += 2;
    } else {
      w += 1;
    }
  }
  return w;
}

function isStructuralLine(line) {
  const s = String(line || '');
  if (!s.trim()) return true;
  if (/^ {2,}/.test(s)) return true;
  if (/^(?:[-*+•◦▪‣]|\d+[.)])\s+/.test(s)) return true;
  if (/^(?:#|>\s?|```|~~~|\|)/.test(s)) return true;
  if (/[┌┬┐├┼┤└┴┘│─╭╰╮╯]/.test(s)) return true;
  return false;
}

const LIVE_TASK_NOTICE_RE = /^(?:Agent|Task|Monitor|Workflow|Background (?:command|shell command|agent|task)) ".*" (?:finished|completed|failed|timed out|expired|ended|(?:was )?(?:stopped|killed|cancelled))\b/i;

function extractLiveStreamText(rawScreen) {
  const clean = stripAnsiCodes(rawScreen);
  if (CLAUDE_SCROLLED_RE.test(clean)) return '';
  const lines = clean.split('\n').map((l) => l.trimEnd());
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  if (!lines.length) return '';

  // Find bottom-most empty/input prompt line within the last 12 non-empty lines
  let bodyEnd = lines.length;
  const box = findInputBox(lines);
  if (box) {
    bodyEnd = box.top;
    while (bodyEnd > 0 && !lines[bodyEnd - 1].trim()) bodyEnd -= 1;
  }
  let nonEmptyCount = 0;
  for (let i = lines.length - 1; i >= 0 && nonEmptyCount < 12; i--) {
    const t = lines[i].trim();
    if (!t) continue;
    nonEmptyCount += 1;
    if (box) break;
    if (/^\s*[❯›]\s*$/.test(lines[i])) {
      bodyEnd = i;
      while (bodyEnd > 0) {
        const pt = lines[bodyEnd - 1].trim();
        if (!pt || isClaudeRuleLine(pt) || isClaudeBoxEdge(pt)) bodyEnd -= 1;
        else break;
      }
      break;
    }
  }

  // Everything below the running spinner (todo list, tips, output previews) is not reply prose
  const spinnerAt = findRunningSpinner(lines);
  if (spinnerAt >= 0 && spinnerAt < bodyEnd) bodyEnd = spinnerAt;

  // Strip footer hints, rules, and completed/active spinner rows at the bottom
  while (bodyEnd > 0) {
    const t = lines[bodyEnd - 1].trim();
    if (!t || isClaudeRuleLine(t) || isClaudeBoxEdge(t)) {
      bodyEnd -= 1;
      continue;
    }
    if (CLAUDE_DONE_TURN_RE.test(t)) return '';
    if (CLAUDE_FOOTER_HINT_RE.test(t)) {
      bodyEnd -= 1;
      continue;
    }
    if (/^[·✢✳✶✻✽∗*]\s+/.test(t)) {
      bodyEnd -= 1;
      continue;
    }
    break;
  }

  while (bodyEnd > 0 && !lines[bodyEnd - 1].trim()) bodyEnd -= 1;
  if (bodyEnd <= 0) return '';

  // Locate bottom-most assistant prose bullet without crossing user prompt or previous turn summary
  let bulletIdx = -1;
  for (let i = bodyEnd - 1; i >= 0; i--) {
    const raw = lines[i];
    const t = raw.trim();
    if (/^\s*[❯›]\s+\S/.test(raw)) return '';
    if (CLAUDE_DONE_TURN_RE.test(t)) return '';
    if (/^\s?[●⏺]\s+(.+)$/.test(raw)) {
      bulletIdx = i;
      break;
    }
  }
  if (bulletIdx < 0) return '';

  const bulletLine = lines[bulletIdx];
  if (CLAUDE_TOOL_BULLET_RE.test(bulletLine) || CLAUDE_TOOL_COUNT_RE.test(bulletLine)) {
    return '';
  }

  for (let i = bulletIdx + 1; i < bodyEnd; i++) {
    const line = lines[i];
    if (CLAUDE_TOOL_OUTPUT_RE.test(line) || CLAUDE_CODE_MODE_SUMMARY_RE.test(line)) {
      return '';
    }
  }

  const rawBlock = [bulletLine.replace(/^\s?[●⏺]\s+/, '').replace(SUMMARY_TAG_RE, '')];
  for (let i = bulletIdx + 1; i < bodyEnd; i++) {
    if (/^\s*·\s*summary\s*$/i.test(lines[i])) continue; // the tag Claude Code puts under a progress note
    rawBlock.push(lines[i].replace(/^ {1,2}/, '').replace(SUMMARY_TAG_RE, ''));
  }
  while (rawBlock.length && !rawBlock[rawBlock.length - 1].trim()) rawBlock.pop();
  if (!rawBlock.length) return '';

  // Claude Code's own notices about background work are not Claude's words
  if (LIVE_TASK_NOTICE_RE.test(rawBlock.join(' '))) return '';

  // a running tool's progress line ("Working · 34s… (ctrl+b twice to run in background)") is not prose
  if (LIVE_PROGRESS_RE.test(rawBlock[0]) || /\(ctrl\+b\b/i.test(rawBlock.join(' '))) return '';

  const outLines = [rawBlock[0]];
  for (let i = 1; i < rawBlock.length; i++) {
    const prev = outLines[outLines.length - 1];
    const next = rawBlock[i];
    if (
      !isStructuralLine(prev)
      && !isStructuralLine(next)
      && displayWidth(prev) >= 72
      && !/[:：]$/.test(prev.trimEnd())
    ) {
      const prevCjk = /[\u3000-\u303f\u3040-\u30ff\u4e00-\u9fff\uac00-\ud7a3\uff00-\uffef]$/.test(prev.trimEnd());
      const nextCjk = /^[\u3000-\u303f\u3040-\u30ff\u4e00-\u9fff\uac00-\ud7a3\uff00-\uffef]/.test(next);
      outLines[outLines.length - 1] = prev + (prevCjk || nextCjk ? '' : ' ') + next;
    } else {
      outLines.push(next);
    }
  }
  return outLines.join('\n').trim();
}

// The spinner of the running turn sits above Claude Code's input box, but a todo list or an output preview
// can push it far up. Walk up from the input box until the previous turn's prompt or "done" line.
function findRunningSpinner(lines) {
  const box = findInputBox(lines);
  if (!box) return -1;
  const boxTop = box.top;
  for (let i = boxTop - 1; i >= Math.max(0, boxTop - 60); i--) {
    const raw = String(lines[i] || '');
    const t = raw.trim();
    if (!t) continue;
    if (/\besc to interrupt\b/i.test(t) || CLAUDE_SPINNER_LINE_RE.test(raw)) return i;
    if (/^❯\s/.test(t) || CLAUDE_DONE_TURN_RE.test(raw)) return -1; // reached the previous turn
  }
  return -1;
}

// The turn is over but subagents it started still run: "✻ Waiting for 2 background agents to finish"
const CLAUDE_WAITING_RE = /^\s*[·✢✳✶✻✽∗*]\s+Waiting for (\d+) background agents? to finish/i;

function countAwaitedAgents(lines) {
  const box = findInputBox(lines);
  const from = (box ? box.top : lines.length) - 1;
  for (let i = from, seen = 0; i >= 0 && seen < 8; i--) {
    const raw = String(lines[i] || '');
    if (!raw.trim()) continue;
    seen += 1;
    const m = CLAUDE_WAITING_RE.exec(raw);
    if (m) return Number(m[1]);
    if (/^\s*[●⏺❯]\s/.test(raw)) return 0; // something newer was said below it
  }
  return 0;
}

function classifyClaudeScreen(rawScreen) {
  const clean = stripAnsiCodes(rawScreen);
  const lines = clean.split('\n').map((l) => l.trimEnd());
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  // the last lines that matter end at the input box's footer (a background-task panel may follow it)
  const box = findInputBox(lines);
  const upto = box && box.bottom >= 0 ? Math.min(lines.length, box.bottom + 4) : lines.length;
  const lastLines = lines.slice(0, upto).filter((l) => l.trim()).slice(-14);
  const lastText = lastLines.join('\n');

  let status = 'idle';
  const panel = parseClaudePanel(lines);
  const screenTail = lines.filter((l) => l.trim()).slice(-14);
  const asking = !panel && [lastLines, screenTail].some((ls) => /\bEsc to cancel\b/i.test(ls.join('\n')) || ls.some((l) => /^\s*❯\s*\d+\.\s+\S/.test(unframeLine(l))));
  if (asking) status = 'asking';
  else if (/\besc to interrupt\b/i.test(lastText) || lastLines.some((l) => CLAUDE_SPINNER_LINE_RE.test(l)) || findRunningSpinner(lines) >= 0) status = 'working';

  const ask = status === 'asking' ? parseClaudeAsk(lines.join('\n')) : null;
  const permissionMode = detectFooterPermissionMode(lines);
  const activity = status === 'working' ? extractSpinnerActivity(lines) : '';
  const liveText = status === 'working' ? extractLiveStreamText(clean) : '';

  const tailLines = lines
    .map(unframeLine)
    .filter((l) => {
      const t = l.trim();
      if (!t || isClaudeRuleLine(t) || isClaudeBoxEdge(t)) return false;
      if (/^[>›❯](\s|$)/.test(t)) return false;
      if (/\? for shortcuts|shift\+tab|⏵⏵|bypass permissions|auto-accept edits|plan mode on/i.test(t)) return false;
      return true;
    })
    .slice(-8);

  return { status, ask, panel, permissionMode, tail: tailLines.join('\n'), activity, liveText, waitingAgents: status === 'idle' ? countAwaitedAgents(lines) : 0 };
}

function moveKeys(delta) {
  if (delta === 0) return '';
  return (delta > 0 ? '\x1b[B' : '\x1b[A').repeat(Math.abs(delta));
}

// Identity of a prompt as the conversation view showed it: an answer is only sent to the same prompt
function askSignature(ask) {
  if (!ask || typeof ask !== 'object') return '';
  return JSON.stringify([String(ask.title || ''), Array.isArray(ask.options) ? ask.options.map(String) : []]);
}

function buildAskKeys(ask, action = {}) {
  // no prompt on screen: Esc would interrupt Claude and Enter would submit whatever is typed
  if (!ask) return '';
  if (!action || action.kind === 'cancel') return '\x1b';
  if (action.kind === 'pick') {
    const i = Number(action.index || 0);
    if (ask.numbered !== false) return String(i + 1);
    return `${moveKeys(i - (ask.cursorRow || 0))}\r`;
  }
  if (action.kind === 'text') {
    const i = Number(action.index ?? (ask.freeTextIndex >= 0 ? ask.freeTextIndex : 0));
    const clean = String(action.text || '').replace(/[\r\n]+/g, ' ').trim();
    if (!clean) return '';
    if (ask.numbered !== false) return `${i + 1}${clean}\r`;
    return `${moveKeys(i - (ask.cursorRow || 0))}${clean}\r`;
  }
  if (action.kind === 'multi') {
    const desired = Array.isArray(action.checked) ? action.checked : [];
    let pos = ask.cursorRow || 0;
    let out = '';
    for (let i = 0; i < (ask.options || []).length; i++) {
      if (!ask.checkable || !ask.checkable[i]) continue;
      if (Boolean(desired[i]) !== Boolean(ask.checked && ask.checked[i])) {
        out += `${moveKeys(i - pos)} `;
        pos = i;
      }
    }
    if (ask.submitIndex !== null && ask.submitIndex !== undefined) {
      out += `${moveKeys(ask.submitIndex - pos)}\r`;
    } else {
      out += '\r';
    }
    return out;
  }
  return '';
}

async function sendTmuxInput({
  sshHost,
  tabId,
  tmuxSess,
  text = '',
  submitEnter = false,
  enterDelayMs = 120,
  rawKeys = null,
  activePtyTabs = null,
  runCmd,
  sshOpts = [],
}) {
  if (!sshHost) return { ok: false, error: '未配置 SSH 主机' };

  if (Array.isArray(rawKeys) && rawKeys.length > 0) {
    const keyArgs = rawKeys.map((k) => shSingleQuote(k)).join(' ');
    const r = await runCmd('ssh', [
      ...sshArgsFor(sshHost, { mux: true }),
      ...sshOpts,
      sshHost,
      `tmux send-keys -t ${shSingleQuote(`=${tmuxSess}:`)} ${keyArgs}`,
    ], 5000);
    return { ok: r.exitCode === 0, sshFailed: r.exitCode !== 0 && r.exitCode !== 1, via: 'tmux-key' };
  }

  const rawText = String(text || '');
  const PASTE_START = '\x1b[200~';
  const PASTE_END = '\x1b[201~';
  const isPaste = rawText.startsWith(PASTE_START) && rawText.endsWith(PASTE_END);
  const delay = Math.max(60, Math.min(1500, Number(enterDelayMs) || (90 + Math.ceil(rawText.length / 20))));

  const localTab = activePtyTabs && tabId ? activePtyTabs.get(tabId) : null;
  if (localTab && !localTab.exited && !(isPaste && submitEnter)) {
    if (rawText) localTab.ptyProc.write(rawText);
    if (submitEnter) {
      setTimeout(() => {
        try { localTab.ptyProc.write('\r'); } catch {}
      }, delay);
    }
    return { ok: true, via: 'pty', stuck: false, waited: 0 };
  }

  const body64 = Buffer.from(isPaste ? rawText.slice(PASTE_START.length, -PASTE_END.length) : rawText, 'utf8').toString('base64');
  const PASTE_WAIT_S = 8;
  const py = `
import base64, json, subprocess, time
sess = "=" + ${JSON.stringify(tmuxSess)} + ":"
raw = base64.b64decode(${JSON.stringify(body64)}).decode("utf-8", errors="ignore")
is_paste = ${isPaste ? 'True' : 'False'}
def pasting():
    try:
        r = subprocess.run(["tmux", "capture-pane", "-p", "-t", sess], capture_output=True, text=True, timeout=2)
    except Exception:
        return False
    tail = [l.strip() for l in r.stdout.splitlines() if l.strip()][-4:]
    return any(l.startswith("Pasting\\u2026") or l.startswith("Pasting...") for l in tail)
if raw:
    if is_paste:
        subprocess.run(["tmux", "set-buffer", "-b", "takt_dockterm", "--", raw], timeout=2)
        subprocess.run(["tmux", "paste-buffer", "-p", "-d", "-b", "takt_dockterm", "-t", sess], timeout=2)
    else:
        subprocess.run(["tmux", "send-keys", "-t", sess, "-l", "--", raw], timeout=2)
stuck = False
waited = 0.0
if ${submitEnter ? 'True' : 'False'}:
    time.sleep(${(delay / 1000).toFixed(3)})
    if is_paste and raw:
        t0 = time.time()
        while pasting():
            if time.time() - t0 > ${PASTE_WAIT_S}:
                stuck = True
                break
            time.sleep(0.12)
        waited = time.time() - t0
        if not stuck and waited > 0.2:
            time.sleep(0.15)
    if not stuck:
        subprocess.run(["tmux", "send-keys", "-t", sess, "Enter"], timeout=2)
print(json.dumps({"stuck": stuck, "waited": round(waited, 2)}))
`.trim();
  const pyB64 = Buffer.from(py, 'utf8').toString('base64');
  const r = await runCmd('ssh', [
    ...sshArgsFor(sshHost, { mux: true }),
    ...sshOpts,
    sshHost,
    `python3 -c "import base64;exec(base64.b64decode('${pyB64}'))"`,
  ], 5000 + delay + (isPaste && submitEnter ? PASTE_WAIT_S * 1000 + 1500 : 0));
  let info = {};
  try { info = JSON.parse(String(r.stdout || '').trim().split('\n').pop() || '{}'); } catch {}
  return { ok: r.exitCode === 0 && !info.stuck, via: 'tmux', stuck: Boolean(info.stuck), waited: info.waited || 0 };
}

/** Seconds the running turn has taken, from the spinner line ("(1m 23s · …"); -1 when none is shown */
function turnSeconds(screen) {
  const lines = stripAnsiCodes(screen).split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = /^\s*[·✢✳✶✻✽∗*]\s.*…\s*\((?:(\d+)h\s+)?(?:(\d+)m\s+)?(\d+)s\b/.exec(lines[i]);
    if (m) return Number(m[1] || 0) * 3600 + Number(m[2] || 0) * 60 + Number(m[3]);
  }
  return -1;
}

const STOP_LOOKS_MS = [1000, 2000, 2500];

/**
 * Esc, and a look whether it worked: an open menu, a completion list or Vim's insert mode takes the first one for
 * itself. Pressed again only while the same turn still runs; when its clock started over, that is the next turn (a
 * queued message) and must be left alone. -> { ok, stopped: true | false | null (could not look), sshFailed }
 */
async function stopTurn({ sshHost, tmuxSess, runCmd, sshOpts = [], looks = STOP_LOOKS_MS, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const t = shSingleQuote(`=${tmuxSess}:`);
  const run = (cmd) => runCmd('ssh', [...sshArgsFor(sshHost, { mux: true }), ...sshOpts, sshHost, cmd], 6000);
  const look = `tmux capture-pane -p -t ${t}`;
  const esc = `tmux send-keys -t ${t} Escape`;
  const first = await run(`${look} && ${esc}`);
  if (first.exitCode !== 0) return { ok: false, stopped: false, sshFailed: first.exitCode !== 1 };
  if (classifyClaudeScreen(first.stdout || '').status !== 'working') return { ok: true, stopped: true };
  let clock = turnSeconds(first.stdout || '');
  for (let i = 0; i < looks.length; i++) {
    await sleep(looks[i]);
    const r = await run(look);
    if (r.exitCode !== 0) return { ok: true, stopped: null };
    if (classifyClaudeScreen(r.stdout || '').status !== 'working') return { ok: true, stopped: true };
    const now = turnSeconds(r.stdout || '');
    if (now >= 0 && clock >= 0 && now < clock) return { ok: true, stopped: true };
    clock = now;
    if (i < looks.length - 1) await run(esc);
  }
  return { ok: true, stopped: false };
}

/** A message from the conversation view: see compose-send.js */
async function sendComposed({ sshHost, tmuxSess, text, id = '', claudeRunning = true, isAsk = false, booting = false, waitSec = 20, drop = '', runCmd, sshOpts = [] }) {
  if (!sshHost) return { ok: false, error: '未配置 SSH 主机' };
  const delay = Math.min(1.5, 0.09 + text.length / 20000);
  const r = await runCmd('ssh', [
    ...sshArgsFor(sshHost, { mux: true }),
    ...sshOpts,
    sshHost,
    buildComposeCommand({ sess: tmuxSess, text, id, delay, claude: Boolean(claudeRunning), isAsk: Boolean(isAsk), booting: Boolean(booting), wait: waitSec, drop }),
  ], (waitSec + 20) * 1000);
  return parseComposeResult(r);
}

/** What the terminal shows right now, '' when it cannot be read */
async function captureScreen({ sshHost, tmuxSess, runCmd, sshOpts = [] }) {
  const r = await runCmd('ssh', [...sshArgsFor(sshHost, { mux: true }), ...sshOpts, sshHost, `tmux capture-pane -p -t ${shSingleQuote(`=${tmuxSess}:`)}`], 5000);
  return r.exitCode === 0 ? String(r.stdout || '') : '';
}

const PANEL_KEYS = new Set(['Up', 'Down', 'Left', 'Right', 'Enter', 'Escape', 'Space', 'Tab', 'BTab', 'BSpace', 'PPage', 'NPage', 'Home', 'End']);
const PANEL_CTRL_RE = /^C-[a-z]$/;

/**
 * Keys for an open command panel; the node only sends them while a panel is really on screen (an Enter or
 * Esc that arrives late must not reach the input box or stop Claude). Returns the screen afterwards.
 */
async function sendPanelKeys({ sshHost, tmuxSess, keys, runCmd, sshOpts = [] }) {
  if (!sshHost) return { ok: false, error: '未配置 SSH 主机' };
  const t = shSingleQuote(`=${tmuxSess}:`);
  const cmds = [];
  for (const k of (Array.isArray(keys) ? keys : []).slice(0, 40)) {
    const key = String(k);
    if (PANEL_KEYS.has(key) || (PANEL_CTRL_RE.test(key) && !/^C-[cdz]$/.test(key))) cmds.push(`tmux send-keys -t ${t} ${key}`);
    else if ([...key].length === 1 && !/[\x00-\x1f\x7f]/.test(key)) cmds.push(`tmux send-keys -t ${t} -l -- ${shSingleQuote(key)}`);
  }
  if (!cmds.length) return { ok: false, error: '不支持的按键' };
  const r = await runCmd('ssh', [
    ...sshArgsFor(sshHost, { mux: true }),
    ...sshOpts,
    sshHost,
    `if tmux capture-pane -p -t ${t} | grep -q '▔▔▔▔▔▔▔▔▔▔'; then ${cmds.join(' && ')}; sleep 0.18; fi; tmux capture-pane -p -t ${t}`,
  ], 6000);
  return { ok: r.exitCode === 0, paneText: String(r.stdout || ''), error: r.exitCode === 0 ? '' : '按键没有送到终端' };
}

// Always ONE command. The old "claude -r X || claude --session-id X" showed up as two commands in the terminal, and
// quitting Claude with Ctrl-C (non-zero exit) immediately started a second Claude through the ||.
function buildClaudeLaunchCmd({ sessionId, resolvedSessionId, jsonlPath, resume = true }) {
  if (resolvedSessionId && jsonlPath) return `claude -r ${resolvedSessionId}`;
  const sid = String(sessionId || '').trim();
  if (!UUID_RE.test(sid)) return 'claude';
  return resume ? `claude -r ${sid}` : `claude --session-id ${sid}`;
}

/** The conversation id whose transcript may or may not exist yet (a resumed tab that never sent a message), else '' */
function uncertainResumeId({ sessionId, resolvedSessionId, jsonlPath, resume = true } = {}) {
  if (resolvedSessionId && jsonlPath) return '';
  const sid = String(sessionId || '').trim();
  return resume && UUID_RE.test(sid) ? sid : '';
}

/**
 * POSIX shell lines that set $CMD to one command: for an uncertain id, "claude -r <id>" when the transcript exists on
 * the node, else "claude --session-id <id>" (find, not a glob: zsh aborts on an unmatched glob).
 */
function launchChoiceShell(opts = {}) {
  const sid = uncertainResumeId(opts);
  if (!sid) return `CMD=${shSingleQuote(buildClaudeLaunchCmd(opts))}`;
  return `if find "$HOME/.claude/projects" -maxdepth 2 -name ${shSingleQuote(sid + '.jsonl')} 2>/dev/null | grep -q .; ` +
    `then CMD=${shSingleQuote('claude -r ' + sid)}; else CMD=${shSingleQuote('claude --session-id ' + sid)}; fi`;
}

async function launchClaudeInTmux({
  sshHost,
  tabId,
  tmuxSess,
  cwd,
  sessionId,
  resume = true,
  resolvedSessionId = '',
  jsonlPath = '',
  activePtyTabs = null,
  runCmd,
  sshOpts = [],
}) {
  if (!sshHost) return { ok: false, error: '未配置 SSH 主机' };
  const launchOpts = { sessionId, resolvedSessionId, jsonlPath, resume };
  let cmd = buildClaudeLaunchCmd(launchOpts);
  const localTab = activePtyTabs && tabId ? activePtyTabs.get(tabId) : null;
  if (localTab && !localTab.exited) {
    // typed into the tab's own terminal: ask the node first whether the conversation has a transcript yet
    if (uncertainResumeId(launchOpts)) {
      const chk = await runCmd('ssh', [...sshArgsFor(sshHost, { mux: true }), ...sshOpts, sshHost, `${launchChoiceShell(launchOpts)}; printf '%s\\n' "$CMD"`], 5000);
      const picked = String((chk && chk.stdout) || '').trim().split('\n').pop();
      if (chk && chk.exitCode === 0 && /^claude (-r|--session-id) [0-9a-f-]{36}$/i.test(picked)) cmd = picked;
    }
    localTab.ptyProc.write(`${cmd}\r`);
    return { ok: true, cmd, via: 'pty' };
  }

  // Ensure tmux session exists before launching claude (e.g. if user opened Chat before Terminal)
  const qc = shSingleQuote(cwd || '/root/work');
  const qs = shSingleQuote(tmuxSess);
  const ensureCmd = `${launchChoiceShell(launchOpts)}; mkdir -p ${qc} 2>/dev/null || true; tmux has-session -t ${shSingleQuote(`=${tmuxSess}:`)} 2>/dev/null || tmux new-session -d -s ${qs} -c ${qc} 'bash -l'; tmux send-keys -t ${shSingleQuote(`=${tmuxSess}:`)} C-u; tmux send-keys -t ${shSingleQuote(`=${tmuxSess}:`)} -l -- "$CMD" && tmux send-keys -t ${shSingleQuote(`=${tmuxSess}:`)} Enter && printf '%s\\n' "$CMD"`;
  const r = await runCmd('ssh', [...sshArgsFor(sshHost, { mux: true }), ...sshOpts, sshHost, ensureCmd], 6000);
  const ran = String(r.stdout || '').trim().split('\n').pop();
  if (/^claude\b/.test(ran)) cmd = ran;
  return { ok: r.exitCode === 0, cmd, via: 'tmux', error: r.exitCode === 0 ? '' : (r.stderr || '').trim() };
}

module.exports = {
  stripAnsiCodes,
  parseClaudeAsk,
  classifyClaudeScreen,
  extractLiveStreamText,
  normalizeForStreamCompare,
  buildAskKeys,
  askSignature,
  parseClaudePanel,
  sendComposed,
  sendPanelKeys,
  captureScreen,
  sendTmuxInput,
  stopTurn,
  turnSeconds,
  launchClaudeInTmux,
  buildClaudeLaunchCmd,
  shSingleQuote,
  uncertainResumeId,
  launchChoiceShell,
};
