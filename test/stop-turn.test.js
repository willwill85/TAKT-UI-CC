'use strict';

// Stopping: Esc until the turn has really ended, and never one too many.

const test = require('node:test');
const assert = require('node:assert/strict');
const { stopTurn, turnSeconds } = require('../server/claude-chat/tmux-bridge');

const RULE = '─'.repeat(40);
const box = [RULE, '❯ ', RULE, '  ⏵⏵ auto mode on (shift+tab to cycle)'];
const working = (time) => [`✻ Cogitating… (${time} · ↓ 1.2k tokens · esc to interrupt)`, '', ...box].join('\n');
const idle = ['● Done.', '', ...box].join('\n');

/** screens: what each look at the pane finds; null: the machine does not answer */
async function stop(screens) {
  let esc = 0;
  const runCmd = async (_c, args) => {
    const cmd = args.at(-1);
    const screen = /capture-pane/.test(cmd) ? screens.shift() : '';
    if (screen === null) return { exitCode: 255, stdout: '', stderr: '' };
    if (/Escape/.test(cmd)) esc += 1;
    return { exitCode: 0, stdout: screen, stderr: '' };
  };
  const r = await stopTurn({ sshHost: 'h', tmuxSess: 'takt_x', runCmd, sleep: async () => {} });
  return { ...r, esc };
}

test('turnSeconds', () => {
  assert.deepEqual(['12s', '1m 3s', '2h 0m 5s'].map((t) => turnSeconds(working(t))), [12, 63, 7205]);
  assert.equal(turnSeconds(idle), -1);
});

test('stopTurn: one Esc is enough, or a menu took the first, or nothing helps', async () => {
  assert.deepEqual(await stop([working('12s'), idle]), { ok: true, stopped: true, esc: 1 });
  assert.deepEqual(await stop([working('12s'), working('13s'), idle]), { ok: true, stopped: true, esc: 2 });
  assert.deepEqual(await stop([working('12s'), working('13s'), working('15s'), working('18s')]), { ok: true, stopped: false, esc: 3 });
});

test('stopTurn: a queued message that starts next is left alone; no answer is no success', async () => {
  assert.deepEqual(await stop([working('1m 40s'), working('1s')]), { ok: true, stopped: true, esc: 1 });
  assert.deepEqual(await stop([idle]), { ok: true, stopped: true, esc: 1 });
  assert.deepEqual(await stop([working('12s'), null]), { ok: true, stopped: null, esc: 1 });
  assert.deepEqual(await stop([null]), { ok: false, stopped: false, sshFailed: true, esc: 0 });
});
