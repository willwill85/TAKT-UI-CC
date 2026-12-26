'use strict';

// The chat view against what Claude Code's terminal shows, on synthetic transcripts (test/fixtures/chat):
// each one goes through the real reader (the remote Python, run locally with HOME pointed at a temp dir),
// the branch selection, the event parser and the conversation model the page renders.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { execFileSync, spawnSync } = require('node:child_process');

const { REMOTE_JSONL_PY } = require('../server/claude-chat/remote-jsonl');
const { parseJsonlRecordsToEvents } = require('../server/claude-chat/terminal-transcript');
const { selectSnapshot, acceptIncrement, selectOlder, stateFromPage } = require('../server/claude-chat/branch');
const { classifyClaudeScreen } = require('../server/claude-chat/tmux-bridge');

const FIX = path.join(__dirname, 'fixtures', 'chat');
const HAS_PY = spawnSync('python3', ['-c', 'print(1)'], { encoding: 'utf8' }).status === 0;
const SLUG = '-tmp-fixture-proj';

function loadTranscript() {
  const ctx = { window: {}, console, Date, Math, Number, String, Array, Object, Set, Map, JSON, Boolean };
  vm.createContext(ctx);
  const code = fs.readFileSync(path.join(__dirname, '..', 'server', 'public', 'chat', 'transcript.js'), 'utf8');
  vm.runInContext(code, ctx, { filename: 'transcript.js' });
  return ctx.window.TaktChatTranscript;
}
const Tr = loadTranscript();
const plain = (v) => JSON.parse(JSON.stringify(v));

function fakeHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'takt-fid-'));
  fs.mkdirSync(path.join(home, '.claude', 'projects', SLUG), { recursive: true });
  return home;
}

function runPy(home, cfg) {
  const py = REMOTE_JSONL_PY.replace('CFG_B64', JSON.stringify(Buffer.from(JSON.stringify(cfg)).toString('base64')));
  const out = execFileSync('python3', ['-c', py], { env: { ...process.env, HOME: home, LANG: 'C.UTF-8' }, encoding: 'utf8' });
  return JSON.parse(out.trim().split('\n').pop());
}

// fixture -> records as the reader sends them
function readFixture(name, sessionId = 'fixture-session') {
  const home = fakeHome();
  try {
    const p = path.join(home, '.claude', 'projects', SLUG, sessionId + '.jsonl');
    fs.copyFileSync(path.join(FIX, name), p);
    const r = runPy(home, { mode: 'older', path: p, before: fs.statSync(p).size, chunkBytes: 8 << 20 });
    assert.equal(r.ok, true, r.error);
    return r.records;
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

function conv(records, run = null, indexed = false) {
  const sel = indexed ? stateFromPage(records, run) : selectSnapshot(records, run);
  const parsed = parseJsonlRecordsToEvents(sel.records);
  return { conv: plain(Tr.conversation(parsed.events)), parsed, sel };
}

function proseOf(turn) {
  return turn.segments.filter((s) => s.kind === 'prose').map((s) => s.text);
}
function toolsOf(turn) {
  const out = [];
  for (const s of turn.segments) {
    if (s.kind !== 'process') continue;
    for (const p of s.parts) if (p.kind === 'work') out.push(...p.tools);
  }
  return out;
}
function noticesOf(turn) {
  return turn.segments.concat(turn.trailingNotices || []).filter((s) => s.kind === 'notice').map((s) => [s.noticeKind, s.text]);
}

test('narration and mid-turn text stay visible; only tool runs and real thinking fold', { skip: !HAS_PY }, () => {
  const { conv: c } = conv(readFixture('narration-updates.jsonl'));
  assert.equal(c.turns.length, 1);
  const t = c.turns[0];
  assert.deepEqual(proseOf(t), ['Reading the parser first.', 'Found it; patching the tokenizer now.']);
  assert.equal(t.segments.find((s) => s.kind === 'prose').narration, true);
  assert.equal(t.closing.text, 'Done: the tokenizer handles empty input.');
  const folded = t.segments.filter((s) => s.kind === 'process').flatMap((s) => s.parts.map((p) => p.kind));
  assert.deepEqual(folded, ['thinking', 'work', 'work']);
  assert.deepEqual(toolsOf(t).map((x) => x.toolName), ['Bash', 'Edit']);
});

test('slash commands in the new system format show with their output; stderr is an error', { skip: !HAS_PY }, () => {
  const { conv: c, parsed } = conv(readFixture('local-command.jsonl'));
  assert.deepEqual(c.turns.map((t) => t.user && t.user.text), ['/model opus', '/usage', '/compact']);
  assert.deepEqual(noticesOf(c.turns[0]), [['command', 'Set model to Opus 5.6']]);
  assert.deepEqual(noticesOf(c.turns[1]), [['command-error', 'Usage is not available right now']]);
  assert.deepEqual(parsed.emittedUserTexts.map((u) => u.text), ['/model opus', '/usage', '/compact']);
});

test('"! cmd" bash mode becomes a Bash row with what it printed', { skip: !HAS_PY }, () => {
  const { conv: c } = conv(readFixture('bash-mode.jsonl'));
  assert.deepEqual(c.turns.map((t) => t.user.text), ['! ls', '! cat missing']);
  const [ok] = toolsOf(c.turns[0]);
  assert.equal(ok.toolName, 'Bash');
  assert.equal(ok.input.command, 'ls');
  assert.equal(ok.output, 'a.txt\nb.txt');
  assert.equal(ok.status, 'done');
  const [bad] = toolsOf(c.turns[1]);
  assert.equal(bad.status, 'error');
  assert.match(bad.output, /No such file/);
});

test('interrupts show, and the cut-off tool stops "running"', { skip: !HAS_PY }, () => {
  const { conv: c } = conv(readFixture('interrupt.jsonl'));
  assert.equal(c.turns.length, 2);
  const [tool] = toolsOf(c.turns[0]);
  assert.equal(tool.status, 'error');
  assert.deepEqual(noticesOf(c.turns[0]), [['interrupt', '已中断：工具调用被取消']]);
  assert.deepEqual(noticesOf(c.turns[1]), [['interrupt', '已中断']]);
  assert.equal(c.turns[1].closing.text, 'Listing.');
});

test('API errors are errors, not the answer; retries show as a notice', { skip: !HAS_PY }, () => {
  const { conv: c } = conv(readFixture('api-error.jsonl'));
  const t = c.turns[0];
  assert.equal(t.closing, null);
  assert.equal(t.errors.length, 1);
  assert.match(t.errors[0].message, /5-hour limit/);
  assert.deepEqual(noticesOf(t), [['error', 'API 错误：Overloaded，5 秒后重试（第 2/10 次）']]);
});

test('cron runs and background-task wakeups are turns of their own; the earlier answer keeps its place', { skip: !HAS_PY }, () => {
  const { conv: c } = conv(readFixture('cron-and-wakeup.jsonl'));
  assert.equal(c.turns.length, 3);
  const [first, cron, task] = c.turns;
  assert.equal(first.user.text, 'ship the release');
  assert.equal(first.closing.text, 'Release 0.3.8 is out: TestFlight build 84 is processing.');
  assert.deepEqual(noticesOf(first).map((n) => n[0]), ['hook-error', 'recap']);
  assert.equal(first.stats.durationMs, 4000);
  assert.equal(cron.user, null);
  assert.equal(cron.origin.origin, 'cron');
  assert.equal(cron.origin.label, 'Running scheduled task (Dec 25 3:41pm)');
  assert.equal(cron.origin.detail, 'check the inbox');
  assert.equal(cron.closing.text, 'Inbox is empty.');
  assert.equal(cron.stats.durationMs, 2000);
  assert.equal(task.origin.origin, 'task');
  assert.equal(task.closing.text, 'The review agent finished; merging its fixes.');
});

test('Code Mode: scripts get their real output or error; virtual tool results are not empty', { skip: !HAS_PY }, () => {
  const { conv: c } = conv(readFixture('code-mode.jsonl'));
  const tools = toolsOf(c.turns[0]);
  const byName = Object.fromEntries(tools.map((x) => [x.toolName === 'REPL' ? x.id : x.toolName, x]));
  assert.equal(byName.toolu_r1.output, 'checked 1 job\n{ jobs: 1 } && a <b>');
  assert.equal(byName.toolu_r1.status, 'done');
  assert.equal(byName.toolu_r2.status, 'error');
  assert.match(byName.toolu_r2.output, /deploy failed: 502/);
  assert.match(byName.CronList.output, /5a01\s+Every 10 minutes\s+hub check/);
  assert.equal(byName.mcp__hub__inbox.output, '2 new messages');
  assert.match(byName.mcp__hub__list_bugs.output, /B-1/);
  assert.ok(!tools.some((x) => x.toolName === 'Poll'));
  assert.deepEqual(proseOf(c.turns[0]), ['Deploying now.']);
});

test('branches: a rewind drops the abandoned turns, parallel results and compaction stay', { skip: !HAS_PY }, () => {
  const { conv: c } = conv(readFixture('branches.jsonl'));
  assert.deepEqual(c.turns.map((t) => t.user && t.user.text), ['first question', 'version B of the second question']);
  assert.deepEqual(toolsOf(c.turns[0]).map((x) => [x.output, x.status]), [['A', 'done'], ['B', 'done']]);
  assert.equal(c.turns[0].closing.text, 'Both files read.');
  assert.ok(c.turns[0].trailingNotices.some((s) => s.kind === 'compact'), 'the compaction line follows the answer');
  assert.equal(c.turns[1].closing.text, 'Answer B');
});

test('two windows on one conversation: each tab shows its own process\'s branch', { skip: !HAS_PY }, () => {
  const records = readFixture('two-writers.jsonl', 'two-writers');
  const runA = { runId: 'aaaaaaaa-0000-4000-8000-00000000000a', startedAt: Date.parse('2026-12-01T01:00:02Z') };
  const runB = { runId: 'bbbbbbbb-0000-4000-8000-00000000000b', startedAt: Date.parse('2026-12-01T01:00:02Z') };
  const a = conv(records, runA).conv;
  const b = conv(records, runB).conv;
  assert.deepEqual(a.turns.map((t) => t.user.text), ['shared history prompt', 'question in window A']);
  assert.equal(a.turns[1].closing.text, 'answer in window A');
  assert.deepEqual(b.turns.map((t) => t.user.text), ['shared history prompt', 'question in window B', 'later question in window B']);
  // without knowing the process, the newest record decides
  assert.deepEqual(conv(records, null).conv.turns.map((t) => t.user.text), ['shared history prompt', 'question in window B', 'later question in window B']);
});

test('incremental reads: other runs are dropped, a rewind asks for a re-read', () => {
  const rec = (uuid, parentUuid, sid, content, type = 'user') => ({ type, uuid, parentUuid, sid, timestamp: '2026-12-01T01:00:00Z', message: { content } });
  const { state } = selectSnapshot([
    rec('u1', null, 'A', 'p1'),
    rec('a1', 'u1', 'A', [{ type: 'text', text: 'r1' }], 'assistant'),
    rec('u2', 'a1', 'A', 'p2'),
    rec('a2', 'u2', 'A', [{ type: 'text', text: 'r2' }], 'assistant'),
  ], { runId: 'A' });
  const inc = acceptIncrement(state, [
    rec('x1', 'a2', 'B', 'from another window'),
    { type: 'system', subtype: 'turn_duration', uuid: 's1', parentUuid: 'x1', timestamp: '2026-12-01T01:00:01Z' },
    rec('a3', 'a2', 'A', [{ type: 'text', text: 'r3' }], 'assistant'),
  ]);
  assert.deepEqual(inc.records.map((r) => r.uuid), ['a3']);
  assert.equal(inc.rewind, false);
  const rw = acceptIncrement(state, [rec('u3', 'a1', 'A', 'p2 edited')]);
  assert.equal(rw.rewind, true);
});

test('older pages continue the branch upward and stop at its first record', () => {
  const rec = (uuid, parentUuid, content, type = 'user') => ({ type, uuid, parentUuid, timestamp: '2026-12-01T01:00:00Z', message: { content } });
  const { state, records } = selectSnapshot([rec('a2', 'u2', [{ type: 'text', text: 'r2' }], 'assistant')], null);
  assert.equal(records.length, 1);
  assert.equal(state.head, 'u2');
  const older = selectOlder(state, [
    rec('u0', null, 'other conversation'),
    rec('u1', null, 'p1'),
    rec('a1', 'u1', [{ type: 'text', text: 'r1' }], 'assistant'),
    rec('u2', 'a1', 'p2'),
  ]);
  assert.deepEqual(older.records.map((r) => r.uuid), ['u1', 'a1', 'u2']);
  assert.equal(older.done, true);
});

// --- the process -> conversation mapping, through Claude Code's own ~/.claude/sessions/<pid>.json ---
test('the tab follows ~/.claude/sessions/<pid>.json and the newest line of its own run', { skip: !HAS_PY || process.platform !== 'linux' }, () => {
  const home = fakeHome();
  const sid = '11111111-2222-4333-8444-555555555555';
  const dir = path.join(home, '.claude', 'projects', SLUG);
  fs.copyFileSync(path.join(FIX, 'two-writers.jsonl'), path.join(dir, sid + '.jsonl'));
  // a newer, unrelated conversation in the same folder: the old newest-file guess would pick it
  fs.writeFileSync(path.join(dir, 'zzzz.jsonl'), JSON.stringify({ type: 'user', uuid: 'z', timestamp: '2026-12-02T00:00:00Z', message: { content: 'unrelated' } }) + '\n');
  // this test process plays the claude process: a status file under its pid, and an open task dir named by run A
  const runA = 'aaaaaaaa-0000-4000-8000-00000000000a';
  const tasks = path.join(home, 'tmp', 'claude-0', SLUG, runA, 'tasks');
  fs.mkdirSync(tasks, { recursive: true });
  const fd = fs.openSync(tasks, 'r');
  const stat = fs.readFileSync('/proc/' + process.pid + '/stat', 'utf8');
  const procStart = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
  const sessDir = path.join(home, '.claude', 'sessions');
  fs.mkdirSync(sessDir, { recursive: true });
  fs.writeFileSync(path.join(sessDir, process.pid + '.json'), JSON.stringify({
    pid: process.pid, sessionId: sid, cwd: '/tmp/fixture-proj', tmux: 'takt_fidelity-test:@1.%1', status: 'idle',
    statusUpdatedAt: Date.parse('2026-12-01T01:00:20Z'), startedAt: Date.parse('2026-12-01T01:00:02Z'), procStart,
    name: 'fixture', messagingSocketPath: '/nonexistent/never-used.sock',
  }));
  fs.writeFileSync(path.join(sessDir, process.pid + '.deadbeef.key'), 'must-not-be-read');
  try {
    const r = runPy(home, { mode: 'chunk', tmuxSess: 'takt_fidelity-test', cwd: '/tmp/fixture-proj', sessionId: 'tab', knownPath: '', knownEnd: 0, claimedPaths: [] });
    assert.equal(path.basename(r.jsonlPath), sid + '.jsonl');
    assert.equal(r.proc.runId, runA);
    assert.equal(r.proc.sessionId, sid);
    assert.deepEqual(Object.keys(r.proc).sort(), ['name', 'pid', 'runId', 'sessionId', 'startedAt', 'status', 'statusUpdatedAt']);
    assert.ok(r.aheadBytes > 0, 'window B wrote after window A');
    assert.equal(r.indexed, true, 'read through the turn index');
    const c = conv(r.records, r.proc, true).conv;
    assert.deepEqual(c.turns.map((t) => t.user.text), ['shared history prompt', 'question in window A']);
    assert.equal(c.turns[1].stats.durationMs, 1000, 'its turn_duration line (no run id) still belongs to it');
    const all = JSON.stringify(r);
    assert.ok(!all.includes('must-not-be-read') && !all.includes('never-used'));

    // only a note of Claude Code's own after the last answer: nobody else continued the conversation
    const conversation = path.join(dir, sid + '.jsonl');
    const own = fs.readFileSync(conversation, 'utf8').split('\n').filter((l) => l && !l.includes('bbbbbbbb-0000'));
    fs.rmSync(conversation);
    fs.writeFileSync(conversation, own.concat(JSON.stringify({ type: 'system', subtype: 'away_summary', uuid: 'aw1', timestamp: '2026-12-01T03:00:00Z', content: 'recap' })).join('\n') + '\n');
    const quiet = runPy(home, { mode: 'chunk', tmuxSess: 'takt_fidelity-test', cwd: '/tmp/fixture-proj', sessionId: 'tab', knownPath: '', knownEnd: 0, claimedPaths: [] });
    assert.equal(quiet.aheadBytes, 0);
  } finally {
    fs.closeSync(fd);
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// --- screen reading ---
const RULE = '─'.repeat(60);
function screen(body, { agents = 0, footer = '  ⏵⏵ auto mode on (shift+tab to cycle) · esc to interrupt' } = {}) {
  const lines = [...body, RULE, '❯ ', RULE, footer, ''];
  if (agents) {
    lines.push('  ● main');
    for (let i = 0; i < agents; i++) lines.push('  ◯ general-purpose  Agent task ' + i + '                         1m 2' + i + 's · ↓ 10.1k tokens');
  }
  return lines.join('\n');
}

test('full-screen layout: status and permission mode survive the background-task panel', () => {
  const body = ['● Checking the build.', '', '✢ Gesticulating… (1m 2s · ↓ 2.1k tokens)', ''];
  for (const agents of [0, 4, 8, 12]) {
    const sc = classifyClaudeScreen(screen(body, { agents, footer: '  ⏵⏵ auto mode on · 3 background tasks' }));
    assert.equal(sc.status, 'working', agents + ' agents');
    assert.equal(sc.permissionMode, 'auto', agents + ' agents');
  }
  const idle = classifyClaudeScreen(screen(['● All done.', '', '✻ Worked for 2m 3s', ''], { agents: 8, footer: '  ⏵⏵ accept edits on' }));
  assert.equal(idle.status, 'idle');
  assert.equal(idle.permissionMode, 'acceptEdits');
});

test('live text: no "· summary" tag, no Code Mode summary lines, nothing while scrolled up', () => {
  const spin = ['', '✢ Gesticulating… (1m 2s · ↓ 2.1k tokens)', ''];
  const note = classifyClaudeScreen(screen(['● Two conflicts only need both sides kept.', '  · summary', ...spin]));
  assert.equal(note.liveText, 'Two conflicts only need both sides kept.');
  for (const line of ['  Listed 1 directory, wrote 3 memories · 1 failed', '  Pushed to feat/x, called mac-industrial, project-hub 6 times', '  Ran 2 shell commands']) {
    const sc = classifyClaudeScreen(screen(['● Saving the notes.', line, ...spin]));
    assert.equal(sc.liveText, '', line);
  }
  assert.equal(classifyClaudeScreen(screen(['● Calling mac-industrial 3 times…', ...spin])).liveText, '');
  const scrolled = classifyClaudeScreen(screen(['● An old answer from much earlier.', '', '  Jump to bottom (ctrl+end) ↓', ...spin]));
  assert.equal(scrolled.liveText, '');
});
