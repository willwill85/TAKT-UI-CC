'use strict';

// The turn index (remote-jsonl.js): pages of turns over the whole transcript, the same branch branch.js picks.
// The remote Python runs locally with HOME pointed at a temp dir; all transcripts here are synthetic.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const { REMOTE_JSONL_PY } = require('../server/claude-chat/remote-jsonl');
const { selectSnapshot, stateFromPage, acceptIncrement } = require('../server/claude-chat/branch');
const { parseJsonlRecordsToEvents } = require('../server/claude-chat/terminal-transcript');

const HAS_PY = spawnSync('python3', ['-c', 'print(1)'], { encoding: 'utf8' }).status === 0;
const FIX = path.join(__dirname, 'fixtures', 'chat');
const SLUG = '-tmp-index-proj';

function fakeHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'takt-idx-'));
  fs.mkdirSync(path.join(home, '.claude', 'projects', SLUG), { recursive: true });
  return home;
}

function runPy(home, cfg) {
  const py = REMOTE_JSONL_PY.replace('CFG_B64', JSON.stringify(Buffer.from(JSON.stringify(cfg)).toString('base64')));
  const out = execFileSync('python3', ['-c', py], { env: { ...process.env, HOME: home, LANG: 'C.UTF-8' }, encoding: 'utf8', maxBuffer: 64 << 20 });
  const line = out.trim().split('\n').pop();
  return Object.assign(JSON.parse(line), { _bytes: line.length });
}

const pageOf = (home, p, before, proc = null) => runPy(home, { mode: 'turns', path: p, before, proc, budgetS: 30 });
const prompts = (records) => records.filter((r) => r.type === 'user' && typeof r.message.content === 'string').map((r) => r.message.content);

// A synthetic conversation: each turn is a prompt, a tool call and its result, an answer and turn_duration,
// with the records nobody reads in between (request blobs, attachments, file snapshots)
function makeWriter() {
  const lines = [];
  let n = 0;
  let last = null;
  let t = Date.parse('2026-12-01T00:00:00Z');
  const id = () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`;
  const ts = () => new Date((t += 1000)).toISOString();
  const add = (rec, { parent = last, link = true } = {}) => {
    const uuid = id();
    lines.push(JSON.stringify({ parentUuid: parent, isSidechain: false, sessionId: 'conv', session_id: 'run-1', ...rec, uuid, timestamp: ts() }));
    if (link) last = uuid;
    return uuid;
  };
  const noise = () => {
    lines.push(JSON.stringify({ type: 'api-request-blob', blob: 'x'.repeat(4000), note: '"uuid":"not-a-record"' }));
    lines.push(JSON.stringify({ type: 'file-history-snapshot', messageId: 'm', snapshot: {} }));
  };
  const turn = (text, { tools = 1, output = 'ok', parent } = {}) => {
    const p = add({ type: 'user', message: { role: 'user', content: text } }, parent !== undefined ? { parent } : {});
    add({ type: 'attachment', attachment: { type: 'hook_success', content: 'fine' } });
    for (let k = 0; k < tools; k++) {
      const tu = `toolu_${n}_${k}`;
      add({ type: 'assistant', message: { id: `msg_${n}`, role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'tool_use', id: tu, name: 'Bash', input: { command: `echo ${k}` } }], usage: { input_tokens: 3, output_tokens: 5, service_tier: 'standard' } } });
      add({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: tu, content: output }] } });
      noise();
    }
    add({ type: 'assistant', message: { id: `msg_${n}`, role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: `answer to ${text}` }], usage: { input_tokens: 3, output_tokens: 9 } } });
    add({ type: 'system', subtype: 'turn_duration', durationMs: 3000, cwd: '/tmp/x', version: '9' });
    return p;
  };
  // the boundary starts a new chain and links to the old history only logically
  const compact = () => {
    const before = last;
    add({ type: 'system', subtype: 'compact_boundary', logicalParentUuid: before, compactMetadata: { trigger: 'auto', preTokens: 1000 } }, { parent: null });
    add({ type: 'user', isCompactSummary: true, message: { role: 'user', content: 'This session is being continued from a previous conversation that ran out of context.' } });
  };
  // another window on the same conversation writes with its own run id
  const other = (text) => {
    const uuid = id();
    lines.push(JSON.stringify({ parentUuid: last, isSidechain: false, sessionId: 'conv', session_id: 'run-2', type: 'user', message: { role: 'user', content: text }, uuid, timestamp: ts() }));
  };
  return { lines, turn, compact, add, noise, other, get last() { return last; } };
}

function writeFile(home, name, lines) {
  const p = path.join(home, '.claude', 'projects', SLUG, name);
  fs.writeFileSync(p, lines.join('\n') + '\n');
  return p;
}

test('turn index: pages of turns cover the whole conversation across a compaction, newest first', { skip: !HAS_PY }, () => {
  const home = fakeHome();
  try {
    const w = makeWriter();
    for (let i = 0; i < 40; i++) {
      if (i === 20) w.compact();
      w.turn(`prompt ${i}`);
    }
    const p = writeFile(home, 'conv.jsonl', w.lines);
    const size = fs.statSync(p).size;
    const seen = [];
    let before = size;
    let pages = 0;
    let first = null;
    for (;;) {
      const r = pageOf(home, p, before);
      assert.equal(r.ok, true, r.error);
      assert.equal(r.indexed, true);
      if (!first) first = r;
      seen.unshift(...prompts(r.records));
      pages += 1;
      if (!r.hasOlder) break;
      assert.ok(r.chunkStart < before);
      before = r.chunkStart;
      assert.ok(pages < 10);
    }
    assert.equal(first.turnsTotal, 40);
    assert.equal(first.turns, 15);
    assert.deepEqual(prompts(first.records), Array.from({ length: 15 }, (_, i) => `prompt ${25 + i}`));
    assert.equal(pages, 3);
    assert.deepEqual(seen, Array.from({ length: 40 }, (_, i) => `prompt ${i}`));
    // the compaction divider comes with the page that holds it; the summary record does not
    const all = [];
    before = size;
    for (let k = 0; k < 3; k++) {
      const r = pageOf(home, p, before);
      all.unshift(...r.records);
      before = r.chunkStart;
    }
    assert.equal(all.filter((r) => r.subtype === 'compact_boundary').length, 1);
    assert.ok(!all.some((r) => r.type === 'user' && /being continued/.test(JSON.stringify(r.message))));
    // nothing the reader does not use: no request blobs, no tree links on page records, slim usage
    assert.ok(!all.some((r) => r.type === 'api-request-blob' || r.type === 'file-history-snapshot'));
    const asst = all.find((r) => r.type === 'assistant');
    assert.equal(asst.parentUuid, undefined);
    assert.deepEqual(Object.keys(asst.message.usage).sort(), ['input_tokens', 'output_tokens']);
    const sys = all.find((r) => r.subtype === 'turn_duration');
    assert.equal(sys.cwd, undefined);
    assert.equal(sys.durationMs, 3000);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('turn index: appended bytes extend the cached index; a replaced file is indexed again', { skip: !HAS_PY }, () => {
  const home = fakeHome();
  try {
    const w = makeWriter();
    for (let i = 0; i < 5; i++) w.turn(`old ${i}`);
    const p = writeFile(home, 'grow.jsonl', w.lines);
    const r1 = pageOf(home, p, fs.statSync(p).size);
    assert.equal(r1.turnsTotal, 5);
    const cacheDir = path.join(home, '.cache', 'takt');
    const [cacheName] = fs.readdirSync(cacheDir);
    const ix1 = JSON.parse(fs.readFileSync(path.join(cacheDir, cacheName), 'utf8'));
    assert.equal(ix1.end, fs.statSync(p).size);
    // a line still being written (no newline yet) is not indexed
    const n0 = w.lines.length;
    for (let i = 0; i < 3; i++) w.turn(`new ${i}`);
    fs.appendFileSync(p, w.lines.slice(n0).join('\n') + '\n' + '{"type":"user","uuid":"partial');
    const r2 = pageOf(home, p, fs.statSync(p).size);
    assert.equal(r2.turnsTotal, 8);
    assert.deepEqual(prompts(r2.records).slice(-3), ['new 0', 'new 1', 'new 2']);
    const ix2 = JSON.parse(fs.readFileSync(path.join(cacheDir, cacheName), 'utf8'));
    assert.deepEqual(ix2.u.slice(0, ix1.u.length), ix1.u, 'earlier entries are kept, not rebuilt');
    assert.ok(ix2.end < fs.statSync(p).size, 'the unfinished line waits');
    // the same path with other content (rewritten from scratch): the stale index is not used
    const w2 = makeWriter();
    for (let i = 0; i < 9; i++) w2.turn(`fresh ${i}`);
    fs.writeFileSync(p, w2.lines.join('\n') + '\n');
    const r3 = pageOf(home, p, fs.statSync(p).size);
    assert.equal(r3.turnsTotal, 9);
    assert.deepEqual(prompts(r3.records), Array.from({ length: 9 }, (_, i) => `fresh ${i}`));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('turn index: a rewind leaves the abandoned turns out; other processes appending to the file too', { skip: !HAS_PY }, () => {
  const home = fakeHome();
  try {
    const w = makeWriter();
    w.turn('A');
    const afterA = w.last;
    w.turn('B (abandoned)');
    w.turn('B again', { parent: afterA });
    w.turn('C');
    w.other('typed in another window');
    const p = writeFile(home, 'rewind.jsonl', w.lines);
    const size = fs.statSync(p).size;
    // the tab's own process (run-1): the other window's prompt is not part of its conversation
    const mine = pageOf(home, p, size, { runId: 'run-1', startedAt: Date.parse('2026-12-01T00:00:00Z'), status: 'busy' });
    assert.deepEqual(prompts(mine.records), ['A', 'B again', 'C']);
    assert.equal(mine.turnsTotal, 3);
    // no process known: the newest record decides, as in branch.js
    assert.deepEqual(prompts(pageOf(home, p, size).records), ['A', 'B again', 'C', 'typed in another window']);
    const tab = runPy(home, { mode: 'chunk', cwd: '/tmp/index-proj', sessionId: 'x', knownPath: p, knownEnd: 0, claimedPaths: [] });
    assert.equal(tab.indexed, true);
    assert.equal(tab.chunkEnd, size);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('turn index: after a rewind, a message without session_id is this window\'s own while its Claude works on it', { skip: !HAS_PY }, () => {
  const home = fakeHome();
  try {
    const w = makeWriter();
    w.turn('A');
    const afterA = w.last;
    w.turn('B (abandoned)');
    // half an hour later; newer versions write what the user sends without the run
    const at = Date.parse('2026-12-01T00:30:00Z');
    const sent = { parentUuid: afterA, isSidechain: false, sessionId: 'conv', type: 'user', message: { role: 'user', content: 'B again' }, uuid: 'sent', timestamp: new Date(at).toISOString() };
    const p = writeFile(home, 'nosid.jsonl', [...w.lines, JSON.stringify(sent)]);
    const size = fs.statSync(p).size;
    const run = { runId: 'run-1', startedAt: Date.parse('2026-12-01T00:00:00Z') };
    const page = (proc, end = size) => prompts(pageOf(home, p, end, { ...run, ...proc }).records);
    assert.deepEqual(page({ status: 'busy' }), ['A', 'B again']);
    assert.deepEqual(page({ status: 'idle', statusUpdatedAt: at + 3000 }), ['A', 'B again'], 'interrupted before an answer');
    assert.deepEqual(page({ status: 'idle', statusUpdatedAt: at - 1700000 }), ['A', 'B (abandoned)'], 'typed in another window');
    const list = [...w.lines, JSON.stringify(sent)].map((l) => JSON.parse(l));
    const js = (proc) => prompts(selectSnapshot(list, { ...run, ...proc }).records);
    assert.deepEqual(js({ status: 'busy' }), ['A', 'B again']);
    assert.deepEqual(js({ status: 'busy', ahead: true }), ['A', 'B (abandoned)']);
    // another run answered it: it was that window's
    fs.appendFileSync(p, `${JSON.stringify({ parentUuid: 'sent', session_id: 'run-2', type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] }, uuid: 'theirs', timestamp: new Date(at + 2000).toISOString() })}\n`);
    assert.deepEqual(page({ status: 'busy' }, fs.statSync(p).size), ['A', 'B (abandoned)']);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('turn index: the page selects the same branch as branch.js on the fixtures', { skip: !HAS_PY }, () => {
  const home = fakeHome();
  try {
    for (const name of fs.readdirSync(FIX).filter((f) => f.endsWith('.jsonl'))) {
      const p = path.join(home, '.claude', 'projects', SLUG, name);
      fs.copyFileSync(path.join(FIX, name), p);
      const size = fs.statSync(p).size;
      const whole = runPy(home, { mode: 'older', path: p, before: size, chunkBytes: 8 << 20 });
      const want = selectSnapshot(whole.records, null).records.filter((r) => r.uuid && r.type !== 'link').map((r) => r.uuid);
      const page = pageOf(home, p, size);
      assert.equal(page.hasOlder, false, name);
      const got = page.records.filter((r) => r.uuid && r.type !== 'link').map((r) => r.uuid);
      assert.deepEqual(got, want, name);
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('turn index: huge tool output and images stay out of the page; the whole output is fetched by offset', { skip: !HAS_PY }, () => {
  const home = fakeHome();
  try {
    const w = makeWriter();
    w.turn('small');
    const big = Array.from({ length: 6000 }, (_, i) => `line ${i} ${'·'.repeat(40)}`).join('\n');
    w.turn('big one', { output: big });
    // a screenshot in a tool result
    const tu = 'toolu_img';
    w.add({ type: 'assistant', message: { id: 'msg_img', role: 'assistant', content: [{ type: 'tool_use', id: tu, name: 'Read', input: { file_path: '/s.png' } }] } });
    w.add({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: tu, content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(3 << 20) } }] }] } });
    const p = writeFile(home, 'big.jsonl', w.lines);
    assert.ok(fs.statSync(p).size > 3 << 20);
    const r = pageOf(home, p, fs.statSync(p).size);
    assert.ok(r._bytes < 64 * 1024, `page is ${r._bytes} bytes`);
    const results = r.records.flatMap((x) => (Array.isArray(x.message && x.message.content) ? x.message.content : [])).filter((b) => b.type === 'tool_result');
    const clipped = results.find((b) => typeof b.content === 'string' && b.content.includes('已截断'));
    assert.ok(clipped, 'the big output is clipped');
    assert.match(clipped.content, /已截断 \d+ KB/);
    assert.ok(Number.isInteger(clipped.full));
    const img = results.find((b) => Array.isArray(b.content) && b.content[0] && b.content[0].type === 'image');
    assert.equal(img.content[0].source.type, 'takt_ref');
    // the parser hands the offset on; the record mode returns the output as it was
    const ev = parseJsonlRecordsToEvents(r.records.filter((x) => x.type !== 'link')).events.find((e) => e.type === 'tool.result' && e.payload.fullOff !== undefined);
    assert.equal(ev.payload.fullOff, clipped.full);
    const full = runPy(home, { mode: 'record', path: p, off: clipped.full, toolUseId: clipped.tool_use_id });
    assert.equal(full.ok, true, full.error);
    assert.equal(full.output, big);
    // an offset that is not the start of a line is refused
    assert.equal(runPy(home, { mode: 'record', path: p, off: clipped.full + 3, toolUseId: clipped.tool_use_id }).ok, false);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('turn index: first read falls back to the file tail while the index is built, and resumes it later', { skip: !HAS_PY }, () => {
  const home = fakeHome();
  try {
    const w = makeWriter();
    for (let i = 0; i < 60; i++) w.turn(`t ${i}`, { tools: 2 });
    const p = writeFile(home, 'slow.jsonl', w.lines);
    const cfg = { mode: 'chunk', cwd: '/tmp/index-proj', sessionId: 'slow', knownPath: p, knownEnd: 0, claimedPaths: [], initialBytes: 4096 };
    const r1 = runPy(home, { ...cfg, indexBudgetS: 0 });
    assert.equal(r1.indexPending, true);
    assert.equal(r1.indexed, undefined);
    assert.equal(r1.hasOlder, true);
    const r2 = runPy(home, { ...cfg, indexBudgetS: 30 });
    assert.equal(r2.indexed, true);
    assert.equal(r2.turnsTotal, 60);
    assert.equal(prompts(r2.records).length, 15);
    assert.equal(r2.chunkEnd, fs.statSync(p).size);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('a page becomes branch state for later increments: a rewind to an earlier turn is still noticed', () => {
  const rec = (uuid, parent, content, type = 'user') => ({ type, uuid, parentUuid: parent, timestamp: '2026-12-01T00:00:00Z', message: { content } });
  // the page carries no tree links; the stubs before each prompt keep the place a rewind hangs off
  const page = [
    { type: 'link', uuid: 'x0' },
    { type: 'user', uuid: 'p1', timestamp: 't', message: { content: 'one' } },
    { type: 'assistant', uuid: 'a1', timestamp: 't', message: { id: 'm1', content: [{ type: 'text', text: 'ans' }] } },
    { type: 'user', uuid: 'p2', timestamp: 't', message: { content: 'two' } },
    { type: 'assistant', uuid: 'a2', timestamp: 't', message: { id: 'm2', content: [{ type: 'text', text: 'ans2' }] } },
  ];
  const sel = stateFromPage(page, null);
  assert.deepEqual(sel.records.map((r) => r.uuid), ['p1', 'a1', 'p2', 'a2']);
  assert.equal(acceptIncrement(sel.state, [rec('p3', 'a2', 'three')]).rewind, false);
  assert.equal(acceptIncrement(sel.state, [rec('p2b', 'a1', 'two again')]).rewind, true);
});
