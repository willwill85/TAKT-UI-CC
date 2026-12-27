'use strict';

// The overview board and what came with it: the step and the turn in the state feed, answering from a list,
// saved prompts, quotes, /btw and /rewind.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

global.window = global.window || {};
for (const f of ['activity', 'extras', 'board', 'panel']) require(`../server/public/chat/${f}`);
const { TaktBoard: Board, TaktChatExtras: Extras, TaktChatPanel: Panel } = global.window;
const { mergeTurn, describeTurn } = require('../server/session-state');
const { createSessionActions, readAsk, lastLines } = require('../server/session-actions');
const { createPrefs, cleanPrompts } = require('../server/prefs');
const { rewindsTo, findPrompt, makeCut, cutEvents } = require('../server/claude-chat/rewind');
const { allowedApi } = require('../server/remote-gateway');

const RULE = '─'.repeat(72);
const ASK = ['● Bash(rm -rf build)', '  ⎿  Running…', '', RULE, ' Bash command', '', '   rm -rf build', '   Remove the build directory', '',
  ' Do you want to proceed?', ' ❯ 1. Yes', "   2. Yes, and don't ask again for rm commands in /srv/demo",
  '   3. No, and tell Claude what to do differently (esc)', '', ' Esc to cancel · Tab to amend · ctrl+e to explain'];

test('turn: changes add up until the next message starts a new one', () => {
  let t = mergeTurn(null, { n: 1, q: 'add a limit', at: '2026-12-01T00:00:00Z', a: 3, d: 1, f: ['a.js'] });
  t = mergeTurn(t, { a: 2, f: ['a.js', 'b.js'] });
  assert.deepEqual([t.q, t.added, t.removed, t.files.length], ['add a limit', 5, 1, 2]);
  assert.deepEqual([mergeTurn(t, { n: 1, q: 'next' }).added, mergeTurn(t, { n: 1, q: 'next' }).files], [0, []]);
});

test('step: the newest tool call, and none from before the message being worked on', () => {
  const call = { t: 'assistant', u: ['Bash', { command: 'npm test' }] };
  assert.deepEqual(describeTurn({ last: [call, { t: 'user', x: 'run them' }] }, 'working').step, { name: 'Bash', input: { command: 'npm test' } });
  assert.equal(describeTurn({ last: [{ t: 'user', x: 'now the docs' }, call] }, 'working').step, null);
  assert.equal(describeTurn({ last: [call] }, 'idle').step, null);
  assert.deepEqual(describeTurn(null, 'idle'), { step: null, turn: null, said: '' });
});

test('readAsk: the question, its options and what it is about', () => {
  const a = readAsk(ASK);
  assert.equal(a.question, 'Do you want to proceed?');
  assert.equal(a.options.length, 3);
  assert.match(a.detail, /rm -rf build/);
  assert.deepEqual(Board.askText(a), { head: '要执行命令', what: 'rm -rf build\nRemove the build directory' });
  assert.equal(Board.lineOf({ dot: 'asking', ask: a }), '要执行命令：rm -rf build');
  assert.equal(readAsk([RULE, '❯ ', RULE]), null);
  assert.deepEqual(lastLines('a\nb\n\n'), ['a', 'b']);
});

test('answering from a list: only the question that was shown, and only while it is on screen', async () => {
  let screen = ASK.join('\n');
  const sent = [];
  const runCmd = async (_c, args) => {
    const cmd = args.at(-1);
    if (!/^tmux capture-pane -p -J /.test(cmd)) sent.push(cmd);
    return { exitCode: 0, stdout: /capture-pane/.test(cmd) ? screen : '', stderr: '' };
  };
  const e = { nodeId: 'n', name: 'takt_x', tabIds: [], sm: { state: 'asking' } };
  const { act } = createSessionActions({ entry: (k) => (k === 'n|takt_x' ? e : null), getNode: () => ({ sshHost: 'h' }), hub: {}, runCmd, sshArgs: () => [] });
  const { sig } = readAsk(ASK);
  assert.equal((await act({ key: 'n|gone', action: 'answer' })).ok, false);
  assert.equal((await act({ key: 'n|takt_x', action: 'answer', index: 0, sig: 'other' })).ok, false);
  assert.equal((await act({ key: 'n|takt_x', action: 'answer', index: 9, sig })).ok, false);
  assert.equal((await act({ key: 'n|takt_x', action: 'reply', text: 'hello' })).ok, false, 'a question is open');
  assert.equal(sent.length, 0);
  assert.equal((await act({ key: 'n|takt_x', action: 'answer', index: 0, sig })).ok, true);
  assert.equal(sent.length, 1);
  screen = [RULE, '❯ ', RULE].join('\n');
  assert.equal((await act({ key: 'n|takt_x', action: 'answer', index: 0, sig })).ok, false);
  assert.equal(sent.length, 1);
});

test('board: lanes, who waits longest first', () => {
  const e = (key, dot, x = {}) => ({ key, dot, nodeId: 'a', state: dot, ...x });
  const lanes = Board.arrange([e('1', 'asking', { since: 20 }), e('2', 'asking', { since: 10 }), e('3', 'exited'), e('4', 'done'), e('5', 'working', { nodeId: 'b' })]);
  assert.deepEqual(Object.values(lanes).map((l) => l.map((x) => x.key).join()), ['2,1', '5', '4', '3']);
  assert.deepEqual(Board.arrange([e('5', 'working', { nodeId: 'b' })], 'a').working, []);
  assert.equal(Board.changesHtml({ turn: { added: 0, removed: 0 } }), '');
});

test('prefs: prompts and pins are cleaned, kept, and shared', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'takt-prefs-')), 'prefs.json');
  try {
    const p = createPrefs({ file });
    assert.ok(p.get().prompts.length >= 1);
    assert.equal(p.change({ prompts: [{ text: ' go on ' }, { text: 'go on' }, { text: '' }] }), true);
    assert.equal(p.change({ pin: 'n|c1', on: true }), true);
    assert.equal(p.change({ pin: 'n|c2', on: true }), true);
    assert.equal(p.change({ pin: '../x' }), false);
    const again = createPrefs({ file }).get();
    assert.deepEqual(again.prompts.map((x) => x.text), ['go on']);
    assert.deepEqual(again.pins, ['n|c2', 'n|c1']);
    p.change({ pin: 'n|c2', on: false });
    assert.deepEqual(p.get().pins, ['n|c1']);
    assert.equal(cleanPrompts('x').length, 0);
  } finally {
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
  }
});

test('quotes go along as "> " lines and come back as quotes', () => {
  const raw = Extras.joinQuotes(['a\nb', 'c'], 'why?');
  assert.equal(raw, '> a\n> b\n\n> c\n\nwhy?');
  assert.deepEqual(Extras.splitQuotes(raw), { quotes: ['a\nb', 'c'], text: 'why?' });
  assert.deepEqual(Extras.splitQuotes('> only this'), { quotes: [], text: '> only this' });
});

test('/btw: lines the terminal broke are joined; the newest question of the panel', () => {
  const long = 'word '.repeat(15).trim();
  assert.equal(Panel.unwrap([`  ${long}`, '  and the rest', '', '  - item']), `${long} and the rest\n\n- item`);
  assert.deepEqual(Panel.lastAside('one', ['  1', '', '/btw two', '', '  2']), { question: 'two', lines: ['', '  2'] });
  assert.deepEqual(Panel.lastAside('one', ['  1']), { question: 'one', lines: ['  1'] });
});

test('/rewind: rows of the list, and which keys take the conversation back', () => {
  const list = ['  first message', '  No code changes', '', '❯ second message', '  a.js +3', '', '  (current)'];
  assert.deepEqual(Panel.selectableRows(list, true), { at: 3, rows: [0, 3, 6] });
  const panel = { title: 'Rewind', lines: ['Restore to the point before you sent this message:', '', '│ say the word', '│ mango', '│ (2m ago)', '',
    'The conversation goes back to before this message.', '', '❯ 1. Restore code and conversation', '  2. Restore conversation', '  3. Restore code', '  4. Never mind'] };
  assert.equal(rewindsTo(panel, ['Enter']), 'say the word mango');
  assert.equal(rewindsTo(panel, ['Down', 'Enter']), 'say the word mango');
  assert.equal(rewindsTo(panel, ['2']), 'say the word mango');
  for (const keys of [['Down'], ['Down', 'Down', 'Enter'], ['Down', 'Down', 'Down', 'Enter'], ['3'], ['Escape'], []]) assert.equal(rewindsTo(panel, keys), '', keys.join());
  assert.equal(rewindsTo({ title: 'Rewind', lines: list }, ['Enter']), '');
});

test('/rewind: the view ends before the message until a newer one is sent', () => {
  const user = (uuid, text) => ({ type: 'message.user', payload: { uuid, text } });
  const text = (t) => ({ type: 'text', payload: { text: t } });
  const events = [user('a', 'go on'), text('1'), user('b', 'go on'), text('2'), user('c', 'say\nmango'), text('3')];
  assert.equal(findPrompt(events, 'go on').payload.uuid, 'b');
  assert.equal(findPrompt(events, 'go on', 1).payload.uuid, 'a');
  assert.equal(findPrompt(events, 'say mango').payload.uuid, 'c');
  assert.equal(findPrompt(events, 'nope'), null);
  const cut = makeCut(events, findPrompt(events, 'go on'));
  assert.deepEqual(cutEvents(events, cut), events.slice(0, 2));
  assert.equal(cutEvents([...events, user('d', 'new')], cut), null);
  assert.equal(cutEvents(events.slice(0, 2), cut), null);
});

test('phone gateway: acting on a session and the shared prompts are let through', () => {
  const ok = (m, u) => Boolean(allowedApi(m, new URL(u, 'http://x')));
  assert.deepEqual([ok('POST', '/api/session-state/act'), ok('GET', '/api/prefs'), ok('POST', '/api/prefs'), ok('GET', '/api/session-state/act'), ok('DELETE', '/api/prefs')], [true, true, true, false, false]);
});
