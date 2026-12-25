'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync, spawnSync } = require('node:child_process');

const pt = require('../server/project-transfer');
const { REMOTE_JSONL_PY } = require('../server/claude-chat/remote-jsonl');

function has(cmd, args, re) {
  const r = spawnSync(cmd, args, { encoding: 'utf8' });
  return r.status === 0 && (!re || re.test(r.stdout + r.stderr));
}
const HAS_PY = has('python3', ['--version']);
// The transfer runs GNU tar / find on the Linux nodes; the end-to-end tests run those commands locally.
const HAS_GNU = HAS_PY && has('tar', ['--version'], /GNU tar/) && has('find', ['--version'], /GNU findutils/) && has('sh', ['-c', 'command -v awk']);

function tmpdir(t) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'takt-xfer-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}
function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}
function jsonl(lines) {
  return lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l)) + '\n').join('');
}
function pySlug(source, paths) {
  const prog = source + '\nimport json, sys\nprint(json.dumps([slug(p) for p in json.loads(sys.argv[1])]))\n';
  return JSON.parse(execFileSync('python3', ['-c', prog, JSON.stringify(paths)], { encoding: 'utf8' }));
}

// ---------------------------------------------------------------------------------------------------------
// slug mapping
// ---------------------------------------------------------------------------------------------------------

test('claudeProjectSlug follows Claude Code: every non-alphanumeric char becomes "-"', () => {
  assert.equal(pt.claudeProjectSlug('/root/work/foo'), '-root-work-foo');
  assert.equal(pt.claudeProjectSlug('/root/work/foo/'), '-root-work-foo');
  assert.equal(pt.claudeProjectSlug('/root/work/my_proj.v2'), '-root-work-my-proj-v2');
  assert.equal(pt.claudeProjectSlug('/home/u/work/ESP32 Audio'), '-home-u-work-ESP32-Audio');
  assert.equal(pt.claudeProjectSlug('/root/work/项目'), '-root-work---');
  assert.equal(pt.claudeProjectSlug('/'), '-');
  // UTF-16 semantics like Claude Code itself: a non-BMP char is two units
  assert.equal(pt.claudeProjectSlug('/a/\u{1F600}'), '-a---');
});

test('slug: JS helper, the remote scripts and remote-jsonl.js slug() agree', { skip: !HAS_PY }, () => {
  const paths = ['/root/work/foo', '/root/work/foo-bar/sub', '/root/work/my_proj.v2', '/home/u/work/ESP32 Audio', '/root/work/项目', '/'];
  const m = /^def slug\(p\):\n(?: {4}.*\n)+/m.exec(REMOTE_JSONL_PY);
  assert.ok(m, 'slug() in remote-jsonl.js');
  assert.deepEqual(pySlug('import re\n' + m[0], paths), paths.map(pt.claudeProjectSlug));
  const common = /^(?:# .*\n)?def slug\(p\):\n(?: {4}.*\n)+/m.exec(pt.CHECK_SRC_PY);
  assert.ok(common, 'slug() in the transfer scripts');
  const withAstral = paths.concat(['/a/\u{1F600}/b']);
  assert.deepEqual(pySlug('import re\n' + common[0], withAstral), withAstral.map(pt.claudeProjectSlug));
});

test('mapTranscriptDirs maps the project slug and its subdir slugs to the target path', () => {
  const dirs = pt.mapTranscriptDirs([
    { dir: '-root-work-foo', rel: '', sessions: [{ id: 's1' }], files: 2, bytes: 10 },
    { dir: '-root-work-foo-sub-dir', rel: '/sub/dir', sessions: [{ id: 's2' }] },
    { dir: '../evil', rel: '' },
    { dir: '-root-work-foo-x', rel: 'no-leading-slash' },
  ], '/home/u/work/foo2');
  assert.deepEqual(dirs.map((d) => [d.from, d.to, d.cwd]), [
    ['-root-work-foo', '-home-u-work-foo2', '/home/u/work/foo2'],
    ['-root-work-foo-sub-dir', '-home-u-work-foo2-sub-dir', '/home/u/work/foo2/sub/dir'],
    ['-root-work-foo-x', '-home-u-work-foo2', '/home/u/work/foo2'],
  ]);
});

// ---------------------------------------------------------------------------------------------------------
// path mapping
// ---------------------------------------------------------------------------------------------------------

test('path mapping: normalisation, work-dir containment, default target, cwd mapping', () => {
  assert.equal(pt.normalizeRemotePath(' /root//work/foo/ '), '/root/work/foo');
  for (const bad of ['root/work', '', '/root/../etc', '/root/./x', '/a\nb']) {
    assert.throws(() => pt.normalizeRemotePath(bad), pt.TransferError, bad);
  }
  assert.equal(pt.isInside('/root/work/foo', '/root/work'), true);
  assert.equal(pt.isInside('/root/work', '/root/work'), false);
  assert.equal(pt.isInside('/root/workshop', '/root/work'), false);
  assert.equal(pt.defaultTargetPath('/root/work/foo', '/root/work', '/home/ubuntu/work'), '/home/ubuntu/work/foo');
  assert.equal(pt.defaultTargetPath('/root/work/a/b', '/root/work', '/data/w/'), '/data/w/a/b');
  assert.equal(pt.defaultTargetPath('/srv/x/foo', '/root/work', '/data/w'), '/data/w/foo');
  assert.equal(pt.mapCwd('/root/work/foo', '/root/work/foo', '/w/bar'), '/w/bar');
  assert.equal(pt.mapCwd('/root/work/foo/src/a', '/root/work/foo', '/w/bar'), '/w/bar/src/a');
  assert.equal(pt.mapCwd('/root/work/foobar', '/root/work/foo', '/w/bar'), null);
  assert.equal(pt.mapCwd('/data/foo/x', ['/root/work/foo', '/data/foo'], '/w/bar'), '/w/bar/x');
  assert.equal(pt.mapCwd(42, '/a', '/b'), null);
});

// ---------------------------------------------------------------------------------------------------------
// exclude args
// ---------------------------------------------------------------------------------------------------------

test('exclude patterns: defaults, cleanup, refusals, tar and find arguments', () => {
  assert.deepEqual(pt.normalizeExcludes(), [...pt.DEFAULT_EXCLUDES]);
  assert.deepEqual(pt.normalizeExcludes('node_modules, ./build/ ,\n/dist,,node_modules'), ['node_modules', 'build', 'dist']);
  assert.deepEqual(pt.normalizeExcludes([]), []);
  for (const bad of ['*', '.*', '?', '[.]', 'a/../b', 'x\ty']) {
    assert.throws(() => pt.normalizeExcludes([bad]), pt.TransferError, bad);
  }
  assert.equal(pt.tarExcludeArgs(['node_modules', "it's", '*.pyc']), "--exclude='node_modules' --exclude='it'\\''s' --exclude='*.pyc'");
  assert.equal(pt.findPruneExpr([]), '');
  assert.equal(pt.findPruneExpr(['a b', 'docs/tmp']), "\\( -name 'a b' -o -path '*/docs/tmp' \\) -prune -o");
  assert.deepEqual(pt.parseCount('12 3456\n'), { files: 12, bytes: 3456 });
  assert.deepEqual(pt.parseCount('noise\n12 3456\n'), { files: 12, bytes: 3456 });
  assert.equal(pt.parseCount('nope'), null);
});

test('tar excludes and the find count agree on a real tree', { skip: !HAS_GNU }, (t) => {
  const d = tmpdir(t);
  const src = path.join(d, "my proj's");
  write(path.join(src, 'a.txt'), 'hello');
  write(path.join(src, 'sub', 'b.py'), 'print(1)\n');
  write(path.join(src, 'sub', 'b.pyc'), 'xx');
  write(path.join(src, 'node_modules', 'x', 'index.js'), 'module.exports = 1;');
  write(path.join(src, 'pkg', 'node_modules', 'y.js'), 'y');
  write(path.join(src, 'docs', 'tmp', 'big.bin'), 'zzzz');
  write(path.join(src, 'docs', 'keep.md'), '# keep');
  write(path.join(src, 'build.gradle'), 'not excluded');
  write(path.join(src, 'build', 'out.o'), 'excluded');
  fs.symlinkSync('a.txt', path.join(src, 'link'));
  const ex = pt.normalizeExcludes(['node_modules', '*.pyc', 'build', 'docs/tmp']);
  const listing = execFileSync('sh', ['-c', pt.buildSourceTarCommand({ dir: src, excludes: ex, compression: 'none' }) + ' 2>/dev/null | tar -tf -'], { encoding: 'utf8' })
    .split('\n').filter((l) => l && !l.endsWith('/')).sort();
  assert.deepEqual(listing, ['./a.txt', './build.gradle', './docs/keep.md', './link', './sub/b.py']);
  const count = pt.parseCount(execFileSync('sh', ['-c', pt.buildCountCommand(src, ex)], { encoding: 'utf8' }));
  assert.deepEqual(count, { files: 4, bytes: 5 + 9 + 6 + 12 });
});

test('parseTarVerboseLine reads GNU tar -cvv lines', () => {
  assert.deepEqual(pt.parseTarVerboseLine('-rw-r--r-- root/root      1234 2026-12-25 14:40 ./a b.txt'),
    { type: '-', isFile: true, size: 1234, name: './a b.txt' });
  assert.equal(pt.parseTarVerboseLine('drwxr-xr-x root/root         0 2026-12-25 14:40 ./sub/').isFile, false);
  assert.equal(pt.parseTarVerboseLine('lrwxrwxrwx root/root         0 2026-12-25 14:40 ./l -> a').isFile, false);
  assert.deepEqual(pt.parseTarVerboseLine('hrw-r--r-- u/g 0 2026-12-25 14:40:01 ./b link to ./a'),
    { type: 'h', isFile: true, size: 0, name: './b link to ./a' });
  assert.equal(pt.parseTarVerboseLine('tar: ./x: Cannot open: Permission denied'), null);
  assert.equal(pt.parseTarVerboseLine('TAKT_TAR_EXIT=0'), null);
});

test('pickCompression prefers zstd, then gzip, else none', () => {
  assert.equal(pt.pickCompression({ zstd: true, gzip: true }, { zstd: true, gzip: true }), 'zstd');
  assert.equal(pt.pickCompression({ zstd: true, gzip: true }, { gzip: true }), 'gzip');
  assert.equal(pt.pickCompression({ zstd: true }, { gzip: true }), 'none');
});

// ---------------------------------------------------------------------------------------------------------
// cwd rewrite (the python that runs on the target)
// ---------------------------------------------------------------------------------------------------------

test('history install rewrites "cwd" line by line and keeps everything else', { skip: !HAS_PY }, (t) => {
  const d = tmpdir(t);
  const home = path.join(d, 'home');
  const stage = path.join(d, 'stage');
  const src = '/root/work/foo';
  const dst = '/home/u/work/bar';
  const lines = [
    { type: 'summary', summary: 'no cwd here' },
    { type: 'user', cwd: src, sessionId: 's1', message: { role: 'user', content: '中文 "quoted" \\ back' } },
    { type: 'assistant', cwd: src + '/sub/dir', n: 1.5, big: 12345678901234567 },
    { type: 'user', cwd: '/root/work/foobar', text: 'sibling project: untouched' },
    'this is not json "cwd"',
    { type: 'user', cwd: src, emoji: '\u{1F600}' },
  ];
  const original = jsonl(lines) + '{"type":"tail","cwd":"' + src + '"}';
  write(path.join(stage, '-root-work-foo', 's1.jsonl'), original);
  write(path.join(stage, '-root-work-foo', 's1', 'subagents', 'agent-1.jsonl'), jsonl([{ cwd: src, isSidechain: true }]));
  write(path.join(stage, '-root-work-foo', 's1', 'tool-results', 'r.txt'), 'raw "cwd":"' + src + '"');
  write(path.join(stage, '-root-work-foo', 's2.jsonl'), jsonl([{ cwd: src, v: 'staged' }]));
  write(path.join(stage, '-root-work-foo-sub', 's3.jsonl'), jsonl([{ cwd: src + '/sub' }]));
  const old = new Date('2024-01-02T03:04:05Z');
  fs.utimesSync(path.join(stage, '-root-work-foo', 's1.jsonl'), old, old);
  // already on the target: kept (no overwrite)
  write(path.join(home, '.claude', 'projects', '-home-u-work-bar', 's2.jsonl'), 'existing\n');

  const run = (overwrite) => {
    const cmd = pt.pythonInvocation(pt.HISTORY_INSTALL_PY, {
      src: [src],
      dst,
      overwrite,
      dirs: [{ from: '-root-work-foo', to: '-home-u-work-bar' }, { from: '-root-work-foo-sub', to: '-home-u-work-bar-sub' }],
    });
    return JSON.parse(execFileSync('sh', ['-c', cmd + ' "$1"', 'sh', stage], { encoding: 'utf8', env: { ...process.env, HOME: home } }).trim());
  };
  const summary = run(false);
  assert.equal(summary.ok, true);
  assert.deepEqual(summary.sessions.sort(), ['s1', 's3']);
  assert.deepEqual(summary.skippedSessions, ['s2']);

  const root = path.join(home, '.claude', 'projects');
  const out = fs.readFileSync(path.join(root, '-home-u-work-bar', 's1.jsonl'), 'utf8').split('\n');
  const inLines = original.split('\n');
  assert.equal(out.length, inLines.length);
  assert.equal(out[0], inLines[0]);
  assert.deepEqual(JSON.parse(out[1]), { ...lines[1], cwd: dst });
  assert.ok(out[1].includes('中文'), 'non-ASCII kept as is');
  assert.deepEqual(JSON.parse(out[2]), { ...lines[2], cwd: dst + '/sub/dir' });
  assert.equal(out[3], inLines[3], 'other paths untouched');
  assert.equal(out[4], inLines[4], 'non-JSON untouched');
  assert.equal(JSON.parse(out[5]).cwd, dst);
  assert.equal(JSON.parse(out[5]).emoji, '\u{1F600}');
  assert.equal(JSON.parse(out[6]).cwd, dst, 'last line without newline');
  assert.equal(summary.rewritten, 6); // 4 in s1, 1 in the subagent transcript, 1 in s3
  assert.equal(fs.statSync(path.join(root, '-home-u-work-bar', 's1.jsonl')).mtime.getTime(), old.getTime(), 'mtime kept');
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, '-home-u-work-bar', 's1', 'subagents', 'agent-1.jsonl'), 'utf8')).cwd, dst);
  assert.equal(fs.readFileSync(path.join(root, '-home-u-work-bar', 's1', 'tool-results', 'r.txt'), 'utf8'), 'raw "cwd":"' + src + '"');
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, '-home-u-work-bar-sub', 's3.jsonl'), 'utf8')).cwd, dst + '/sub');
  assert.equal(fs.readFileSync(path.join(root, '-home-u-work-bar', 's2.jsonl'), 'utf8'), 'existing\n');
  assert.equal(fs.readdirSync(path.join(root, '-home-u-work-bar')).some((f) => f.endsWith('.takt-tmp')), false);

  run(true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, '-home-u-work-bar', 's2.jsonl'), 'utf8')).v, 'staged', 'overwrite replaces');
});

// ---------------------------------------------------------------------------------------------------------
// end to end, with "ssh" replaced by a local shell per fake host (each host has its own HOME)
// ---------------------------------------------------------------------------------------------------------

function fakeCluster(t) {
  const d = tmpdir(t);
  const homes = { hostA: path.join(d, 'A'), hostB: path.join(d, 'B') };
  for (const h of Object.values(homes)) fs.mkdirSync(path.join(h, 'work'), { recursive: true });
  const nodes = {
    a: { id: 'a', badge: 'KR-1', sshHost: 'hostA', remoteWorkDir: path.join(homes.hostA, 'work'), localWorkAlias: 'work', enabled: true },
    b: { id: 'b', badge: 'JP-1', sshHost: 'hostB', remoteWorkDir: path.join(homes.hostB, 'work') + '/', localWorkAlias: 'work3', enabled: true },
  };
  const calls = { registered: [], removed: [], ssh: [] };
  const children = new Set();
  t.after(() => {
    for (const c of children) {
      try { c.kill('SIGKILL'); } catch {}
    }
  });
  const make = (hooks = {}) => pt.createProjectTransfer({
    getNode: (id) => nodes[id] || null,
    registerProject: (node, p) => calls.registered.push([node.id, p]),
    markProjectRemoved: (node, p) => calls.removed.push([node.id, p]),
    refreshNode: async () => {},
    spawn: (cmd, args, opts) => {
      assert.equal(cmd, 'ssh');
      const remote = args[args.length - 1];
      const host = args[args.length - 2];
      assert.ok(args.includes('BatchMode=yes') && args.includes('ConnectTimeout=10'));
      calls.ssh.push({ host, remote, bulk: args.includes('ControlPath=none') });
      const c = hooks.spawn ? hooks.spawn(host, remote, opts) : null;
      const child = c || spawn('sh', ['-c', remote], { ...opts, cwd: homes[host], env: { ...process.env, HOME: homes[host] } });
      children.add(child);
      return child;
    },
  });
  return { d, homes, nodes, calls, make };
}

async function waitJob(xfer, id) {
  for (let i = 0; i < 600; i++) {
    const j = xfer.get(id);
    if (j.state !== 'running') return j;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('job did not finish');
}

function seedProject(homes, name) {
  const src = path.join(homes.hostA, 'work', name);
  write(path.join(src, 'README.md'), '# ' + name);
  write(path.join(src, 'src', 'main.c'), 'int main(){return 0;}\n');
  write(path.join(src, 'node_modules', 'dep', 'index.js'), 'x');
  write(path.join(src, 'cache.pyc'), 'x');
  fs.symlinkSync('README.md', path.join(src, 'link.md'));
  const projects = path.join(homes.hostA, '.claude', 'projects');
  write(path.join(projects, pt.claudeProjectSlug(src), 'sess-1.jsonl'), jsonl([{ type: 'summary' }, { type: 'user', cwd: src, sessionId: 'sess-1' }]));
  write(path.join(projects, pt.claudeProjectSlug(src), 'sess-1', 'subagents', 'a.jsonl'), jsonl([{ cwd: src + '/src' }]));
  write(path.join(projects, pt.claudeProjectSlug(src + '/src'), 'sess-2.jsonl'), jsonl([{ type: 'user', cwd: src + '/src' }]));
  // a sibling project whose slug starts with ours: must not be picked up
  write(path.join(projects, pt.claudeProjectSlug(src + '-old'), 'other.jsonl'), jsonl([{ type: 'user', cwd: src + '-old' }]));
  return src;
}

test('copy with history: files, excludes, transcripts, verify, sidebar registration', { skip: !HAS_GNU, timeout: 60000 }, async (t) => {
  const { homes, calls, make } = fakeCluster(t);
  const src = seedProject(homes, 'proj');
  const xfer = make();
  const body = { srcNodeId: 'a', srcPath: src, dstNodeId: 'b', includeHistory: true };

  const report = await xfer.check(body);
  const dst = path.join(homes.hostB, 'work', 'proj');
  assert.equal(report.canStart, true, JSON.stringify(report.errors));
  assert.equal(report.dst.path, dst);
  assert.equal(report.dst.exists, false);
  assert.equal(report.conflict, false);
  assert.equal(report.src.files, 2);
  assert.deepEqual(report.history.sessions.map((s) => [s.id, s.cwd]).sort(), [['sess-1', dst], ['sess-2', dst + '/src']]);
  assert.equal(report.confirmName, 'proj');

  const started = await xfer.start(body);
  const job = await waitJob(xfer, started.id);
  assert.equal(job.state, 'done', job.error);
  assert.equal(job.verify.ok, true);
  assert.deepEqual(job.verify.src, { files: 2, bytes: 6 + 22 });
  assert.equal(job.progress.files, 2);
  assert.ok(job.progress.wireBytes > 0);
  assert.equal(fs.readFileSync(path.join(dst, 'src', 'main.c'), 'utf8'), 'int main(){return 0;}\n');
  assert.equal(fs.readlinkSync(path.join(dst, 'link.md')), 'README.md');
  assert.equal(fs.existsSync(path.join(dst, 'node_modules')), false);
  assert.equal(fs.existsSync(path.join(dst, 'cache.pyc')), false);
  assert.equal(fs.existsSync(src), true, 'copy keeps the source');
  const projects = path.join(homes.hostB, '.claude', 'projects');
  const s1 = fs.readFileSync(path.join(projects, pt.claudeProjectSlug(dst), 'sess-1.jsonl'), 'utf8').trim().split('\n');
  assert.equal(JSON.parse(s1[1]).cwd, dst);
  assert.equal(JSON.parse(fs.readFileSync(path.join(projects, pt.claudeProjectSlug(dst), 'sess-1', 'subagents', 'a.jsonl'), 'utf8')).cwd, dst + '/src');
  assert.equal(JSON.parse(fs.readFileSync(path.join(projects, pt.claudeProjectSlug(dst + '/src'), 'sess-2.jsonl'), 'utf8')).cwd, dst + '/src');
  assert.equal(fs.existsSync(path.join(projects, pt.claudeProjectSlug(dst + '-old'))), false, 'sibling project not copied');
  assert.deepEqual(fs.readdirSync(path.join(homes.hostB, '.cache', 'takt-transfer')), [], 'staging cleaned');
  assert.deepEqual(calls.registered, [['b', dst]]);
  assert.ok(calls.ssh.filter((c) => c.bulk).length === 4, 'two piped transfers');

  // the same target again: non-empty -> needs the overwrite confirmation
  await assert.rejects(xfer.start(body), (err) => err.status === 409 && err.extra && err.extra.conflict === true);
  const again = await waitJob(xfer, (await xfer.start({ ...body, overwrite: true })).id);
  assert.equal(again.state, 'done', again.error);
  assert.ok(again.warnings.some((w) => w.includes('同 ID')), 'existing transcripts reported');
});

test('move: name confirmation, verified copy, source deleted, transcripts moved aside', { skip: !HAS_GNU, timeout: 60000 }, async (t) => {
  const { homes, calls, make } = fakeCluster(t);
  const src = seedProject(homes, 'mover');
  const xfer = make();
  const dst = path.join(homes.hostB, 'work', 'moved-here');
  const body = { srcNodeId: 'a', srcPath: src, dstNodeId: 'b', dstPath: dst, move: true };
  await assert.rejects(xfer.start({ ...body, confirmName: 'wrong' }), (err) => err.status === 400 && /mover/.test(err.message));
  const job = await waitJob(xfer, (await xfer.start({ ...body, confirmName: 'mover' })).id);
  assert.equal(job.state, 'done', job.error);
  assert.equal(job.sourceDeleted, true);
  assert.equal(fs.existsSync(src), false);
  assert.equal(fs.readFileSync(path.join(dst, 'README.md'), 'utf8'), '# mover');
  assert.deepEqual(calls.removed, [['a', src]]);
  const srcProjects = path.join(homes.hostA, '.claude', 'projects');
  assert.equal(fs.existsSync(path.join(srcProjects, pt.claudeProjectSlug(src))), false);
  assert.equal(fs.existsSync(path.join(srcProjects, pt.claudeProjectSlug(src + '-old'))), true, 'sibling untouched');
  const moved = fs.readdirSync(path.join(homes.hostA, '.claude', 'takt-moved'));
  assert.equal(moved.length, 1);
  assert.ok(job.history.archivedTo.endsWith(moved[0]));
  assert.equal(JSON.parse(fs.readFileSync(path.join(homes.hostB, '.claude', 'projects', pt.claudeProjectSlug(dst + '/src'), 'sess-2.jsonl'), 'utf8')).cwd, dst + '/src');

  // moving into a non-empty directory is refused
  const src2 = seedProject(homes, 'second');
  const r = await xfer.check({ srcNodeId: 'a', srcPath: src2, dstNodeId: 'b', dstPath: dst, move: true });
  assert.equal(r.canStart, false);
  assert.ok(r.errors.some((e) => e.includes('空的目标目录')));
});

test('cancel kills both ssh ends and removes the partial copy it created', { skip: !HAS_GNU, timeout: 60000 }, async (t) => {
  const { homes, make } = fakeCluster(t);
  const src = seedProject(homes, 'slow');
  const xfer = make({
    // the source side of the copy never produces data
    spawn: (host, remote, opts) => (host === 'hostA' && remote.includes('tar -cvvf') ? spawn('sleep', ['30'], opts) : null),
  });
  const started = await xfer.start({ srcNodeId: 'a', srcPath: src, dstNodeId: 'b' });
  assert.equal(started.state, 'running');
  await new Promise((r) => setTimeout(r, 300));
  const c = xfer.cancel(started.id);
  assert.equal(c.cancellable, false);
  const job = await waitJob(xfer, started.id);
  assert.equal(job.state, 'cancelled');
  const dst = path.join(homes.hostB, 'work', 'slow');
  for (let i = 0; i < 100 && fs.existsSync(dst); i++) await new Promise((r) => setTimeout(r, 100));
  assert.equal(fs.existsSync(dst), false, 'partial target removed');
  assert.equal(fs.existsSync(src), true);
});

test('input validation never reaches ssh', async () => {
  const nodes = {
    a: { id: 'a', sshHost: 'hostA', remoteWorkDir: '/root/work' },
    b: { id: 'b', sshHost: 'hostB', remoteWorkDir: '/home/u/work' },
    c: { id: 'c', sshHost: '-oProxyCommand=evil', remoteWorkDir: '/root/work' },
    d: { id: 'd', sshHost: '', remoteWorkDir: '/root/work' },
  };
  const xfer = pt.createProjectTransfer({
    getNode: (id) => nodes[id] || null,
    spawn: () => { throw new Error('ssh must not run'); },
  });
  const base = { srcNodeId: 'a', srcPath: '/root/work/foo', dstNodeId: 'b' };
  const cases = [
    [{ ...base, srcNodeId: 'zz' }, /源机器/],
    [{ ...base, dstNodeId: 'a' }, /相同/],
    [{ ...base, dstNodeId: 'c' }, /SSH Host/],
    [{ ...base, dstNodeId: 'd' }, /SSH Host/],
    [{ ...base, srcPath: '/root/work' }, /工作区/],
    [{ ...base, srcPath: '/etc' }, /工作区/],
    [{ ...base, dstPath: '/home/u/other/foo' }, /工作区/],
    [{ ...base, dstPath: '/home/u/work/../x' }, /\.\./],
    [{ ...base, excludes: ['*'] }, /整个目录/],
  ];
  for (const [body, re] of cases) {
    await assert.rejects(xfer.check(body), (err) => err instanceof pt.TransferError && re.test(err.message), JSON.stringify(body));
  }
  const argv = xfer.sshArgv(nodes.a, 'true', { bulk: true });
  assert.deepEqual(argv.slice(-2), ['hostA', 'true']);
  assert.ok(argv.includes('ControlPath=none'));
});

test('sshArgsFor (route selection) is used when it returns a destination', () => {
  const node = { id: 'a', sshHost: 'hostA', remoteWorkDir: '/root/work' };
  const routed = pt.createProjectTransfer({ getNode: () => node, sshArgsFor: (n) => ['-o', 'HostName=100.64.0.7', n.sshHost] });
  assert.deepEqual(routed.sshArgv(node, 'ls').slice(-4), ['-o', 'HostName=100.64.0.7', 'hostA', 'ls']);
  const broken = pt.createProjectTransfer({ getNode: () => node, sshArgsFor: () => ['-o', 'X=1'] });
  assert.deepEqual(broken.sshArgv(node, 'ls').slice(-2), ['hostA', 'ls']);
});
