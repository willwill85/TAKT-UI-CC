'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { buildComposeCommand, parseComposeResult } = require('../server/claude-chat/compose-send');
const { classifyClaudeScreen, parseClaudePanel, sendPanelKeys } = require('../server/claude-chat/tmux-bridge');
const { createChatHub } = require('../server/claude-chat/chat-hub');
const { REMOTE_JSONL_PY } = require('../server/claude-chat/remote-jsonl');

const RULE = '─'.repeat(80);
const TOP = '▔'.repeat(80);
const BOX = [RULE, '❯ ', RULE, '  ? for shortcuts'];
const EFFORT = ['● done', TOP, '  Effort', '', '  ❯ low', '    high', '', '  ←/→ to adjust · Enter to confirm · Esc to cancel'];

test('command panels are panels, not questions', () => {
  const sc = classifyClaudeScreen(EFFORT.join('\n'));
  assert.equal(sc.ask, null);
  assert.equal(sc.panel.title, 'Effort');
  assert.deepEqual(sc.panel.lines, ['❯ low', '  high']);
  assert.match(sc.panel.hint, /Esc to cancel/);
});

test('a closed panel, and a permission prompt under the same rule, are not panels', () => {
  assert.equal(parseClaudePanel([...EFFORT, ...BOX]), null);
  const ask = [TOP, '  Bash command', '', '  Do you want to proceed?', '  ❯ 1. Yes', '    2. No', '', '  Esc to cancel'];
  assert.equal(parseClaudePanel(ask), null);
  assert.ok(classifyClaudeScreen(ask.join('\n')).ask);
});

test('panel keys: only known keys, and only while a panel is on screen', async () => {
  const cmds = [];
  const runCmd = async (c, args) => { cmds.push(args[args.length - 1]); return { exitCode: 0, stdout: '' }; };
  const base = { sshHost: 'takt-test.invalid', tmuxSess: 'takt_x', runCmd };
  assert.equal((await sendPanelKeys({ ...base, keys: ['C-c', 'kill-server', '\n'] })).ok, false);
  assert.equal(cmds.length, 0);
  assert.equal((await sendPanelKeys({ ...base, keys: ['Down', "'"] })).ok, true);
  assert.match(cmds[0], /^if tmux capture-pane .*grep -q/);
  assert.ok(cmds[0].includes("send-keys -t '=takt_x:' Down"));
});

test('compose result: no answer from the node is a failure, never "sent"', () => {
  assert.equal(parseComposeResult({ exitCode: 255, stdout: '' }).ok, false);
  assert.equal(parseComposeResult({ exitCode: 0, stdout: '{"ok": true, "verified": true}' }).verified, true);
  assert.equal(parseComposeResult({ exitCode: 0, stdout: '{"ok": false, "error": "pasting"}' }).stuck, true);
});

// the node's part, against a stand-in tmux that shows a fixed screen and records what it is asked to do
// (`later`: what it shows from the third look on)
function runOnScreen(screen, { program = 'bash', sent = '', ...cfg }, hasSession = true, later = null) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'takt-compose-'));
  try {
    fs.writeFileSync(path.join(dir, 'screen'), screen.join('\n'));
    if (later) fs.writeFileSync(path.join(dir, 'later'), later.join('\n'));
    fs.writeFileSync(path.join(dir, 'tmux'), `#!/bin/sh
echo "$*" >> '${dir}/log'
case "$1" in
  has-session) exit ${hasSession ? 0 : 1};;
  capture-pane) if [ -f '${dir}/later' ] && [ "$(grep -c capture-pane '${dir}/log')" -gt 2 ]; then cat '${dir}/later'; else cat '${dir}/screen'; fi;;
  display-message) case "$*" in *pane_pid*) echo "0 ${program}";; *) echo 0;; esac;;
  load-buffer) cat > /dev/null;;
  show-options) echo '${sent}';;
esac
`, { mode: 0o755 });
    const r = spawnSync('sh', ['-c', buildComposeCommand({ sess: 'takt_x', delay: 0.01, isAsk: false, ...cfg })], { encoding: 'utf8', env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } });
    return { ...parseComposeResult({ exitCode: r.status, stdout: r.stdout }), log: fs.readFileSync(path.join(dir, 'log'), 'utf8') };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('node side: refuses instead of typing into the wrong place', () => {
  const shell = runOnScreen(['user@host:~$ '], { text: 'rm old files', claude: false });
  assert.equal(shell.code, 'not_running');
  assert.doesNotMatch(shell.log, /send-keys|paste-buffer/);
  assert.equal(runOnScreen(BOX, { text: 'hi', claude: true }, false).code, 'no_session');
  const asking = runOnScreen(['Do you want to proceed?', '❯ 1. Yes', '  2. No', 'Esc to cancel'], { text: 'hi', claude: true });
  assert.equal(asking.code, 'asking');
  assert.doesNotMatch(asking.log, /Enter|paste-buffer/);
});

test('node side: pastes and submits when the input box is free', () => {
  const r = runOnScreen(BOX, { text: '/status', claude: false });
  assert.equal(r.ok, true);
  assert.match(r.log, /paste-buffer -p[^\n]*\n[\s\S]*Enter/);
});

test('node side: after /rewind the message put back into the box is replaced, any other draft is kept', () => {
  const box = (text) => [RULE, `❯ ${text}`, RULE, '  ? for shortcuts'];
  const back = runOnScreen(box('say the word mango'), { text: 'hi', claude: true, drop: 'say the word mango' }, true, BOX);
  assert.equal(back.ok, true);
  assert.match(back.log, /send-keys[^\n]* C-u\n/);
  assert.doesNotMatch(back.log, /C-s/);
  const other = runOnScreen(box('half a thought'), { text: 'hi', claude: true, drop: 'say the word mango' }, true, BOX);
  assert.doesNotMatch(other.log, /C-u/);
  assert.match(other.log, /C-s/);
});

test('node side: a suggestion in the input box is not a draft, in the dark (dim) and in the light themes (grey)', () => {
  const box = (row) => ['● done', '\x1b[38;5;245m' + RULE, row, '\x1b[38;5;245m' + RULE, '  \x1b[38;5;130m⏵⏵ auto mode on\x1b[39m'];
  const NBSP = String.fromCharCode(160);
  const looks = { dim: '\x1b[2m', 'light theme': '\x1b[38;5;240m', 'light theme, 24 bit': '\x1b[38;2;102;102;102m', 'light theme, 16 colours': '\x1b[90m' };
  for (const [name, sgr] of Object.entries(looks)) {
    const row = `\x1b[39m❯${NBSP}${sgr}可以，现在给你用\x1b[39m`;
    const r = runOnScreen(box(row), { text: 'hi', claude: true });
    assert.equal(r.ok, true, name);
    assert.doesNotMatch(r.log, /C-s/, name);
    assert.match(r.log, /paste-buffer/, name);
    assert.equal(suggestionOn(box(row)), '可以，现在给你用', name);
  }
  for (const typed of ['typed text', '\x1b[38;5;63m/status\x1b[39m', '\x1b[38;5;153m/status\x1b[39m', '\x1b[38;5;231mtext\x1b[39m', '\x1b[38;2;0;0;0mtext', '\x1b[34m/status']) {
    const r = runOnScreen(box(`\x1b[39m❯${NBSP}${typed}`), { text: 'hi', claude: true });
    assert.equal(r.code, 'draft', JSON.stringify(typed)); // the stand-in tmux does not stash it
    assert.doesNotMatch(r.log, /paste-buffer/);
    assert.equal(suggestionOn(box(`\x1b[39m❯${NBSP}${typed}`)), '');
  }
});

// what the conversation view offers as the next message, from the part of the node script that reads it
function suggestionOn(screen) {
  const from = REMOTE_JSONL_PY.lastIndexOf('SGR_RE = ', REMOTE_JSONL_PY.indexOf('def styled_cells'));
  const code = `import re, sys\n${REMOTE_JSONL_PY.slice(from, REMOTE_JSONL_PY.indexOf('def screen_suggestion'))}\nsys.stdout.write(prompt_suggestion(sys.stdin.read()))`;
  const r = spawnSync('python3', ['-c', code], { input: screen.join('\n'), encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}

function openHub(runCmd) {
  const hub = createChatHub({
    getNodeById: () => ({ id: 'n1', sshHost: 'takt-test.invalid' }),
    runCmd,
    sshOpts: ['-o', 'BatchMode=yes'],
    sanitizeTmuxSessionId: (x) => `takt_${x}`,
  });
  const sent = [];
  const handlers = {};
  const ws = { readyState: 1, send: (raw) => sent.push(JSON.parse(raw)), on: (evt, fn) => { handlers[evt] = fn; }, close: () => {} };
  hub.handleConnection(ws, null, new URL('http://127.0.0.1/ws/chat?tabId=t1&nodeId=n1&sshHost=takt-test.invalid'));
  return { hub, sent, say: async (m) => {
    await handlers.message(Buffer.from(JSON.stringify(m)));
    await new Promise((r) => setTimeout(r, 40)); // the handler does not hand back its promise
  } };
}

test('chat hub: send, stop, panel keys and model changes really reach ssh', async () => {
  assert.throws(() => createChatHub({ sshOpts: () => [] }), /sshOpts/);
  const calls = [];
  const { hub, sent, say } = openHub(async (cmd, args) => {
    calls.push(args);
    return { exitCode: 0, stdout: JSON.stringify({ ok: true, claudeRunning: true, tmuxAlive: true, paneText: '', records: [], reset: true, chunkStart: 0, chunkEnd: 0 }) + '\n', stderr: '' };
  });
  try {
    await new Promise((r) => setTimeout(r, 30));
    for (const m of [{ type: 'send', text: '/status' }, { type: 'interrupt' }, { type: 'set_model', model: 'opus' }]) {
      const before = calls.length;
      await say(m);
      assert.ok(calls.length > before, `${m.type} ran ssh`);
      assert.ok(calls[before].includes('BatchMode=yes'));
    }
    hub.getSession('n1', 't1').panel = { title: 'Status', tabs: [], lines: [], hint: '' };
    const before = calls.length;
    await say({ type: 'panel_key', keys: ['Escape'] });
    assert.ok(calls.length > before);
    assert.deepEqual(sent.filter((m) => m.type === 'toast' && m.level === 'error'), []);
  } finally {
    hub.closeTab('t1');
  }
});

test('node side: a starting Claude is waited for, another program is not typed into', () => {
  const t0 = Date.now();
  const r = runOnScreen(['user@host:~$ claude -r x'], { text: 'hi', claude: false }, true, BOX);
  assert.equal(r.ok, true);
  assert.ok(Date.now() - t0 > 700);
  assert.match(r.log, /paste-buffer/);
  const vim = runOnScreen(['~', '~'], { text: 'hi', claude: false, program: 'vim' });
  assert.equal(vim.code, 'busy');
  assert.match(vim.error, /vim/);
  assert.doesNotMatch(vim.log, /send-keys|paste-buffer/);
});

test('chat hub: the first message starts Claude, waits for a question to be answered, then goes out once', async () => {
  const steps = ['not_running', 'asking', 'ok'];
  const log = [];
  const { hub, say } = openHub(async (cmd, args) => {
    const line = args[args.length - 1];
    if (/CMD=/.test(line)) { log.push('launch'); return { exitCode: 0, stdout: 'claude\n', stderr: '' }; }
    if (/^python3 -c 'import base64;exec/.test(line)) {
      const py = Buffer.from((line.match(/([A-Za-z0-9+/=]{200,})/) || [])[1] || '', 'base64').toString();
      if (/load-buffer/.test(py)) {
        const step = steps.shift();
        log.push(step);
        return { exitCode: 0, stdout: JSON.stringify(step === 'ok' ? { ok: true } : { ok: false, error: step }) + '\n', stderr: '' };
      }
    }
    return { exitCode: 0, stdout: '{"ok":true,"claudeRunning":false,"tmuxAlive":true,"paneText":"$ ","records":[]}\n', stderr: '' };
  });
  try {
    await new Promise((r) => setTimeout(r, 30));
    await say({ type: 'send', text: 'hello' });
    assert.equal(hub.getSession('n1', 't1').pendingUsers[0].waiting, 'ask');
    await new Promise((r) => setTimeout(r, 1700));
    assert.deepEqual(log, ['not_running', 'launch', 'asking', 'ok']);
    assert.equal(hub.getSession('n1', 't1').pendingUsers[0].failed, '');
  } finally {
    hub.closeTab('t1');
  }
});

test('node side: the same message again after a lost connection is not sent twice', () => {
  const first = runOnScreen(BOX, { text: 'hi', claude: true, id: 'm1' });
  assert.match(first.log, /set-option -t =takt_x: @takt_sent m1\n[\s\S]*Enter/);
  const again = runOnScreen(BOX, { text: 'hi', claude: true, id: 'm1', sent: 'm1' });
  assert.equal(again.ok, true);
  assert.doesNotMatch(again.log, /paste-buffer|send-keys/);
  assert.match(runOnScreen(BOX, { text: 'hi', claude: true, id: 'm2', sent: 'm1' }).log, /paste-buffer/);
});

// the script a send runs on the node, with its settings; null for any other command
function composeCfg(line) {
  const py = Buffer.from((line.match(/^python3 -c 'import base64;exec.*?([A-Za-z0-9+/=]{200,})/) || [])[1] || '', 'base64').toString();
  if (!/load-buffer/.test(py)) return null;
  return JSON.parse(Buffer.from(py.match(/b64decode\("([^"]+)"\)/)[1], 'base64').toString());
}

test('chat hub: a message waits for a machine that cannot be reached, then goes out under the same id', async () => {
  const ids = [];
  const { hub, sent, say } = openHub(async (cmd, args) => {
    const c = composeCfg(args[args.length - 1]);
    if (!c) return { exitCode: 0, stdout: '{"ok":true,"claudeRunning":true,"tmuxAlive":true,"paneText":"","records":[]}\n', stderr: '' };
    ids.push(c.id);
    return ids.length < 2 ? { exitCode: 255, stdout: '', stderr: 'Connection refused' } : { exitCode: 0, stdout: '{"ok":true}\n', stderr: '' };
  });
  try {
    await new Promise((r) => setTimeout(r, 30));
    await say({ type: 'send', text: 'hello' });
    assert.equal(hub.getSession('n1', 't1').pendingUsers[0].waiting, 'net');
    await new Promise((r) => setTimeout(r, 1200));
    const p = hub.getSession('n1', 't1').pendingUsers[0];
    assert.deepEqual([p.inflight, p.failed, p.waiting], [false, '', '']);
    assert.equal(ids.length, 2);
    assert.ok(ids[0] && ids[0] === ids[1]);
    assert.deepEqual(sent.filter((m) => m.type === 'toast'), []);
  } finally {
    hub.closeTab('t1');
  }
});

test('chat hub: a closed terminal is opened again by the next message, with time for Claude to start; a failed one can be resent', async () => {
  const seen = [];
  let answer = 'not_running';
  const hub = createChatHub({
    getNodeById: () => ({ id: 'n1', sshHost: 'takt-test.invalid' }),
    runCmd: async (cmd, args) => {
      const c = composeCfg(args[args.length - 1]);
      if (c) seen.push(Boolean(c.booting));
      return { exitCode: 0, stdout: c ? JSON.stringify(seen.length === 1 ? { ok: false, error: 'no_session' } : answer === 'ok' ? { ok: true } : { ok: false, error: answer }) + '\n' : '{"ok":true,"claudeRunning":false,"tmuxAlive":false,"paneText":"","records":[]}\n', stderr: '' };
    },
    sanitizeTmuxSessionId: (x) => `takt_${x}`,
    launchGuard: async () => ({ handled: true, ok: true, state: 'launched', message: '' }),
  });
  const handlers = {};
  const ws = { readyState: 1, send() {}, on: (evt, fn) => { handlers[evt] = fn; }, close() {} };
  hub.handleConnection(ws, null, new URL('http://127.0.0.1/ws/chat?tabId=t1&nodeId=n1'));
  const say = async (m) => { await handlers.message(Buffer.from(JSON.stringify(m))); await new Promise((r) => setTimeout(r, 40)); };
  try {
    await new Promise((r) => setTimeout(r, 30));
    await say({ type: 'send', text: 'hello', clientId: 'c1' });
    assert.deepEqual(seen, [false, true]);
    const p = hub.getSession('n1', 't1').pendingUsers[0];
    assert.equal(p.failed, 'error');
    answer = 'ok';
    await say({ type: 'resend', id: 'c1' });
    assert.deepEqual([p.failed, p.inflight, hub.getSession('n1', 't1').pendingUsers.length], ['', false, 1]);
  } finally {
    hub.closeTab('t1');
  }
});

test('chat hub: stopping a tab whose terminal is gone says so', async () => {
  const { hub, sent, say } = openHub(async (cmd, args) => (/send-keys/.test(args[args.length - 1])
    ? { exitCode: 1, stdout: '', stderr: "can't find pane" }
    : { exitCode: 0, stdout: '{"ok":true,"claudeRunning":false,"tmuxAlive":false,"paneText":"","records":[]}\n', stderr: '' }));
  try {
    await new Promise((r) => setTimeout(r, 30));
    await say({ type: 'interrupt' });
    assert.deepEqual(sent.filter((m) => m.type === 'toast').map((m) => m.level), ['error']);
  } finally {
    hub.closeTab('t1');
  }
});

test('chat hub: a send that throws is marked failed, not left on "sending"', async () => {
  let boom = false;
  const { hub, sent, say } = openHub(async () => {
    if (boom) throw new Error('boom');
    return { exitCode: 0, stdout: '{"ok":true,"claudeRunning":true,"tmuxAlive":true,"paneText":"","records":[]}\n', stderr: '' };
  });
  try {
    await new Promise((r) => setTimeout(r, 30));
    boom = true;
    await say({ type: 'send', text: 'hello' });
    const p = hub.getSession('n1', 't1').pendingUsers[0];
    assert.equal(p.inflight, false);
    assert.equal(p.failed, 'error');
    assert.ok(sent.some((m) => m.type === 'toast' && /boom/.test(m.message)));
  } finally {
    hub.closeTab('t1');
  }
});

test('local commands: colours are removed, long output survives, an unknown command is shown with its error', () => {
  const { parseJsonlRecordsToEvents } = require('../server/claude-chat/terminal-transcript');
  const sys = (uuid, subtype, content) => ({ type: 'system', subtype, content, uuid, timestamp: '2026-01-01T00:00:00.000Z' });
  const ev = JSON.stringify(parseJsonlRecordsToEvents([
    sys('a', 'informational', 'Unknown command: /nosuch'),
    sys('b', 'local_command', '<command-name>/context</command-name>'),
    sys('c', 'local_command', '<local-command-stdout> \x1b[1mContext usage\x1b[22m\n\x1b[38;5;244mrow two (cut'),
  ], {}));
  assert.match(ev, /\/nosuch/);
  assert.match(ev, /没有这个命令/);
  assert.match(ev, /"Context usage\\nrow two \(cut"/);
  assert.doesNotMatch(ev, /\[1m|\[38/);
});

test('chat hub: Claude ending is announced even when nothing else on the screen changed', async () => {
  let running = true;
  const { hub, sent } = openHub(async () => ({ exitCode: 0, stdout: JSON.stringify({ ok: true, claudeRunning: running, tmuxAlive: true, paneText: '$ ', records: [], reset: true, chunkStart: 0, chunkEnd: 0 }) + '\n', stderr: '' }));
  try {
    await new Promise((r) => setTimeout(r, 30));
    running = false;
    sent.length = 0;
    hub.refreshTab('t1');
    await new Promise((r) => setTimeout(r, 500));
    assert.ok(sent.some((m) => m.state && m.state.claudeRunning === false));
  } finally {
    hub.closeTab('t1');
  }
});
