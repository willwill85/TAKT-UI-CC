'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createLine, sshTarget } = require('../server/remote-line');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(f, ms = 5000) { for (let t = 0; t < ms; t += 20) { if (f()) return; await wait(20); } assert.fail('timed out'); }

// stands in for `ssh -W`: passes bytes on and says so first, to tell its connections from direct ones
const PASS = "const s=require('net').connect(+process.argv[1],'127.0.0.1',()=>process.stdout.write('via:'));process.stdin.pipe(s).pipe(process.stdout);s.on('error',()=>process.exit(1));s.on('close',()=>process.exit(0))";

async function setup(t, opts = {}) {
  const echo = net.createServer((c) => { c.on('error', () => {}); c.pipe(c); });
  await new Promise((r) => echo.listen(0, '127.0.0.1', r));
  const state = { up: true, children: [] };
  const line = createLine({
    edge: [['127.0.0.1', echo.address().port]],
    retryMs: 200, stepMs: 10, answerMs: 3000, ...opts,
    dial: (host, port) => {
      const c = spawn(process.execPath, ['-e', state.up ? PASS : 'process.exit(255)', String(port)], { stdio: ['pipe', 'pipe', 'ignore'] });
      state.children.push(c);
      return c;
    },
  });
  const ports = await line.listen();
  t.after(() => { line.close(); echo.close(); for (const c of state.children) c.kill(); });
  const connect = () => {
    const c = net.connect(Number(ports[0].split(':')[1]), '127.0.0.1');
    c.text = '';
    c.on('data', (d) => { c.text += d; });
    c.on('error', () => {});
    c.on('close', () => { c.over = true; });
    t.after(() => c.destroy());
    return c;
  };
  return { line, ports, state, connect };
}

test('connections go over the server, and end with it', async (t) => {
  const { ports, state, connect } = await setup(t);
  assert.equal(new Set(ports).size, 2);
  const c = connect();
  c.write('hello');
  await until(() => c.text === 'via:hello');
  state.children[0].kill();
  await until(() => c.over);
});

test('without the server: directly, nothing said is lost, and back over it later', async (t) => {
  const { line, state, connect } = await setup(t);
  state.up = false;
  const c = connect();
  c.write('hello');
  await until(() => c.text === 'hello');
  assert.equal(line.direct(), 1);
  const n = state.children.length;
  const d = connect();
  d.write('again');
  await until(() => d.text === 'again');
  assert.equal(state.children.length, n); // known to be down: not tried for every connection
  state.up = true;
  await until(() => c.over && d.over, 15000); // moved: cloudflared connects again
  const e = connect();
  e.write('x');
  await until(() => e.text === 'via:x');
});

test('the server by id, badge or ssh host, with its present route; never an ssh option', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'takt-line-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const nodesFile = path.join(dir, 'nodes.json');
  fs.writeFileSync(nodesFile, JSON.stringify([{ id: 'n1', badge: 'KR', sshHost: 'kr' }]));
  fs.writeFileSync(path.join(dir, 'route-n1.args'), '-o\nHostName=192.0.2.7\n-o\nHostKeyAlias=kr.example\n-o\nProxyCommand=evil\n');
  for (const via of ['n1', 'KR', 'kr']) assert.deepEqual(sshTarget(via, { nodesFile, runDir: dir }), { host: 'kr', route: ['-o', 'HostName=192.0.2.7', '-o', 'HostKeyAlias=kr.example'] });
  assert.deepEqual(sshTarget('other', { nodesFile, runDir: dir }), { host: 'other', route: [] });
  assert.throws(() => sshTarget('-oProxyCommand=x', { nodesFile, runDir: dir }), /not an ssh host/);
});
