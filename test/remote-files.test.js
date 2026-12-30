'use strict';

// The file panel of a TAKT that has no copies of the work folders: everything happens on the machine, inside its work folder.

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRemoteFiles, placeOnNode, rootOf } = require('../server/remote-files');

function setup(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'takt-files-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const node = { id: 'n1', sshHost: 'example', remoteWorkDir: `${root}/work` };
  fs.mkdirSync(`${root}/work/p/sub`, { recursive: true });
  fs.mkdirSync(`${root}/other`);
  const run = (_n, command, { input }) => new Promise((resolve) => {
    const c = spawn('bash', ['-c', command]);
    let stdout = '';
    let stderr = '';
    c.stdout.on('data', (d) => { stdout += d; });
    c.stderr.on('data', (d) => { stderr += d; });
    c.on('close', (exitCode) => resolve({ exitCode, stdout, stderr }));
    c.stdin.end(input);
  });
  const files = createRemoteFiles({ run, open: (_n, command) => spawn('bash', ['-c', `exec ${command}`]) });
  return { root, node, files, work: `${root}/work` };
}

test('lists a folder like the local one: folders first, by name, without the noise', async (t) => {
  const { node, files, work } = setup(t);
  fs.writeFileSync(`${work}/p/it's 中文 "x".txt`, 'hello');
  fs.writeFileSync(`${work}/p/sub/a.md`, 'x');
  fs.mkdirSync(`${work}/p/node_modules/x`, { recursive: true });
  const r = await files.list(node, work);
  assert.equal(r.ok, true);
  const p = r.items[0];
  assert.deepEqual(p.children.map((x) => [x.type, x.name, x.relPath]), [['dir', 'sub', 'p/sub'], ['file', 'it\'s 中文 "x".txt', 'p/it\'s 中文 "x".txt']]);
  assert.equal(p.children[1].path, `${work}/p/it's 中文 "x".txt`);
  assert.deepEqual([p.children[1].size, p.children[1].ext], [5, '.txt']);
  assert.equal(p.children[0].children[0].name, 'a.md');
  assert.deepEqual((await files.list(node, work, 1)).items[0].children, []);
  assert.equal((await files.list(node, `${work}/none`)).ok, false);
});

test('writes, makes and moves only inside the work folder, also through links', async (t) => {
  const { root, node, files, work } = setup(t);
  const data = Buffer.alloc(2500000, 7);
  assert.deepEqual(await files.write(node, `${work}/p/new/a b.bin`, data), { ok: true });
  assert.ok(fs.readFileSync(`${work}/p/new/a b.bin`).equals(data));
  assert.deepEqual(fs.readdirSync(`${work}/p/new`), ['a b.bin']);
  assert.equal((await files.mkdir(node, `${work}/q`)).ok, true);
  assert.equal((await files.move(node, `${work}/p/new/a b.bin`, `${work}/q`)).ok, true);
  assert.ok(fs.existsSync(`${work}/q/a b.bin`));

  fs.symlinkSync(`${root}/other`, `${work}/link`);
  for (const at of [`${root}/other/x`, `${work}/../other/x`, `${work}/link/x`, `${work}-2/x`]) {
    assert.equal((await files.mkdir(node, at)).ok, false, at);
    assert.equal((await files.write(node, at, Buffer.from('x'))).ok, false, at);
  }
  assert.deepEqual(fs.readdirSync(`${root}/other`), []);
  assert.equal((await files.move(node, `${work}/q`, `${root}/other`)).ok, false);
  assert.equal((await files.move(node, `${work}/p`, `${work}/p/sub`)).ok, false);
  fs.writeFileSync(`${work}/p/a b.bin`, 'keep');
  assert.equal((await files.move(node, `${work}/q/a b.bin`, `${work}/p`)).ok, false); // never over another file
  assert.equal(fs.readFileSync(`${work}/p/a b.bin`, 'utf8'), 'keep');
});

test('one watch per folder says when something changed, and ends with the last page', async (t) => {
  const { node, files, work } = setup(t);
  let a = 0;
  let b = 0;
  const stopA = files.watch(node, work, () => { a++; });
  const stopB = files.watch(node, work, () => { b++; });
  await new Promise((r) => setTimeout(r, 1200));
  fs.writeFileSync(`${work}/p/sub/new.txt`, '1');
  for (let i = 0; i < 80 && !(a && b); i++) await new Promise((r) => setTimeout(r, 100));
  stopA();
  stopB();
  assert.ok(a >= 1 && b >= 1);
});

test('where a name leads on the machine', () => {
  const node = { remoteWorkDir: '/home/dev/work/' };
  assert.equal(rootOf(node), '/home/dev/work');
  assert.equal(placeOnNode('a/b/', '', node), '/home/dev/work/a/b');
  assert.equal(placeOnNode('../x', '/home/dev/work/p', node), '/home/dev/work/x');
  assert.equal(placeOnNode('/etc//hosts', '', node), '/etc/hosts');
  assert.equal(placeOnNode('~/notes', '/home/dev/work', node), '~/notes');
  assert.equal(placeOnNode('', '', node), '/home/dev/work');
});
