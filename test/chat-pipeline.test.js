'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { parseJsonlRecordsToEvents } = require('../server/claude-chat/terminal-transcript');
const { buildAskKeys, askSignature } = require('../server/claude-chat/tmux-bridge');

const user = (uuid, text, ts) => ({ type: 'user', uuid, timestamp: ts, message: { role: 'user', content: text } });
const asst = (uuid, id, content, ts, usage = { input_tokens: 10, output_tokens: 100 }) => ({
  type: 'assistant', uuid, timestamp: ts, message: { id, model: 'claude-opus-5-5', usage, content },
});

test('turn stats survive a turn_duration line that arrives in its own incremental chunk', () => {
  const toolNames = new Map();
  const seen = new Set();
  const a = parseJsonlRecordsToEvents([
    user('u1', 'hello', '2026-12-01T10:00:00Z'),
    asst('a1', 'm1', [{ type: 'text', text: 'hi' }], '2026-12-01T10:00:02Z', { input_tokens: 5, output_tokens: 40 }),
    asst('a2', 'm2', [{ type: 'text', text: 'more' }], '2026-12-01T10:00:04Z', { input_tokens: 6, output_tokens: 60 }),
  ], { existingToolNames: toolNames, existingSeenMsgIds: seen });
  assert.equal(a.events.filter((e) => e.type === 'turn.stats').length, 0);
  const b = parseJsonlRecordsToEvents([
    { type: 'system', subtype: 'turn_duration', durationMs: 4200, timestamp: '2026-12-01T10:00:05Z' },
  ], { startSeq: a.nextSeq, existingToolNames: toolNames, existingSeenMsgIds: seen, carry: a.carry });
  const stats = b.events.filter((e) => e.type === 'turn.stats');
  assert.equal(stats.length, 1);
  assert.equal(stats[0].payload.durationMs, 4200);
  assert.equal(stats[0].payload.outputTokens, 100);
  assert.equal(stats[0].payload.requests, 2);
  assert.equal(b.carry.openTurn, null);
});

test('incremental parsing updates the caller maps in place (no O(history) copies per chunk)', () => {
  const toolNames = new Map();
  const seen = new Set();
  const r = parseJsonlRecordsToEvents([
    asst('a1', 'm1', [{ type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'ls' } }], '2026-12-01T10:00:00Z'),
  ], { existingToolNames: toolNames, existingSeenMsgIds: seen });
  assert.equal(r.toolNameById, toolNames);
  assert.equal(toolNames.get('tu1'), 'Bash');
  assert.ok(seen.has('m1'));
});

test('two identical prompts sent on purpose both show; a duplicate record within 2 s does not', () => {
  const r = parseJsonlRecordsToEvents([
    user('u1', '继续', '2026-12-01T10:00:00Z'),
    user('u2', '继续', '2026-12-01T10:01:00Z'),
    user('u3', '继续', '2026-12-01T10:01:01Z'),
  ]);
  assert.equal(r.events.filter((e) => e.type === 'message.user').length, 2);
});

test('slash commands become a user message that pending entries can match', () => {
  const r = parseJsonlRecordsToEvents([
    user('u1', '<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args>opus</command-args>', '2026-12-01T10:00:00Z'),
    user('u2', '<local-command-stdout>Set model to opus</local-command-stdout>', '2026-12-01T10:00:01Z'),
    user('u3', '<command-name>/compact</command-name><command-message>compact</command-message><command-args></command-args>', '2026-12-01T10:00:02Z'),
  ]);
  const users = r.events.filter((e) => e.type === 'message.user').map((e) => e.payload.text);
  assert.deepEqual(users, ['/model opus', '/compact']);
  assert.deepEqual(r.emittedUserTexts.map((u) => u.text), ['/model opus', '/compact']);
  assert.ok(r.events.some((e) => e.type === 'native.notice' && e.payload.text === 'Set model to opus'));
});

test('REPL calls are compact rows with clipped code; their results are kept and clipped', () => {
  const big = 'x'.repeat(20000);
  const r = parseJsonlRecordsToEvents([
    asst('a1', 'm1', [
      { type: 'text', text: '我先看看目录。' },
      { type: 'tool_use', id: 'r1', name: 'REPL', input: { code: big, description: 'List files' } },
    ], '2026-12-01T10:00:00Z'),
    { type: 'user', uuid: 'u-r', timestamp: '2026-12-01T10:00:01Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'r1', content: big }] } },
    asst('a2', 'm2', [{ type: 'text', text: '目录里有…' }], '2026-12-01T10:00:02Z'),
  ]);
  const req = r.events.find((e) => e.type === 'tool.requested');
  assert.equal(req.payload.compact, true);
  assert.equal(req.payload.input.description, 'List files');
  assert.ok(req.payload.input.code.length < 7000);
  const res = r.events.find((e) => e.type === 'tool.result');
  assert.ok(res.payload.output.length < 7000);
  assert.deepEqual(r.events.filter((e) => e.type === 'text.delta').map((e) => e.payload.text), ['我先看看目录。', '目录里有…']);
});

test('chat hub: a new connection is not "focused", stale answers are rejected, input bypasses the local pty', async () => {
  const { createChatHub } = require('../server/claude-chat/chat-hub');
  const calls = [];
  const runCmd = async (cmd, args) => {
    calls.push(String(args[args.length - 1] || ''));
    return { exitCode: 0, stdout: JSON.stringify({ ok: true, claudeRunning: true, tmuxAlive: true, paneText: '', jsonlPath: '', records: [], reset: true, chunkStart: 0, chunkEnd: 0 }) + '\n', stderr: '' };
  };
  let ptyWrites = 0;
  const activePtyTabs = new Map([['t1', { exited: false, ptyProc: { write: () => { ptyWrites += 1; } } }]]);
  const hub = createChatHub({
    getNodeById: () => ({ id: 'n1', sshHost: 'takt-test.invalid' }),
    runCmd,
    sshOpts: [],
    sanitizeTmuxSessionId: (x) => `takt_${x}`,
    activePtyTabs,
  });
  const sent = [];
  const handlers = {};
  const ws = { readyState: 1, send: (raw) => sent.push(JSON.parse(raw)), on: (evt, fn) => { handlers[evt] = fn; }, close: () => {} };
  hub.handleConnection(ws, null, new URL('http://127.0.0.1/ws/chat?tabId=t1&nodeId=n1&sshHost=takt-test.invalid'));
  await new Promise((r) => setTimeout(r, 30));
  const s = hub.getSession('n1', 't1');
  try {
    assert.equal(s.focused, false);
    assert.equal(s.pollTimer !== null, true); // idle background tab: slow poll scheduled, no watcher

    const ask = { title: 'Allow?', options: ['Yes', 'No'], numbered: true };
    s.ask = ask;
    s.status = 'asking';
    const before = calls.length;
    await handlers.message(Buffer.from(JSON.stringify({ type: 'answer_ask', action: { kind: 'pick', index: 0 }, askSig: askSignature({ ...ask, title: 'Allow edit?' }) })));
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(calls.length, before, 'no keys sent to a different prompt');
    assert.ok(sent.some((m) => m.type === 'toast' && /变化/.test(m.message)));

    s.ask = ask;
    s.status = 'asking';
    await handlers.message(Buffer.from(JSON.stringify({ type: 'answer_ask', action: { kind: 'pick', index: 0 }, askSig: askSignature(ask) })));
    await new Promise((r) => setTimeout(r, 10));
    assert.ok(calls.length > before, 'the matching prompt gets its answer');
    assert.equal(ptyWrites, 0, 'answers go through tmux, not the reconnecting pty');
  } finally {
    hub.closeTab('t1');
  }
});

test('answers only go to a prompt that is on screen', () => {
  assert.equal(buildAskKeys(null, { kind: 'pick', index: 0 }), '');
  assert.equal(buildAskKeys(null, { kind: 'cancel' }), '');
  const ask = { title: 'Allow?', options: ['Yes', 'No'], numbered: true };
  assert.equal(buildAskKeys(ask, { kind: 'cancel' }), '\x1b');
  assert.equal(askSignature(ask), askSignature({ ...ask, cursorRow: 1 }));
  assert.notEqual(askSignature(ask), askSignature({ ...ask, title: 'Allow edit?' }));
  assert.equal(askSignature(null), '');
});
