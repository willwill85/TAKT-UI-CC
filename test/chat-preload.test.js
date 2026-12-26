'use strict';

// Conversations whose Claude runs are read before anyone opens them.

const test = require('node:test');
const assert = require('node:assert/strict');
const { createChatPreloader } = require('../server/claude-chat/chat-preload');
const { createChatHub } = require('../server/claude-chat/chat-hub');

const conv = (id, more = {}) => ({ tabIds: [], conversationId: id, cwd: '/w', title: id, state: 'idle', size: 10, mtime: 1, ...more });

test('preload: once, then again only when it changed; open tabs first; nothing while no window is open', async () => {
  let t = 1000;
  const read = [];
  const p = createChatPreloader({ warm: async (x) => { read.push(x.conversationId); return x.conversationId !== 'bad'; }, now: () => t });
  const round = (sessions, uiOpen = true) => p.onRound({ nodeId: 'n1', sessions, uiOpen });
  const took = () => read.splice(0);
  await round([conv('a')], false);
  assert.deepEqual(took(), []);
  await round([conv('a', { mtime: 1 }), conv('b', { mtime: 5 }), conv('c', { tabIds: ['t'] }), conv('bad', { mtime: 0 })]);
  assert.deepEqual(took(), ['c', 'b', 'a', 'bad']);
  await round([conv('a'), conv('b'), conv('bad')]);
  assert.deepEqual(took(), []);
  t += 5000;
  await round([conv('a', { size: 20 }), conv('b', { state: 'working' })]); // being written: not yet; started working: now
  assert.deepEqual(took(), ['b']);
  t += 15000;
  await round([conv('a', { size: 20 }), conv('b', { state: 'working' })]);
  assert.deepEqual(took(), ['a']);
  await round([conv('b', { state: 'working' })]); // a has ended …
  await round([conv('a', { size: 20 }), conv('b', { state: 'working' })]); // … and runs again
  assert.deepEqual(took(), ['a']);
});

test('preload: one read at a time per node', async () => {
  let running = 0;
  let most = 0;
  const p = createChatPreloader({ warm: async () => { running += 1; most = Math.max(most, running); await new Promise((r) => setTimeout(r, 5)); running -= 1; return true; } });
  const list = [conv('a'), conv('b'), conv('c')];
  await Promise.all([p.onRound({ nodeId: 'n1', sessions: list, uiOpen: true }), p.onRound({ nodeId: 'n1', sessions: list, uiOpen: true })]);
  assert.equal(most, 1);
});

test('hub: a conversation read ahead is sent complete on connect, also under another tab id', async () => {
  const id = '11111111-2222-4333-8444-555555555555';
  let fail = false;
  let reads = 0;
  const line = (uuid, parentUuid, type, content) => ({ type, uuid, parentUuid, timestamp: '2026-01-02T03:00:00Z', message: { role: type, content } });
  const runCmd = async () => {
    reads += 1;
    if (fail) return { exitCode: 255, stdout: '', stderr: 'no route' };
    return { exitCode: 0, stdout: JSON.stringify({ ok: true, claudeRunning: true, tmuxAlive: true, paneText: '', resolvedSessionId: id, jsonlPath: '/h/.claude/projects/-w/' + id + '.jsonl',
      reset: true, chunkStart: 0, chunkEnd: 99, records: [line('u1', null, 'user', 'hello'), line('a1', 'u1', 'assistant', [{ type: 'text', text: 'hi there' }])] }) + '\n', stderr: '' };
  };
  const hub = createChatHub({ getNodeById: () => ({ id: 'n1', sshHost: 'takt-test.invalid' }), runCmd, sshOpts: [], sanitizeTmuxSessionId: (x) => 'takt_' + x });
  const connect = (tabId) => {
    const sent = [];
    const on = {};
    const ws = { readyState: 1, send: (raw) => sent.push(JSON.parse(raw)), on: (e, fn) => { on[e] = fn; }, close: () => {} };
    hub.handleConnection(ws, null, new URL('http://127.0.0.1/ws/chat?tabId=' + tabId + '&sessionId=' + id + '&nodeId=n1&sshHost=takt-test.invalid'));
    return { sent, close: () => on.close() };
  };
  const x = { nodeId: 'n1', tabIds: [], conversationId: id, cwd: '/w', title: 'T' };
  fail = true;
  assert.equal(await hub.warm(x), false);
  fail = false;
  assert.equal(await hub.warm(x), true);
  assert.equal(hub.listTabs()[0].clients, 0, 'not a tab anyone has open');
  assert.equal(hub.getSession('n1', id).pollTimer, null, 'no polling of its own');
  const before = reads;
  const c = connect('other-tab');
  try {
    assert.equal(reads - before <= 1, true);
    assert.equal(c.sent[0].type, 'snapshot');
    assert.match(JSON.stringify(c.sent[0].events), /hi there/);
    assert.equal(c.sent[0].state.loading, false);
    assert.equal(c.sent[0].state.error, '');
    assert.equal(c.sent[0].state.tabId, 'other-tab');
    assert.equal(hub.getSession('n1', id), null, 'the same session, not a second one');
  } finally {
    c.close();
    hub.closeTab('other-tab');
  }
});
