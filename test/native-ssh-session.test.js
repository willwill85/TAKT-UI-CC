'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const SCRIPT = path.join(__dirname, '..', 'server', 'native-ssh-session.sh');

// A fake ssh that fails (exit 255, at once) the first N times, then "attaches" and exits 0
function fakeSsh(dir, failures) {
  const counter = path.join(dir, 'calls');
  const bin = path.join(dir, 'fake-ssh');
  fs.writeFileSync(bin, '#!/bin/bash\n' +
    'n=$(cat "' + counter + '" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "' + counter + '"\n' +
    'if [ "$n" -le ' + failures + ' ]; then exit 255; fi\nexit 0\n');
  fs.chmodSync(bin, 0o755);
  return { bin, calls: () => Number(fs.readFileSync(counter, 'utf8').trim() || 0) };
}

function runLauncher({ bin, delays, input, closeStdin, dir }) {
  return new Promise((resolve) => {
    const child = spawn('bash', [SCRIPT, 'tab-1', '/root/work', 'node-a'], {
      env: { ...process.env, TAKT_SSH_BIN: bin, TAKT_RETRY_DELAYS: delays, TAKT_HOME: dir },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    const t0 = Date.now();
    const timer = setTimeout(() => child.kill('SIGKILL'), 20000);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, out, ms: Date.now() - t0 });
    });
    if (input) child.stdin.write(input);
    if (closeStdin) child.stdin.end();
  });
}

test('launcher: Enter skips the countdown, failed attempts are retried without giving up', { skip: process.platform === 'win32' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'takt-launch-'));
  try {
    const ssh = fakeSsh(dir, 5);
    // long delays: only the queued Enter presses make this finish quickly
    const r = await runLauncher({ bin: ssh.bin, delays: '30 30 30 30 30', input: '\n\n\n\n\n', dir });
    assert.equal(r.code, 0);
    assert.equal(ssh.calls(), 6);
    assert.ok(r.ms < 10000, 'took ' + r.ms + ' ms');
    assert.match(r.out, /第 1 次无法连接 node-a/);
    assert.match(r.out, /回车立即重连/);
    // after 4 quick failures the hint is shown once, and the launcher keeps retrying
    assert.equal((r.out.match(/连续 4 次无法连接/g) || []).length, 1);
    assert.match(r.out, /第 5 次无法连接/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('launcher: with nobody at the terminal it reconnects by itself after the backoff', { skip: process.platform === 'win32' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'takt-launch-'));
  try {
    const ssh = fakeSsh(dir, 2);
    const r = await runLauncher({ bin: ssh.bin, delays: '1 2', closeStdin: true, dir });
    assert.equal(r.code, 0);
    assert.equal(ssh.calls(), 3);
    // 1 s + 2 s of countdown, no busy loop on the closed stdin
    assert.ok(r.ms >= 2500 && r.ms < 9000, 'took ' + r.ms + ' ms');
    assert.match(r.out, /2 秒后自动重连/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
