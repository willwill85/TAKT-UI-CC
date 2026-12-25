'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const scan = require('../server/session-scan');

test('chooseSessionTitle: TAKT rename > /rename > ai-title > summary > first prompt > id', () => {
  const all = { renamed: '我的名字', customTitle: 'renamed in claude', aiTitle: 'AI 标题', summary: 'old summary', firstPrompt: '帮我看看这个', id: '0123456789abcdef' };
  assert.equal(scan.chooseSessionTitle(all), '我的名字');
  assert.equal(scan.chooseSessionTitle({ ...all, renamed: '' }), 'renamed in claude');
  assert.equal(scan.chooseSessionTitle({ ...all, renamed: '', customTitle: '  ' }), 'AI 标题');
  assert.equal(scan.chooseSessionTitle({ ...all, renamed: '', customTitle: '', aiTitle: '' }), 'old summary');
  assert.equal(scan.chooseSessionTitle({ firstPrompt: '帮我看看\n  这个', id: 'x' }), '帮我看看 这个');
  assert.equal(scan.chooseSessionTitle({ id: '0123456789abcdef' }), '会话 01234567');
  // a scan from an older script only sends its own pick
  assert.equal(scan.chooseSessionTitle({ title: 'from old scan', id: 'x' }), 'from old scan');
  assert.equal(scan.chooseSessionTitle({ title: 'from old scan', aiTitle: 'AI', id: 'x' }), 'AI');
});

test('uiModeFrom: in front at the 4 s cadence, background at 15 s, away when the polls stop', () => {
  const now = 1000000;
  assert.equal(scan.uiModeFrom([], now), 'away');
  assert.equal(scan.uiModeFrom([now - 8000, now - 4000, now - 1000], now), 'visible');
  assert.equal(scan.uiModeFrom([now - 31000, now - 16000, now - 1000], now), 'hidden');
  assert.equal(scan.uiModeFrom([now - 2000], now), 'visible'); // page just opened
  assert.equal(scan.uiModeFrom([now - 60000, now - 56000], now), 'away');
  // in front, but the last poll is overdue: no longer counted as in front
  assert.equal(scan.uiModeFrom([now - 24000, now - 20000], now), 'hidden');
});

test('nextScanDelay: interval by UI state, failure backoff capped, never faster than the UI interval', () => {
  assert.equal(scan.nextScanDelay({ mode: 'visible' }), 15000);
  assert.equal(scan.nextScanDelay({ mode: 'hidden' }), 60000);
  assert.equal(scan.nextScanDelay({ mode: 'away' }), 300000);
  assert.equal(scan.nextScanDelay({ mode: 'visible', fails: 1 }), 15000);
  assert.equal(scan.nextScanDelay({ mode: 'visible', fails: 2 }), 30000);
  assert.equal(scan.nextScanDelay({ mode: 'visible', fails: 3 }), 60000);
  assert.equal(scan.nextScanDelay({ mode: 'visible', fails: 9 }), 120000);
  assert.equal(scan.nextScanDelay({ mode: 'away', fails: 9 }), 300000);
});

test('createSingleFlight: joins a running scan, a fresh request gets exactly one more run', async () => {
  let runs = 0;
  const gates = [];
  const sf = scan.createSingleFlight(async (key) => {
    runs += 1;
    const n = runs;
    await new Promise((r) => gates.push(r));
    return key + n;
  });
  const a = sf('n1');
  const b = sf('n1');
  const c = sf('n1', { fresh: true });
  const d = sf('n1', { fresh: true });
  assert.equal(a, b);
  assert.equal(c, d);
  assert.equal(sf.running('n1'), true);
  await new Promise((r) => setImmediate(r));
  gates.shift()();
  assert.equal(await a, 'n11');
  await new Promise((r) => setImmediate(r));
  gates.shift()();
  assert.equal(await c, 'n12');
  assert.equal(runs, 2);
  assert.equal(sf.running('n1'), false);
});

test('decideNodeOnline: freshest signal wins, one failed probe does not flip a node seen later', () => {
  const now = 10000000;
  // MCP down, the workbench's own scan and route probe say online
  assert.equal(scan.decideNodeOnline({ scan: { lastOkAt: now - 5000 }, route: { lastAt: now - 20000, ok: true }, now }), true);
  // route probe failed once after a good scan: still online
  assert.equal(scan.decideNodeOnline({ scan: { lastOkAt: now - 10000 }, route: { lastAt: now - 2000, ok: false, consecFails: 1 }, now }), true);
  // two failed route probes after the last good scan: offline
  assert.equal(scan.decideNodeOnline({ scan: { lastOkAt: now - 60000 }, route: { lastAt: now - 2000, ok: false, consecFails: 2 }, now }), false);
  // a good probe after the failures: online again
  assert.equal(scan.decideNodeOnline({ scan: { lastFailAt: now - 30000, fails: 3 }, route: { lastAt: now - 1000, ok: true }, now }), true);
  // only failures
  assert.equal(scan.decideNodeOnline({ scan: { lastFailAt: now - 1000, fails: 1 }, now }), false);
  // nothing fresh: fallback
  assert.equal(scan.decideNodeOnline({ scan: { lastOkAt: now - 3600000 }, now, fallback: true }), true);
  assert.equal(scan.decideNodeOnline({ now }), null);
});

// --- the python that runs on the node --------------------------------------------------------------------
let python = '';
try {
  execFileSync('python3', ['-c', 'import mmap, json, hashlib'], { stdio: 'ignore' });
  python = 'python3';
} catch {}

test('remote scan: latest titles over the whole file, cache, fingerprint, appended bytes only', { skip: !python && 'python3 not available' }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'takt-scan-'));
  try {
    const home = path.join(tmp, 'home');
    const work = path.join(tmp, 'work');
    fs.mkdirSync(path.join(work, 'proj'), { recursive: true });
    const projDir = path.join(home, '.claude', 'projects', work.replace(/\//g, '-') + '-proj');
    fs.mkdirSync(projDir, { recursive: true });
    const cwd = path.join(work, 'proj');
    const line = (o) => JSON.stringify(o) + '\n';
    const user = (text, extra = {}) => line({ type: 'user', cwd, entrypoint: 'cli', message: { role: 'user', content: text }, ...extra });
    const filler = (n) => {
      let s = '';
      for (let i = 0; i < n; i++) s += line({ type: 'assistant', cwd, message: { role: 'assistant', content: [{ type: 'text', text: 'x'.repeat(2000) }] } });
      return s;
    };
    // A: big file, a /rename in the middle (outside the head/tail samples), ai-titles before and after it
    fs.writeFileSync(path.join(projDir, 'aaaaaaaa-1111.jsonl'),
      user('first prompt of A') + line({ type: 'ai-title', aiTitle: 'Early AI name' }) + filler(300) +
      line({ type: 'custom-title', customTitle: 'Renamed in the middle' }) + filler(300) +
      line({ type: 'ai-title', aiTitle: 'Late AI name' }) + user('last prompt of A'));
    // B: two ai-titles, the latest wins over the first prompt
    const fileB = path.join(projDir, 'bbbbbbbb-2222.jsonl');
    fs.writeFileSync(fileB, user('first prompt of B') + line({ type: 'ai-title', aiTitle: 'Old name' }) + line({ type: 'ai-title', aiTitle: 'New name' }));
    // C: no title records
    fs.writeFileSync(path.join(projDir, 'cccccccc-3333.jsonl'), user('只有第一句话'));
    // D: headless run
    fs.writeFileSync(path.join(projDir, 'dddddddd-4444.jsonl'), line({ type: 'user', cwd, entrypoint: 'sdk-cli', message: { role: 'user', content: 'scripted' } }));
    // E: a title record quoted inside a prompt and a tool result are not titles / turns
    fs.writeFileSync(path.join(projDir, 'eeeeeeee-5555.jsonl'),
      user('look at {"type":"custom-title","customTitle":"fake"}') +
      line({ type: 'user', cwd, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } }) +
      line({ type: 'summary', summary: 'Legacy summary' }));

    const py = scan.buildRemoteScanPy(work);
    const run = (fp) => JSON.parse(execFileSync(python, ['-c', py, fp || ''], { env: { ...process.env, HOME: home }, encoding: 'utf8' }).trim().split('\n').pop());
    const byId = (out) => {
      const m = {};
      for (const f of out.folders) for (const s of f.sessions) m[s.id] = s;
      return m;
    };

    const r1 = run('');
    assert.equal(r1.ok, true);
    assert.equal(r1.partial, 0);
    const s1 = byId(r1);
    assert.equal(s1['aaaaaaaa-1111'].title, 'Renamed in the middle');
    assert.equal(s1['aaaaaaaa-1111'].customTitle, 'Renamed in the middle');
    assert.equal(s1['aaaaaaaa-1111'].firstPrompt, 'first prompt of A');
    assert.equal(s1['aaaaaaaa-1111'].lastPrompt, 'last prompt of A');
    assert.equal(s1['aaaaaaaa-1111'].cwd, cwd);
    assert.equal(s1['bbbbbbbb-2222'].title, 'New name');
    assert.equal(s1['cccccccc-3333'].title, '只有第一句话');
    assert.equal(s1['eeeeeeee-5555'].title, 'Legacy summary');
    assert.equal(s1['eeeeeeee-5555'].turns, 1);
    assert.ok(!s1['dddddddd-4444']);
    assert.deepEqual(r1.skipped, ['dddddddd-4444']);
    for (const s of Object.values(s1)) assert.equal(scan.chooseSessionTitle(s), s.title);
    const cacheDir = path.join(home, '.cache', 'takt');
    assert.equal(fs.readdirSync(cacheDir).filter((f) => f.startsWith('scan-')).length, 1);

    // nothing changed: the node only confirms the fingerprint
    const r2 = run(r1.fingerprint);
    assert.equal(r2.unchanged, true);
    assert.equal(r2.fingerprint, r1.fingerprint);
    assert.ok(!r2.folders);

    // B grows: a newer ai-title and one more prompt
    fs.appendFileSync(fileB, user('second prompt of B') + line({ type: 'ai-title', aiTitle: 'Newest name' }));
    const r3 = run(r1.fingerprint);
    assert.ok(!r3.unchanged);
    const s3 = byId(r3);
    assert.equal(s3['bbbbbbbb-2222'].title, 'Newest name');
    assert.equal(s3['bbbbbbbb-2222'].turns, 2);
    assert.equal(s3['bbbbbbbb-2222'].lastPrompt, 'second prompt of B');
    assert.equal(s3['aaaaaaaa-1111'].title, 'Renamed in the middle');

    // a half-written line is left for the next scan, then counted once
    fs.appendFileSync(fileB, '{"type":"user","cwd":' + JSON.stringify(cwd));
    const s4 = byId(run(''));
    assert.equal(s4['bbbbbbbb-2222'].turns, 2);
    fs.appendFileSync(fileB, ',"message":{"role":"user","content":"third prompt of B"}}\n');
    const s5 = byId(run(''));
    assert.equal(s5['bbbbbbbb-2222'].turns, 3);
    assert.equal(s5['bbbbbbbb-2222'].lastPrompt, 'third prompt of B');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
