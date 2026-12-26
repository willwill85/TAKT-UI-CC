'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createChatSearch, cleanQuery, searchCommand } = require('../server/chat-search');

const HAS_PY = spawnSync('python3', ['-c', '1']).status === 0;
const A = '11111111-2222-4333-8444-555555555555';
const B = '66666666-7777-4888-9999-000000000000';

test('chat search: words only, grows with the conversation, forgets deleted ones', { skip: !HAS_PY }, () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'takt-search-'));
  const dir = path.join(home, '.claude/projects/-srv-demo');
  const cache = path.join(home, '.cache/takt-search');
  fs.mkdirSync(dir, { recursive: true });
  const line = (type, content, extra = {}) => JSON.stringify({ type, timestamp: '2026-01-02T03:04:05.000Z', message: { role: type, content }, ...extra }) + '\n';
  const fileA = path.join(dir, `${A}.jsonl`);
  fs.writeFileSync(fileA, line('user', '请把登录令牌改成 30 天')
    + line('assistant', [{ type: 'text', text: 'Changing the **Token** life\nin auth.js now.' }, { type: 'tool_use', id: 't', name: 'Bash', input: { command: 'echo secretword' } }])
    + line('user', [{ type: 'tool_result', tool_use_id: 't', content: 'secretword' }])
    + line('user', '<system-reminder>secretword</system-reminder>')
    + line('assistant', [{ type: 'text', text: 'secretword of a subagent' }], { isSidechain: true })
    + '{"type":"assistant","message":{"content":[{"type":"text","text":"half a li');
  fs.writeFileSync(path.join(dir, `${B}.jsonl`), line('user', 'nothing about it'));
  const run = (q, o = {}) => {
    const r = spawnSync('sh', ['-c', searchCommand({ q, ...o })], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: home } });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  };
  assert.deepEqual(run('令牌', { sec: -1 }), { ok: 1, hits: [], pending: 2, total: 2 }); // no time to read anything yet
  let r = run('令牌');
  assert.deepEqual([r.pending, r.hits.length, r.hits[0].id, r.hits[0].who, r.hits[0].word], [0, 1, A, 'user', '令牌']);
  assert.match(run('TOKEN life').hits[0].text, /Changing the \*\*Token\*\* life in auth\.js/); // words apart
  assert.equal(run('secretword').hits.length, 0);
  assert.equal(run('half a').hits.length, 0);
  assert.equal(fs.statSync(path.join(cache, A)).mode & 0o777, 0o600);
  assert.equal(fs.statSync(cache).mode & 0o777, 0o700);
  fs.appendFileSync(fileA, 'ne"}]}}\n' + line('user', '第二次说到令牌'));
  assert.equal(run('half a line').hits.length, 1);
  r = run('令牌');
  assert.deepEqual([r.hits[0].n, r.hits[0].text], [2, '第二次说到令牌']);
  fs.writeFileSync(fileA, line('user', 'rewritten')); // shorter than what was read: read anew
  assert.deepEqual([run('令牌').hits.length, run('rewritten').hits.length], [0, 1]);
  fs.unlinkSync(fileA);
  assert.equal(run('rewritten').hits.length, 0);
  assert.ok(!fs.existsSync(path.join(cache, A)));
  assert.equal(run("it's; echo $(id) \"x\"").hits.length, 0); // just words
});

test('search over all machines: newest first, one at a time per machine, offline ones named', async () => {
  const asked = [];
  let free = null;
  const runCmd = async (_cmd, args) => {
    const host = args.at(-2);
    const q = JSON.parse(Buffer.from(args.at(-1).split(' ').pop(), 'base64')).q;
    asked.push(`${host}:${q}`);
    if (q === 'slow') await new Promise((r) => { free = r; });
    if (host === 'h2') return { exitCode: 127, stdout: '', stderr: 'sh: python3: not found' };
    return { exitCode: 0, stdout: JSON.stringify({ ok: 1, hits: [{ id: A, ts: '2026-01-01' }, { id: B, ts: '2026-02-01' }], pending: 3, total: 9 }), stderr: '' };
  };
  const nodes = [{ id: 'n1', badge: 'ONE', sshHost: 'h1' }, { id: 'n2', badge: 'TWO', sshHost: 'h2' }, { id: 'n3', badge: 'OFF', sshHost: 'h3' }, { id: 'n4', sshHost: 'h4', enabled: false }];
  const s = createChatSearch({ loadNodes: () => nodes, runCmd, sshOpts: () => [], isNodeOnline: (id) => id !== 'n3' });
  const r = await s.search('  two   words ');
  assert.equal(r.q, 'two words');
  assert.deepEqual(r.hits.map((h) => [h.nodeId, h.id]), [['n1', B], ['n1', A]]);
  assert.deepEqual(r.nodes.map((n) => [n.badge, n.pending, n.error]), [['ONE', 3, ''], ['TWO', 0, '这台机器没有 python3'], ['OFF', 0, '离线']]);
  assert.deepEqual(await s.search('a'), { q: '', hits: [], nodes: [] });
  assert.equal(cleanQuery('好'.repeat(300)).length, 100);

  nodes.length = 1;
  asked.length = 0;
  const first = s.search('slow');
  const second = s.search('typed');
  const third = s.search('typed more');
  assert.deepEqual((await second).nodes[0].replaced, true);
  free();
  assert.equal((await first).hits.length, 2);
  assert.equal((await third).hits.length, 2);
  assert.deepEqual(asked, ['h1:slow', 'h1:typed more']);
});
