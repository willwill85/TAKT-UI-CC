'use strict';

// The MCP token on a connected server: how it gets there, who can read it, and that the client sends it.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { pushNodeAccess } = require('../mcp-server/node-access');

const SOURCE = fs.readFileSync(path.join(__dirname, '../mcp-server/node-client.js'), 'utf8');
const mode = (f) => fs.statSync(f).mode & 0o777;

function node(t, { client, claude }) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'takt-node-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const clientPath = path.join(home, 'client');
  if (client) fs.writeFileSync(clientPath, client, { mode: 0o755 });
  if (claude) fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify(claude), { mode: 0o644 });
  const lines = [];
  const push = (token) => pushNodeAccess({
    token,
    port: 18765,
    clientPath,
    run: async (cmd, input) => {
      lines.push(cmd);
      const r = spawnSync('sh', ['-c', cmd], { input, encoding: 'utf8', env: { ...process.env, HOME: home } });
      return { exitCode: r.status, stdout: r.stdout, stderr: r.stderr };
    },
  });
  return { home, clientPath, lines, push, claude: () => JSON.parse(fs.readFileSync(path.join(home, '.claude.json'), 'utf8')) };
}

test('the token arrives in files only the user can read, never on a command line', async (t) => {
  const n = node(t, {
    client: '#!/usr/bin/env node\n// mac-industrial, an older one\n',
    claude: {
      other: 1,
      mcpServers: { 'mac-industrial': { type: 'http', url: 'http://127.0.0.1:18765/mcp?node=a' }, x: { type: 'http', url: 'http://127.0.0.1:18765/mcp' } },
      projects: { '/p': { mcpServers: { 'mac-industrial': { type: 'http', url: 'https://elsewhere.example/mcp' } } } },
    },
  });
  assert.deepEqual(await n.push('tok-1'), { ok: true, token: 'written', client: 'updated', http: 1 });
  const file = path.join(n.home, '.takt', 'mcp-token');
  assert.equal(fs.readFileSync(file, 'utf8'), 'tok-1\n');
  assert.deepEqual([mode(file), mode(path.join(n.home, '.claude.json')), mode(n.clientPath)], [0o600, 0o600, 0o755]);
  assert.ok(n.lines.every((l) => !l.includes('tok-1') && !l.includes(Buffer.from('tok-1').toString('base64'))));
  const c = n.claude();
  assert.equal(c.other, 1);
  assert.deepEqual(c.mcpServers['mac-industrial'].headers, { Authorization: 'Bearer tok-1' });
  assert.equal(c.mcpServers.x.headers, undefined);
  assert.equal(c.projects['/p'].mcpServers['mac-industrial'].headers, undefined); // another server never gets it
  assert.equal(fs.readFileSync(n.clientPath, 'utf8'), SOURCE);
  assert.match(fs.readFileSync(path.join(n.home, '.takt', 'mac-industrial-mcp-client.before'), 'utf8'), /an older one/);
  assert.deepEqual(await n.push('tok-1'), { ok: true, token: 'same', client: 'same', http: 0 });
  assert.equal((await n.push('tok-2')).http, 1);
});

test('a program that is not ours is left alone; a broken ~/.claude.json too', async (t) => {
  const n = node(t, { client: '#!/bin/sh\necho hi\n' });
  fs.writeFileSync(path.join(n.home, '.claude.json'), '{ broken');
  assert.deepEqual(await n.push('tok'), { ok: true, token: 'written', client: 'foreign', http: 0 });
  assert.equal(fs.readFileSync(path.join(n.home, '.claude.json'), 'utf8'), '{ broken');
});

test('the client sends the token it finds at that moment, and says so when it is refused', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'takt-client-'));
  fs.mkdirSync(path.join(home, '.takt'));
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push(req.headers.authorization || '');
    req.resume();
    const ok = req.headers.authorization === 'Bearer good';
    res.writeHead(ok ? 200 : 401, { 'Content-Type': 'application/json' });
    res.end(ok ? '{"jsonrpc":"2.0","id":1,"result":{"content":[]}}' : '{"jsonrpc":"2.0","id":null,"error":{"code":-32001}}');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const child = spawn(process.execPath, [path.join(__dirname, '../mcp-server/node-client.js')], { env: { ...process.env, HOME: home, TAKT_MCP_PORT: String(server.address().port) } });
  t.after(() => { child.kill(); server.close(); server.closeAllConnections(); fs.rmSync(home, { recursive: true, force: true }); });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  const ask = async () => {
    out = '';
    child.stdin.write('{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{}}\n');
    for (let i = 0; i < 200 && !out.includes('\n'); i++) await new Promise((r) => setTimeout(r, 25));
    return JSON.parse(out);
  };
  assert.match((await ask()).error.message, /令牌/);
  assert.equal(seen.length, 1); // refused is refused: no retries
  fs.writeFileSync(path.join(home, '.takt', 'mcp-token'), 'good\n');
  assert.deepEqual((await ask()).result, { content: [] });
  assert.deepEqual(seen, ['', 'Bearer good']);
});
