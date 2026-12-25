'use strict';
// Claude is always launched with ONE command: never "claude -r X || claude --session-id X"
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const T = require('../server/claude-chat/tmux-bridge');
const G = require('../server/conversation-guard');

const X = '0f6b2c1e-1d2a-4c3b-9e8f-7a6b5c4d3e2f';

test('buildClaudeLaunchCmd returns a single command', () => {
  for (const opts of [
    { sessionId: X },
    { sessionId: X, resume: false },
    { sessionId: X, resolvedSessionId: X, jsonlPath: '/h/.claude/projects/p/' + X + '.jsonl' },
    { sessionId: 'not-a-uuid' },
  ]) {
    const cmd = T.buildClaudeLaunchCmd(opts);
    assert.doesNotMatch(cmd, /\|\||&&|;/, cmd);
  }
  assert.equal(T.buildClaudeLaunchCmd({ sessionId: X }), 'claude -r ' + X);
  assert.equal(T.buildClaudeLaunchCmd({ sessionId: X, resume: false }), 'claude --session-id ' + X);
});

test('uncertainResumeId: only a resumed id without a known transcript', () => {
  assert.equal(T.uncertainResumeId({ sessionId: X }), X);
  assert.equal(T.uncertainResumeId({ sessionId: X, resume: false }), '');
  assert.equal(T.uncertainResumeId({ sessionId: X, resolvedSessionId: X, jsonlPath: '/x.jsonl' }), '');
  assert.equal(T.uncertainResumeId({ sessionId: 'nope' }), '');
});

function pick(shell, withTranscript) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'takt-launch-'));
  try {
    if (withTranscript) {
      fs.mkdirSync(path.join(home, '.claude', 'projects', '-root-work-p'), { recursive: true });
      fs.writeFileSync(path.join(home, '.claude', 'projects', '-root-work-p', X + '.jsonl'), '{}\n');
    }
    const script = T.launchChoiceShell({ sessionId: X }) + '; printf "%s" "$CMD"';
    return execFileSync(shell, ['-c', script], { env: { ...process.env, HOME: home }, encoding: 'utf8' });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

for (const shell of ['/bin/sh', '/bin/bash', '/bin/zsh', '/usr/bin/zsh']) {
  if (!fs.existsSync(shell)) continue;
  test('launchChoiceShell picks one command in ' + shell, () => {
    assert.equal(pick(shell, true), 'claude -r ' + X);
    assert.equal(pick(shell, false), 'claude --session-id ' + X);
  });
}

test('guard script: the node picks the command and reports it', () => {
  const choice = T.launchChoiceShell({ sessionId: X });
  const s = G.buildGuardScript({ convId: X, self: 'takt_A', launchCmd: 'claude -r ' + X, launchChoice: choice });
  assert.ok(s.includes(choice));
  assert.ok(s.indexOf(choice) < s.indexOf('send-keys'));
  assert.match(s, /@@CMD/);
  assert.doesNotMatch(s, /\|\| claude/);
  const out = G.parseGuardOutput('@@CMD claude --session-id ' + X + '\n@@LAUNCHED takt_A');
  assert.equal(out.state, 'launched');
});
