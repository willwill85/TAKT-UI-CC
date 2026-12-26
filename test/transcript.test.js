'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function loadTranscript() {
  const ctx = { window: {}, console, Date, Math, Number, String, Array, Object, Set, Map, JSON, Boolean };
  vm.createContext(ctx);
  const code = fs.readFileSync(path.join(__dirname, '..', 'server', 'public', 'chat', 'transcript.js'), 'utf8');
  vm.runInContext(code, ctx, { filename: 'transcript.js' });
  return ctx.window.TaktChatTranscript;
}

const Tr = loadTranscript();
let seq = 0;
const ev = (type, payload, ts = 1000 + seq) => ({ id: `e${++seq}`, type, ts, payload });

function sampleEvents() {
  seq = 0;
  return [
    ev('message.user', { uuid: 'u1', text: 'first' }),
    ev('thinking.delta', { text: 'hmm' }),
    ev('text.delta', { text: '我先看看目录。' }),
    ev('tool.requested', { toolUseId: 't1', toolName: 'Bash', input: { command: 'ls' } }),
    ev('text.delta', { text: 'Found it' }),
    ev('tool.requested', { toolUseId: 't2', toolName: 'Read', input: { file_path: '/a.js' } }),
    ev('tool.result', { toolUseId: 't1', output: 'a.js', isError: false }),
    ev('text.delta', { text: 'Done.' }),
    ev('turn.stats', { durationMs: 1200, outputTokens: 10 }),
    ev('message.user', { uuid: 'u2', text: 'second' }),
    ev('tool.requested', { toolUseId: 't3', toolName: 'Task', input: { description: 'sub' } }),
    ev('tool.requested', { toolUseId: 't4', toolName: 'Grep', input: { pattern: 'x' }, parentToolUseId: 't3' }),
    ev('tool.result', { toolUseId: 't2', output: 'late result for an older turn', isError: false }),
    ev('text.delta', { text: 'part one' }),
    ev('text.delta', { text: 'part two' }),
    ev('native.notice', { kind: 'info', text: 'note' }),
  ];
}

const plain = (v) => JSON.parse(JSON.stringify(v)); // values from the vm realm
const strip = (conv) => plain(conv.turns);

test('incremental conversation equals a full rebuild after every appended event', () => {
  const all = sampleEvents();
  const live = [];
  const cache = Tr.createConversationCache();
  for (const e of all) {
    live.push(e);
    const inc = Tr.conversationIncremental(cache, live);
    const full = Tr.conversation(live);
    assert.deepEqual(strip(inc), strip(full), `after ${e.id} (${e.type})`);
    assert.deepEqual(JSON.parse(JSON.stringify(inc.todos)), JSON.parse(JSON.stringify(full.todos)));
  }
  // finished turns keep their objects when only the last turn changes
  const before = Tr.conversationIncremental(cache, live).turns[0];
  live.push(ev('text.delta', { text: 'more' }));
  assert.equal(Tr.conversationIncremental(cache, live).turns[0], before);
  // a new array (snapshot) starts over
  const snap = live.slice();
  assert.deepEqual(strip(Tr.conversationIncremental(cache, snap)), strip(Tr.conversation(snap)));
});

test('consecutive text blocks stay separate paragraphs', () => {
  seq = 0;
  const conv = Tr.conversation([
    ev('message.user', { text: 'q' }),
    ev('text.delta', { text: '我先看看目录。' }),
    ev('text.delta', { text: '目录里有…' }),
    ev('text.delta', { text: '- a\n' }),
    ev('text.delta', { text: 'next' }),
  ]);
  assert.equal(conv.turns[0].closing.text, '我先看看目录。\n\n目录里有…\n\n- a\n\nnext');
});

test('the running process segment keeps its id while it grows', () => {
  seq = 0;
  const events = [
    ev('message.user', { text: 'q' }),
    ev('tool.requested', { toolUseId: 'a', toolName: 'Read', input: {} }),
    ev('tool.requested', { toolUseId: 'b', toolName: 'Read', input: {} }),
  ];
  const id1 = Tr.conversation(events).turns[0].segments[0].id;
  events.push(ev('thinking.delta', { text: 'x' }), ev('tool.requested', { toolUseId: 'c', toolName: 'Bash', input: {} }));
  const id2 = Tr.conversation(events).turns[0].segments[0].id;
  assert.equal(id1, id2);
});

test('subagent tools whose parent is not known yet are held until it arrives', () => {
  seq = 0;
  const conv = Tr.conversation([
    ev('message.user', { text: 'q' }),
    ev('tool.requested', { toolUseId: 'child', toolName: 'Read', input: {}, parentToolUseId: 'task1' }),
    ev('tool.requested', { toolUseId: 'task1', toolName: 'Task', input: { description: 'd' } }),
  ]);
  const tools = conv.turns[0].segments[0].parts[0].tools;
  assert.deepEqual(plain(tools.map((t) => t.id)), ['task1']);
  assert.deepEqual(plain(tools[0].subtools.map((t) => t.id)), ['child']);
});

test('update_plan short form ({done, start}) moves the plan forward', () => {
  seq = 0;
  const conv = Tr.conversation([
    ev('message.user', { uuid: 'u1', text: 'q' }),
    ev('tool.requested', { toolUseId: 'p1', toolName: 'mcp__ccd_turn__update_plan', input: { items: [
      { content: 'A', status: 'in_progress' }, { content: 'B', status: 'pending' }, { content: 'C', status: 'pending' },
    ] } }),
    ev('tool.requested', { toolUseId: 'p2', toolName: 'mcp__ccd_turn__update_plan', input: { done: [1, 2], start: 3 } }),
  ]);
  assert.deepEqual(plain(conv.todos.map((t) => t.status)), ['completed', 'completed', 'in_progress']);
  assert.equal(conv.todoSource, 'plan');
  assert.equal(conv.todoTurnId, 'turn-u1');
});

test('TaskCreate takes the id the CLI assigned, so TaskUpdate finds it in a reused task list', () => {
  seq = 0;
  const events = [ev('message.user', { text: 'q' })];
  ['A', 'B'].forEach((s, i) => {
    events.push(ev('tool.requested', { toolUseId: `c${i}`, toolName: 'TaskCreate', input: { subject: s } }));
    events.push(ev('tool.result', { toolUseId: `c${i}`, output: `Task #${4 + i} created successfully: ${s}` }));
  });
  events.push(ev('tool.requested', { toolUseId: 'u4', toolName: 'TaskUpdate', input: { taskId: '4', status: 'completed' } }));
  events.push(ev('tool.requested', { toolUseId: 'u5', toolName: 'TaskUpdate', input: { taskId: '5', status: 'completed' } }));
  const conv = Tr.conversation(events);
  assert.deepEqual(plain(conv.todos.map((t) => [t.id, t.status])), [['4', 'completed'], ['5', 'completed']]);
});

test('compact (Code Mode) tool rows are marked', () => {
  seq = 0;
  const conv = Tr.conversation([
    ev('message.user', { text: 'q' }),
    ev('tool.requested', { toolUseId: 'r1', toolName: 'REPL', input: { description: 'List' }, compact: true }),
  ]);
  assert.equal(conv.turns[0].segments[0].parts[0].tools[0].compact, true);
});
