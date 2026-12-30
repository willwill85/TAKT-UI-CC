'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const S = require('../server/session-state');
const P = require('../server/remote-procs');
const R = require('../server/session-reaper');

const X = '11111111-2222-4333-8444-555555555555';
const Y = '66666666-7777-4888-9999-000000000000';
const RULE = '─'.repeat(72);

// Synthetic screens in the shape of the current Claude Code TUI (no real session content)
const SCREENS = {
  working: ['● Bash(./deploy.sh --dry-run)', '  ⎿  Running…', '', '✶ Fluttering… (Deploy the api · 33s · ↓ 1.5k tokens)',
    '  ⎿  Tip: Send a message mid-task to steer Claude', '', RULE, '❯ ', RULE, '', '  ⏵⏵ auto mode on (shift+tab to cycle) · esc to interrupt'],
  workingOld: ['● Reading the parser.', '', '✻ Thinking… (12s · ↑ 1.2k tokens · esc to interrupt)', '', RULE, '❯ ', RULE, '  ? for shortcuts'],
  workingAgents: ['✻ Manifesting… (3m 2s · ↓ 4.3k tokens)', '  ⎿  Tip: ctrl+v to paste images', '                    ● high · ✔ Update installed',
    RULE, '❯ ', RULE, '', '  ⏵⏵ auto mode on · 3 background tasks · esc to interrupt · ↓ to manage', '', '  ● main',
    '  ◯ general-purpose  Polling build status        12m 3s · ↓ 211.5k tokens', '  ◯ general-purpose  Reading server.js   49s · ↓ 113.6k tokens'],
  idle: ['● All set.', '', '✻ Cogitated for 1m 38s · done 6:52 PM', '                     new task? /clear to save 232.6k tokens',
    RULE, '❯ ', RULE, '', '  ⏵⏵ auto mode on (shift+tab to cycle)'],
  idleBackgroundTasks: ['✻ Worked for 41s', RULE, '❯ ', RULE, '  ⏵⏵ auto mode on · 2 background tasks · ↓ to manage', '  ● main',
    '  ◯ general-purpose  Polling build status   2m 3s · ↓ 11.5k tokens'],
  // the conversation quotes prompts, spinners and hints: only the bottom of the screen counts
  idleQuoting: ['❯ which screen texts does the classifier look for?', '', '● It matches these patterns:', '  "Do you want to proceed?"',
    '  ❯ 1. Yes', '    2. No', '  Esc to cancel · Tab to amend', '  ✶ Running… (3s · esc to interrupt)', '', '✻ Worked for 3m 2s',
    RULE, '❯ ', RULE, '  ? for shortcuts'],
  idleAfterInterrupt: ['❯ refactor the module', '', '● Starting with the parser.', '  ⎿  Interrupted · What should Claude do instead?', '',
    RULE, '❯ ', RULE, '  ? for shortcuts'],
  idleMultiline: ['✻ Brewed for 3m 48s · done 3:45 PM', RULE, '❯ first line of a long prompt', '  second line', '  third line', RULE,
    '  ⏵⏵ accept edits on (shift+tab to cycle)'],
  idleOldBox: ['● Done.', '', '╭──────────────────────────────────────╮', '│ > Try "fix lint errors"              │',
    '╰──────────────────────────────────────╯', '  ? for shortcuts'],
  askBash: ['● Bash(rm -rf build)', '  ⎿  Running…', '', RULE, ' Bash command', '', '   rm -rf build', '   Remove the build directory', '',
    ' Do you want to proceed?', ' ❯ 1. Yes', "   2. Yes, and don't ask again for rm commands in /srv/demo",
    '   3. No, and tell Claude what to do differently (esc)', '', ' Esc to cancel · Tab to amend · ctrl+e to explain'],
  askEdit: [RULE, ' Edit file', ' src/app.js', '╌'.repeat(60), ' 12  -  const a = 1;', ' 12  +  const a = 2;', '╌'.repeat(60),
    ' Do you want to make this edit to app.js?', ' ❯ 1. Yes', '   2. Yes, allow all edits during this session (shift+tab)',
    '   3. No, and tell Claude what to do differently (esc)'],
  askQuestion: [RULE, ' ←  ☐ Scope  ✔ Submit  →', '', 'Which scope should the fix cover?', '', '❯ 1. Only the parser', '     Smallest change',
    '  2. Parser and UI', '  3. Type something.', RULE, '  4. Chat about this', '', 'Enter to select · ↑/↓ to navigate · Esc to cancel'],
  // cursor on an option right under a rule, a rule below: looks like an input box, is not one
  askQuestionCursorLast: ['Which scope should the fix cover?', '', '  1. Only the parser', '  2. Parser and UI', RULE, '❯ 3. Chat about this', RULE,
    'Enter to select · ↑/↓ to navigate · Esc to cancel'],
  askPlan: [" Here is Claude's plan:", '╭────────────────────╮', '│ Plan: split it     │', '╰────────────────────╯', '', ' Would you like to proceed?', '',
    ' ❯ 1. Yes, and auto-accept edits', '   2. Yes, and manually approve edits', '   3. No, keep planning', '', ' ctrl-g to edit in your editor'],
  askTrust: [' Do you trust the files in this folder?', '', ' /srv/demo', '', ' ❯ 1. Yes, proceed', '   2. No, exit', '', ' Enter to confirm · Esc to exit'],
  usagePanel: ['  Session', '  Total duration (API):   5h 11m 26s', '  Usage by model:', '', '  ←/→ to switch · esc to close'],
};
const scr = (k) => SCREENS[k].join('\n');

test('classifyScreen: working (footer hint, old spinner hint, agents panel below)', () => {
  const a = S.classifyScreen(scr('working'));
  assert.deepEqual([a.state, a.reason, a.activity], ['working', 'footer', 'Fluttering…']);
  assert.deepEqual([S.classifyScreen(scr('workingOld')).state, S.classifyScreen(scr('workingOld')).reason], ['working', 'spinner']);
  assert.equal(S.classifyScreen(SCREENS.workingAgents).state, 'working');
  assert.equal(S.classifyScreen('\x1b[2m' + scr('working').replace(/esc/g, '\x1b[1mesc\x1b[22m') + '\x1b[0m').state, 'working');
});

test('classifyScreen: idle prompts (done line, background tasks, quoting, interrupt, multi-line, old box)', () => {
  for (const k of ['idle', 'idleBackgroundTasks', 'idleQuoting', 'idleAfterInterrupt', 'idleMultiline', 'idleOldBox']) {
    assert.equal(S.classifyScreen(scr(k)).state, 'idle', k);
  }
  assert.equal(S.classifyScreen(scr('idle') + '\n   \n\n').state, 'idle');
});

test('classifyScreen: asking (permission, edit, AskUserQuestion, plan approval, trust)', () => {
  for (const k of ['askBash', 'askEdit', 'askQuestion', 'askQuestionCursorLast', 'askPlan', 'askTrust']) {
    assert.equal(S.classifyScreen(scr(k)).state, 'asking', k);
  }
  assert.equal(S.classifyScreen(scr('askBash')).ask.question, 'Do you want to proceed?');
  assert.equal(S.classifyScreen(scr('askQuestion')).ask.question, 'Which scope should the fix cover?');
});

test('classifyScreen: full-screen panels, shells and blank screens are unknown', () => {
  assert.equal(S.classifyScreen(scr('usagePanel')).state, 'unknown');
  assert.equal(S.classifyScreen('').state, 'unknown');
  assert.equal(S.classifyScreen('$ ls\nfoo bar\n$ ').state, 'unknown');
});

const NOW = 1800000000;
const iso = (sec) => new Date(sec * 1000).toISOString();
const rec = (o, agoSec) => ({ ts: iso(NOW - agoSec), ...o });

test('transcriptSignal: the newest meaningful record decides', () => {
  const sig = (last) => S.transcriptSignal({ last, mtime: NOW }, NOW);
  assert.equal(sig([rec({ t: 'system', s: 'turn_duration' }, 5), rec({ t: 'assistant', r: 'end_turn' }, 6)]).kind, 'turn-end');
  assert.equal(sig([rec({ t: 'assistant', r: 'tool_use', k: ['tool_use'] }, 2)]).kind, 'tool');
  assert.equal(sig([rec({ t: 'user', k: ['tool_result'] }, 2)]).kind, 'tool-result');
  assert.equal(sig([rec({ t: 'user', x: 'fix the parser' }, 1)]).kind, 'prompt');
  assert.equal(sig([rec({ t: 'assistant', k: ['thinking'] }, 1)]).kind, 'streaming');
  assert.equal(sig([rec({ t: 'user', k: ['text'], x: '[Request interrupted by user]' }, 1)]).kind, 'turn-end');
  assert.equal(sig([rec({ t: 'user', x: '<command-name>/model</command-name>' }, 1)]).kind, 'turn-end');
  const s = sig([rec({ t: 'user', m: 1, x: 'caveat' }, 1), rec({ t: 'system', s: 'api_error' }, 2), rec({ t: 'user', k: ['tool_result'] }, 3)]);
  assert.deepEqual([s.kind, Math.round(s.ageSec)], ['tool-result', 3]);
  assert.equal(sig([]).kind, '');
  assert.equal(S.transcriptSignal(null, NOW).kind, '');
});

test('classifySession: pid file status first, screen for asking, transcript fills the gaps', () => {
  const tx = (last) => ({ last, mtime: NOW });
  assert.equal(S.classifySession({ hasClaude: false, screen: scr('working') }).state, 'exited');
  assert.equal(S.classifySession({ hasClaude: true, screen: scr('askBash'), pidFile: { status: 'busy' } }).state, 'asking');
  // Claude's own status beats a screen that looks idle (many agent rows under the box) or unknown
  assert.deepEqual([S.classifySession({ hasClaude: true, screen: scr('idle'), pidFile: { status: 'busy' } }).state, S.classifySession({ hasClaude: true, screen: scr('usagePanel'), pidFile: { status: 'busy' } }).reason], ['working', 'pidfile']);
  const idle = S.classifySession({ hasClaude: true, screen: scr('working'), pidFile: { status: 'idle', statusUpdatedAt: 123 } });
  assert.deepEqual([idle.state, idle.turnEndAtMs], ['idle', 123]);
  // no pid file (older CLI): screen + transcript
  assert.equal(S.classifySession({ hasClaude: true, screen: scr('idle'), transcript: tx([rec({ t: 'user', k: ['tool_result'] }, 3)]), nowSec: NOW }).state, 'working');
  assert.equal(S.classifySession({ hasClaude: true, screen: scr('idle'), transcript: tx([rec({ t: 'user', k: ['tool_result'] }, 60)]), nowSec: NOW }).state, 'idle');
  const ended = S.classifySession({ hasClaude: true, screen: scr('usagePanel'), transcript: tx([rec({ t: 'system', s: 'turn_duration' }, 4)]), nowSec: NOW });
  assert.deepEqual([ended.state, ended.turnEndAtMs], ['idle', (NOW - 4) * 1000]);
  assert.equal(S.classifySession({ hasClaude: true, screen: scr('usagePanel'), transcript: tx([rec({ t: 'user', x: 'go' }, 20)]), nowSec: NOW }).state, 'working');
  assert.equal(S.classifySession({ hasClaude: true, screen: scr('usagePanel'), transcript: null, nowSec: NOW }).state, 'unknown');
});

test('advance: first sight has no events; working -> idle waits for confirmation', () => {
  let r = S.advance(null, { state: 'working' }, 1000);
  assert.deepEqual([r.events, r.next.state], [[], 'working']);
  r = S.advance(r.next, { state: 'idle' }, 3000);
  assert.equal(r.next.state, 'working');
  assert.ok(r.next.pending);
  r = S.advance(r.next, { state: 'idle' }, 5000);
  assert.equal(r.next.state, 'working');
  r = S.advance(r.next, { state: 'idle' }, 3000 + S.IDLE_CONFIRM_MS);
  assert.deepEqual([r.next.state, r.events, r.next.unread, S.dotState(r.next), S.needsYou(r.next)], ['idle', ['done'], true, 'done', true]);
});

test('advance: a flicker between tool calls is no "done"', () => {
  let r = S.advance(null, { state: 'working' }, 0);
  r = S.advance(r.next, { state: 'idle' }, 2000);
  r = S.advance(r.next, { state: 'working' }, 4000);
  assert.deepEqual([r.next.state, r.next.pending], ['working', null]);
  r = S.advance(r.next, { state: 'idle' }, 6000);
  r = S.advance(r.next, { state: 'idle' }, 8000);
  assert.deepEqual([r.next.state, r.events], ['working', []]);
});

test('advance: a turn end newer than the work confirms at once, a stale one does not', () => {
  const r = S.advance(null, { state: 'working' }, 100000);
  const fresh = S.advance(r.next, { state: 'idle', turnEndAtMs: 101000 }, 102000);
  assert.deepEqual([fresh.next.state, fresh.events], ['idle', ['done']]);
  assert.equal(S.advance(r.next, { state: 'idle', turnEndAtMs: 50000 }, 102000).next.state, 'working');
});

test('advance: looked at -> done but not unread; asking event; unread cleared by new work', () => {
  let r = S.advance(null, { state: 'working' }, 0);
  r = S.advance(r.next, { state: 'idle', turnEndAtMs: 10 }, 1000, { looking: true });
  assert.deepEqual([r.events, r.next.unread, S.dotState(r.next)], [['done'], false, 'idle']);
  r = S.advance(null, { state: 'working' }, 0);
  r = S.advance(r.next, { state: 'idle', turnEndAtMs: 10 }, 1000);
  assert.equal(r.next.unread, true);
  r = S.advance(r.next, { state: 'asking' }, 2000);
  assert.deepEqual([r.events, r.next.unread], [['asking'], false]);
  assert.deepEqual(S.advance(r.next, { state: 'asking' }, 4000).events, []);
});

test('advance: unknown keeps the last state for a while; exit needs confirmation', () => {
  let r = S.advance(null, { state: 'working' }, 0);
  r = S.advance(r.next, { state: 'unknown' }, 30000);
  assert.equal(r.next.state, 'working');
  r = S.advance(r.next, { state: 'unknown' }, 61000);
  assert.equal(r.next.state, 'unknown');
  r = S.advance(null, { state: 'idle' }, 0);
  r = S.advance(r.next, { state: 'exited' }, 1000);
  assert.equal(r.next.state, 'idle');
  r = S.advance(r.next, { state: 'exited' }, 5000);
  assert.equal(r.next.state, 'exited');
});

test('chooseTitle: rename > custom-title > ai-title/live name > summary > first real prompt > id', () => {
  const all = { userTitle: 'Mine', customTitle: 'Custom', aiTitle: 'AI name', summary: 'Sum', prompts: ['hello there'], id: X };
  assert.deepEqual(S.chooseTitle(all), { title: 'Mine', source: 'user' });
  assert.deepEqual(S.chooseTitle({ ...all, userTitle: '' }), { title: 'Custom', source: 'custom' });
  assert.deepEqual(S.chooseTitle({ ...all, userTitle: ' ', customTitle: '' }), { title: 'AI name', source: 'ai' });
  assert.deepEqual(S.chooseTitle({ ...all, userTitle: '', customTitle: '', aiTitle: '' }), { title: 'Sum', source: 'summary' });
  const p = S.chooseTitle({ prompts: ['<command-name>/clear</command-name>', '<local-command-stdout></local-command-stdout>', '[Request interrupted by user]',
    'Caveat: The messages below were generated by the user while running local commands.', '  fix   the\nparser  '], id: X });
  assert.deepEqual(p, { title: 'fix the parser', source: 'prompt' });
  assert.deepEqual(S.chooseTitle({ prompts: ['This session is being continued from a previous conversation'], id: X }), { title: '会话 11111111', source: 'id' });
  assert.deepEqual(S.chooseTitle({}), { title: '', source: '' });
  const long = S.chooseTitle({ aiTitle: '长'.repeat(80) }).title;
  assert.equal(Array.from(long).length, 60);
  assert.ok(long.endsWith('…'));
  assert.deepEqual(S.liveName({ name: 'claude-47', nameSource: 'derived' }), { custom: '', ai: '' });
  assert.deepEqual(S.liveName({ name: 'Feed work', nameSource: 'auto' }), { custom: '', ai: 'Feed work' });
  assert.deepEqual(S.liveName({ name: 'Picked', nameSource: 'user' }), { custom: 'Picked', ai: '' });
  assert.deepEqual(S.liveName(null), { custom: '', ai: '' });
});

test('mergeTx: increments keep earlier titles, newer ones win, a rewrite starts over', () => {
  let c = S.mergeTx(null, { id: X, size: 100, mtime: 5, off: 100, last: [{ t: 'user' }], a: 'First AI', f: ['hi'] });
  assert.deepEqual([c.aiTitle, c.prompts, c.offset], ['First AI', ['hi'], 100]);
  c = S.mergeTx(c, { id: X, size: 180, mtime: 6, off: 180, last: [{ t: 'assistant' }], c: 'Renamed' });
  assert.deepEqual([c.aiTitle, c.customTitle, c.prompts, c.offset, c.last[0].t], ['First AI', 'Renamed', ['hi'], 180, 'assistant']);
  const same = S.mergeTx(c, { id: X, size: 180, mtime: 6, same: 1 });
  assert.deepEqual([same.offset, same.last[0].t, same.customTitle], [180, 'assistant', 'Renamed']);
  const reset = S.mergeTx(c, { id: X, size: 50, mtime: 7, off: 50, reset: 1, last: [], f: ['again'] });
  assert.deepEqual([reset.customTitle, reset.prompts], [undefined, ['again']]);
  assert.equal(S.mergeTx(c, { id: X, missing: 1 }), null);
  assert.equal(S.mergeTx(c, { id: X, error: 'boom' }), c);
});

function havePython() {
  try {
    execFileSync('python3', ['-c', 'pass'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

test('node-side python: transcript tail, latest title records over the whole file, increments, pid files', { skip: !havePython() }, () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'takt-ss-'));
  try {
    const dir = path.join(home, '.claude', 'projects', '-srv-demo');
    fs.mkdirSync(dir, { recursive: true });
    const f = path.join(dir, X + '.jsonl');
    const line = (o) => JSON.stringify(o) + '\n';
    let body = '';
    body += line({ type: 'user', isMeta: true, message: { role: 'user', content: 'Caveat: meta' } });
    body += line({ parentUuid: null, type: 'user', message: { role: 'user', content: '<command-name>/model</command-name>' } });
    body += line({ parentUuid: null, type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'Build the session feed' }] }, timestamp: '2026-01-01T00:00:00.000Z' });
    body += line({ type: 'custom-title', customTitle: 'Early name', sessionId: X });
    body += line({ type: 'summary', summary: 'Old summary', leafUuid: Y });
    body += line({ type: 'assistant', message: { role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', name: 'Bash' }] }, timestamp: '2026-01-01T00:00:01.000Z' });
    body += 'x'.repeat(200000) + '\n';
    body += line({ type: 'custom-title', customTitle: 'Later name', sessionId: X });
    body += line({ type: 'ai-title', aiTitle: 'Feed for tab states', sessionId: X });
    body += line({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'ok' }] }, timestamp: '2026-01-01T00:00:02.000Z' });
    body += line({ type: 'last-prompt', lastPrompt: 'x', sessionId: X });
    fs.writeFileSync(f, body);
    const env = { ...process.env, HOME: home };
    const run = (hints) => {
      const out = execFileSync('python3', ['-c', S.STATE_PY, hints, String(process.pid)], { env, encoding: 'utf8' });
      return out.split('@@TX\n')[1].trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))[0];
    };
    const a = run(process.pid + '\t' + X + '\t0');
    assert.deepEqual([a.size, a.off, a.dir, a.c, a.a, a.s], [Buffer.byteLength(body), Buffer.byteLength(body), '-srv-demo', 'Later name', 'Feed for tab states', 'Old summary']);
    assert.deepEqual(a.f, ['<command-name>/model</command-name>', 'Build the session feed']);
    // newest first; the 64 KB tail window holds only the records after the big line
    assert.deepEqual(a.last.map((r) => [r.t, r.r || '', (r.k || []).join(',')]), [['user', '', 'tool_result']]);
    const cache = S.mergeTx(null, a);
    assert.deepEqual([cache.turn.q, cache.turn.added], ['Build the session feed', 0]);
    assert.equal(S.chooseTitle({ ...cache, id: X }).title, 'Later name');
    assert.equal(run(process.pid + '\t' + X + '\t' + a.off + '\t-srv-demo').same, 1);
    fs.appendFileSync(f, line({ type: 'ai-title', aiTitle: 'Renamed by Claude', sessionId: X }) + line({ type: 'system', subtype: 'turn_duration', timestamp: '2026-01-01T00:00:09.000Z' }));
    const b = run(process.pid + '\t' + X + '\t' + a.off + '\t-srv-demo');
    assert.deepEqual([b.a, b.f, b.last[0].s], ['Renamed by Claude', undefined, 'turn_duration']);
    const merged = S.mergeTx(cache, b);
    assert.deepEqual([merged.customTitle, merged.aiTitle], ['Later name', 'Renamed by Claude']);
    // without a hint nothing is read ...
    // an edit adds to the turn; only what was appended is read for it
    fs.appendFileSync(f, line({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Edit', input: { file_path: '/srv/demo/a.js', old_string: 'x', new_string: 'y' } }] } })
      + line({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'ok' }] }, toolUseResult: { filePath: '/srv/demo/a.js', structuredPatch: [{ lines: ['-x', '+y', '+z', ' same'] }] } }));
    const edited = S.mergeTx(merged, run(process.pid + '\t' + X + '\t' + b.off + '\t-srv-demo'));
    assert.deepEqual([edited.turn.q, edited.turn.added, edited.turn.removed, edited.turn.files], ['Build the session feed', 2, 1, ['/srv/demo/a.js']]);
    assert.deepEqual(edited.last[1].u, ['Edit', { file_path: '/srv/demo/a.js' }]);
    const plain = execFileSync('python3', ['-c', S.STATE_PY, '', String(process.pid)], { env, encoding: 'utf8' });
    assert.match(plain, /@@TX\n$/);
    // ... unless Claude's own ~/.claude/sessions/<pid>.json names the conversation
    fs.mkdirSync(path.join(home, '.claude', 'sessions'));
    fs.writeFileSync(path.join(home, '.claude', 'sessions', process.pid + '.json'), JSON.stringify({ pid: process.pid, sessionId: X, status: 'busy', name: 'Feed', nameSource: 'auto', statusUpdatedAt: 5, messagingSocketPath: '/x' }));
    fs.writeFileSync(path.join(home, '.claude', 'sessions', process.pid + '.abc.key'), 'never read');
    assert.equal(run('').id, X);
    const pids = execFileSync('python3', ['-c', P.PIDS_PY, String(process.pid), '999999999'], { env, encoding: 'utf8' });
    const pf = P.parsePidFiles(pids.split('\n'));
    assert.deepEqual(Array.from(pf.keys()), [process.pid]);
    assert.deepEqual(pf.get(process.pid), { sessionId: X, status: 'busy', statusUpdatedAt: 5, name: 'Feed', nameSource: 'auto', tmux: '', cwd: '' });
    assert.doesNotMatch(pids, /messagingSocketPath/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('pid files: the reaper snapshot and the duplicate guard use the exact conversation', () => {
  assert.equal(P.tmuxSessionOfPidFile('takt_ab:@4.%4'), 'takt_ab');
  const input = ['P 100 takt_A', 'C 101', '  100     1 bash -l', '  101   100 claude'].join('\n');
  assert.deepEqual(P.findConversationInGuardInput(input, X), ['takt_A 101']);
  assert.deepEqual(P.findConversationInGuardInput(input.replace('C 101', ''), X), []);
  const snap = R.parseSnapshot(stateOutput({ sessions: [{ name: 'takt_A', claude: true, conv: '', screen: [] }], pids: [{ pid: 1001, sessionId: Y, status: 'idle', name: 'n', nameSource: 'auto' }] }));
  assert.deepEqual([snap.sessions[0].claude.conversationId, snap.sessions[0].claude.conversationSource, snap.sessions[0].claude.pidFile.status], [Y, 'pidfile', 'idle']);
  assert.ok(snap.runningConversations.includes(Y));
});

test('buildStateScript: valid sh, hints passed as data', () => {
  const script = S.buildStateScript({ hints: [{ pid: 42, id: X, offset: 9, dir: '-srv-demo' }, { pid: 7, id: 'nope' }, { pid: 8, id: Y, dir: '../../etc' }] });
  execFileSync('sh', ['-n', '-c', script]);
  assert.match(script, /HINTS='42\t11111111-2222-4333-8444-555555555555\t9\t-srv-demo\n8\t66666666-7777-4888-9999-000000000000\t0\t\.\.\.\.etc'/);
  assert.match(script, /capture-pane -p -J -t "=\$s:" -S -40/);
  assert.match(script, /@@PANECMD/);
  assert.match(script, /@@PIDS/);
  assert.doesNotMatch(script, /nope/);
});

function stateOutput({ now = NOW, sessions = [], tx = [], pids = [] } = {}) {
  const L = ['@@TAKT_SNAPSHOT 1', '@@NOW ' + now, '@@MEM', 'MemTotal: 4000000 kB', 'MemAvailable: 2000000 kB', '@@TMUX 1', '@@SESSIONS'];
  for (const s of sessions) L.push([s.name, s.attached || 0, now - 5, now - 1000].join('\t'));
  L.push('@@PANES');
  sessions.forEach((s, i) => L.push([s.name, 1000 + i * 10, now - 5, 1, 1, '/srv/demo'].join('\t')));
  L.push('@@PANECMD');
  for (const s of sessions) L.push([s.name, 1, 1, s.claude ? 'claude' : 'bash'].join('\t'));
  L.push('@@PS');
  sessions.forEach((s, i) => {
    L.push((1000 + i * 10) + ' 1 4000 900 -bash');
    if (s.claude) L.push((1001 + i * 10) + ' ' + (1000 + i * 10) + ' 180000 800 claude' + (s.conv ? ' -r ' + s.conv : ''));
  });
  L.push('@@PROBE', '@@CWD', '@@JSONL', '@@TX');
  for (const t of tx) L.push(JSON.stringify(t));
  L.push('@@PIDS');
  for (const p of pids) L.push(JSON.stringify(p));
  for (const s of sessions) {
    L.push('@@SCREEN ' + s.name);
    for (const l of (s.screen || [])) L.push('|' + l);
  }
  L.push('@@END');
  return L.join('\n') + '\n';
}

test('parseStateOutput: sessions, screens, pane commands, transcript lines', () => {
  const out = stateOutput({ sessions: [{ name: 'takt_A', claude: true, conv: X, screen: SCREENS.working }, { name: 'takt_B', screen: ['$ '] }], tx: [{ id: X, size: 10, mtime: NOW, off: 10, last: [] }] });
  const p = S.parseStateOutput(out);
  assert.equal(p.ok, true);
  assert.deepEqual(p.snapshot.sessions.map((s) => [s.name, s.paneCommand, Boolean(s.claude)]).sort(), [['takt_A', 'claude', true], ['takt_B', 'bash', false]]);
  assert.equal(p.screens.get('takt_A').length, SCREENS.working.length);
  assert.equal(p.tx.get(X).size, 10);
  assert.equal(S.parseStateOutput(out.replace('@@END', '')).ok, false);
});

test('routeLooksDown, diffSessions, settings', () => {
  assert.equal(S.routeLooksDown(null), false);
  assert.equal(S.routeLooksDown({ candidates: [] }), false);
  assert.equal(S.routeLooksDown({ candidates: [{ samples: 5, consecFails: 2 }, { samples: 3, consecFails: 4 }] }), true);
  assert.equal(S.routeLooksDown({ candidates: [{ samples: 5, consecFails: 2 }, { samples: 3, consecFails: 0 }] }), false);
  assert.equal(S.routeLooksDown({ candidates: [{ samples: 0, consecFails: 0 }] }), false);
  const a = { key: 'n/a', state: 'idle' };
  const b = { key: 'n/b', state: 'working' };
  let d = S.diffSessions(new Map(), [a, b]);
  assert.deepEqual(d.upserts.map((x) => x.key), ['n/a', 'n/b']);
  d = S.diffSessions(d.nextSigs, [a, { ...b, state: 'idle' }]);
  assert.deepEqual([d.upserts.map((x) => x.key), d.removed], [['n/b'], []]);
  d = S.diffSessions(d.nextSigs, [a]);
  assert.deepEqual([d.upserts, d.removed], [[], ['n/b']]);
  assert.deepEqual(S.normalizeSettings({ notifyDone: false, sound: 'yes', extra: 1 }), { notifyAsking: true, notifyDone: false, sound: false });
});

test('decideNotifications: settings, looking, 30 s per session and kind', () => {
  const lastSent = new Map();
  const ev = (key, kind, extra = {}) => ({ key, kind, ...extra });
  const on = { notifyAsking: true, notifyDone: true };
  let out = S.decideNotifications([ev('n/a', 'asking'), ev('n/a', 'asking'), ev('n/b', 'done'), ev('n/c', 'done', { looking: true }), ev('n/d', 'other')], { settings: on, lastSent, now: 1000 });
  assert.deepEqual(out.map((e) => e.key + ':' + e.kind), ['n/a:asking', 'n/b:done']);
  out = S.decideNotifications([ev('n/a', 'asking'), ev('n/a', 'done')], { settings: on, lastSent, now: 20000 });
  assert.deepEqual(out.map((e) => e.key + ':' + e.kind), ['n/a:done']);
  assert.equal(S.decideNotifications([ev('n/a', 'asking')], { settings: on, lastSent, now: 31001 }).length, 1);
  assert.equal(S.decideNotifications([ev('n/x', 'asking'), ev('n/y', 'done')], { settings: { notifyAsking: false, notifyDone: false }, lastSent, now: 99999 }).length, 0);
});

test('muted: not on this computer, not on a phone; the "note" event ignores the settings of this computer', async (t) => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'takt-mute-')), 'notify.json');
  fs.writeFileSync(file, JSON.stringify({ notifyAsking: false, notifyDone: false }));
  const name = 'takt_' + X.slice(0, 28);
  let screen = SCREENS.working;
  const tx = [{ id: X, size: 500, mtime: NOW, off: 500, dir: '-srv-demo', last: [{ t: 'system', s: 'turn_duration', ts: iso(NOW - 1) }, { t: 'assistant', k: ['text'], y: '## Done\n**All** tests [pass](x).' }], a: 'Session feed' }];
  const node = { id: 'n1', badge: 'KR-1', sshHost: 'host-1', enabled: true };
  const make = () => S.createSessionState({ loadNodes: () => [node], settingsFile: file, coalesceMs: 60000, log() {}, platform: 'linux', which: () => null,
    sendJson() {}, readJsonBody: async (req) => JSON.parse((await req.toArray()).join('')),
    runCmd: async () => ({ exitCode: 0, stdout: stateOutput({ sessions: [{ name, claude: true, conv: X, screen }], tx }), stderr: '' }) });
  const ss = make();
  t.after(() => ss.stop());
  const seen = [];
  const res = { writeHead() {}, write: (s) => seen.push(String(s)), on() {} };
  const http = async (method, url, body) => {
    const req = Object.assign(require('node:stream').Readable.from([JSON.stringify(body || {})]), { method, headers: {} });
    const out = url.endsWith('/stream') ? res : { writeHead() {}, setHeader() {}, end() {} };
    await ss.handleHttp(req, out, new URL('http://localhost' + url));
  };
  await http('GET', '/api/session-state/stream');
  const turn = async () => {
    screen = SCREENS.working;
    await ss.round(node);
    screen = SCREENS.idle;
    await ss.round(node);
    ss.flushNotes();
    return seen.splice(0).filter((s) => s.startsWith('event: note')).map((s) => JSON.parse(s.slice(s.indexOf('data: ') + 6)));
  };
  await http('POST', '/api/session-state/mute', { id: X, muted: true });
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).muted[0], X);
  assert.deepEqual(await turn(), []);
  assert.equal(ss.snapshot().sessions[0].muted, true);
  const again = make(); // kept over a restart
  await again.round(node);
  assert.equal(again.snapshot().sessions[0].muted, true);
  again.stop();
  await http('POST', '/api/session-state/mute', { id: X, muted: false });
  const [note] = await turn();
  assert.equal(note.needsYou, 1);
  assert.deepEqual(note.events, [{ kind: 'done', key: 'n1/' + name, title: 'Session feed', session: name, nodeBadge: 'KR-1', tabId: '', question: '', said: 'Done All tests pass.' }]);
});

test('buildNotification: one session, or a coalesced burst', () => {
  const one = S.buildNotification([{ key: 'n1/takt_A', kind: 'asking', title: 'Fix the parser', nodeBadge: 'KR-1', tabId: X, question: 'Do you want to proceed?' }], { port: 3190 });
  assert.deepEqual([one.title, one.subtitle, one.message, one.url], ['Claude 等你确认', 'KR-1', 'Fix the parser：Do you want to proceed?', 'http://localhost:3190/?tab=' + X]);
  const many = S.buildNotification([{ key: 'a', kind: 'done', title: 'One' }, { key: 'b', kind: 'asking', title: 'Two', tabId: Y }, { key: 'c', kind: 'done', session: 'takt_C' }], { port: 3190 });
  assert.deepEqual([many.title, many.message, many.url], ['Claude：1 个等你确认，2 个已完成', 'One、Two、takt_C', 'http://localhost:3190/?tab=' + Y]);
  assert.equal(S.buildNotification([]), null);
});

test('buildNotifyCommand: terminal-notifier, osascript (escaped), notify-send, nothing', () => {
  const note = { title: 'Claude 已完成', subtitle: 'KR-1', message: '-say "hi" \\ there\nnext', url: 'http://localhost:3080/?tab=' + X, group: 'takt-x' };
  const tn = S.buildNotifyCommand(note, { platform: 'darwin', which: (b) => (b === 'terminal-notifier' ? '/opt/bin/terminal-notifier' : '/usr/bin/osascript'), sound: true });
  assert.equal(tn.cmd, '/opt/bin/terminal-notifier');
  assert.equal(tn.args[tn.args.indexOf('-open') + 1], note.url);
  assert.equal(tn.args[tn.args.indexOf('-message') + 1], ' -say "hi" \\ there next');
  assert.ok(tn.args.includes('-sound'));
  const osa = S.buildNotifyCommand(note, { platform: 'darwin', which: (b) => (b === 'osascript' ? '/usr/bin/osascript' : '') });
  assert.deepEqual(osa, { cmd: '/usr/bin/osascript', args: ['-e', 'display notification "-say \\"hi\\" \\\\ there next" with title "Claude 已完成" subtitle "KR-1"'] });
  assert.equal(S.appleScriptString('a"b\\c\x07'), '"a\\"b\\\\c "');
  const ns = S.buildNotifyCommand(note, { platform: 'linux', which: (b) => (b === 'notify-send' ? '/usr/bin/notify-send' : '') });
  assert.deepEqual(ns.args.slice(-3), ['--', 'Claude 已完成 · KR-1', ' -say "hi" \\ there next']);
  assert.equal(S.buildNotifyCommand(note, { platform: 'linux', which: () => '' }), null);
  assert.equal(S.buildNotifyCommand(note, { platform: 'win32', which: () => 'x' }), null);
});

test('createSessionState: rounds, hints, done-unread, viewed, notifications, reaper hand-off, offline', async () => {
  const name = 'takt_' + X.slice(0, 28);
  let screenA = SCREENS.working;
  let txLines = [];
  const scripts = [];
  const runCmd = async (cmd, args) => {
    scripts.push(String(args[args.length - 1]));
    return { exitCode: 0, stdout: stateOutput({ sessions: [{ name, claude: true, conv: X, screen: screenA }, { name: 'takt_shell', screen: ['$ '] }], tx: txLines }), stderr: '' };
  };
  const ingested = [];
  const notes = [];
  const node = { id: 'n1', badge: 'KR-1', sshHost: 'host-1', enabled: true };
  const ss = S.createSessionState({
    loadNodes: () => [node],
    runCmd,
    openTabsOnNode: () => [{ tabId: X, tmux: name }],
    reaper: { ingest: (id, snap) => ingested.push([id, snap.sessions.length]) },
    platform: 'linux',
    which: (b) => '/usr/bin/' + b,
    notifyExec: (cmd, args, cb) => { notes.push([cmd, args]); cb(null); },
    coalesceMs: 60000,
    log: () => {},
  });
  await ss.round(node);
  let snap = ss.snapshot();
  assert.deepEqual(snap.sessions.map((s) => [s.session, s.state, s.dot]), [[name, 'working', 'working'], ['takt_shell', 'exited', 'exited']]);
  assert.deepEqual([snap.sessions[0].tabIds, snap.sessions[0].title, snap.nodes[0].online], [[X], '会话 11111111', true]);
  assert.deepEqual(ingested, [['n1', 2]]);
  txLines = [{ id: X, size: 500, mtime: NOW, off: 500, dir: '-srv-demo', last: [{ t: 'system', s: 'turn_duration', ts: iso(NOW - 1) }], a: 'Session feed' }];
  screenA = SCREENS.idle;
  await ss.round(node);
  assert.match(scripts[1], /HINTS='\\''1001\t11111111-2222-4333-8444-555555555555\t0\t'/);
  snap = ss.snapshot();
  assert.deepEqual([snap.sessions[0].title, snap.sessions[0].titleSource, snap.sessions[0].state, snap.sessions[0].dot, snap.needsYou], ['Session feed', 'ai', 'idle', 'done', 1]);
  const sent = ss.flushNotes();
  assert.equal(sent.cmd, '/usr/bin/notify-send');
  assert.equal(notes.length, 1);
  assert.match(notes[0][1].join(' '), /Claude 已完成 · KR-1 Session feed/);
  await ss.round(node);
  assert.match(scripts[2], /HINTS='\\''1001\t11111111-2222-4333-8444-555555555555\t500\t-srv-demo'/);
  ss.noteFocus({ clientId: 'c1', tabId: X, nodeId: 'n1', visible: true });
  snap = ss.snapshot();
  assert.deepEqual([snap.sessions[0].dot, snap.needsYou], ['idle', 0]);
  screenA = SCREENS.askBash;
  await ss.round(node);
  assert.deepEqual([ss.snapshot().sessions[0].state, ss.snapshot().sessions[0].ask.question], ['asking', 'Do you want to proceed?']);
  assert.equal(ss.flushNotes(), null); // the user is looking at that tab
  // a machine of the TAKT in Cloudflare: the phones hear about it, its own desktop does not
  const quiet = S.createSessionState({ loadNodes: () => [node], runCmd, platform: 'linux', which: (b) => '/usr/bin/' + b, notifyHere: false, notifyExec: () => assert.fail('no note on this computer'), coalesceMs: 60000, log: () => {} });
  await quiet.round(node);
  screenA = SCREENS.idle;
  await quiet.round(node);
  assert.equal(quiet.flushNotes(), null);
  ss.noteRename(X, 'My own name');
  assert.equal(ss.snapshot().sessions[0].title, 'My own name');
  const bad = S.createSessionState({ loadNodes: () => [node], runCmd: async () => ({ exitCode: 255, stdout: '', stderr: 'ssh: connect to host host-1 port 22: Connection refused' }), log: () => {} });
  await bad.round(node);
  assert.equal(bad.snapshot().nodes[0].online, null);
  await bad.round(node);
  assert.equal(bad.snapshot().nodes[0].online, false);
  assert.match(bad.snapshot().nodes[0].error, /Connection refused/);
  ss.stop();
  bad.stop();
});

test('screen: the trust question of a new folder counts as waiting for you (options without numbers)', () => {
  const r = S.classifyScreen(['─'.repeat(60), ' Trust this folder?', ' /srv/app', ' Files here can run code without asking. Learn more', ' ❯ No, exit', '   Yes, I trust this folder', ' enter to confirm · esc to cancel'].join('\n'));
  assert.equal(r.state, 'asking');
  assert.equal(r.ask.question, 'Trust this folder?');
});
