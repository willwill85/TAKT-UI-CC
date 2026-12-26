'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const rs = require('../server/route-selector');

// --- fixtures: what the user's Mac reports -----------------------------------------------------------------
const SSH_G = {
  alpha: 'host alpha\nuser root\nhostname 203.0.113.10\nport 22\naddressfamily any\n',
  beta: 'host beta\nuser root\nhostname 100.64.0.20\nport 22\n',
  'beta-direct': 'host beta-direct\nuser root\nhostname 198.51.100.20\nport 22\n',
  gamma: 'host gamma\nuser root\nhostname 203.0.113.30\nport 22\n',
  jumpy: 'host jumpy\nuser root\nhostname 203.0.113.10\nport 2222\nproxyjump bastion\n',
};
const SSH_CONFIG = [
  'Host alpha',
  '  HostName 203.0.113.10',
  'Host Beta',
  '  HostName 100.64.0.20',
  'Host Beta-Direct',
  '  HostName 198.51.100.20',
  'Host Gamma',
  '  HostName 203.0.113.30',
  'Host *',
  '  ServerAliveInterval 30',
].join('\n');
const TS_STATUS = {
  BackendState: 'Running',
  Self: { HostName: 'macbook', TailscaleIPs: ['100.100.1.1'] },
  Peer: {
    'nodekey:a': {
      HostName: 'alpha',
      DNSName: 'alpha.tail1234.ts.net.',
      TailscaleIPs: ['100.64.0.10', 'fd7a:115c:a1e0::1'],
      Online: true,
      Relay: 'seo',
      CurAddr: '203.0.113.10:41641',
      Addrs: ['203.0.113.10:41641', '10.0.0.5:41641'],
    },
    'nodekey:b': {
      HostName: 'instance-20240101',
      DNSName: 'beta.tail1234.ts.net.',
      TailscaleIPs: ['100.64.0.20'],
      Online: true,
      Relay: 'tok',
      CurAddr: '',
      Addrs: ['198.51.100.20:41641', '10.146.0.2:41641'],
    },
  },
};

const nodes = {
  alpha: { id: 'node-1', sshHost: 'alpha' },
  beta: { id: 'linux-work2', sshHost: 'Beta' },
  gamma: { id: 'linux-work3', sshHost: 'Gamma' },
};

function ctxFor(node, { peers = rs.parseTailscaleStatus(TS_STATUS).peers, alias = true } = {}) {
  const g = rs.parseSshG(SSH_G[node.sshHost.toLowerCase()]);
  const aliasName = rs.findDirectAlias(rs.parseSshConfigAliases(SSH_CONFIG), node.sshHost);
  const directAlias = alias && aliasName ? { alias: aliasName, sshG: rs.parseSshG(SSH_G[aliasName.toLowerCase()]) } : null;
  return rs.buildCandidates({ node, sshG: g, peers, directAlias });
}

test('parses ssh -G, ssh config aliases and tailscale status', () => {
  const g = rs.parseSshG(SSH_G.jumpy);
  assert.equal(g.hostname, '203.0.113.10');
  assert.equal(g.port, 2222);
  assert.equal(g.proxyJump, 'bastion');
  assert.equal(g.proxyCommand, '');
  assert.equal(rs.parseSshG('hostname x\nproxyjump none\n').proxyJump, '');
  assert.deepEqual(rs.parseSshConfigAliases(SSH_CONFIG), ['alpha', 'Beta', 'Beta-Direct', 'Gamma']);
  assert.equal(rs.findDirectAlias(['Beta-Direct'], 'beta'), 'Beta-Direct');
  const st = rs.parseTailscaleStatus(JSON.stringify(TS_STATUS));
  assert.equal(st.running, true);
  assert.equal(st.peers.length, 2);
  assert.deepEqual(st.peers[1].addrs, ['198.51.100.20', '10.146.0.2']);
  assert.equal(rs.parseTailscaleStatus('not json'), null);
  assert.equal(rs.isTailscaleIp('100.64.0.1'), true);
  assert.equal(rs.isTailscaleIp('100.128.0.1'), false);
  assert.equal(rs.isPublicIPv4('10.146.0.2'), false);
  assert.equal(rs.isPublicIPv4('198.51.100.20'), true);
});

test('candidates: public alias gets its tailnet peer by name', () => {
  const ctx = ctxFor(nodes.alpha);
  assert.equal(ctx.natural, 'direct');
  assert.deepEqual([ctx.candidates.direct.host, ctx.candidates.tailscale.host], ['203.0.113.10', '100.64.0.10']);
  assert.equal(ctx.candidates.tailscale.peer.relayed, false);
  assert.deepEqual(rs.buildRouteArgs(ctx, 'direct'), []);
  assert.deepEqual(rs.buildRouteArgs(ctx, 'tailscale'), ['-o', 'HostName=100.64.0.10', '-o', 'HostKeyAlias=203.0.113.10']);
});

test('candidates: Tailscale alias finds its direct twin (alias first, then peer endpoint)', () => {
  const ctx = ctxFor(nodes.beta);
  assert.equal(ctx.natural, 'tailscale');
  assert.equal(ctx.candidates.direct.host, '198.51.100.20');
  assert.match(ctx.candidates.direct.source, /Beta-Direct/);
  assert.equal(ctx.candidates.tailscale.peer.relayed, true); // relayed via DERP "tok"
  assert.deepEqual(rs.buildRouteArgs(ctx, 'direct'), ['-o', 'HostName=198.51.100.20', '-o', 'HostKeyAlias=100.64.0.20']);

  const noAlias = ctxFor(nodes.beta, { alias: false });
  assert.equal(noAlias.candidates.direct.host, '198.51.100.20');
  assert.equal(noAlias.candidates.direct.source, 'tailscale endpoint');

  // CLI missing: still both routes, thanks to the -Direct alias
  const noTs = ctxFor(nodes.beta, { peers: null });
  assert.deepEqual(Object.keys(noTs.candidates).sort(), ['direct', 'tailscale']);
});

test('candidates: host not on the tailnet has only a direct route; match by endpoint and overrides', () => {
  const ctx = ctxFor(nodes.gamma);
  assert.deepEqual(Object.keys(ctx.candidates), ['direct']);

  // matched through an endpoint address when names differ
  const peers = rs.parseTailscaleStatus({ BackendState: 'Running', Peer: { x: { HostName: 'vm-7', TailscaleIPs: ['100.70.0.7'], Addrs: ['203.0.113.30:41641'] } } }).peers;
  const byAddr = rs.buildCandidates({ node: nodes.gamma, sshG: rs.parseSshG(SSH_G.gamma), peers });
  assert.equal(byAddr.candidates.tailscale.host, '100.70.0.7');

  // nodes.json overrides
  const ov = rs.buildCandidates({
    node: { ...nodes.gamma, routes: { tailscale: '100.70.0.9:2222', direct: '' } },
    sshG: rs.parseSshG(SSH_G.gamma),
    peers: null,
  });
  assert.deepEqual([ov.candidates.tailscale.host, ov.candidates.tailscale.port], ['100.70.0.9', 2222]);
  assert.equal(ov.candidates.direct.host, '203.0.113.30');
  assert.deepEqual(rs.buildRouteArgs(ov, 'tailscale'), ['-o', 'HostName=100.70.0.9', '-o', 'HostKeyAlias=203.0.113.30', '-o', 'Port=2222']);
  const off = rs.buildCandidates({ node: { ...nodes.alpha, routes: { tailscale: false } }, sshG: rs.parseSshG(SSH_G.alpha), peers: rs.parseTailscaleStatus(TS_STATUS).peers });
  assert.deepEqual(Object.keys(off.candidates), ['direct']);
  assert.equal(rs.parseRouteOverride('-oProxyCommand=evil'), null);
  assert.equal(rs.parseRouteOverride('a b'), null);
});

test('route args keep known_hosts and drop a ProxyJump; non-22 ports use the [host]:port alias', () => {
  const ctx = rs.buildCandidates({
    node: { id: 'j', sshHost: 'jumpy', routes: { tailscale: '100.64.0.10' } },
    sshG: rs.parseSshG(SSH_G.jumpy),
  });
  assert.equal(ctx.viaProxy, true);
  assert.deepEqual(rs.buildRouteArgs(ctx, 'tailscale'), [
    '-o', 'HostName=100.64.0.10', '-o', 'HostKeyAlias=[203.0.113.10]:2222', '-o', 'ProxyJump=none',
  ]);
  assert.deepEqual(rs.buildRouteArgs(ctx, 'direct'), []);
});

const S = (ms) => ({ at: 0, ok: ms != null, ms, error: ms == null ? 'timeout' : '' });

test('score: loss dominates, then jitter, then latency', () => {
  const steady = rs.summarizeSamples([40, 41, 42, 40, 43, 41, 42, 40, 41, 42].map(S));
  const jittery = rs.summarizeSamples([30, 31, 300, 30, 29, 450, 30, 31, 30, 380].map(S));
  const lossy = rs.summarizeSamples([30, 31, null, 30, 29, 30, null, 31, 30, 30].map(S));
  assert.equal(steady.p50, 41);
  assert.equal(lossy.loss, 0.2);
  assert.ok(steady.score < jittery.score, 'jitter costs more than 10 ms of latency');
  assert.ok(steady.score < lossy.score, 'loss costs more than latency');
  const failing = rs.summarizeSamples([40, 40, null, null].map(S));
  assert.equal(failing.consecFails, 2);
  assert.ok(failing.score > 10000);
  assert.equal(rs.summarizeSamples([]).score, Infinity);
});

test('hysteresis: needs 5 samples and a 30% better score; failures switch at once', () => {
  const sum = (arr) => rs.summarizeSamples(arr.map(S));
  const slow = sum([100, 100, 100, 100, 100]);
  const fast4 = sum([40, 40, 40, 40]);
  const fast5 = sum([40, 40, 40, 40, 40]);
  const slightly = sum([80, 80, 80, 80, 80]);
  const base = { current: 'direct', now: 10 * 60 * 1000, lastSwitchAt: 0 };
  assert.equal(rs.decideSwitch({ ...base, stats: { direct: slow, tailscale: fast4 } }), null, 'only 4 samples');
  assert.equal(rs.decideSwitch({ ...base, stats: { direct: slow, tailscale: slightly } }), null, '0.8x is not enough');
  assert.equal(rs.decideSwitch({ ...base, stats: { direct: slow, tailscale: fast5 } }).to, 'tailscale');
  assert.equal(rs.decideSwitch({ ...base, lastSwitchAt: base.now - 1000, stats: { direct: slow, tailscale: fast5 } }), null, 'dwell time');
  const dead = sum([100, 100, null, null]);
  const d = rs.decideSwitch({ ...base, lastSwitchAt: base.now - 1000, stats: { direct: dead, tailscale: sum([200]) } });
  assert.equal(d.to, 'tailscale');
  assert.match(d.reason, /连续 2 次/);
  assert.equal(rs.decideSwitch({ ...base, stats: { direct: dead, tailscale: sum([200, null]) } }), null, 'other one failing too');
  assert.equal(rs.decideSwitch({ ...base, stats: { direct: slow } }), null);
});

test('args file round trip and what the launcher accepts', () => {
  const args = ['-o', 'HostName=100.64.0.10', '-o', 'HostKeyAlias=[203.0.113.10]:2222', '-o', 'Port=2222', '-o', 'ProxyJump=none'];
  assert.deepEqual(rs.parseArgsFile(rs.formatArgsFile(args)), args);
  assert.equal(rs.formatArgsFile([]), '');
  assert.deepEqual(rs.parseArgsFile('-o\nProxyCommand=sh -c evil\n-o\nLocalCommand=x\nHostName=1.2.3.4\n-o\r\nHostName=1.2.3.4\r\n'), ['-o', 'HostName=1.2.3.4']);

  // native-ssh-session.sh parses the same file the same way (bash 3.2 compatible snippet)
  const sh = fs.readFileSync(path.join(__dirname, '..', 'server', 'native-ssh-session.sh'), 'utf8');
  const m = /# >>> route-args[\s\S]*?# <<< route-args/.exec(sh);
  assert.ok(m, 'route-args block in native-ssh-session.sh');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'takt-route-'));
  try {
    const f = path.join(dir, 'route-x.args');
    fs.writeFileSync(f, rs.formatArgsFile(args) + '-o\nProxyCommand=sh -c evil\nstray\n-o\nHostName=5.6.7.8');
    const show = 'for a in ${ROUTE_ARGS[@]+"${ROUTE_ARGS[@]}"}; do printf "%s\\n" "$a"; done';
    const out = execFileSync('bash', ['-c', m[0] + '\nROUTE_ARGS_FILE="$1"; load_route_args; ' + show, 'x', f], { encoding: 'utf8' });
    assert.deepEqual(out.trim().split('\n'), [...args, '-o', 'HostName=5.6.7.8']);
    const none = execFileSync('bash', ['-c', m[0] + '\nROUTE_ARGS_FILE="$1"; load_route_args; echo "n=${#ROUTE_ARGS[@]}"', 'x', path.join(dir, 'missing')], { encoding: 'utf8' });
    assert.equal(none.trim(), 'n=0');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('mux ControlPath stays short enough for a unix socket and changes with the route', () => {
  const longDir = '/Users/' + 'someone-with-a-very-long-user-name'.repeat(2) + '/.ssh/sockets';
  for (const socketDir of ['/Users/you/.ssh/sockets', longDir]) {
    for (const nodeId of ['node-1', 'linux-work2-with-a-really-long-node-identifier-0123456789']) {
      for (const route of ['direct', 'tailscale', '']) {
        const p = rs.muxControlPath({ socketDir, nodeId, route, target: 'Beta|198.51.100.20|22' });
        assert.ok(p.length <= 100, p);
        assert.ok(p.length <= rs.MAX_CONTROL_PATH, p);
        assert.match(path.basename(p), /^tb-/);
      }
    }
  }
  const a = rs.muxControlPath({ socketDir: '/s', nodeId: 'node-1', route: 'direct', target: 'alpha|203.0.113.10|22' });
  const b = rs.muxControlPath({ socketDir: '/s', nodeId: 'node-1', route: 'tailscale', target: 'alpha|100.64.0.10|22' });
  assert.notEqual(a, b);
  assert.match(a, /^\/s\/tb-node-1-d-[0-9a-f]{6}$/);
  const mux = rs.muxArgs(a);
  assert.deepEqual(rs.sshOptionValues(mux.concat(['host']), 'ControlPath'), [a]);
  assert.deepEqual(rs.sshOptionValues(mux.concat(['host']), 'ControlMaster'), ['auto']);
});

test('ssh argv helpers find the destination', () => {
  assert.equal(rs.sshDestinationIndex(['-M', '-S', '/s', '-Nf', '-o', 'X=1', '-R', '1:2:3', 'host', 'cmd']), 8);
  assert.equal(rs.sshDestinationIndex(['-tt', '-oX=1', '-p22', 'h']), 3);
  assert.equal(rs.sshDestinationIndex(['-o', 'X=1']), -1);
  assert.deepEqual(rs.insertBeforeDestination(['-T', 'h', 'ls'], ['-o', 'HostName=1.2.3.4']), ['-T', '-o', 'HostName=1.2.3.4', 'h', 'ls']);
  assert.deepEqual(rs.sshOptionValues(['-oHostName=a', '-o', 'hostname b', 'h', '-o', 'HostName=c'], 'HostName'), ['a', 'b']);
});

// --- runtime with fake ssh -G / tailscale / probes ---------------------------------------------------------
function makeSelector({ nodeList, probeTable, runDir }) {
  let t = 1000000;
  const calls = [];
  const sel = rs.createRouteSelector({
    runDir,
    socketDir: path.join(runDir, 'sockets'),
    sshConfigPath: path.join(runDir, 'ssh_config'),
    // any executable path stands in for the CLI; exec() below answers for it
    tailscaleBins: [process.execPath],
    loadNodes: () => nodeList,
    saveNodes: (list) => { nodeList.splice(0, nodeList.length, ...list); },
    now: () => t,
    log: () => {},
    exec: async (cmd, args) => {
      calls.push([cmd, ...args]);
      if (cmd === 'ssh' && args[0] === '-G') {
        const out = SSH_G[String(args[1]).toLowerCase()];
        return out ? { code: 0, stdout: out, stderr: '' } : { code: 255, stdout: '', stderr: 'no' };
      }
      if (cmd === process.execPath) return { code: 0, stdout: JSON.stringify(TS_STATUS), stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    },
    probe: async (host) => {
      const ms = probeTable[host];
      return ms == null ? { ok: false, error: 'timeout' } : { ok: true, ms };
    },
  });
  return { sel, calls, advance: (ms) => { t += ms; } };
}

test('selector: probes, switches with hysteresis, persists routes.json + .args, honours routeMode', async () => {
  const runDir = fs.mkdtempSync('/tmp/takt-route-'); // short: macOS's own temporary folder is too long for a ControlPath
  try {
    fs.writeFileSync(path.join(runDir, 'ssh_config'), SSH_CONFIG);
    const nodeList = [{ ...nodes.alpha }, { ...nodes.beta }, { ...nodes.gamma }, { id: 'off', sshHost: 'x', enabled: false }];
    const probeTable = { '203.0.113.10': 40, '100.64.0.10': 60, '100.64.0.20': 90, '198.51.100.20': 35, '203.0.113.30': 50 };
    const { sel, advance } = makeSelector({ nodeList, probeTable, runDir });
    await sel.refresh();
    let snap = sel.snapshot();
    const by = (id) => snap.nodes.find((n) => n.nodeId === id);
    assert.equal(by('node-1').route, 'direct');
    assert.equal(by('linux-work2').route, 'tailscale', 'starts on the configured route');
    assert.deepEqual(sel.sshArgsFor(nodeList[0]), []);
    assert.equal(by('off').route, null);
    assert.equal(snap.tailscale.running, true);

    // Beta direct is far better: switch only once it has 5 samples
    for (let i = 0; i < 3; i++) { advance(30000); await sel.refresh(); }
    snap = sel.snapshot();
    assert.equal(by('linux-work2').route, 'tailscale', '4 samples');
    advance(30000); await sel.refresh();
    snap = sel.snapshot();
    assert.equal(by('linux-work2').route, 'direct');
    assert.equal(by('linux-work2').switches[0].from, 'tailscale');
    assert.deepEqual(sel.sshArgsFor(nodeList[1]), ['-o', 'HostName=198.51.100.20', '-o', 'HostKeyAlias=100.64.0.20']);
    assert.deepEqual(sel.sshArgsFor('Beta'), ['-o', 'HostName=198.51.100.20', '-o', 'HostKeyAlias=100.64.0.20']);
    assert.equal(sel.statusMap()['linux-work2'].label, '直连 · 35ms');

    // persisted for the launcher and the MCP server
    const routesFile = path.join(runDir, 'routes.json');
    const doc = JSON.parse(fs.readFileSync(routesFile, 'utf8'));
    assert.equal(doc['linux-work2'].route, 'direct');
    assert.equal(doc['linux-work2'].hostKeyAlias, '100.64.0.20');
    assert.equal(fs.readFileSync(sel.argsFileFor('linux-work2'), 'utf8'), '-o\nHostName=198.51.100.20\n-o\nHostKeyAlias=100.64.0.20\n');
    assert.equal(fs.readFileSync(sel.argsFileFor(nodeList[0]), 'utf8'), '');
    assert.deepEqual(rs.sshArgsFor({ id: 'linux-work2', sshHost: 'Beta' }, undefined, { routesFile }),
      ['-o', 'HostName=198.51.100.20', '-o', 'HostKeyAlias=100.64.0.20']);
    assert.deepEqual(rs.sshArgsFor({ id: 'linux-work2', sshHost: 'other' }, undefined, { routesFile }), [], 're-bound host');

    // current route fails twice -> immediate switch back
    probeTable['198.51.100.20'] = null;
    advance(30000); await sel.refresh();
    snap = sel.snapshot();
    assert.equal(by('linux-work2').route, 'direct', 'one failure is not enough');
    advance(30000); await sel.refresh();
    snap = sel.snapshot();
    assert.equal(by('linux-work2').route, 'tailscale');
    assert.match(by('linux-work2').switches[0].reason, /连续 2 次/);
    assert.equal(by('linux-work2').label, 'Tailscale · 90ms · 中继');

    // manual mode is persisted to nodes.json and applied at once
    await sel.setMode('node-1', 'tailscale');
    assert.equal(nodeList[0].routeMode, 'tailscale');
    assert.equal(sel.snapshot().nodes[0].route, 'tailscale');
    assert.deepEqual(sel.sshArgsFor(nodeList[0]), ['-o', 'HostName=100.64.0.10', '-o', 'HostKeyAlias=203.0.113.10']);
    await assert.rejects(sel.setMode('node-1', 'bogus'));

    // a restarted selector starts from the persisted choice
    const again = makeSelector({ nodeList, probeTable, runDir }).sel;
    assert.deepEqual(again.sshArgsFor(nodeList[0]), ['-o', 'HostName=100.64.0.10', '-o', 'HostKeyAlias=203.0.113.10']);

    // mux args: route options first, then the node's own ControlPath for this route
    const mux = sel.sshArgsFor(nodeList[0], { mux: true });
    assert.deepEqual(mux.slice(0, 4), ['-o', 'HostName=100.64.0.10', '-o', 'HostKeyAlias=203.0.113.10']);
    const cp = rs.sshOptionValues(mux.concat('alpha'), 'ControlPath')[0];
    assert.ok(cp.startsWith(path.join(runDir, 'sockets', 'tb-node-1-t-')), cp);
    assert.deepEqual(rs.sshOptionValues(mux.concat('alpha'), 'ControlPersist'), ['120']);
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});

test('selector: route switch closes the old background master; 2x exit 255 resets a dead one', async () => {
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'takt-route-'));
  try {
    fs.mkdirSync(path.join(runDir, 'sockets'));
    fs.writeFileSync(path.join(runDir, 'ssh_config'), SSH_CONFIG);
    const nodeList = [{ ...nodes.alpha }];
    const probeTable = { '203.0.113.10': 40, '100.64.0.10': 60 };
    const { sel, calls } = makeSelector({ nodeList, probeTable, runDir });
    await sel.refresh();
    const cpOf = (a) => rs.sshOptionValues(a.concat('alpha'), 'ControlPath')[0];
    const oldCp = cpOf(sel.sshArgsFor(nodeList[0], { mux: true }));
    fs.writeFileSync(oldCp, ''); // stands in for the master's socket
    await sel.setMode('node-1', 'tailscale');
    const newCp = cpOf(sel.sshArgsFor(nodeList[0], { mux: true }));
    assert.notEqual(newCp, oldCp);
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(calls.some((c) => c[0] === 'ssh' && c[1] === '-O' && c[2] === 'exit' && c.includes('ControlPath=' + oldCp)), 'ssh -O exit on the old master');
    assert.equal(fs.existsSync(oldCp), false);

    // runSsh: route args added when the caller forgot them; dead master reset after two 255s
    const seen = [];
    const broken = async (cmd, args) => { seen.push(args); return { exitCode: 255, stdout: '', stderr: 'mux_client_request_session: read from master failed: Broken pipe' }; };
    await sel.runSsh(['-o', 'ConnectTimeout=4', 'alpha', 'true'], 5000, broken);
    assert.deepEqual(seen[0].slice(2, 6), ['-o', 'HostName=100.64.0.10', '-o', 'HostKeyAlias=203.0.113.10']);
    const muxCall = [...sel.sshArgsFor(nodeList[0], { mux: true }), 'alpha', 'true'];
    fs.writeFileSync(newCp, '');
    await sel.runSsh(muxCall, 5000, broken);
    assert.equal(fs.existsSync(newCp), true, 'one failure keeps the master');
    await sel.runSsh(muxCall, 5000, broken);
    await sel.runSsh(muxCall, 5000, async () => ({ exitCode: 0, stdout: 'ok', stderr: '' })); // waits for the reset
    assert.equal(fs.existsSync(newCp), false, 'socket removed after 2 failures');
    // MaxSessions refusals do not count
    fs.writeFileSync(newCp, '');
    const refused = async () => ({ exitCode: 255, stdout: '', stderr: 'channel 3: open failed: administratively prohibited: open failed' });
    await sel.runSsh(muxCall, 5000, refused);
    await sel.runSsh(muxCall, 5000, refused);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(fs.existsSync(newCp), true);
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});

test('probeSshBanner times the SSH banner and reports refusals', async () => {
  const net = require('node:net');
  const srv = net.createServer((s) => { s.on('error', () => {}); s.resume(); s.write('SSH-2.0-OpenSSH_9.6\r\n'); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();
  try {
    const ok = await rs.probeSshBanner('127.0.0.1', port, 2000);
    assert.equal(ok.ok, true);
    assert.ok(ok.ms >= 0);
  } finally {
    await new Promise((r) => srv.close(r));
  }
  const bad = await rs.probeSshBanner('127.0.0.1', port, 2000);
  assert.equal(bad.ok, false);
  assert.match(bad.error, /ECONNREFUSED|closed/);
});
