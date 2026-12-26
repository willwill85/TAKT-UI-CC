'use strict';

// 简洁 view: how a turn is read (transcript.js briefTurn): the final answer in full, everything before it as
// one list of steps, noise left out, errors and interrupts as one-line marks.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function loadTranscript() {
  const ctx = { window: {}, console, Date, Math, Number, String, Array, Object, Set, Map, JSON, Boolean };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'server', 'public', 'chat', 'transcript.js'), 'utf8'), ctx, { filename: 'transcript.js' });
  return ctx.window.TaktChatTranscript;
}
const Tr = loadTranscript();
const plain = (v) => JSON.parse(JSON.stringify(v));
let seq = 0;
const ev = (type, payload) => ({ id: `e${++seq}`, type, ts: 1000 + seq * 1000, payload });
const brief = (events) => plain(Tr.conversation(events)).turns.map((t) => ({ ...t.brief, user: t.user && t.user.text, origin: t.origin && t.origin.origin }));
const stepKinds = (b) => b.steps.map((s) => (s.kind === 'tool' ? `tool:${s.tool.toolName}` : s.kind));

test('the final answer is the text after the last tool call; everything before it is steps', () => {
  const [b] = brief([
    ev('message.user', { uuid: 'u1', text: '修一下登录' }),
    ev('thinking.delta', { text: 'look at auth first' }),
    ev('text.delta', { text: '我先看看登录代码。' }),
    ev('tool.requested', { toolUseId: 't1', toolName: 'Read', input: { file_path: '/src/auth.ts' } }),
    ev('tool.result', { toolUseId: 't1', output: '...' }),
    ev('thinking.delta', { text: 'progress note', display: 'updates' }),
    ev('tool.requested', { toolUseId: 't2', toolName: 'Edit', input: { file_path: '/src/auth.ts', old_string: 'a', new_string: 'b\nc' } }),
    ev('tool.result', { toolUseId: 't2', output: 'ok', isError: true }),
    ev('text.delta', { text: '改好了。' }),
    ev('thinking.delta', { text: 'double-check' }),
    ev('text.delta', { text: '测试也过了。' }),
    ev('turn.stats', { durationMs: 200000, outputTokens: 10 }),
  ]);
  assert.equal(b.user, '修一下登录');
  assert.deepEqual(stepKinds(b), ['thinking', 'note', 'tool:Read', 'note', 'tool:Edit', 'thinking']);
  assert.equal(b.steps[3].narration, true);
  assert.equal(b.tools, 2);
  assert.equal(b.failed, 1);
  assert.equal(b.answer.text, '改好了。\n\n测试也过了。');
  assert.equal(b.command, null);
  assert.equal(b.running, null);
});

test('noise is left out; errors and interrupts become marks; the compaction divider stays', () => {
  const [b] = brief([
    ev('message.user', { uuid: 'u1', text: 'go' }),
    ev('native.notice', { kind: 'task', text: '子代理完成 · x' }),
    ev('native.notice', { kind: 'recap', text: 'while you were away…' }),
    ev('native.notice', { kind: 'info', text: '已从压缩上下文继续对话' }),
    ev('tool.requested', { toolUseId: 't1', toolName: 'Bash', input: { command: 'npm test' } }),
    ev('native.notice', { kind: 'hook-error', text: 'hook failed' }),
    ev('native.notice', { kind: 'interrupt', text: '已中断' }),
    ev('native.compact', { status: 'completed', trigger: 'auto', preTokens: 1000 }),
    ev('run.error', { message: "You've hit your limit" }),
  ]);
  assert.deepEqual(stepKinds(b), ['tool:Bash']);
  assert.deepEqual(b.marks.map((m) => m.kind === 'compact' ? 'compact' : m.noticeKind), ['hook-error', 'interrupt', 'compact', 'error']);
  assert.equal(b.answer, null);
  // the interrupted tool no longer runs
  assert.equal(b.steps[0].tool.status, 'error');
});

test('a slash command and what it printed are one row; a cron run keeps its origin', () => {
  const turns = brief([
    ev('message.user', { uuid: 'u1', text: '/model opus', command: true }),
    ev('native.notice', { kind: 'command', text: 'Set model to Opus 5.6' }),
    ev('turn.start', { origin: 'cron', label: 'Running scheduled task' }),
    ev('tool.requested', { toolUseId: 't1', toolName: 'Bash', input: { command: 'check' } }),
    ev('tool.result', { toolUseId: 't1', output: 'fine' }),
    ev('text.delta', { text: '没有新的。' }),
    ev('message.user', { uuid: 'u2', text: '/usage' }),
    ev('native.notice', { kind: 'command-error', text: 'Usage is not available right now' }),
  ]);
  assert.equal(turns.length, 3);
  assert.deepEqual(turns[0].command, { text: '/model opus', output: 'Set model to Opus 5.6', isError: false });
  assert.equal(turns[1].origin, 'cron');
  assert.equal(turns[1].user, null);
  assert.equal(turns[1].answer.text, '没有新的。');
  assert.deepEqual(turns[2].command, { text: '/usage', output: 'Usage is not available right now', isError: true });
  assert.deepEqual(turns[2].marks, []);
});

test('questions and plans stay interactive cards; a running turn names its current step', () => {
  const [b] = brief([
    ev('message.user', { uuid: 'u1', text: 'plan it' }),
    ev('tool.requested', { toolUseId: 't1', toolName: 'Grep', input: { pattern: 'foo' } }),
    ev('tool.result', { toolUseId: 't1', output: 'a.js' }),
    ev('tool.requested', { toolUseId: 'q1', toolName: 'AskUserQuestion', input: { questions: [{ question: 'Which?' }] } }),
    ev('tool.result', { toolUseId: 'q1', output: 'A' }),
    ev('tool.requested', { toolUseId: 't2', toolName: 'Bash', input: { command: 'npm test' } }),
  ]);
  assert.deepEqual(stepKinds(b), ['tool:Grep', 'tool:Bash']);
  assert.deepEqual(b.cards.map((c) => c.kind), ['question']);
  assert.equal(b.running.id, 't2');
  assert.equal(b.answer, null);
});

test('text before the first tool of a running turn is the answer until a tool follows', () => {
  const events = [
    ev('message.user', { uuid: 'u1', text: 'hi' }),
    ev('text.delta', { text: 'Let me check.' }),
  ];
  assert.equal(brief(events)[0].answer.text, 'Let me check.');
  events.push(ev('tool.requested', { toolUseId: 't1', toolName: 'Read', input: { file_path: '/a' } }));
  const [b] = brief(events);
  assert.equal(b.answer, null);
  assert.deepEqual(stepKinds(b), ['note', 'tool:Read']);
});

test('a finished turn whose last words came before a little housekeeping still shows them as its answer', () => {
  const events = [
    ev('message.user', { uuid: 'u1', text: 'ship it' }),
    ev('tool.requested', { toolUseId: 't1', toolName: 'Bash', input: { command: 'npm test' } }),
    ev('tool.result', { toolUseId: 't1', output: 'ok' }),
    ev('text.delta', { text: '发好了。' }),
    ev('tool.requested', { toolUseId: 't2', toolName: 'TodoWrite', input: { todos: [] } }),
    ev('tool.result', { toolUseId: 't2', output: 'ok' }),
  ];
  // still running: the words are a step
  assert.equal(brief(events)[0].answer, null);
  events.push(ev('turn.stats', { durationMs: 5000 }));
  const [b] = brief(events);
  assert.equal(b.answer.text, '发好了。');
  assert.deepEqual(stepKinds(b), ['tool:Bash', 'tool:TodoWrite']);
});

test('a finished turn is summed up by its most frequent kinds of step', () => {
  const actx = { window: {}, console, Math, Number, String, Array, Object, Set, Map, JSON, Boolean, Date };
  vm.createContext(actx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'server', 'public', 'chat', 'activity.js'), 'utf8'), actx, { filename: 'activity.js' });
  const Act = actx.window.TaktChatActivity;
  const tool = (toolName, input) => ({ toolName, input, status: 'done' });
  const tools = [
    tool('Bash', { command: 'npm test' }), tool('Bash', { command: 'git status' }), tool('Bash', { command: 'ls' }),
    tool('Read', { file_path: '/a.js' }), tool('Read', { file_path: '/a.js' }), tool('Read', { file_path: '/b.js' }),
    tool('Edit', { file_path: '/a.js', old_string: 'x', new_string: 'y' }),
  ];
  assert.equal(Act.workSummary(tools), '运行 3 条命令 · 读取 2 个文件 · 编辑 1 个文件');
  tools.push(tool('Grep', { pattern: 'foo' }));
  assert.equal(Act.workSummary(tools), '运行 3 条命令 · 读取 2 个文件 · 编辑 1 个文件 等 8 步');
  assert.equal(Act.workSummary([]), '');
});
