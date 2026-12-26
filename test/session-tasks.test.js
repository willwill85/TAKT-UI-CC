'use strict';

// Subagents and background commands beside a conversation: read from the files Claude Code writes, stopped
// through its /tasks panel. The node's part runs here as it does there, on a made-up home directory.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { spawnSync } = require('node:child_process');
const { readSessionTasks, readTaskOutput, stopTaskInPanel } = require('../server/claude-chat/session-tasks');
const { readRemoteAgentChunk } = require('../server/claude-chat/remote-jsonl');
const { agentPrompt } = require('../server/claude-chat/task-feed');
const { createSnapshotCache, lastEvents } = require('../server/claude-chat/snapshot-cache');
const { classifyClaudeScreen } = require('../server/claude-chat/tmux-bridge');

const T0 = Date.parse('2026-01-02T03:00:00.000Z');
const at = (s) => new Date(T0 + s * 1000).toISOString();
const lines = (list) => list.map((o) => JSON.stringify(o) + '\n').join('');
const use = (s, id, name, input) => ({ type: 'assistant', timestamp: at(s), message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } });
const result = (s, id, toolUseResult) => ({ type: 'user', timestamp: at(s), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] }, toolUseResult });
const note = (s, id, status, summary) => ({ type: 'queue-operation', operation: 'enqueue', timestamp: at(s),
  content: '<task-notification>\n<task-id>' + id + '</task-id>\n<status>' + status + '</status>\n<summary>' + summary + '</summary>\n</task-notification>' });

function withHome(fn) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'takt-tasks-')));
  const proj = path.join(home, '.claude', 'projects', '-work-demo');
  const sid = '11111111-2222-4333-8444-555555555555';
  const sub = path.join(proj, sid, 'subagents');
  const outs = path.join(home, 'run', 'tasks');
  fs.mkdirSync(sub, { recursive: true });
  fs.mkdirSync(outs, { recursive: true });
  const ctx = {
    home,
    jsonlPath: path.join(proj, sid + '.jsonl'),
    out: (id) => path.join(outs, id + '.output'),
    agent: (id, meta, records) => {
      fs.writeFileSync(path.join(sub, 'agent-' + id + '.meta.json'), JSON.stringify(meta));
      fs.writeFileSync(path.join(sub, 'agent-' + id + '.jsonl'), lines(records));
    },
    env: { ...process.env, HOME: home },
  };
  ctx.runCmd = async (_cmd, args) => {
    const r = spawnSync('sh', ['-c', args[args.length - 1]], { encoding: 'utf8', env: ctx.env, maxBuffer: 1 << 26 });
    return { exitCode: r.status, stdout: r.stdout, stderr: r.stderr };
  };
  ctx.opts = { sshHost: 'takt-test.invalid', jsonlPath: ctx.jsonlPath, runCmd: ctx.runCmd, sshOpts: [] };
  return Promise.resolve(fn(ctx)).finally(() => fs.rmSync(home, { recursive: true, force: true }));
}

const says = (s, content) => ({ type: 'assistant', timestamp: at(s), isSidechain: true, message: { role: 'assistant', model: 'claude-haiku-4-5', content } });

test('tasks: a finished and a running subagent, a stopped command; new records are picked up', () => withHome(async (h) => {
  fs.writeFileSync(h.out('b1'), 'line 1\nline 2\n');
  fs.writeFileSync(h.jsonlPath, lines([
    use(1, 'u1', 'Agent', { description: 'Find the bug', subagent_type: 'Explore' }),
    result(2, 'u1', { isAsync: true, status: 'async_launched', agentId: 'aaaa1' }),
    use(3, 'u2', 'Agent', { description: 'Write tests' }),
    use(4, 'u3', 'Bash', { command: 'npm run dev', description: 'Start the server', run_in_background: true }),
    result(5, 'u3', { backgroundTaskId: 'b1', backgroundOutputPath: h.out('b1') }),
    note(20, 'aaaa1', 'completed', 'Agent "Find the bug" finished'),
  ]));
  h.agent('aaaa1', { agentType: 'Explore', description: 'Find the bug', toolUseId: 'u1' }, [
    { type: 'user', timestamp: at(2), isSidechain: true, message: { role: 'user', content: 'go' } },
    says(4, [{ type: 'tool_use', id: 'x1', name: 'Grep', input: { pattern: 'boom' } }]),
    says(19, [{ type: 'text', text: 'Found it.' }]),
  ]);
  h.agent('aaaa2', { agentType: 'general-purpose', description: 'Write tests', toolUseId: 'u2' }, [
    { type: 'user', timestamp: at(3), isSidechain: true, message: { role: 'user', content: 'go' } },
    says(6, [{ type: 'tool_use', id: 'x2', name: 'Bash', input: { command: 'npm test' } }]),
    says(8, [{ type: 'tool_use', id: 'x3', name: 'REPL', input: { description: 'Run the tests again', code: 'x' } }]),
  ]);
  const read = () => readSessionTasks({ ...h.opts, proc: { startedAt: T0 }, alive: true });
  let r = await read();
  assert.equal(r.ok, true);
  const by = (id) => r.tasks.find((t) => t.id === id);
  assert.deepEqual(r.tasks.filter((t) => t.status === 'running').map((t) => t.id).sort(), ['aaaa2', 'b1']);
  assert.equal(by('aaaa1').status, 'completed');
  assert.equal(by('aaaa1').finishedAt - by('aaaa1').startedAt, 18000);
  assert.equal(by('aaaa1').useId, 'u1');
  assert.equal(by('aaaa1').tools, 1);
  assert.deepEqual(by('aaaa2').step, { name: 'REPL', input: { description: 'Run the tests again' } });
  assert.equal(by('b1').title, 'Start the server');
  assert.equal(by('b1').command, 'npm run dev');

  fs.appendFileSync(h.jsonlPath, lines([note(40, 'b1', 'failed', 'Background command "Start the server" failed with exit code 3')]));
  r = await read();
  assert.equal(by('b1').status, 'failed');
  assert.equal(by('b1').exitCode, 3);

  // Claude is gone: nothing can still run
  r = await readSessionTasks({ ...h.opts, proc: null, alive: false });
  assert.equal(by('aaaa2').status, 'stopped');
}));

test('task output: only the file Claude Code named for that task', () => withHome(async (h) => {
  fs.writeFileSync(h.out('b1'), 'hello\n');
  fs.writeFileSync(path.join(h.home, 'secret'), 'secret');
  fs.symlinkSync(path.join(h.home, 'secret'), h.out('b2'));
  fs.writeFileSync(h.jsonlPath, lines([
    use(1, 'u1', 'Bash', { command: 'a' }), result(2, 'u1', { backgroundTaskId: 'b1', backgroundOutputPath: h.out('b1') }),
    use(3, 'u2', 'Bash', { command: 'b' }), result(4, 'u2', { backgroundTaskId: 'b2', backgroundOutputPath: h.out('b2') }),
    use(5, 'u3', 'Bash', { command: 'c' }), result(6, 'u3', { backgroundTaskId: 'b3', backgroundOutputPath: path.join(h.home, 'secret') }),
  ]));
  await readSessionTasks({ ...h.opts, alive: true });
  assert.equal((await readTaskOutput({ ...h.opts, id: 'b1' })).output, 'hello\n');
  for (const id of ['b2', 'b3', '../secret']) assert.equal((await readTaskOutput({ ...h.opts, id })).ok, false, id);
  assert.equal((await readSessionTasks({ ...h.opts, jsonlPath: path.join(h.home, 'secret') })).ok, false);
}));

test('a subagent transcript: its records, what was added, and no other files', () => withHome(async (h) => {
  fs.writeFileSync(h.jsonlPath, '');
  const big = 'word '.repeat(4000); // large enough to travel compressed
  h.agent('aaaa1', {}, [{ type: 'user', uuid: 'r1', timestamp: at(1), isSidechain: true, message: { role: 'user', content: 'go' } }, { ...says(2, [{ type: 'text', text: big }]), uuid: 'r2' }]);
  const r = await readRemoteAgentChunk({ ...h.opts, agentId: 'aaaa1' });
  assert.equal(r.ok, true);
  assert.equal(r.records.length, 2);
  assert.equal(r.hasOlder, false);
  assert.match(JSON.stringify(r.records), /word word/);
  fs.appendFileSync(path.join(h.jsonlPath.slice(0, -6), 'subagents', 'agent-aaaa1.jsonl'), lines([{ ...says(3, [{ type: 'text', text: 'done' }]), uuid: 'r3' }]));
  const more = await readRemoteAgentChunk({ ...h.opts, agentId: 'aaaa1', from: r.chunkEnd });
  assert.equal(more.records.length, 1);
  assert.equal((await readRemoteAgentChunk({ ...h.opts, agentId: '../../x' })).ok, false);
}));

// --- stopping, against a stand-in tmux that shows the panel until x was pressed on a row ---
const RULE = '─'.repeat(60);
const BOX = ['● ok', RULE, '❯ ', RULE, '  ? for shortcuts'];
const panel = (rows) => ['● ok', '▔'.repeat(60), '  Background', '', ...rows, '', '  ↑/↓ to navigate · x to stop · enter to view · esc to close'];

async function stopOn(frames, names) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'takt-stop-'));
  try {
    frames.forEach((f, i) => fs.writeFileSync(path.join(dir, 'f' + i), f.join('\n')));
    // frame 0; each Down shows the next one; x and Escape close the panel
    fs.writeFileSync(path.join(dir, 'tmux'), [
      '#!/bin/sh', 'echo "$*" >> "' + dir + '/log"', '[ "$1" = capture-pane ] || exit 0',
      'if grep -q -e " -l x$" -e Escape "' + dir + '/log"; then cat "' + dir + '/f' + (frames.length - 1) + '"; exit 0; fi',
      'n=$(grep -c " Down$" "' + dir + '/log"); cat "' + dir + '/f$n"', '',
    ].join('\n'), { mode: 0o755 });
    const runCmd = async (_c, args) => {
      const r = spawnSync('sh', ['-c', args[args.length - 1]], { encoding: 'utf8', env: { ...process.env, PATH: dir + ':' + process.env.PATH } });
      return { exitCode: r.status, stdout: r.stdout, stderr: r.stderr };
    };
    const r = await stopTaskInPanel({ sshHost: 'takt-test.invalid', tmuxSess: 'takt_x', names, runCmd, sshOpts: [] });
    return { ...r, log: fs.readFileSync(path.join(dir, 'log'), 'utf8') };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('stop: moves to the row of that task, then x', async () => {
  const r = await stopOn([
    panel(['  Shells', '  ❯ ● npm run dev   running', '  Background agents', '    ● Write tests   running · Haiku']),
    panel(['  Shells', '    ● npm run dev   running', '  Background agents', '  ❯ ● Write tests   running · Haiku']),
    BOX,
  ], ['Write tests']);
  assert.equal(r.ok, true);
  assert.match(r.log, /Down\n[\s\S]* -l x\n/);
});

test('stop: never presses x when the task is not there or its name is not the only one', async () => {
  const gone = await stopOn([panel(['  ❯ ● npm run dev   running']), BOX], ['Write tests']);
  assert.equal(gone.code, 'gone');
  assert.doesNotMatch(gone.log, / -l x/);
  const twins = await stopOn([panel(['  ❯ ● Write tests   running', '    ● Write tests   running']), BOX], ['Write tests']);
  assert.equal(twins.code, 'ambiguous');
  assert.doesNotMatch(twins.log, / -l x/);
});

test('the prompt of a subagent is shown without the wrapper around it', () => {
  assert.equal(agentPrompt('Fix the login'), 'Fix the login');
  assert.equal(agentPrompt('[Code Mode — what the user asked] No request.\nThe computed task text follows:\n  Fix the login\n  and test it'), 'Fix the login\nand test it');
});

test('the screen: waiting for background agents, and notices that are not Claude speaking', () => {
  const box = [RULE, '❯ ', RULE, '  ⏵⏵ auto mode on'];
  assert.equal(classifyClaudeScreen(['● ok', '', '✻ Waiting for 2 background agents to finish', '', ...box].join('\n')).waitingAgents, 2);
  assert.equal(classifyClaudeScreen(['✻ Waiting for 1 background agent to finish', '● Agent "a" finished · 4s', '● All done.', '', ...box].join('\n')).waitingAgents, 0);
  const live = (t) => classifyClaudeScreen(['❯ go', '', '● ' + t, '', '✢ Gesticulating… (2s)', '', ...box].join('\n')).liveText;
  assert.equal(live('Agent "Write tests" was stopped by user'), '');
  assert.equal(live('Agent "Write tests" finished · 39s'), '');
  assert.equal(live('Agent A found it.'), 'Agent A found it.');
});

test('snapshot cache: what was saved comes back, private, limited in size', async () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'takt-cache-')), 'c');
  try {
    const cache = createSnapshotCache({ dir });
    assert.equal(cache.load('n1', 's1'), null);
    await cache.save('n1', 's1', { events: [{ type: 'message.user', payload: { text: '你好' } }], model: 'claude-opus-5-6' });
    assert.equal(cache.load('n1', 's1').events[0].payload.text, '你好');
    assert.equal(cache.load('n2', 's1'), null);
    const [f] = fs.readdirSync(dir);
    assert.equal(fs.statSync(path.join(dir, f)).mode & 0o777, 0o600);
    fs.writeFileSync(path.join(dir, f), 'broken');
    assert.equal(cache.load('n1', 's1'), null);
  } finally {
    fs.rmSync(path.dirname(dir), { recursive: true, force: true });
  }
  const many = Array.from({ length: 2000 }, (_, i) => ({ type: i % 50 ? 'text.delta' : 'message.user', id: i }));
  const kept = lastEvents(many);
  assert.ok(kept.length <= 700);
  assert.equal(kept[0].type, 'message.user');
  assert.equal(kept[kept.length - 1].id, 1999);
});

test('the card of a turn’s subagents follows their state, and escapes their names', () => {
  const ctx = { window: {}, console, localStorage: { getItem: () => null, setItem: () => {} } };
  vm.createContext(ctx);
  for (const f of ['markdown.js', 'activity.js', 'tasks.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'server', 'public', 'chat', f), 'utf8'), ctx, { filename: f });
  }
  const { agentsCard } = ctx.window.TaktChatTasks;
  const tool = { id: 'u1', toolName: 'Agent', input: { description: '<b>x</b>' }, status: 'running' };
  assert.equal(agentsCard([], {}), null);
  const early = agentsCard([tool], { tasks: [] });
  assert.match(early.html(), /&lt;b&gt;x/);
  assert.match(early.html(), /disabled/);
  const task = { id: 'aaaa1', kind: 'agent', useId: 'u1', title: 'Find', status: 'running', startedAt: Date.now() - 5000, tools: 2, step: { name: 'Bash', input: { command: 'npm test' } } };
  const live = agentsCard([tool], { tasks: [task] });
  assert.match(live.html(), /data-open-task="aaaa1"/);
  assert.match(live.html(), /npm test/);
  assert.notEqual(live.sig, agentsCard([tool], { tasks: [{ ...task, status: 'completed', finishedAt: Date.now() }] }).sig);
});
