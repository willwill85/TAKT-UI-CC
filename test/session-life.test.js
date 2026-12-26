'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const P = require('../server/remote-procs');
const R = require('../server/session-reaper');
const G = require('../server/conversation-guard');

const X = '11111111-2222-4333-8444-555555555555';
const Y = '66666666-7777-4888-9999-000000000000';
const Z = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

// ---------------------------------------------------------------------------------------------------------
// Claude process / conversation id rules
// ---------------------------------------------------------------------------------------------------------
test('isClaudeArgs: the CLI itself, not shells that mention it', () => {
  assert.equal(P.isClaudeArgs('claude'), true);
  assert.equal(P.isClaudeArgs(`/root/.local/bin/claude --resume ${X} --model opus`), true);
  assert.equal(P.isClaudeArgs('/root/.local/share/claude/versions/2.1.3 -r x'), true);
  assert.equal(P.isClaudeArgs('node /usr/lib/node_modules/@anthropic-ai/claude-code/cli.js -r x'), true);
  assert.equal(P.isClaudeArgs('node /root/.npm-global/bin/claude --session-id x'), true);
  assert.equal(P.isClaudeArgs(`bash -c claude -r ${X} || claude --session-id ${X}`), false);
  assert.equal(P.isClaudeArgs('sh -c export PATH=x; claude -r abc'), false);
  assert.equal(P.isClaudeArgs('node server.js'), false);
  assert.equal(P.isClaudeArgs('claude-mcp-helper --x'), false);
  assert.equal(P.isClaudeArgs(''), false);
});

test('conversation ids from Claude arguments', () => {
  assert.equal(P.conversationIdFromArgs(`claude -r ${X}`), X);
  assert.equal(P.conversationIdFromArgs(`claude --resume=${X.toUpperCase()}`), X);
  assert.equal(P.conversationIdFromArgs(`claude --model opus --session-id ${Y}`), Y);
  assert.equal(P.conversationIdFromArgs('claude -r'), '');
  assert.equal(P.conversationIdFromArgs('claude --continue'), '');
  assert.equal(P.argsHaveConversation(`claude -r ${X}`, X), true);
  assert.equal(P.argsHaveConversation(`claude --session-id=${X}`, X), true);
  assert.equal(P.argsHaveConversation(`claude -r ${X}x`, X), false);
  assert.equal(P.argsHaveConversation(`claude ${X}`, X), false);
});

// ---------------------------------------------------------------------------------------------------------
// Duplicate detection from tmux + ps output (JS and the awk program that runs on the node)
// ---------------------------------------------------------------------------------------------------------
const GUARD_INPUT = [
  'P 100 takt_A',
  'P 200 takt_B',
  'P 300 work',
  'P 400 takt_C',
  // takt_A: bash -> claude -r X (-> an MCP server child)
  '  100     1 bash -l',
  `  101   100 claude -r ${X}`,
  '  102   101 node /opt/mcp/server.js',
  // takt_B: a fresh shell
  '  200     1 bash -l',
  // "work" (not TAKT): node-based claude on X too
  '  300     1 -zsh',
  `  301   300 node /usr/lib/node_modules/@anthropic-ai/claude-code/cli.js --session-id ${X}`,
  // takt_C: claude on another conversation, launched through a wrapper
  '  400     1 bash -l',
  '  401   400 timeout 90 claude',
  `  402   401 claude --resume=${Y}`,
  // outside tmux: the remote shell of the check itself mentions X, and a stray claude
  `  500     1 sh -c ID='${X}'; claude -r ${X}`,
  `  600     1 claude -r ${X}`,
].join('\n');

test('findConversationInGuardInput: which sessions run a conversation', () => {
  assert.deepEqual(P.findConversationInGuardInput(GUARD_INPUT, X), ['takt_A 101', 'work 301', '- 600']);
  assert.deepEqual(P.findConversationInGuardInput(GUARD_INPUT, Y), ['takt_C 402']);
  assert.deepEqual(P.findConversationInGuardInput(GUARD_INPUT, Z), []);
  assert.deepEqual(P.findConversationInGuardInput(GUARD_INPUT, ''), []);
});

function availableAwks() {
  const out = [];
  for (const cand of [['awk'], ['mawk'], ['gawk'], ['busybox', 'awk']]) {
    try {
      execFileSync(cand[0], [...cand.slice(1), 'BEGIN { exit 0 }'], { stdio: 'ignore' });
      out.push(cand);
    } catch {}
  }
  return out;
}

test('DUP_AWK (runs on the node) agrees with the JS rules', (t) => {
  const awks = availableAwks();
  if (!awks.length) {
    t.skip('no awk on this machine');
    return;
  }
  for (const awk of awks) {
    const run = (id, self) => execFileSync(awk[0], [...awk.slice(1), '-v', `id=${id}`, '-v', `self=${self}`, P.DUP_AWK], { input: GUARD_INPUT, encoding: 'utf8' })
      .split('\n').filter(Boolean).sort();
    const label = awk.join(' ');
    assert.deepEqual(run(X, 'takt_B'), ['- 600', 'takt_A 101', 'work 301'], label);
    assert.deepEqual(run(Y, 'takt_C'), ['@SELF 402', 'takt_C 402'].sort(), label);
    assert.deepEqual(run(Z, 'takt_A'), ['@SELF 101'], label);
    assert.deepEqual(run(Z, 'takt_B'), [], label);
  }
});

test('parseGuardOutput', () => {
  assert.deepEqual(G.parseGuardOutput('noise\n@@DUP takt_A\n'), { state: 'dup', session: 'takt_A', elsewhere: false });
  assert.deepEqual(G.parseGuardOutput('@@LAUNCHED takt_B elsewhere'), { state: 'launched', session: 'takt_B', elsewhere: true });
  assert.deepEqual(G.parseGuardOutput('@@ALREADY takt_B'), { state: 'already', session: 'takt_B', elsewhere: false });
  assert.deepEqual(G.parseGuardOutput('@@FREE '), { state: 'free', session: '', elsewhere: false });
  assert.equal(G.parseGuardOutput('@@SELF_BUSY takt_B').state, 'self-busy');
  assert.equal(G.parseGuardOutput('@@DUP bad;name').state, 'error');
  assert.equal(G.parseGuardOutput('').state, 'error');
  assert.equal(G.parseGuardOutput('@@ERR no-tmux').error, 'no-tmux');
});

test('buildGuardScript passes every value as a quoted shell word', () => {
  const s = G.buildGuardScript({ convId: X, self: 'takt_B', cwd: "/root/it's here", launchCmd: `claude -r ${X}; echo x` });
  assert.match(s, /CWD='\/root\/it'\\''s here'/);
  assert.match(s, new RegExp(`CMD='claude -r ${X}; echo x'`));
  assert.match(s, /WAIT=0/);
  execFileSync('sh', ['-n', '-c', s]);
});

test('tmux alias store: set / get / survive reload / drop by target', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'takt-alias-test-'));
  try {
    const a = G.createTmuxAliasStore(dir);
    assert.equal(a.get('tab-1'), '');
    assert.equal(a.set('tab-1', 'takt_abc'), true);
    assert.equal(a.set('tab-2', 'takt_abc'), true);
    assert.equal(a.set('tab-3', 'not a tmux name'), false);
    assert.equal(a.get('tab-1'), 'takt_abc');
    assert.equal(fs.readFileSync(path.join(dir, 'tab-1'), 'utf8').trim(), 'takt_abc');
    const b = G.createTmuxAliasStore(dir);
    assert.equal(b.get('tab-2'), 'takt_abc');
    assert.deepEqual(b.deleteTarget('takt_abc').sort(), ['tab-1', 'tab-2']);
    assert.equal(b.get('tab-1'), '');
    assert.equal(fs.existsSync(path.join(dir, 'tab-1')), false);
    assert.equal(b.delete('tab-1'), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------------------
// Snapshot parsing
// ---------------------------------------------------------------------------------------------------------
const NOW = 1000000;
function snapshotText({ mem = [3900000, 2000000], extra = '' } = {}) {
  const T = '\t';
  return [
    'Last login: ...',
    '@@TAKT_SNAPSHOT 1',
    `@@NOW ${NOW}`,
    '@@MEM',
    `MemTotal:       ${mem[0]} kB`,
    `MemAvailable:   ${mem[1]} kB`,
    '@@TMUX 1',
    '@@SESSIONS',
    `takt_A${T}0${T}${NOW - 30 * 3600}${T}${NOW - 40 * 3600}`, // detached, idle 30 h, claude -r X
    `takt_B${T}1${T}${NOW - 50}${T}${NOW - 3600}`, // attached, working
    `takt_C${T}0${T}${NOW - 9 * 3600}${T}${NOW - 10 * 3600}`, // detached, plain claude (transcript id)
    `takt_D${T}0${T}${NOW - 48 * 3600}${T}${NOW - 49 * 3600}`, // detached shell running a build
    `work${T}0${T}${NOW - 99 * 3600}${T}${NOW - 99 * 3600}`, // not TAKT
    '@@PANES',
    `takt_A${T}100${T}${NOW - 30 * 3600 + 10}${T}1${T}1${T}/root/work/a`,
    `takt_B${T}200${T}${NOW - 20}${T}1${T}1${T}/root/work/b`,
    `takt_C${T}300${T}${NOW - 9 * 3600}${T}1${T}1${T}/root/work/c dir`,
    `takt_D${T}400${T}${NOW - 48 * 3600}${T}1${T}1${T}/root/work/d`,
    `work${T}900${T}${NOW - 99 * 3600}${T}1${T}1${T}/root`,
    '@@PS',
    '  100     1   4000  144000 bash -l',
    `  101   100 150000  100000 claude -r ${X}`,
    '  102   101  30000  100000 node /opt/mcp/server.js',
    '  200     1   4000    3600 bash -l',
    '  201   200 220000    3000 claude',
    '  300     1   4000   36000 bash -l',
    '  301   300 180000   35000 claude',
    '  400     1   4000  176000 bash -l',
    '  401   400  90000  170000 make -j4',
    '  900     1   3000  356000 -zsh',
    `  901   900 200000  300000 claude -r ${Z}`,
    '  950     1   3000      30 tmux -L takt-usage new-session',
    '  951   950 120000      30 claude',
    '@@PROBE',
    `951${T}${NOW - 30}`,
    '@@CWD',
    `101${T}/root/work/a`,
    `201${T}/root/work/b`,
    `301${T}/root/work/c dir`,
    '@@JSONL',
    `301${T}${Y}${T}${NOW - 9 * 3600 - 5}`,
    `301${T}${Z}${T}${NOW - 100}`,
    '@@SCREEN takt_A',
    '|● Done.',
    '|',
    '|──────────────────────────',
    '|❯ ',
    '|──────────────────────────',
    '|  ? for shortcuts',
    '@@SCREEN takt_B',
    '|✻ Cogitating… (12s · ↓ 1.2k tokens · esc to interrupt)',
    '|',
    '|──────────────────────────',
    '|❯ ',
    '|──────────────────────────',
    '@@SCREEN takt_C',
    '|❯ ',
    '@@SCREEN takt_D',
    '|$ make -j4',
    extra,
    '@@END',
  ].join('\n');
}

test('parseSnapshot: memory, takt sessions, Claude, busy, transcript ids, usage probe', () => {
  const s = R.parseSnapshot(snapshotText());
  assert.equal(s.ok, true);
  assert.equal(s.now, NOW);
  assert.deepEqual(s.mem, { totalKb: 3900000, availableKb: 2000000, availablePct: 51.3 });
  assert.equal(s.otherSessionCount, 1);
  const by = Object.fromEntries(s.sessions.map((x) => [x.name, x]));
  assert.deepEqual(Object.keys(by).sort(), ['takt_A', 'takt_B', 'takt_C', 'takt_D']);

  assert.equal(by.takt_A.claude.pid, 101);
  assert.equal(by.takt_A.claude.conversationId, X);
  assert.equal(by.takt_A.claude.conversationSource, 'args');
  assert.equal(by.takt_A.claude.rssKb, 180000);
  assert.equal(by.takt_A.rssKb, 184000);
  assert.equal(by.takt_A.idleSec, 30 * 3600 - 10);
  assert.equal(by.takt_A.status, 'idle');
  assert.equal(by.takt_A.busy, false);

  assert.equal(by.takt_B.status, 'working');
  assert.equal(by.takt_B.busy, true);
  assert.equal(by.takt_B.attached, 1);

  // plain "claude": newest transcript written after it started and not after the pane's last output
  assert.equal(by.takt_C.claude.conversationId, Y);
  assert.equal(by.takt_C.claude.conversationSource, 'transcript');
  assert.equal(by.takt_C.claude.cwd, '/root/work/c dir');

  assert.equal(by.takt_D.claude, null);
  assert.equal(by.takt_D.busy, true);
  assert.equal(by.takt_D.busyReason, 'jobs');

  assert.deepEqual(s.outsideClaude, { count: 1, rssKb: 200000 });
  assert.deepEqual(s.usageProbe, { running: true, pids: [951], rssKb: 120000, ageSec: 30 });
  assert.ok(s.runningConversations.includes(X) && s.runningConversations.includes(Y) && s.runningConversations.includes(Z));
});

test('parseSnapshot: a command Claude left running keeps the session, its helpers do not', () => {
  const at = '  102   101  30000  100000 node /opt/mcp/server.js';
  const withProcs = (...rows) => R.parseSnapshot(snapshotText().replace(at, [at, ...rows].join('\n'))).sessions.find((s) => s.name === 'takt_A');
  const bg = withProcs('  103   101   3000    5000 /bin/bash -c source /root/.claude/shell-snapshots/snapshot-bash-1-x.sh 2>/dev/null || true && npm run dev', '  104   103  90000    5000 node dev.js');
  assert.deepEqual([bg.busy, bg.busyReason, bg.status], [true, 'background', 'idle']);
  assert.equal(withProcs('  105   101   3000    5000 git fsmonitor--daemon run --detach').busy, false);
});

test('parseSnapshot: a cut-off answer is not ok (nothing gets closed)', () => {
  const text = snapshotText().replace('@@END', '');
  const s = R.parseSnapshot(text);
  assert.equal(s.ok, false);
  assert.deepEqual(R.decideClosures(s, { autoClose: '2h' }).closures, []);
});

// ---------------------------------------------------------------------------------------------------------
// Which sessions to close
// ---------------------------------------------------------------------------------------------------------
function sess(name, { idleH, attached = 0, busy = false, rssMb = 200 } = {}) {
  return { name, attached, busy, idleSec: Math.round(idleH * 3600), lastActivity: NOW - Math.round(idleH * 3600), rssKb: rssMb * 1024, claude: null };
}
function snap(sessions, { totalMb = 4000, availMb = 2000 } = {}) {
  return { ok: true, now: NOW, mem: { totalKb: totalMb * 1024, availableKb: availMb * 1024 }, sessions };
}

test('decideClosures: only detached, closed-tab, idle takt sessions past the threshold', () => {
  const s = snap([
    sess('takt_old', { idleH: 30 }),
    sess('takt_recent', { idleH: 3 }),
    sess('takt_attached', { idleH: 50, attached: 1 }),
    sess('takt_busy', { idleH: 50, busy: true }),
    sess('takt_open', { idleH: 50 }),
    sess('work', { idleH: 99 }),
  ]);
  const d = R.decideClosures(s, { autoClose: '24h', openTmux: new Set(['takt_open']) });
  assert.deepEqual(d.closures.map((c) => [c.name, c.reason]), [['takt_old', 'idle']]);
  const why = Object.fromEntries(d.keep.map((k) => [k.name, k.why]));
  assert.deepEqual(why, { takt_recent: 'recent', takt_attached: 'attached', takt_busy: 'busy', takt_open: 'open-tab', work: 'not-takt' });
  assert.equal(d.pressure, false);

  assert.deepEqual(R.decideClosures(s, { autoClose: '2h', openTmux: new Set(['takt_open']) }).closures.map((c) => c.name), ['takt_old', 'takt_recent']);
  assert.deepEqual(R.decideClosures(s, { autoClose: '3d' }).closures, []);
});

test('decideClosures: "off" closes nothing, even under memory pressure', () => {
  const s = snap([sess('takt_old', { idleH: 300 })], { availMb: 100 });
  const d = R.decideClosures(s, { autoClose: 'off' });
  assert.deepEqual(d.closures, []);
  assert.equal(d.pressure, true);
});

test('decideClosures: memory pressure closes detached sessions idle > 2h, oldest first, until 25% free', () => {
  const s = snap([
    sess('takt_a', { idleH: 3, rssMb: 300 }),
    sess('takt_b', { idleH: 10, rssMb: 300 }),
    sess('takt_c', { idleH: 5, rssMb: 300 }),
    sess('takt_d', { idleH: 1.5, rssMb: 900 }), // too recent even under pressure
    sess('takt_e', { idleH: 40, attached: 1, rssMb: 900 }), // attached: never
    sess('takt_f', { idleH: 40, busy: true, rssMb: 900 }), // busy: never
  ], { totalMb: 4000, availMb: 400 }); // 10 % free, target 25 % = 1000 MB
  const d = R.decideClosures(s, { autoClose: '24h' });
  assert.equal(d.pressure, true);
  assert.deepEqual(d.closures.map((c) => [c.name, c.reason]), [['takt_b', 'memory'], ['takt_c', 'memory']]);
  assert.equal(d.projectedPct, 25);

  // sessions past the normal threshold go first and count towards the target
  const s2 = snap([sess('takt_x', { idleH: 30, rssMb: 700 }), sess('takt_y', { idleH: 3, rssMb: 300 })], { totalMb: 4000, availMb: 400 });
  assert.deepEqual(R.decideClosures(s2, { autoClose: '24h' }).closures.map((c) => [c.name, c.reason]), [['takt_x', 'idle']]);

  // not enough to close: closes all candidates, never the protected ones
  const s3 = snap([sess('takt_a', { idleH: 3, rssMb: 50 }), sess('takt_z', { idleH: 1, rssMb: 900 })], { totalMb: 4000, availMb: 100 });
  assert.deepEqual(R.decideClosures(s3, { autoClose: '24h' }).closures.map((c) => c.name), ['takt_a']);
});

test('decideClosures on a parsed snapshot', () => {
  const s = R.parseSnapshot(snapshotText({ mem: [4000000, 300000] }));
  const d = R.decideClosures(s, { autoClose: '24h' });
  // takt_A: idle 30 h; takt_C (9 h) only because of memory pressure; takt_B attached, takt_D busy
  assert.deepEqual(d.closures.map((c) => [c.name, c.reason]), [['takt_A', 'idle'], ['takt_C', 'memory']]);
  assert.deepEqual(R.decideClosures(s, { autoClose: '24h', openTmux: new Set(['takt_A']) }).closures.map((c) => c.name), ['takt_C']);
});

test('idle settings', () => {
  assert.equal(R.normalizeIdleSetting('6h'), '6h');
  assert.equal(R.normalizeIdleSetting('off'), 'off');
  assert.equal(R.normalizeIdleSetting('7h'), '24h');
  assert.equal(R.normalizeIdleSetting(undefined), '24h');
  assert.equal(R.idleThresholdSec('3d'), 259200);
  assert.equal(R.idleThresholdSec('off'), null);
});

test('close script re-checks on the node and only touches takt_* names', () => {
  const script = R.buildCloseScript([
    { name: 'takt_A', lastActivity: 123, claudePid: 101 },
    { name: 'work; rm -rf /', lastActivity: 1 },
  ]);
  assert.match(script, /kill-session -t '=takt_A'/);
  assert.match(script, /-le 123/);
  assert.doesNotMatch(script, /rm -rf/);
  execFileSync('sh', ['-n', '-c', script]);
  assert.deepEqual(R.parseCloseOutput('@@CLOSED takt_A\n@@CHANGED takt_B 1 2 3\n@@GONE takt_C\n@@TERM 101\n@@END\n'), {
    closed: ['takt_A'], changed: ['takt_B'], gone: ['takt_C'], failed: [], terminated: [101], complete: true,
  });
});

test('snapshot command is valid sh', () => {
  execFileSync('sh', ['-n', '-c', R.SNAPSHOT_SH]);
  assert.match(R.buildSnapshotCommand(), /^sh -c '/);
});

test('reaper: snapshot -> close -> SQLite record -> dormant -> reopened; settings "off"', async () => {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(':memory:');
  const remoteCalls = [];
  const runCmd = async (cmd, args) => {
    const remote = String(args[args.length - 1]);
    remoteCalls.push(remote);
    if (remote.includes('@@TAKT_SNAPSHOT')) return { exitCode: 0, stdout: snapshotText(), stderr: '' };
    if (remote.includes('kill-session')) return { exitCode: 0, stdout: '@@CLOSED takt_A\n@@END\n', stderr: '' };
    return { exitCode: 1, stdout: '', stderr: 'unexpected' };
  };
  const closed = [];
  const reaper = R.createSessionReaper({
    db,
    loadNodes: () => [{ id: 'n1', sshHost: 'host-1', enabled: true }, { id: 'n2', sshHost: '', enabled: true }],
    runCmd,
    warmupMs: 0,
    openTmuxSessions: () => new Set(),
    describeSession: () => ({ title: 'A title' }),
    onSessionsClosed: ({ records }) => closed.push(...records),
    log: () => {},
  });
  await reaper.tick();
  assert.equal(remoteCalls.length, 2); // one snapshot (n2 has no ssh host) + one close
  assert.match(remoteCalls[1], /kill-session -t '\\''=takt_A'/);
  assert.doesNotMatch(remoteCalls[1], /takt_B|takt_C|takt_D/);
  assert.equal(closed.length, 1);
  assert.equal(closed[0].conversationId, X);
  assert.equal(closed[0].cwd, '/root/work/a');
  assert.equal(closed[0].reason, 'idle');
  assert.equal(closed[0].freedRssKb, 184000);
  assert.deepEqual(reaper.dormantList().map((d) => [d.nodeId, d.id]), [['n1', X]]);
  assert.equal(reaper.dormantRecord('n1', X).title, 'A title');
  assert.equal(reaper.recentClosures('n1').length, 1);
  assert.equal(reaper.cached('n1').snapshot.sessions.some((s) => s.name === 'takt_A'), false);
  reaper.markReopened('n1', X);
  assert.deepEqual(reaper.dormantList(), []);

  assert.equal(reaper.getSettings('n1').autoClose, '24h');
  assert.equal(reaper.setSettings('n1', { autoClose: 'off' }).autoClose, 'off');
  remoteCalls.length = 0;
  await reaper.tick();
  assert.equal(remoteCalls.length, 1); // snapshot only
  assert.equal(reaper.isMemoryLow('n1'), false);
});

test('reaper: manual close refuses open tabs and needs force for busy sessions', async () => {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(':memory:');
  const runCmd = async (cmd, args) => {
    const remote = String(args[args.length - 1]);
    if (remote.includes('@@TAKT_SNAPSHOT')) return { exitCode: 0, stdout: snapshotText(), stderr: '' };
    const m = remote.match(/kill-session -t '\\''=(takt_[A-Za-z0-9_-]+)'/);
    return { exitCode: 0, stdout: `@@CLOSED ${m ? m[1] : ''}\n@@END\n`, stderr: '' };
  };
  const reaper = R.createSessionReaper({
    db,
    loadNodes: () => [{ id: 'n1', sshHost: 'host-1', enabled: true }],
    runCmd,
    openTmuxSessions: () => new Set(['takt_C']),
    log: () => {},
  });
  assert.equal((await reaper.closeNow('n1', 'work')).status, 400);
  assert.equal((await reaper.closeNow('nX', 'takt_A')).status, 404);
  assert.equal((await reaper.closeNow('n1', 'takt_C')).status, 409);
  const busy = await reaper.closeNow('n1', 'takt_D');
  assert.equal(busy.ok, false);
  assert.equal(busy.needsForce, true);
  assert.equal((await reaper.closeNow('n1', 'takt_D', { force: true })).ok, true);
  assert.equal((await reaper.closeNow('n1', 'takt_C', { force: true })).openTab, true); // open on the computer: asked apart
  assert.equal((await reaper.closeNow('n1', 'takt_C', { force: true, evenOpen: true })).ok, true);
  const r = await reaper.closeNow('n1', 'takt_A');
  assert.equal(r.ok, true);
  assert.equal(r.record.reason, 'manual');
});
