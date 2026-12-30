'use strict';
// Conversations that run in the background (/fork, claude --bg) and the terminals that show them
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const P = require('../server/remote-procs');
const G = require('../server/conversation-guard');
const { buildStateScript, parseStateOutput } = require('../server/session-state');
const { REMOTE_JSONL_PY } = require('../server/claude-chat/remote-jsonl');

const skip = fs.existsSync('/proc/self/stat') && spawnSync('python3', ['-c', '1']).status === 0 ? false : 'needs /proc and python3';
const FORK = 'aaaaaaaa-1111-4222-8333-444444444444';
const OTHER = 'bbbbbbbb-1111-4222-8333-444444444444';
const EMPTY = 'cccccccc-1111-4222-8333-444444444444';
const TAB = 'takt_' + FORK.slice(0, 28);

const ticks = (pid) => fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ').pop().split(' ')[19];

/** A home folder with a fork at work in the background and a terminal that shows it */
function world(t, { attach = false, second = false } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'takt-bg-'));
  const cwd = path.join(home, 'proj');
  const slug = cwd.replace(/[^A-Za-z0-9]/g, '-');
  const projects = path.join(home, '.claude', 'projects', slug);
  const sessions = path.join(home, '.claude', 'sessions');
  const bin = path.join(home, '.local', 'bin');
  for (const d of [cwd, projects, sessions, bin]) fs.mkdirSync(d, { recursive: true });
  const cli = path.join(home, 'claude'); // a process whose command line looks like Claude Code's
  fs.writeFileSync(cli, 'setInterval(() => {}, 1000);');
  const kids = [];
  const run = (...args) => { const c = spawn(process.execPath, [cli, ...args], { argv0: 'node', cwd, stdio: 'ignore' }); kids.push(c); return c.pid; };
  t.after(() => { for (const c of kids) c.kill('SIGKILL'); fs.rmSync(home, { recursive: true, force: true }); });
  const record = (pid, o) => fs.writeFileSync(path.join(sessions, pid + '.json'), JSON.stringify({ pid, procStart: ticks(pid), cwd, startedAt: Date.now() - 1000, statusUpdatedAt: Date.now(), ...o }));
  const line = (id, text) => JSON.stringify({ type: 'user', uuid: id.slice(0, 35) + '9', timestamp: new Date().toISOString(), sessionId: id, cwd, message: { role: 'user', content: text } }) + '\n';
  const bg = run('daemon');
  record(bg, { sessionId: FORK, kind: 'bg', jobId: 'aaaaaaaa', name: 'the fork', status: 'busy' });
  fs.writeFileSync(path.join(projects, FORK + '.jsonl'), line(FORK, 'a question to the fork'));
  if (second) {
    const b2 = run('daemon');
    record(b2, { sessionId: OTHER, kind: 'bg', jobId: 'bbbbbbbb', name: 'another one', status: 'idle' });
    fs.writeFileSync(path.join(projects, OTHER + '.jsonl'), line(OTHER, 'another question'));
  }
  const term = attach ? run('attach', attach) : run();
  if (!attach) record(term, { sessionId: EMPTY, kind: 'interactive', name: 'proj-0b', status: 'idle', tmux: TAB + ':@1.%1', parkedJobId: 'dddddddd' });
  fs.writeFileSync(path.join(projects, EMPTY + '.jsonl'), JSON.stringify({ type: 'mode', sessionId: EMPTY }) + '\n');
  // tmux: one session with the terminal in it; what it is asked to type goes to typed.txt
  const tmux = (session) => fs.writeFileSync(path.join(bin, 'tmux'), `#!/bin/sh
case "$*" in
  *list-panes*pane_current*) ;;
  *"P #{pane_pid} #{session_name}"*) echo "P ${term} ${session}" ;;
  *display-message*) printf '%s\\t%s\\n' ${term} "${cwd}" ;;
  *send-keys*-l*) for a; do last=$a; done; printf '%s' "$last" > "${home}/typed.txt" ;;
esac
exit 0
`, { mode: 0o755 });
  tmux(TAB);
  const env = { ...process.env, HOME: home, LANG: 'C.UTF-8', PATH: bin + ':' + process.env.PATH };
  return {
    home, cwd, env, bg, term, record, tmux,
    pids: () => {
      const r = spawnSync('sh', ['-c', `python3 -c '${P.PIDS_PY}' ${term} ${bg}`], { env, encoding: 'utf8' });
      assert.equal(r.stderr, '');
      return P.parsePidFiles(r.stdout.split('\n'));
    },
    guard: (o) => {
      const r = spawnSync('sh', ['-c', G.buildGuardScript({ convId: FORK, self: TAB, ...o })], { env, encoding: 'utf8' });
      return { ...G.parseGuardOutput(r.stdout), typed: fs.existsSync(path.join(home, 'typed.txt')) ? fs.readFileSync(path.join(home, 'typed.txt'), 'utf8') : '' };
    },
  };
}

test('BG_PY and what is built on it hold no single quotes', () => {
  for (const s of [P.BG_PY, P.BG_FIND_PY, P.PIDS_PY]) assert.ok(!s.includes("'") && !s.includes('\0'));
});

test('a terminal that shows a fork counts as that conversation, not as its own empty session', { skip }, (t) => {
  const w = world(t);
  const m = w.pids();
  assert.equal(m.get(w.term).sessionId, FORK);
  assert.equal(m.get(w.term).status, 'busy');
  assert.equal(m.get(w.term).name, 'the fork');
  assert.equal(m.get(w.bg).sessionId, FORK);
});

test('several background sessions: the one the tab was opened for; unclear: the terminal keeps its own', { skip }, (t) => {
  const w = world(t, { second: true });
  assert.equal(w.pids().get(w.term).sessionId, FORK);
  w.record(w.term, { sessionId: EMPTY, kind: 'interactive', status: 'idle', tmux: 'takt_something:@1.%1', parkedJobId: 'dddddddd' });
  assert.equal(w.pids().get(w.term).sessionId, EMPTY);
});

test('claude attach: by job id or by part of the name', { skip }, (t) => {
  const byId = world(t, { attach: 'aaaaaaaa', second: true });
  assert.equal(byId.pids().get(byId.term).sessionId, FORK);
  const byName = world(t, { attach: 'the fork', second: true });
  assert.equal(byName.pids().get(byName.term).sessionId, FORK);
});

test('an ordinary terminal next to a background session is left alone, and so is a dead background session', { skip }, (t) => {
  const w = world(t);
  w.record(w.term, { sessionId: EMPTY, kind: 'interactive', status: 'idle', tmux: TAB + ':@1.%1' });
  assert.equal(w.pids().get(w.term).sessionId, EMPTY);
  w.record(w.term, { sessionId: EMPTY, kind: 'interactive', status: 'idle', tmux: TAB + ':@1.%1', parkedJobId: 'dddddddd' });
  w.record(w.bg, { sessionId: FORK, kind: 'bg', jobId: 'aaaaaaaa', procStart: '1' });
  assert.equal(w.pids().get(w.term).sessionId, EMPTY);
});

test('state feed reads the transcript of the fork for that tab', { skip }, (t) => {
  const w = world(t);
  // the feed's script takes the pids from ps; here only the part after it runs, with the terminal's pid
  const part = buildStateScript({}).split('@@JSONL"')[1].split('\nfor s in ')[0];
  const r = spawnSync('sh', ['-c', `CL=${w.term}; ${part}`], { env: w.env, encoding: 'utf8' });
  const tx = parseStateOutput(r.stdout).tx;
  assert.ok(tx.get(FORK) && tx.get(FORK).size > 0, r.stdout + r.stderr);
  assert.ok(!tx.has(EMPTY));
  assert.match(r.stdout, new RegExp(`"sessionId": "${FORK}"`));
});

test('conversation view opens the transcript of the fork', { skip }, (t) => {
  const w = world(t);
  const src = REMOTE_JSONL_PY.slice(0, REMOTE_JSONL_PY.indexOf('sid = (cfg.get("sessionId")'));
  const cfg = Buffer.from(JSON.stringify({ mode: 'discover' })).toString('base64');
  const prog = `CFG_B64 = "${cfg}"\n${src}\nst = discover_state(${JSON.stringify(TAB)}, ${JSON.stringify(w.cwd)}, "", "", set())\nprint(json.dumps({"chosen": st["chosen"], "proc": st["proc"]}))\n`;
  const r = spawnSync('python3', ['-c', prog], { env: w.env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const o = JSON.parse(r.stdout.trim().split('\n').pop());
  assert.equal(path.basename(o.chosen), FORK + '.jsonl');
  assert.equal(o.proc.sessionId, FORK);
});

test('guard: the tab that shows the fork is "already"; another tab goes there', { skip }, (t) => {
  const w = world(t);
  assert.deepEqual({ ...w.guard({ launchCmd: `claude -r ${FORK}` }), typed: '' }, { state: 'already', session: TAB, elsewhere: false, typed: '' });
  const r = w.guard({ self: 'takt_new', launchCmd: `claude -r ${FORK}` });
  assert.equal(r.state, 'dup');
  assert.equal(r.session, TAB);
  assert.equal(r.typed, '');
});

test('guard: a fork that runs in no terminal is opened with claude attach, never resumed', { skip }, (t) => {
  const w = world(t);
  w.record(w.term, { sessionId: EMPTY, kind: 'interactive', status: 'idle', tmux: 'takt_x:@1.%1' });
  w.tmux('takt_x');
  const r = w.guard({ self: 'takt_new', launchCmd: `claude -r ${FORK}` });
  assert.equal(r.state, 'launched');
  assert.equal(r.elsewhere, false);
  assert.equal(r.typed, 'claude attach aaaaaaaa');
  const none = w.guard({ self: 'takt_new', convId: OTHER, launchCmd: `claude -r ${OTHER}` });
  assert.equal(none.typed, `claude -r ${OTHER}`);
});
