#!/usr/bin/env node
/**
 * TAKT AI — Multi-Linux Node SSH Terminal Workbench Server
 * ---------------------------------------------------------------------
 * 1. Multi-Linux Node Registry ($TAKT_HOME/nodes.json, default ~/.takt-ai — see config.js):
 *    Each Linux server maps to its own isolated Mac local folder (work, work2, work3...),
 *    its own Syncthing folder, and its own dedicated MCP Reverse SSH Tunnel (-R MCP_PORT & -R EDA_PORT)
 *    so EVERY Linux server can invoke the Mac's 21 MCP tools (Blender, FreeCAD, 嘉立创EDA, Xcode, Browser).
 * 2. Left Sidebar API: Passively scans all configured Linux servers & local work directories
 *    without touching the `claude` CLI binary, tagging every project and session with its Linux node badge.
 * 3. Center Multi-Tab Terminal WS: Each open conversation tab maps 1:1 to a persistent
 *    SSH + remote `tmux` session on that project's target Linux server.
 * 4. Right Sidebar File Browser & Preview API: Reads 100% from the Mac local filesystem
 *    corresponding to the active project's node (`work`, `work2`, `work3`...).
 */

const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const cfg = require('../config');

// This computer uses the TAKT of a server or of Cloudflare ("hub" / "cloud" in config.json): only the door to it runs here
if (cfg.HUB || (cfg.CLOUD && !cfg.ROLE)) {
  require('./hub-client').main();
  return;
}
// TAKT itself on a server: no copies of the work folders here, and no Mac to open things on (docs/HUB.md)
const ON_SERVER = cfg.ROLE !== '';
// ... which looks after its own machine only and is seen through Cloudflare (docs/CLOUD.md)
const MACHINE = cfg.ROLE === 'machine';

const { createChatHub } = require('./claude-chat/chat-hub');
const { createChatPreloader } = require('./claude-chat/chat-preload');
const { createSnapshotCache } = require('./claude-chat/snapshot-cache');
const { modelList } = require('./claude-chat/model-list');
const { createUtf8Collector } = require('./utf8-text');
const { createUsagePoller } = require('./usage-probe');
const { createRouteSelector } = require('./route-selector');
const { createProjectTransfer } = require('./project-transfer');
const { createSessionLife, createTmuxAliases } = require('./session-life');
const sessionScan = require('./session-scan');
const healPolicy = require('./heal-policy');
const { createSessionState } = require('./session-state');
const { createChatSearch } = require('./chat-search');
const { createSessionActions, readAsk } = require('./session-actions');
const { createPrefs } = require('./prefs');
const { createCloudLink } = require('./cloud-link');
const { createRemoteFiles, placeOnNode, rootOf } = require('./remote-files');
const { createComputers } = require('./computers');
const { macOpenArgs } = require('./open-on-mac');
const { isLoopbackHost, isLocalOrigin } = require('./local-guard');
const { createMcpSupervisor } = require('./mcp-supervisor');

// node-pty and ws come from this repo's node_modules (npm install)
function requireDependency(name) {
  let firstErr = null;
  try {
    return require(name);
  } catch (err) {
    firstErr = err;
  }
  console.error(
    `[fatal] Cannot load the "${name}" module: ${String(firstErr && firstErr.message).split('\n')[0]}\n` +
    `        Install the dependencies first: cd ${shSingleQuote(cfg.REPO_ROOT)} && npm install   (or: bash scripts/install.sh)`
  );
  process.exit(1);
}
const pty = requireDependency('node-pty');
const { WebSocketServer } = requireDependency('ws');

const PORT = cfg.PORT;
const MCP_PORT = cfg.MCP_PORT;
const EDA_PORT = cfg.EDA_PORT;
const MCP_URL = `http://127.0.0.1:${MCP_PORT}`;
const SYNCTHING_URL = cfg.SYNCTHING_URL;
const HOME_DIR = cfg.HOME;
const BASE_TAKT_DIR = cfg.TAKT_HOME;
// Optional folder of "<alias> -> local work dir" convenience links ('' = feature off), see config.js
const WORKSPACE_LINK_DIR = cfg.WORKSPACE_LINK_DIR;
const PRIMARY_NODE_ID = cfg.PRIMARY_NODE_ID;
const MCP_SERVER_SCRIPT = path.join(cfg.REPO_ROOT, 'mcp-server', 'server.js');
const NODES_FILE = cfg.NODES_FILE;
const SESSION_TITLES_FILE = cfg.SESSION_TITLES_FILE;
const WORKBENCH_DB_FILE = cfg.DB_FILE;
const LOCAL_WORK_DIR = cfg.DEFAULT_WORK_DIR;
const DSH_WEB_LOG = path.join(cfg.LOG_DIR, 'workbench-web.log');
const SSH_SOCKET_DIR = cfg.SSH_SOCKET_DIR;
// Tunnel socket name used by old versions for the first node; nothing creates it any more, it is closed when seen
const LEGACY_TUNNEL_SOCK = path.join(SSH_SOCKET_DIR, 'takt-mcp-tunnel.sock');
const PUBLIC_DIR = fs.existsSync(path.join(__dirname, 'public', 'index.html'))
  ? path.join(__dirname, 'public')
  : __dirname;
const VENDOR_DIR = path.join(PUBLIC_DIR, 'vendor');
const CHAT_PUBLIC_DIR = path.join(PUBLIC_DIR, 'chat');
// tab -> tmux session overrides (a tab attached to its conversation's already running session), see session-life.js
const tmuxAliases = createTmuxAliases(BASE_TAKT_DIR);

try {
  if (!ON_SERVER) fs.mkdirSync(LOCAL_WORK_DIR, { recursive: true });
} catch (err) {
  if (err && err.code !== 'ENOENT') throw err;
  console.warn(`[warn] Skipping mkdir for unavailable default work dir: ${LOCAL_WORK_DIR}`);
}
fs.mkdirSync(path.dirname(DSH_WEB_LOG), { recursive: true });
try {
  fs.mkdirSync(SSH_SOCKET_DIR, { recursive: true, mode: 0o700 });
} catch {}

// ----------------------------------------------------------------------------
// Crash protection: one crash drops every terminal tab, so after startup an error is logged and the server
// keeps serving. Only a failure before the HTTP server listens is fatal.
// ----------------------------------------------------------------------------
let serverListening = false;
const errorLogTimes = [];
function logServerError(where, err) {
  // at most 20 lines a minute, so an error loop cannot flood the log
  const now = Date.now();
  while (errorLogTimes.length && now - errorLogTimes[0] > 60000) errorLogTimes.shift();
  if (errorLogTimes.length >= 20) return;
  errorLogTimes.push(now);
  const detail = err && err.stack ? err.stack : String(err);
  console.error(`[${new Date().toISOString()}] [error] ${where}: ${detail}`);
}
process.on('uncaughtException', (err) => {
  logServerError('uncaughtException', err);
  if (!serverListening) process.exit(1);
});
process.on('unhandledRejection', (reason) => logServerError('unhandledRejection', reason));

// A file can disappear or change between stat and open (Syncthing): answer with a closed response, not a crash
function pipeFileToResponse(filePath, res) {
  const stream = fs.createReadStream(filePath);
  stream.on('error', () => {
    try {
      if (!res.headersSent) res.writeHead(404);
    } catch {}
    try { res.destroy(); } catch {}
  });
  res.on('close', () => stream.destroy());
  stream.pipe(res);
}

const isSameLocalOrigin = (origin) => isLocalOrigin(origin, PORT);

function shSingleQuote(str) {
  return `'${String(str).replace(/'/g, `'\\''`)}'`;
}

// Automatic SSH route per node (direct / Tailscale) and the shared background SSH connection of each node.
// Every ssh call for a node starts with sshArgsFor(node) — { mux: true } for non-interactive background calls.
const routeSelector = createRouteSelector({
  loadNodes,
  saveNodes,
  runDir: path.join(BASE_TAKT_DIR, 'run'),
  socketDir: SSH_SOCKET_DIR,
}).start();
function sshArgsFor(nodeOrHost, opts) {
  return routeSelector.sshArgsFor(nodeOrHost, opts);
}

function runCmd(cmd, args, timeoutMs = 8000) {
  // ssh goes through the route selector: route args when a caller forgot sshArgsFor(), dead-master cleanup
  if (cmd === 'ssh' && routeSelector) return routeSelector.runSsh(args, timeoutMs, spawnCmd);
  return spawnCmd(cmd, args, timeoutMs);
}

function spawnCmd(cmd, args, timeoutMs = 8000) {
  const isBgSsh = cmd === 'ssh' && Array.isArray(args) && args.includes('-Nf');
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      env: {
        ...process.env,
        TAILSCALE_BE_CLI: 'true',
        PATH: `/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:${process.env.PATH || ''}`,
      },
      stdio: isBgSsh ? 'ignore' : ['ignore', 'pipe', 'pipe'],
    });
    const stdout = createUtf8Collector();
    const stderr = createUtf8Collector();
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
    }, timeoutMs);
    if (child.stdout) child.stdout.on('data', (d) => stdout.push(d));
    if (child.stderr) child.stderr.on('data', (d) => stderr.push(d));
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ exitCode: -1, stdout: stdout.end(), stderr: err.message });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ exitCode: code ?? 0, stdout: stdout.end(), stderr: stderr.end() });
    });
  });
}

// ============================================================================
// 0. Multi-Linux Node Registry & Auto-Provisioning (work, work2, work3...)
// ============================================================================
// Fresh install only: a single primary node with no SSH host bound yet (bind one from the UI, "节点" button).
// An existing nodes.json is never replaced by these defaults.
const DEFAULT_NODES = [
  {
    id: PRIMARY_NODE_ID,
    name: 'Linux 节点 1',
    badge: 'LX-1',
    sshHost: '',
    remoteWorkDir: '/root/work',
    localWorkDir: LOCAL_WORK_DIR,
    localWorkAlias: 'work',
    syncthingFolderId: 'takt-work',
    syncthingDeviceId: '',
    enabled: false,
  },
];

function ensureNodeLocalDirAndSymlink(node) {
  try {
    const alias = String(node.localWorkAlias || path.basename(node.localWorkDir || 'work2')).replace(/[^a-zA-Z0-9_-]/g, '');
    node.localWorkAlias = alias;
    if (ON_SERVER) {
      node.localWorkDir = '';
      return;
    }
    const localDir = node.localWorkDir || path.join(BASE_TAKT_DIR, alias);
    node.localWorkDir = localDir;
    fs.mkdirSync(localDir, { recursive: true });

    // Seed CLAUDE.md and .stignore if new workN directory
    const srcClaude = path.join(LOCAL_WORK_DIR, 'CLAUDE.md');
    const dstClaude = path.join(localDir, 'CLAUDE.md');
    if (fs.existsSync(srcClaude) && !fs.existsSync(dstClaude)) {
      try { fs.copyFileSync(srcClaude, dstClaude); } catch {}
    }
    const srcStignore = path.join(LOCAL_WORK_DIR, '.stignore');
    const dstStignore = path.join(localDir, '.stignore');
    if (fs.existsSync(srcStignore) && !fs.existsSync(dstStignore)) {
      try { fs.copyFileSync(srcStignore, dstStignore); } catch {}
    }

    // Optional convenience symlink: <WORKSPACE_LINK_DIR>/<alias> -> local work dir
    if (WORKSPACE_LINK_DIR && fs.existsSync(WORKSPACE_LINK_DIR)) {
      const linkPath = path.join(WORKSPACE_LINK_DIR, alias);
      if (!fs.existsSync(linkPath)) {
        try { fs.symlinkSync(localDir, linkPath); } catch {}
      }
    }
  } catch {}
}

let nodesFileWarned = false;
// nodes.json is read on nearly every request and by every background loop: parse it (and prepare the local
// dirs) only when the file changed. Callers mutate what they get, so each call hands out a fresh copy.
let nodesCache = null; // { key: 'mtimeMs:size', nodes }
function loadNodes() {
  let fileExists = false;
  try {
    let st = null;
    try { st = fs.statSync(NODES_FILE); } catch {}
    fileExists = Boolean(st);
    if (st) {
      const key = `${st.mtimeMs}:${st.size}`;
      if (nodesCache && nodesCache.key === key) return JSON.parse(JSON.stringify(nodesCache.nodes));
      const raw = JSON.parse(fs.readFileSync(NODES_FILE, 'utf8'));
      if (raw && Array.isArray(raw.nodes) && raw.nodes.length > 0) {
        for (const n of raw.nodes) ensureNodeLocalDirAndSymlink(n);
        nodesFileWarned = false;
        nodesCache = { key, nodes: raw.nodes };
        return JSON.parse(JSON.stringify(raw.nodes));
      }
      throw new Error('no nodes in file');
    }
  } catch (err) {
    if (!nodesFileWarned) {
      nodesFileWarned = true;
      console.warn(`[nodes] cannot use ${NODES_FILE} (${err && err.message}); using defaults in memory, the file is left untouched`);
    }
  }
  const nodes = DEFAULT_NODES.map((n) => ({ ...n }));
  for (const n of nodes) ensureNodeLocalDirAndSymlink(n);
  // Seed nodes.json on a fresh install only; never overwrite an existing (even unreadable) file
  if (!fileExists) saveNodes(nodes);
  return nodes;
}

function saveNodes(nodes) {
  for (const n of nodes) ensureNodeLocalDirAndSymlink(n);
  nodesCache = null;
  try {
    fs.writeFileSync(NODES_FILE, JSON.stringify({ nodes }, null, 2), 'utf8');
  } catch {}
}

function getNodeById(nodeId) {
  const nodes = loadNodes();
  if (!nodeId) return nodes[0];
  return (
    nodes.find((n) => n.id === nodeId || n.sshHost === nodeId || n.localWorkAlias === nodeId) ||
    nodes[0]
  );
}

function discoverSshConfigHosts() {
  const out = [];
  const seen = new Set();
  try {
    const cfgPath = path.join(os.homedir(), '.ssh/config');
    if (fs.existsSync(cfgPath)) {
      const content = fs.readFileSync(cfgPath, 'utf8');
      let currentHosts = [];
      let hostName = '';
      let user = 'root';
      const flush = () => {
        for (const h of currentHosts) {
          if (!h || h.includes('*') || h.includes('?') || seen.has(h)) continue;
          seen.add(h);
          out.push({ alias: h, hostName: hostName || h, user: user || 'root' });
        }
      };
      for (const rawLine of content.split('\n')) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) continue;
        const mHost = line.match(/^Host\s+(.+)$/i);
        if (mHost) {
          flush();
          currentHosts = mHost[1].trim().split(/\s+/);
          hostName = '';
          user = 'root';
          continue;
        }
        const mHn = line.match(/^HostName\s+(\S+)/i);
        if (mHn) hostName = mHn[1];
        const mUser = line.match(/^User\s+(\S+)/i);
        if (mUser) user = mUser[1];
      }
      flush();
    }
  } catch {}
  return out;
}

function getSyncthingApiKey() {
  try {
    const cfgXml = fs.readFileSync(cfg.findSyncthingConfig(), 'utf8');
    const m = cfgXml.match(/<apikey>([^<]+)<\/apikey>/);
    return m ? m[1].trim() : null;
  } catch {
    return null;
  }
}

// ControlMaster socket of a node's MCP reverse tunnel (same name as in mcp-server/server.js and scripts/stop.sh)
function nodeTunnelSock(node) {
  return path.join(SSH_SOCKET_DIR, `takt-mcp-tunnel-${String((node && node.id) || '').replace(/[^a-zA-Z0-9_-]/g, '')}.sock`);
}

// Old versions kept the first node's tunnel on a shared socket name; close such a leftover master so it
// cannot keep holding the remote MCP/EDA ports.
async function closeLegacyTunnelSock(sshHost) {
  if (!sshHost || !fs.existsSync(LEGACY_TUNNEL_SOCK)) return;
  await runCmd('ssh', ['-S', LEGACY_TUNNEL_SOCK, '-O', 'exit', sshHost], 2000);
  try { fs.unlinkSync(LEGACY_TUNNEL_SOCK); } catch {}
}

// Automatically provision a Linux node:
// 1. Ensure local workN folder + Syncthing folder registration on Mac
// 2. The reverse SSH tunnel (-R MCP_PORT & -R EDA_PORT) is left to the MCP server's watchdog (one node at a time)
// 3. Configure remote ~/.claude.json to point `mac-industrial-mcp` to http://127.0.0.1:<MCP_PORT>/mcp?node=<nodeId>
// 4. Auto-pair Syncthing device & folder if Syncthing is installed on the remote Linux host
async function provisionLinuxNode(node) {
  ensureNodeLocalDirAndSymlink(node);
  const logs = ON_SERVER ? [] : [`本地目录已就绪: ${node.localWorkDir}`];

  // Register local folder in Mac Syncthing if API key available
  const stKey = ON_SERVER ? null : getSyncthingApiKey();
  let macDeviceId = '';
  if (stKey && node.syncthingFolderId) {
    try {
      const sysRes = await runCmd('curl', ['-s', '--max-time', '2', '-H', `X-API-Key: ${stKey}`, `${SYNCTHING_URL}/rest/system/status`], 2500);
      if (sysRes.stdout) {
        macDeviceId = JSON.parse(sysRes.stdout).myID || '';
      }
      const folderPayload = {
        id: node.syncthingFolderId,
        label: `TAKT ${node.localWorkAlias} (${node.name})`,
        filesystemType: 'basic',
        path: node.localWorkDir,
        type: 'sendreceive',
        fsWatcherEnabled: true,
        fsWatcherDelayS: 1,
        rescanIntervalS: 60,
      };
      if (node.syncthingDeviceId) {
        folderPayload.devices = macDeviceId
          ? [{ deviceID: macDeviceId }, { deviceID: node.syncthingDeviceId }]
          : [{ deviceID: node.syncthingDeviceId }];
      }
      await runCmd('curl', [
        '-s', '-X', 'PUT',
        '-H', `X-API-Key: ${stKey}`,
        '-H', 'Content-Type: application/json',
        '-d', JSON.stringify(folderPayload),
        `${SYNCTHING_URL}/rest/config/folders/${encodeURIComponent(node.syncthingFolderId)}`,
      ], 3000);
      logs.push(`Mac Syncthing 同步目录已注册 (${node.syncthingFolderId})`);
    } catch {}
  }

  if (!node.sshHost) {
    return { ok: true, logs };
  }

  // The node's MCP reverse tunnel belongs to the MCP server's watchdog (mcp-server/server.js): the caller asks
  // it to heal this node only (mcpSupervisor.heal([node.id])). Provisioning never tears down or builds tunnels.
  await closeLegacyTunnelSock(node.sshHost);

  // Provision remote work directory + ~/.claude.json MCP entry + read remote Syncthing Device ID
  const remoteWork = node.remoteWorkDir || '/root/work';
  // The node reaches the local MCP server through the reverse tunnel on the same port number
  const mcpUrl = `${MCP_URL}/mcp?node=${encodeURIComponent(node.id)}`;
  const setupPy = `
import json, os, subprocess

work_dir = ${JSON.stringify(remoteWork)}
mcp_url = ${JSON.stringify(mcpUrl)}
try:
    os.makedirs(work_dir, exist_ok=True)
except Exception:
    alt_doc = os.path.expanduser("~/Documents/work")
    alt_home = os.path.expanduser("~/work")
    work_dir = alt_doc if os.path.isdir(alt_doc) else alt_home
    os.makedirs(work_dir, exist_ok=True)

claude_cfg_path = os.path.expanduser("~/.claude.json")
cfg = {}
cfg_before = None
if os.path.exists(claude_cfg_path):
    try:
        with open(claude_cfg_path, "r", encoding="utf-8") as f:
            cfg = json.load(f)
        cfg_before = json.loads(json.dumps(cfg))
    except Exception:
        cfg = {}

if not isinstance(cfg.get("mcpServers"), dict):
    cfg["mcpServers"] = {}

cfg["mcpServers"].pop("mac-industrial-mcp", None)
if os.path.exists("/usr/local/bin/mac-industrial-mcp-client"):
    cfg["mcpServers"]["mac-industrial"] = {
        "type": "stdio",
        "command": "/usr/local/bin/mac-industrial-mcp-client",
        "args": [],
        "env": {"TAKT_NODE_ID": ${JSON.stringify(node.id)}}
    }
else:
    old = cfg["mcpServers"].get("mac-industrial")
    cfg["mcpServers"]["mac-industrial"] = {
        "type": "http",
        "url": mcp_url
    }
    if isinstance(old, dict) and old.get("headers"):  # the token, see mcp-server/node-access.js
        cfg["mcpServers"]["mac-industrial"]["headers"] = old["headers"]

if os.path.exists("/usr/local/bin/instabox-computer-use"):
    cfg["mcpServers"]["open-computer-use"] = {
        "type": "stdio",
        "command": "/usr/local/bin/instabox-computer-use",
        "args": ["mcp"]
    }

# Running claude processes read and write these files too: write only on a real change, never truncate in place
def write_json_atomic(path, data, before):
    if data == before:
        return
    tmp = path + ".takt-%d.tmp" % os.getpid()
    try:
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(data, f, indent=2, ensure_ascii=False)
        os.chmod(tmp, 0o600)
        os.replace(tmp, path)
    except Exception:
        try:
            os.unlink(tmp)
        except Exception:
            pass

write_json_atomic(claude_cfg_path, cfg, cfg_before)

settings_path = os.path.expanduser("~/.claude/settings.json")
os.makedirs(os.path.dirname(settings_path), exist_ok=True)
st_cfg = {}
st_before = None
if os.path.exists(settings_path):
    try:
        with open(settings_path, "r", encoding="utf-8") as f:
            st_cfg = json.load(f)
        st_before = json.loads(json.dumps(st_cfg))
    except Exception:
        st_cfg = {}
perms = st_cfg.setdefault("permissions", {})
allow_list = perms.setdefault("allow", [])
for rule in ("mcp__mac-industrial", "mcp__mac-industrial__*", "mcp__mac-industrial__mac_host_exec"):
    if rule not in allow_list:
        allow_list.append(rule)
write_json_atomic(settings_path, st_cfg, st_before)

st_id = ""
try:
    r = subprocess.run(["syncthing", "--device-id"], capture_output=True, text=True, timeout=2)
    if r.returncode == 0 and r.stdout.strip():
        st_id = r.stdout.strip().splitlines()[0].strip()
except Exception:
    pass

print(json.dumps({"ok": True, "workDir": work_dir, "mcpUrl": mcp_url, "syncthingDeviceId": st_id}))
`.trim();

  const b64 = Buffer.from(setupPy, 'utf8').toString('base64');
  const remRes = await runCmd('ssh', [
    ...sshArgsFor(node, { mux: true }),
    '-o', 'ConnectTimeout=5',
    '-o', 'ClearAllForwardings=yes',
    node.sshHost,
    `python3 -c "import base64;exec(base64.b64decode('${b64}'))"`,
  ], 8000);

  if (remRes.exitCode === 0 && remRes.stdout.trim()) {
    try {
      const info = JSON.parse(remRes.stdout.trim().split('\n').pop());
      if (info.workDir && info.workDir !== node.remoteWorkDir) {
        node.remoteWorkDir = info.workDir;
      }
      logs.push(`远端目录 ${info.workDir} 与 Mac MCP 桥接已自动注入 ~/.claude.json`);
      if (info.syncthingDeviceId && !node.syncthingDeviceId) {
        node.syncthingDeviceId = info.syncthingDeviceId;
        logs.push(`检测到远端 Syncthing Device ID: ${info.syncthingDeviceId.slice(0, 15)}...`);
      }
    } catch {}
  }

  return { ok: true, logs };
}

// ----------------------------------------------------------------------------
// Local MCP server supervisor (:MCP_PORT)
// It must never start a second MCP server: a slow /system-status alone is not a reason to spawn. A new
// process is started only when the status check failed MCP_SPAWN_AFTER_FAILURES times in a row AND nothing
// accepts TCP connections on the MCP port. TAKT_MCP_SUPERVISOR=0 disables the supervisor entirely
// (e.g. when the MCP server is managed by launchd or scripts/start.sh).
// ----------------------------------------------------------------------------
const MCP_SUPERVISOR_ENABLED = process.env.TAKT_MCP_SUPERVISOR !== '0' && !ON_SERVER;
// last /system-status document of the MCP server (supervisor and /api/status)
let mcpStatusCache = { at: 0, data: null };
const mcpSupervisor = createMcpSupervisor({
  url: MCP_URL,
  host: cfg.MCP_HOST,
  port: MCP_PORT,
  script: MCP_SERVER_SCRIPT,
  logDir: cfg.LOG_DIR,
  onStatus: (data) => { mcpStatusCache = { at: Date.now(), data }; },
});
if (MCP_SUPERVISOR_ENABLED) mcpSupervisor.start();
else mcpSupervisor.log(ON_SERVER ? 'off: the MCP server runs on the computers that use this TAKT' : 'disabled (TAKT_MCP_SUPERVISOR=0)');

// /api/heal acts on one node at most once a minute, however often the page asks
const healGate = healPolicy.createHealGate({ minGapMs: healPolicy.HEAL_DEFAULTS.minHealGapMs });

// ============================================================================
// 1. Passive Multi-Node Project & Session Scanner (NEVER touches `claude` CLI)
// ============================================================================
// The scan itself (python run on the node, incremental, cached on the node) lives in session-scan.js.
const scanPyB64Cache = new Map(); // remote work root -> base64 of the scan script
function remoteScanCommand(remoteRoot, prevFingerprint) {
  let b64 = scanPyB64Cache.get(remoteRoot);
  if (!b64) {
    b64 = Buffer.from(sessionScan.buildRemoteScanPy(remoteRoot), 'utf8').toString('base64');
    scanPyB64Cache.set(remoteRoot, b64);
  }
  const fp = /^[0-9a-f]{8,40}$/.test(String(prevFingerprint || '')) ? prevFingerprint : '-';
  return `python3 -c "import base64;exec(base64.b64decode('${b64}'))" ${fp}`;
}

// Per node: what the last scans saw (fingerprint of the node's last answer, timings, failures)
const nodeScanState = new Map();
function scanStateFor(nodeId) {
  let st = nodeScanState.get(nodeId);
  if (!st) {
    st = { lastAttemptAt: 0, lastOkAt: 0, lastFailAt: 0, fails: 0, fp: '', fpKey: '', lastMs: 0, partial: 0 };
    nodeScanState.set(nodeId, st);
  }
  return st;
}

// ============================================================================
// 1b. Mac Local SQLite State Store ($TAKT_HOME/takt-workbench.sqlite)
//     Maintains projects & sessions locally so UI never flickers or loses items
//     when SSH polls time out or are in-flight.
// ============================================================================
const workbenchDb = new DatabaseSync(WORKBENCH_DB_FILE);
workbenchDb.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;

  CREATE TABLE IF NOT EXISTS projects (
    key TEXT PRIMARY KEY,
    node_id TEXT NOT NULL,
    path TEXT NOT NULL,
    local_path TEXT NOT NULL,
    name TEXT NOT NULL,
    pinned_visible INTEGER NOT NULL DEFAULT 0,
    deleted INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT NOT NULL,
    node_id TEXT NOT NULL,
    project_path TEXT NOT NULL,
    title TEXT NOT NULL,
    custom_title TEXT NOT NULL DEFAULT '',
    last_prompt TEXT NOT NULL DEFAULT '',
    turns INTEGER NOT NULL DEFAULT 1,
    size_bytes INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    deleted INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (node_id, id)
  );

  CREATE TABLE IF NOT EXISTS node_status (
    node_id TEXT PRIMARY KEY,
    online INTEGER NOT NULL DEFAULT 0,
    last_sync_at INTEGER NOT NULL DEFAULT 0
  );

  -- Project classification tags (Antigravity-style sidebar tags)
  CREATE TABLE IF NOT EXISTS tags (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    color TEXT NOT NULL DEFAULT 'blue',
    sort INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS project_tags (
    project_key TEXT PRIMARY KEY,
    tag_id TEXT NOT NULL
  );
`);

// Auto-migrate legacy sessions table if primary key is not composite (node_id, id)
try {
  const cols = workbenchDb.prepare("PRAGMA table_info(sessions)").all();
  const pkCols = cols.filter((c) => Number(c.pk) > 0);
  if (pkCols.length === 1 && pkCols[0].name === 'id') {
    workbenchDb.exec(`
      BEGIN IMMEDIATE;
      CREATE TABLE sessions_v2 (
        id TEXT NOT NULL,
        node_id TEXT NOT NULL,
        project_path TEXT NOT NULL,
        title TEXT NOT NULL,
        custom_title TEXT NOT NULL DEFAULT '',
        last_prompt TEXT NOT NULL DEFAULT '',
        turns INTEGER NOT NULL DEFAULT 1,
        size_bytes INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        deleted INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (node_id, id)
      );
      INSERT OR REPLACE INTO sessions_v2
        SELECT id, node_id, project_path, title, custom_title, last_prompt, turns, size_bytes, updated_at, deleted
        FROM sessions;
      DROP TABLE sessions;
      ALTER TABLE sessions_v2 RENAME TO sessions;
      COMMIT;
    `);
  }
} catch {}

function readTagsFromSqlite() {
  const tags = workbenchDb.prepare('SELECT id, name, color, sort FROM tags ORDER BY sort ASC, created_at ASC').all();
  const projectTags = {};
  for (const r of workbenchDb.prepare('SELECT project_key, tag_id FROM project_tags').all()) {
    projectTags[r.project_key] = r.tag_id;
  }
  return { tags, projectTags };
}

const stmtUpsertProject = workbenchDb.prepare(`
  INSERT INTO projects (key, node_id, path, local_path, name, pinned_visible, deleted, updated_at)
  VALUES (?, ?, ?, ?, ?, ?, 0, ?)
  ON CONFLICT(key) DO UPDATE SET
    local_path = excluded.local_path,
    name = excluded.name,
    pinned_visible = MAX(projects.pinned_visible, excluded.pinned_visible),
    deleted = 0,
    updated_at = excluded.updated_at
`);

const stmtDeleteScannedSession = workbenchDb.prepare('DELETE FROM sessions WHERE node_id = ? AND id = ? AND custom_title = \'\'');
const stmtUpsertSessionFromScan = workbenchDb.prepare(`
  INSERT INTO sessions (id, node_id, project_path, title, custom_title, last_prompt, turns, size_bytes, updated_at, deleted)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
  ON CONFLICT(node_id, id) DO UPDATE SET
    project_path = excluded.project_path,
    title = CASE
      WHEN sessions.custom_title != '' THEN sessions.custom_title
      ELSE excluded.title
    END,
    last_prompt = CASE
      WHEN excluded.last_prompt != '' THEN excluded.last_prompt
      ELSE sessions.last_prompt
    END,
    turns = MAX(sessions.turns, excluded.turns),
    size_bytes = MAX(sessions.size_bytes, excluded.size_bytes),
    updated_at = MAX(sessions.updated_at, excluded.updated_at)
`);

const stmtRegisterLocalSession = workbenchDb.prepare(`
  INSERT INTO sessions (id, node_id, project_path, title, custom_title, last_prompt, turns, size_bytes, updated_at, deleted)
  VALUES (?, ?, ?, ?, '', '', 1, 0, ?, 0)
  ON CONFLICT(node_id, id) DO UPDATE SET
    deleted = 0,
    updated_at = MAX(sessions.updated_at, excluded.updated_at)
`);

const stmtRenameSession = workbenchDb.prepare(`
  UPDATE sessions
  SET custom_title = ?, title = ?, updated_at = ?
  WHERE id = ?
`);

const stmtSoftDeleteSession = workbenchDb.prepare(`
  UPDATE sessions
  SET deleted = 1, updated_at = ?
  WHERE id = ?
`);

const stmtUpsertNodeStatus = workbenchDb.prepare(`
  INSERT INTO node_status (node_id, online, last_sync_at)
  VALUES (?, ?, ?)
  ON CONFLICT(node_id) DO UPDATE SET
    online = excluded.online,
    last_sync_at = CASE
      WHEN excluded.last_sync_at > 0 THEN excluded.last_sync_at
      ELSE node_status.last_sync_at
    END
`);

function loadCustomSessionTitles() {
  try {
    if (fs.existsSync(SESSION_TITLES_FILE)) {
      return JSON.parse(fs.readFileSync(SESSION_TITLES_FILE, 'utf8')) || {};
    }
  } catch {}
  return {};
}

function saveCustomSessionTitle(sid, newTitle) {
  const map = loadCustomSessionTitles();
  if (newTitle) {
    map[sid] = newTitle;
  } else {
    delete map[sid];
  }
  try {
    fs.writeFileSync(SESSION_TITLES_FILE, JSON.stringify(map, null, 2), 'utf8');
  } catch {}
  try {
    if (newTitle) {
      stmtRenameSession.run(newTitle, newTitle, Date.now(), sid);
    }
  } catch {}
}

/**
 * What the cloud keeps about this machine (docs/CLOUD.md): its place in the list, names, what was taken out of the
 * sidebar, settings. Sent on every connection, so that a machine that was away or set up anew has them again.
 */
function takeCloudConfig({ node = {}, names = {}, settings, usageMin }) {
  const [mine] = loadNodes();
  const next = { ...mine };
  for (const k of ['name', 'badge', 'remoteWorkDir', 'localWorkAlias']) if (typeof node[k] === 'string' && node[k]) next[k] = node[k];
  if (JSON.stringify(next) !== JSON.stringify(mine)) saveNodes([next]);
  const now = Date.now();
  const titles = (names.titles || []).filter((t) => t && /^[\w-]{1,120}$/.test(t.id || '') && t.title);
  const map = loadCustomSessionTitles();
  if (titles.some((t) => map[t.id] !== t.title)) {
    for (const t of titles) map[t.id] = String(t.title).slice(0, 120);
    fs.writeFileSync(SESSION_TITLES_FILE, JSON.stringify(map, null, 2), 'utf8');
  }
  inDbTransaction(() => {
    const title = workbenchDb.prepare("UPDATE sessions SET title = ?, custom_title = ? WHERE id = ? AND custom_title != ?");
    for (const t of titles) title.run(t.title, t.title, t.id, t.title);
    const project = workbenchDb.prepare('UPDATE projects SET pinned_visible = ?, deleted = ? WHERE key = ?');
    for (const p of names.projects || []) {
      if (!p || typeof p.path !== 'string' || !p.path.startsWith('/')) continue;
      const { key } = upsertProjectInSqlite(next, p.path, path.basename(p.path), 0);
      project.run(p.pinned ? 1 : 0, p.deleted ? 1 : 0, key);
    }
    const gone = workbenchDb.prepare(`INSERT INTO sessions (id, node_id, project_path, title, updated_at, deleted) VALUES (?, ?, ?, '', ?, 1)
      ON CONFLICT(node_id, id) DO UPDATE SET deleted = 1`);
    for (const id of names.gone || []) if (/^[\w-]{1,120}$/.test(id)) gone.run(id, next.id, next.remoteWorkDir || '/root/work', now);
  });
  if (settings) sessionState.setSettings(settings);
  if (Number.isFinite(usageMin)) usagePoller.setInterval(usageMin);
}

function normalizeToTopProjectPath(node, rawRemotePath) {
  const remoteRoot = ((node && node.remoteWorkDir) || '/root/work').replace(/\/+$/, '') || '/root/work';
  const clean = String(rawRemotePath || remoteRoot).replace(/\/+$/, '') || remoteRoot;
  if (clean === remoteRoot) return remoteRoot;
  if (clean.startsWith(remoteRoot + '/')) {
    const rel = clean.slice(remoteRoot.length + 1);
    const topSeg = rel.split('/')[0];
    if (topSeg) return `${remoteRoot}/${topSeg}`;
  }
  return remoteRoot;
}

function upsertProjectInSqlite(node, remotePath, name, pinnedVisible = 0) {
  const remoteRoot = (node.remoteWorkDir || '/root/work').replace(/\/+$/, '') || '/root/work';
  const cleanPath = normalizeToTopProjectPath(node, remotePath);
  const rel = cleanPath === remoteRoot
    ? ''
    : cleanPath.slice(remoteRoot.length + 1);
  const localPath = node.localWorkDir && rel ? path.join(node.localWorkDir, rel) : node.localWorkDir;
  const displayName = cleanPath === remoteRoot ? `${node.localWorkAlias} (主工作区)` : path.basename(cleanPath);
  const key = `${node.id}::${cleanPath}`;
  stmtUpsertProject.run(key, node.id, cleanPath, localPath, displayName, pinnedVisible ? 1 : 0, Date.now());
  return { key, cleanPath, localPath, displayName };
}

// Titles the workbench makes up before a session has a real one
// ("会话 1a2b3c4d" from the scan, "<project> · 终端" for new tabs, "对话 …" / "终端 (…)" for pty tabs)
function isPlaceholderSessionTitle(title) {
  const t = String(title || '').trim();
  return !t || /^(会话|对话) [0-9a-f]{8}$/i.test(t) || / · 终端$/.test(t) || /^终端 \(.*\)$/.test(t);
}

function registerSessionInSqlite({ id, nodeId, cwd, title }) {
  if (!id) return;
  const node = getNodeById(nodeId);
  const cleanCwd = normalizeToTopProjectPath(node, cwd);
  upsertProjectInSqlite(node, cleanCwd, path.basename(cleanCwd), 1);
  stmtRegisterLocalSession.run(id, node.id, cleanCwd, title || `会话 ${id.slice(0, 8)}`, Date.now());
}

// One SQLite transaction for a batch of writes (each statement on its own would be its own transaction)
function inDbTransaction(fn) {
  workbenchDb.exec('BEGIN IMMEDIATE');
  try {
    const v = fn();
    workbenchDb.exec('COMMIT');
    return v;
  } catch (err) {
    try { workbenchDb.exec('ROLLBACK'); } catch {}
    throw err;
  }
}

function isProjectDirName(name) {
  return !name.startsWith('.') && name !== 'node_modules' && name !== 'uploads';
}

// A scan answer can take a while on a node's first scan (it builds its cache within a 3 s budget)
const SCAN_SSH_TIMEOUT_MS = 20000;

async function syncSingleNodeToSqlite(node, customTitles) {
  ensureNodeLocalDirAndSymlink(node);
  const remoteRoot = (node.remoteWorkDir || '/root/work').replace(/\/+$/, '') || '/root/work';

  // 1. Always index Mac local subdirectories into SQLite immediately
  let localDirs = [];
  try {
    localDirs = (await fsp.readdir(node.localWorkDir, { withFileTypes: true }))
      .filter((e) => e.isDirectory() && isProjectDirName(e.name))
      .map((e) => e.name);
  } catch {}
  inDbTransaction(() => {
    upsertProjectInSqlite(node, remoteRoot, `${node.localWorkAlias} (主工作区)`, 0);
    for (const name of localDirs) upsertProjectInSqlite(node, `${remoteRoot}/${name}`, name, 0);
  });

  if (!(node.enabled && node.sshHost)) {
    stmtUpsertNodeStatus.run(node.id, 0, 0);
    return false;
  }

  // 2. Remote folders and .jsonl sessions over the node's shared background SSH connection. The node keeps a
  //    cache of what it parsed and answers {"unchanged": true} when nothing changed since our last scan.
  const st = scanStateFor(node.id);
  const fpKey = `${node.sshHost}|${remoteRoot}`;
  st.lastAttemptAt = Date.now();
  const r = await runCmd('ssh', [
    ...sshArgsFor(node, { mux: true }),
    '-o', 'ConnectTimeout=4',
    '-o', 'ClearAllForwardings=yes',
    node.sshHost,
    remoteScanCommand(remoteRoot, st.fpKey === fpKey ? st.fp : ''),
  ], SCAN_SSH_TIMEOUT_MS);

  if (!loadNodes().some((n) => n.id === node.id)) return false;

  let parsed = null;
  if (r.exitCode === 0 && r.stdout.trim()) {
    try { parsed = JSON.parse(r.stdout.trim().split('\n').pop()); } catch {}
  }
  if (!parsed || !parsed.ok || (!parsed.unchanged && !Array.isArray(parsed.folders))) {
    // Note: on SSH timeout/failure, we ONLY mark online=0; we NEVER delete or clear existing projects/sessions in SQLite!
    st.fails += 1;
    st.lastFailAt = Date.now();
    stmtUpsertNodeStatus.run(node.id, 0, 0);
    return false;
  }
  const now = Date.now();
  st.fails = 0;
  st.lastOkAt = now;
  st.lastMs = Number(parsed.ms) || 0;
  st.partial = Number(parsed.partial) || 0;

  const resolvedRoot = parsed.resolvedWorkRoot || remoteRoot;
  if (parsed.resolvedWorkRoot && parsed.resolvedWorkRoot !== node.remoteWorkDir) {
    const oldRoot = node.remoteWorkDir;
    node.remoteWorkDir = parsed.resolvedWorkRoot;
    const allNodes = loadNodes();
    const target = allNodes.find((x) => x.id === node.id);
    if (target) {
      target.remoteWorkDir = parsed.resolvedWorkRoot;
      saveNodes(allNodes);
    }
    try {
      workbenchDb.prepare('DELETE FROM projects WHERE key = ?').run(`${node.id}::${oldRoot}`);
    } catch {}
  }

  if (parsed.unchanged) {
    stmtUpsertNodeStatus.run(node.id, 1, now);
    return true;
  }

  inDbTransaction(() => {
    for (const f of parsed.folders) {
      const fPath = normalizeToTopProjectPath(node, f.path);
      upsertProjectInSqlite(node, fPath, f.name, 0);
      for (const s of (f.sessions || [])) {
        const customTitle = customTitles[s.id] || '';
        // TAKT rename > /rename > /resume name (ai-title) > summary > first prompt, see session-scan.js
        const finalTitle = sessionScan.chooseSessionTitle({ ...s, renamed: customTitle });
        stmtUpsertSessionFromScan.run(
          s.id,
          node.id,
          fPath,
          finalTitle,
          customTitle,
          s.lastPrompt || '',
          Number(s.turns || 1),
          Number(s.sizeBytes || 0),
          Number(s.updatedAt || now)
        );
      }
    }
    // Sessions that turned out to be headless runs (title generators, scripted checks) leave the sidebar
    for (const sid of (Array.isArray(parsed.skipped) ? parsed.skipped : [])) {
      stmtDeleteScannedSession.run(node.id, String(sid));
    }
    stmtUpsertNodeStatus.run(node.id, 1, now);
  });
  st.fp = String(parsed.fingerprint || '');
  st.fpKey = `${node.sshHost}|${resolvedRoot}`;
  return true;
}

// One scan per node at a time; scanNode(id, { fresh: true }) wants a result that started after the call
const scanNode = sessionScan.createSingleFlight(async (nodeId) => {
  const node = loadNodes().find((n) => n.id === nodeId);
  if (!node) return false;
  return syncSingleNodeToSqlite(node, loadCustomSessionTitles());
});

let lastSqliteSyncAt = 0;

async function syncAllNodesToSqlite({ fresh = false } = {}) {
  let ids = [];
  try { ids = loadNodes().map((n) => n.id); } catch {}
  await Promise.all(ids.map((id) => scanNode(id, { fresh }).catch(() => false)));
  lastSqliteSyncAt = Date.now();
}

// Whether the page is in front, in the background or closed, from the cadence of its /api/status polls
// (every 4 s in front, every 15 s otherwise)
const uiStatusPolls = [];
function noteUiStatusPoll() {
  uiStatusPolls.push(Date.now());
  if (uiStatusPolls.length > 4) uiStatusPolls.shift();
}
function currentUiMode() {
  return sessionScan.uiModeFrom(uiStatusPolls, Date.now());
}

// A finished turn: rescan that node soon (at most once per 15 s per node from this path)
const activityScanTimers = new Map();
const lastActivityScanAt = new Map();
function scanNodeAfterActivity(nodeId) {
  if (!nodeId || activityScanTimers.has(nodeId)) return;
  const delay = Math.max(4000, (lastActivityScanAt.get(nodeId) || 0) + 15000 - Date.now());
  activityScanTimers.set(nodeId, setTimeout(() => {
    activityScanTimers.delete(nodeId);
    lastActivityScanAt.set(nodeId, Date.now());
    scanNode(nodeId, { fresh: true }).catch(() => {});
  }, delay));
}

// Background scan: each node on its own clock, 15 s while the page is in front, 60 s in the background,
// 5 min when nobody looks; a failing node backs off (session-scan.js nextScanDelay)
function scanTick() {
  const mode = currentUiMode();
  const now = Date.now();
  let nodes = [];
  try { nodes = loadNodes(); } catch {}
  for (const n of nodes) {
    if (scanNode.running(n.id)) continue;
    const st = scanStateFor(n.id);
    if (now - st.lastAttemptAt < sessionScan.nextScanDelay({ mode, fails: st.fails })) continue;
    st.lastAttemptAt = now;
    scanNode(n.id).catch(() => {});
  }
}

function readTreeFromSqlite() {
  const nodes = loadNodes();
  const statusRows = workbenchDb.prepare('SELECT node_id, online, last_sync_at FROM node_status').all();
  const statusMap = new Map(statusRows.map((r) => [r.node_id, r]));

  // Ensure every node's local root & subdirs are present in SQLite (one transaction)
  try {
    inDbTransaction(() => {
      for (const n of nodes) {
        const remoteRoot = (n.remoteWorkDir || '/root/work').replace(/\/+$/, '') || '/root/work';
        upsertProjectInSqlite(n, remoteRoot, `${n.localWorkAlias} (主工作区)`, 0);
        try {
          const entries = fs.readdirSync(n.localWorkDir, { withFileTypes: true });
          for (const e of entries) {
            if (e.isDirectory() && isProjectDirName(e.name)) {
              upsertProjectInSqlite(n, `${remoteRoot}/${e.name}`, e.name, 0);
            }
          }
        } catch {}
      }
    });
  } catch {}

  const projectRows = workbenchDb.prepare(`
    SELECT key, node_id, path, local_path, name, pinned_visible, updated_at
    FROM projects
    WHERE deleted = 0
  `).all();

  const sessionRows = workbenchDb.prepare(`
    SELECT id, node_id, project_path, title, custom_title, last_prompt, turns, size_bytes, updated_at
    FROM sessions
    WHERE deleted = 0
    ORDER BY updated_at DESC
  `).all();

  const nodeMap = new Map(nodes.map((n) => [n.id, n]));
  const foldersByKey = new Map();

  for (const p of projectRows) {
    const node = nodeMap.get(p.node_id);
    if (!node) continue;
    const remoteRoot = (node.remoteWorkDir || '/root/work').replace(/\/+$/, '') || '/root/work';
    const st = statusMap.get(node.id);
    foldersByKey.set(p.key, {
      key: p.key,
      path: p.path,
      localPath: p.local_path,
      name: p.path === remoteRoot ? `${node.localWorkAlias} (主工作区)` : p.name,
      nodeId: node.id,
      nodeName: node.name,
      nodeBadge: node.badge,
      sshHost: node.sshHost || '',
      remoteWorkDir: remoteRoot,
      localWorkDir: node.localWorkDir,
      localWorkAlias: node.localWorkAlias,
      pinnedVisible: Boolean(p.pinned_visible),
      online: st ? Boolean(st.online) : false,
      sessions: [],
    });
  }

  for (const s of sessionRows) {
    const node = nodeMap.get(s.node_id);
    if (!node) continue;
    // Never-used sessions only carry a placeholder title: keep them out of the sidebar
    // (they show up as soon as the first prompt gives them a real title)
    if (!s.custom_title && isPlaceholderSessionTitle(s.title)) continue;
    const remoteRoot = (node.remoteWorkDir || '/root/work').replace(/\/+$/, '') || '/root/work';
    const fKey = `${node.id}::${s.project_path}`;
    if (!foldersByKey.has(fKey)) {
      const info = upsertProjectInSqlite(node, s.project_path, path.basename(s.project_path), 0);
      const st = statusMap.get(node.id);
      foldersByKey.set(fKey, {
        key: fKey,
        path: info.cleanPath,
        localPath: info.localPath,
        name: info.displayName,
        nodeId: node.id,
        nodeName: node.name,
        nodeBadge: node.badge,
        sshHost: node.sshHost || '',
        remoteWorkDir: remoteRoot,
        localWorkDir: node.localWorkDir,
        localWorkAlias: node.localWorkAlias,
        pinnedVisible: false,
        online: st ? Boolean(st.online) : false,
        sessions: [],
      });
    }
    const folder = foldersByKey.get(fKey);
    folder.sessions.push({
      id: s.id,
      title: s.custom_title || s.title,
      lastPrompt: s.last_prompt,
      cwd: s.project_path,
      updatedAt: s.updated_at,
      sizeBytes: s.size_bytes,
      turns: s.turns,
      existsOnDisk: true,
      nodeId: node.id,
      nodeName: node.name,
      nodeBadge: node.badge,
      sshHost: node.sshHost || '',
      localWorkDir: node.localWorkDir,
      localWorkAlias: node.localWorkAlias,
      localPath: folder.localPath,
    });
  }

  const allFolders = [];
  const nodeStates = nodes.map((n) => {
    const remoteRoot = (n.remoteWorkDir || '/root/work').replace(/\/+$/, '') || '/root/work';
    const nodeFolders = Array.from(foldersByKey.values())
      .filter((f) => f.nodeId === n.id)
      .sort((a, b) => {
        if (a.path === remoteRoot && b.path !== remoteRoot) return -1;
        if (b.path === remoteRoot && a.path !== remoteRoot) return 1;
        return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
      });
    for (const f of nodeFolders) allFolders.push(f);
    const st = statusMap.get(n.id);
    return {
      ...n,
      online: st ? Boolean(st.online) : false,
      lastSyncAt: st ? st.last_sync_at : 0,
      projectCount: nodeFolders.length,
      sessionCount: nodeFolders.reduce((acc, f) => acc + f.sessions.length, 0),
    };
  });

  return {
    ok: true,
    source: 'sqlite',
    dbPath: WORKBENCH_DB_FILE,
    nodes: nodeStates,
    folders: allFolders,
  };
}

// Background SQLite sync (adaptive per node, see scanTick)
setInterval(scanTick, 2000);
syncAllNodesToSqlite().catch(() => {});

// ============================================================================
// 2. Persistent Multi-Tab SSH Terminal Sessions (node-pty)
// ============================================================================
const activePtyTabs = new Map();

function getOrCreatePtyTab({ tabId, sessionId, title, cwd, resume, mode, nodeId, sshHost }) {
  if (activePtyTabs.has(tabId)) {
    const existing = activePtyTabs.get(tabId);
    if (!existing.exited) {
      if (title && title !== existing.title) existing.title = title;
      return existing;
    }
    activePtyTabs.delete(tabId);
  }

  const node = getNodeById(nodeId || sshHost);
  const remoteRoot = (node.remoteWorkDir || '/root/work').replace(/\/+$/, '') || '/root/work';
  const targetCwd = (cwd && String(cwd).startsWith('/')) ? String(cwd) : remoteRoot;
  const targetSshHost = sshHost || node.sshHost || '';
  const sid = sessionId || crypto.randomUUID();
  const isShell = mode === 'shell';
  registerSessionInSqlite({ id: sid, nodeId: node.id, cwd: targetCwd, title });

  const launcherScript = path.join(__dirname, 'native-ssh-session.sh');
  const requestedPtyCwd = node.localWorkDir || LOCAL_WORK_DIR;
  const routeArgsFile = targetSshHost && targetSshHost === node.sshHost ? routeSelector.argsFileFor(node) : '';
  const ptyProc = pty.spawn('/bin/bash', [launcherScript, String(tabId), targetCwd, targetSshHost, routeArgsFile], {
    name: 'xterm-256color',
    cols: 120,
    rows: 36,
    cwd: fs.existsSync(requestedPtyCwd) ? requestedPtyCwd : BASE_TAKT_DIR,
    env: {
      ...process.env,
      TERM: 'xterm-256color',
      COLORTERM: 'truecolor',
      LANG: 'en_US.UTF-8',
      PATH: `/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:${process.env.PATH || ''}`,
    },
  });

  const tabObj = {
    tabId,
    sessionId: sid,
    title: title || (isShell ? `终端 (${path.basename(targetCwd)})` : `对话 ${sid.slice(0, 8)}`),
    cwd: targetCwd,
    nodeId: node.id,
    nodeName: node.name,
    nodeBadge: node.badge,
    sshHost: targetSshHost,
    localWorkDir: node.localWorkDir,
    localWorkAlias: node.localWorkAlias,
    mode: isShell ? 'shell' : 'claude',
    createdAt: Date.now(),
    ptyProc,
    clients: new Set(),
    scrollback: [],
    scrollbackBytes: 0,
    exited: false,
    exitCode: null,
  };

  const MAX_SCROLLBACK_BYTES = 256 * 1024;

  ptyProc.onData((chunk) => {
    tabObj.scrollback.push(chunk);
    tabObj.scrollbackBytes += Buffer.byteLength(chunk, 'utf8');
    while (tabObj.scrollbackBytes > MAX_SCROLLBACK_BYTES && tabObj.scrollback.length > 1) {
      const removed = tabObj.scrollback.shift();
      tabObj.scrollbackBytes -= Buffer.byteLength(removed, 'utf8');
    }

    const msg = JSON.stringify({ type: 'output', tabId, data: chunk });
    for (const ws of tabObj.clients) {
      if (ws.readyState === 1) {
        try { ws.send(msg); } catch {}
      }
    }
  });

  ptyProc.onExit(({ exitCode, signal }) => {
    tabObj.exited = true;
    tabObj.exitCode = exitCode;
    const msg = JSON.stringify({ type: 'exit', tabId, exitCode, signal });
    for (const ws of tabObj.clients) {
      if (ws.readyState === 1) {
        try { ws.send(msg); } catch {}
      }
    }
    // the tab may have been closed and reopened meanwhile: never drop its replacement from the map
    if (activePtyTabs.get(tabId) === tabObj) activePtyTabs.delete(tabId);
  });
  // node-pty rethrows read errors other than EIO unless someone listens
  try {
    if (typeof ptyProc.on === 'function') ptyProc.on('error', (err) => logServerError(`pty ${tabId}`, err));
  } catch {}

  activePtyTabs.set(tabId, tabObj);
  return tabObj;
}

function sanitizeTmuxSessionId(tabId) {
  const alias = tmuxAliases.get(tabId);
  if (alias) return alias;
  const safe = String(tabId || 'default').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 28) || 'main';
  return `takt_${safe}`;
}

function closePtyTab(tabId, explicitNodeId) {
  const tab = activePtyTabs.get(tabId);
  const node = getNodeById(explicitNodeId || (tab && tab.nodeId));
  const targetHost = (tab && tab.sshHost) || (node && node.sshHost) || '';
  const tmuxSess = sanitizeTmuxSessionId(tabId);
  tmuxAliases.delete(tabId);
  chatHub.closeTab(tabId, (node && node.id) || explicitNodeId || '');
  if (targetHost) {
    runCmd('ssh', [
      ...sshArgsFor(node && node.sshHost === targetHost ? node : targetHost, { mux: true }),
      '-o', 'ConnectTimeout=3',
      '-o', 'ClearAllForwardings=yes',
      targetHost,
      `tmux kill-session -t ${shSingleQuote(tmuxSess)} >/dev/null 2>&1 || true`,
    ], 4000).catch(() => {});
  }

  if (!tab) return false;
  activePtyTabs.delete(tabId);
  try {
    tab.ptyProc.kill();
  } catch {}
  for (const ws of tab.clients) {
    try { ws.close(); } catch {}
  }
  tab.clients.clear();
  return true;
}

// ============================================================================
// 3. Multi-Node Session File Browser & Preview Helpers (Mac Local Path Priority)
// ============================================================================
// "<WORKSPACE_LINK_DIR>/<alias>" path of a node's local work dir, or '' when no link dir is configured
function nodeDocAliasBase(node) {
  return WORKSPACE_LINK_DIR ? path.join(WORKSPACE_LINK_DIR, (node && node.localWorkAlias) || 'work') : '';
}

function inferNodeFromPathOrId(inputPath = '', nodeId = '') {
  const nodes = loadNodes();
  const raw = String(inputPath || '').trim();
  // First check if raw path explicitly starts with a node's localWorkDir (sort longest first so work2 matches before work!)
  const sortedByLocalLen = [...nodes].sort((a, b) => (b.localWorkDir || '').length - (a.localWorkDir || '').length);
  for (const n of sortedByLocalLen) {
    if (n.localWorkDir && (raw === n.localWorkDir || raw.startsWith(n.localWorkDir + '/'))) {
      return n;
    }
    const docAliasDir = nodeDocAliasBase(n);
    if (docAliasDir && (raw === docAliasDir || raw.startsWith(docAliasDir + '/'))) {
      return n;
    }
  }
  if (nodeId) {
    const byId = nodes.find((n) => n.id === nodeId || n.sshHost === nodeId || n.localWorkAlias === nodeId);
    if (byId) return byId;
  }
  return nodes[0];
}

function mapRemoteCwdToLocal(remoteCwd = '/root/work', nodeId = '') {
  const node = inferNodeFromPathOrId(remoteCwd, nodeId);
  const localBase = node.localWorkDir || LOCAL_WORK_DIR;
  const remoteBase = (node.remoteWorkDir || '/root/work').replace(/\/+$/, '') || '/root/work';
  const docAliasBase = nodeDocAliasBase(node);

  const clean = String(remoteCwd || remoteBase).trim().replace(/\/+$/, '') || remoteBase;
  if (clean === localBase || clean === remoteBase || (docAliasBase && clean === docAliasBase)) {
    return localBase;
  }
  if (clean.startsWith(localBase + '/')) {
    const resolved = path.resolve(clean);
    if (resolved.startsWith(localBase)) return resolved;
  }
  if (docAliasBase && clean.startsWith(docAliasBase + '/')) {
    const rel = clean.slice(docAliasBase.length + 1);
    const resolved = path.resolve(localBase, rel);
    if (resolved.startsWith(localBase)) return resolved;
  }
  if (clean.startsWith(remoteBase + '/')) {
    const rel = clean.slice(remoteBase.length + 1);
    const resolved = path.resolve(localBase, rel);
    if (resolved.startsWith(localBase)) return resolved;
  }
  if (clean.startsWith('/root/work/')) {
    const rel = clean.slice('/root/work/'.length);
    const resolved = path.resolve(localBase, rel);
    if (resolved.startsWith(localBase)) return resolved;
  }
  return localBase;
}

function mapAnyCwdToRemote(inputCwd = '/root/work', nodeId = '') {
  const node = inferNodeFromPathOrId(inputCwd, nodeId);
  const localBase = node.localWorkDir || LOCAL_WORK_DIR;
  const remoteBase = (node.remoteWorkDir || '/root/work').replace(/\/+$/, '') || '/root/work';
  const localDir = mapRemoteCwdToLocal(inputCwd, node.id);
  const rel = path.relative(localBase, localDir).split(path.sep).join('/');
  return rel ? `${remoteBase}/${rel}` : remoteBase;
}

function cwdMapsToLocal(cwd, node) {
  const clean = String(cwd || '').trim().replace(/\/+$/, '');
  if (!clean || !clean.startsWith('/')) return true;
  const localBase = node.localWorkDir || LOCAL_WORK_DIR;
  const remoteBase = (node.remoteWorkDir || '/root/work').replace(/\/+$/, '') || '/root/work';
  const docAliasBase = nodeDocAliasBase(node);
  return [localBase, remoteBase, docAliasBase, '/root/work'].filter(Boolean).some((b) => clean === b || clean.startsWith(`${b}/`));
}

function resolveAnyFilePathToLocalAndRemote(inputPath, sessionCwd = '/root/work', nodeId = '') {
  let raw = String(inputPath || '').trim();
  raw = raw.replace(/^['"`]+|['"`]+$/g, '');
  const lineMatch = raw.match(/^(.*?\.[a-zA-Z0-9_-]+):(\d+)(?::\d+)?$/);
  let lineNum = null;
  if (lineMatch) {
    raw = lineMatch[1];
    lineNum = Number(lineMatch[2]);
  }

  const node = inferNodeFromPathOrId(raw || sessionCwd, nodeId);
  if (ON_SERVER) {
    // the copy of a work folder on a computer, as conversations name it: the same file on the machine
    const copy = /^(?:~|\/(?:Users|home)\/[^/]+|\/root)\/\.takt-ai\/([\w-]+)(\/.*)?$/.exec(raw);
    const of = copy && loadNodes().find((n) => n.localWorkAlias === copy[1]);
    if (of) return { localPath: '', remotePath: placeOnNode(rootOf(of) + (copy[2] || ''), '', of), lineNum, node: of };
    return { localPath: '', remotePath: placeOnNode(raw, sessionCwd, node), lineNum, node };
  }
  const localBase = node.localWorkDir || LOCAL_WORK_DIR;
  const remoteBase = (node.remoteWorkDir || '/root/work').replace(/\/+$/, '') || '/root/work';
  const docAliasBase = nodeDocAliasBase(node);

  let remotePath = '';
  let localPath = '';

  if (raw === localBase || raw.startsWith(localBase + '/')) {
    localPath = path.resolve(raw);
    const rel = localPath.slice(localBase.length).replace(/^\/+/, '');
    remotePath = rel ? `${remoteBase}/${rel}` : remoteBase;
  } else if (docAliasBase && (raw === docAliasBase || raw.startsWith(docAliasBase + '/'))) {
    const rel = raw.slice(docAliasBase.length).replace(/^\/+/, '');
    localPath = path.resolve(localBase, rel);
    remotePath = rel ? `${remoteBase}/${rel}` : remoteBase;
  } else if (raw === remoteBase || raw.startsWith(remoteBase + '/')) {
    remotePath = path.posix.normalize(raw);
    const rel = remotePath.slice(remoteBase.length).replace(/^\/+/, '');
    localPath = path.resolve(localBase, rel);
  } else if (raw.startsWith('/root/work')) {
    const rel = raw.slice('/root/work'.length).replace(/^\/+/, '');
    localPath = path.resolve(localBase, rel);
    remotePath = rel ? `${remoteBase}/${rel}` : remoteBase;
  } else if (raw.startsWith(`${HOME_DIR}/`) && !remoteBase.startsWith(`${HOME_DIR}/`)) {
    // A file in this machine's home folder (unless the node's work dir uses the same home path, e.g. /root)
    localPath = path.resolve(raw);
    remotePath = localPath;
  } else if (raw.startsWith('/')) {
    remotePath = path.posix.normalize(raw);
    localPath = '';
  } else if (raw === '~' || raw.startsWith('~/')) {
    remotePath = raw; // node home: only reachable over SSH
    localPath = '';
  } else if (!cwdMapsToLocal(sessionCwd, node)) {
    // Session runs outside the synced work dir: the file only exists on the node
    remotePath = path.posix.normalize(path.posix.join(String(sessionCwd).trim(), raw));
    localPath = '';
  } else {
    const baseLocal = mapRemoteCwdToLocal(sessionCwd, node.id);
    localPath = path.resolve(baseLocal, raw);
    if (localPath.startsWith(localBase)) {
      const rel = localPath.slice(localBase.length).replace(/^\/+/, '');
      remotePath = rel ? `${remoteBase}/${rel}` : remoteBase;
    } else {
      const baseRemote = mapAnyCwdToRemote(sessionCwd, node.id);
      remotePath = path.posix.normalize(path.posix.join(baseRemote, raw));
    }
  }

  return { localPath, remotePath, lineNum, node };
}

// ---- Shared recursive directory watchers for the live file tree (one fs.watch per root, ref-counted) ----
const FILE_WATCH_IGNORE = /(^|[\\/])(\.git|node_modules|__pycache__|\.DS_Store|\.stfolder|\.stversions|dist|build|\.next|\.st[^\\/]*)([\\/]|$)/;
const fileWatchers = new Map(); // localRoot -> { watcher, subs:Set<fn>, timer }
function subscribeFileChanges(localRoot, cb) {
  if (!localRoot) return null;
  let entry = fileWatchers.get(localRoot);
  if (!entry) {
    let watcher;
    try {
      entry = { watcher: null, subs: new Set(), timer: null };
      const fire = () => {
        if (entry.timer) return;
        entry.timer = setTimeout(() => { entry.timer = null; entry.subs.forEach((fn) => { try { fn(); } catch {} }); }, 250);
      };
      watcher = fs.watch(localRoot, { recursive: true }, (_evt, filename) => {
        if (filename && FILE_WATCH_IGNORE.test(String(filename))) return;
        fire();
      });
      watcher.on('error', () => {});
      entry.watcher = watcher;
    } catch {
      return null;
    }
    fileWatchers.set(localRoot, entry);
  }
  entry.subs.add(cb);
  return () => {
    entry.subs.delete(cb);
    if (entry.subs.size === 0) {
      try { entry.watcher.close(); } catch {}
      if (entry.timer) clearTimeout(entry.timer);
      if (fileWatchers.get(localRoot) === entry) fileWatchers.delete(localRoot);
    }
  };
}

async function buildFileTree(localRoot, remoteRoot, node, maxDepth = 4) {
  const IGNORE = new Set(['.git', 'node_modules', '__pycache__', '.DS_Store', '.stfolder', '.stversions', 'dist', 'build', '.next']);
  const localBase = (node && node.localWorkDir) || LOCAL_WORK_DIR;
  const remoteBase = ((node && node.remoteWorkDir) || '/root/work').replace(/\/+$/, '') || '/root/work';

  async function walkLocal(dir, depth) {
    if (depth > maxDepth) return [];
    let entries = [];
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return [];
    }
    const items = [];
    for (const e of entries) {
      if (IGNORE.has(e.name) || e.name.startsWith('.st')) continue;
      const fullLocal = path.join(dir, e.name);
      const relFromWork = path.relative(localBase, fullLocal).split(path.sep).join('/');
      const fullRemote = relFromWork ? `${remoteBase}/${relFromWork}` : remoteBase;
      const relFromProject = path.relative(localRoot, fullLocal).split(path.sep).join('/');

      try {
        const st = await fsp.stat(fullLocal);
        if (e.isDirectory()) {
          const children = await walkLocal(fullLocal, depth + 1);
          items.push({
            name: e.name,
            type: 'dir',
            path: fullLocal,
            localPath: fullLocal,
            remotePath: fullRemote,
            relPath: relFromProject,
            mtime: Math.round(st.mtimeMs),
            children,
          });
        } else if (e.isFile()) {
          items.push({
            name: e.name,
            type: 'file',
            path: fullLocal,
            localPath: fullLocal,
            remotePath: fullRemote,
            relPath: relFromProject,
            size: st.size,
            mtime: Math.round(st.mtimeMs),
            ext: path.extname(e.name).toLowerCase(),
          });
        }
      } catch {}
    }
    items.sort((a, b) => {
      if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
      return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
    });
    return items;
  }

  try {
    await fsp.mkdir(localRoot, { recursive: true });
  } catch {}
  const tree = await walkLocal(localRoot, 1);
  return {
    ok: true,
    nodeId: node.id,
    nodeBadge: node.badge,
    nodeName: node.name,
    localWorkAlias: node.localWorkAlias,
    root: localRoot,
    localRoot,
    remoteRoot: mapAnyCwdToRemote(remoteRoot, node.id),
    items: tree,
    source: 'mac-local',
  };
}

const MIME_MAP = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.bmp': 'image/bmp',
  '.pdf': 'application/pdf',
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.py': 'text/plain; charset=utf-8',
  '.sh': 'text/plain; charset=utf-8',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.stl': 'model/stl',
  '.obj': 'text/plain; charset=utf-8',
};

// ============================================================================
// 4. Bottom Status Bar Aggregator (Multi-Node SSH + Tailscale + MCP + Syncthing)
// ============================================================================
// Local Tailscale address: utun interfaces are free to read; the CLI is asked at most once a minute
let localTailscaleCache = { at: 0, ok: false, ip: '' };
async function localTailscaleState() {
  try {
    for (const [ifName, addrs] of Object.entries(os.networkInterfaces())) {
      if (!ifName.startsWith('utun') || !Array.isArray(addrs)) continue;
      const v4 = addrs.find((a) => a.family === 'IPv4' && /^100\.\d+\.\d+\.\d+$/.test(a.address));
      if (v4) return { ok: true, ip: v4.address };
    }
  } catch {}
  if (Date.now() - localTailscaleCache.at < 60000) return localTailscaleCache;
  localTailscaleCache = { at: Date.now(), ok: false, ip: '' };
  try {
    const tsBin = fs.existsSync('/Applications/Tailscale.app/Contents/MacOS/Tailscale')
      ? '/Applications/Tailscale.app/Contents/MacOS/Tailscale'
      : 'tailscale';
    const tsRes = await runCmd(tsBin, ['ip', '-4'], 1500);
    const candidate = (tsRes.stdout || '')
      .split('\n')
      .map((l) => l.trim())
      .find((l) => /^100\.\d+\.\d+\.\d+$/.test(l));
    if (candidate) localTailscaleCache = { at: Date.now(), ok: true, ip: candidate };
  } catch {}
  return localTailscaleCache;
}

// The computers that use this TAKT report what they offer (hub-client.js); empty where TAKT runs on the computer itself
const computers = createComputers({ file: ON_SERVER ? path.join(BASE_TAKT_DIR, 'computers.json') : '' });

// a machine sees for itself whether the tools of a computer reach it: their tunnel ends on its own loopback
async function toolsHere() {
  const answers = (port, at) => fetch(`http://127.0.0.1:${port}${at}`, { signal: AbortSignal.timeout(1500) }).then((r) => { r.body?.cancel(); return r.ok; }, () => false);
  const [mcp, eda] = await Promise.all([answers(MCP_PORT, '/health'), answers(EDA_PORT, '/health')]);
  if (!mcp) return null;
  const now = Date.now();
  const node = { mcpOk: true, tunnel: 'ok', online: true, edaOk: eda, probedAt: now };
  return { updatedAt: now, nodesStatus: Object.fromEntries(loadNodes().map((n) => [n.id, node])), mcpStatus: { edaBridgeOk: eda } };
}

async function fetchMcpStatus(timeoutMs = 2000) {
  if (ON_SERVER) {
    const data = MACHINE ? await toolsHere() : computers.status();
    mcpStatusCache = { at: data ? Date.now() : 0, data };
    return data;
  }
  try {
    const res = await fetch(`${MCP_URL}/system-status`, { signal: AbortSignal.timeout(timeoutMs) });
    if (res.ok) {
      const data = await res.json();
      mcpStatusCache = { at: Date.now(), data };
      return data;
    }
  } catch {}
  return null;
}

function safeRouteSnapshot() {
  try { return routeSelector.snapshot(); } catch { return null; }
}

/**
 * Is the node reachable over SSH, from the workbench's own signals (session-scan.js decideNodeOnline): the
 * sidebar scan, the route selector's probe of the current route and, when the MCP server answers, its probe.
 * null = no fresh signal at all.
 */
function nodeOnlineFor(node, { routeSnap = null, mcpData = null, now = Date.now() } = {}) {
  const scan = nodeScanState.get(node.id) || null;
  const rEntry = routeSnap && Array.isArray(routeSnap.nodes) ? routeSnap.nodes.find((x) => x.nodeId === node.id) : null;
  const cur = rEntry && Array.isArray(rEntry.candidates) ? rEntry.candidates.find((c) => c.current) : null;
  const route = cur && cur.lastAt ? { lastAt: cur.lastAt, ok: cur.lastOk, consecFails: cur.consecFails } : null;
  const m = mcpData && mcpData.nodesStatus ? mcpData.nodesStatus[node.id] : null;
  const mcp = m ? { at: Number(m.probedAt || mcpData.updatedAt || 0), online: Boolean(m.online) } : null;
  let fallback = null;
  try {
    const row = workbenchDb.prepare('SELECT online FROM node_status WHERE node_id = ?').get(node.id);
    if (row) fallback = Number(row.online) === 1;
  } catch {}
  return sessionScan.decideNodeOnline({ scan, route, mcp, now, fallback });
}

// Same answer for the background loops (session reaper, usage probe): unknown counts as reachable
function isNodeReachable(nodeId) {
  try {
    const node = loadNodes().find((n) => n.id === nodeId);
    if (!node) return true;
    const mcpData = Date.now() - mcpStatusCache.at < 60000 ? mcpStatusCache.data : null;
    const v = nodeOnlineFor(node, { routeSnap: safeRouteSnapshot(), mcpData });
    return v === null ? true : v;
  } catch {
    return true;
  }
}

async function getCombinedSystemStatus() {
  const [mcpData, localTs] = await Promise.all([fetchMcpStatus(), localTailscaleState()]);
  const now = Date.now();
  const routeSnap = safeRouteSnapshot();
  const mcpNodes = (mcpData && mcpData.nodesStatus) || {};

  // One entry per enabled node; reachability is the workbench's own, MCP data only adds the MCP fields
  const nodesStatus = {};
  for (const n of loadNodes().filter((x) => x.enabled !== false && x.sshHost)) {
    const m = mcpNodes[n.id] || null;
    const online = nodeOnlineFor(n, { routeSnap, mcpData, now }) === true;
    const rEntry = routeSnap && Array.isArray(routeSnap.nodes) ? routeSnap.nodes.find((x) => x.nodeId === n.id) : null;
    const cur = rEntry && Array.isArray(rEntry.candidates) ? rEntry.candidates.find((c) => c.current) : null;
    const tunnel = m ? String(m.tunnel || (m.mcpOk ? 'ok' : 'unknown')) : 'unknown';
    const healing = Boolean(m && m.healing);
    nodesStatus[n.id] = {
      id: n.id,
      name: n.name || n.id,
      badge: n.badge || n.id,
      sshHost: n.sshHost,
      online,
      // MCP tunnel of this node: null while the MCP server has no answer for it
      mcpOk: m ? (m.mcpOk == null ? null : Boolean(m.mcpOk)) : null,
      tunnel,
      healing,
      // a heal can help: the tunnel failed (settled, not one slow ping) and the node itself is reachable
      needsHeal: Boolean(online && m && m.needsHeal && !healing),
      lastHealAt: (m && m.lastHealAt) || 0,
      edaOk: Boolean(m && m.edaOk),
      egressIp: (m && m.egressIp) || '',
      processCount: Number((m && m.processCount) || 0),
      // TCP connect time of the current route (route selector), else the MCP probe's estimate
      pingMs: cur && cur.p50 != null ? cur.p50 : (m && m.pingMs != null ? m.pingMs : null),
      tailscaleOk: Boolean(m && m.tailscaleOk),
      tailscaleIp: (m && m.tailscaleIp) || '',
      lastScanAt: (nodeScanState.get(n.id) || {}).lastOkAt || 0,
    };
  }
  const nodeEntries = Object.values(nodesStatus);
  const onlineNodeEntries = nodeEntries.filter((n) => n.online);
  const anyNodeOnline = onlineNodeEntries.length > 0;
  const anyMcpOk = nodeEntries.some((n) => n.mcpOk === true);
  const failedHosts = onlineNodeEntries.filter((n) => n.mcpOk === false).map((n) => n.sshHost || n.id);
  const healthyHosts = nodeEntries.filter((n) => n.mcpOk === true).map((n) => n.sshHost || n.id);
  const totalCliProcs = nodeEntries.reduce((acc, n) => acc + n.processCount, 0) || (mcpData?.remoteCli?.processCount ?? activePtyTabs.size);
  const pings = onlineNodeEntries.map((n) => n.pingMs).filter((v) => Number.isFinite(v));
  const bestPing = pings.length ? Math.min(...pings) : null;
  const activeHostSummary = onlineNodeEntries.length > 0
    ? onlineNodeEntries.map((n) => n.sshHost).join('+')
    : ((nodeEntries[0] || loadNodes()[0] || {}).sshHost || '');
  const firstOnlineWithMcp = onlineNodeEntries.find((n) => n.egressIp || n.tailscaleOk) || null;
  const egressIp = (firstOnlineWithMcp && firstOnlineWithMcp.egressIp) || mcpData?.remoteCli?.egressIp || '';
  const remoteTailscaleOk = Boolean((firstOnlineWithMcp && firstOnlineWithMcp.tailscaleOk) || mcpData?.remoteCli?.tailscaleOk);
  const remoteTailscaleIp = (firstOnlineWithMcp && firstOnlineWithMcp.tailscaleIp) || mcpData?.remoteCli?.tailscaleIp || '';

  return {
    ok: true,
    ssh: {
      online: anyNodeOnline,
      host: activeHostSummary,
      egressIp,
      pingMs: bestPing,
      remoteCliProcesses: totalCliProcs,
      activeWorkbenchTabs: activePtyTabs.size,
      onlineNodesCount: onlineNodeEntries.length,
      totalNodesCount: nodeEntries.length || 1,
    },
    nodesStatus,
    // nodes whose MCP tunnel should be healed (POST /api/heal?nodes=...)
    healNodes: nodeEntries.filter((n) => n.needsHeal).map((n) => n.id),
    tailscale: {
      ok: remoteTailscaleOk || localTs.ok,
      remoteDaemonActive: remoteTailscaleOk,
      remoteIp: remoteTailscaleIp,
      localIp: localTs.ip,
    },
    mcp: {
      ok: anyMcpOk,
      localHttpOk: Boolean(mcpData),
      remoteTunnelOk: anyMcpOk,
      edaBridgeOk: Boolean(mcpData?.mcpStatus?.edaBridgeOk),
      tools: mcpData?.mcpStatus?.tools || 23,
      failedHosts,
      healthyHosts,
    },
    syncthing: {
      ok: Boolean(mcpData?.diskSync?.connected) || (mcpData?.diskSync?.inSyncFiles > 0),
      connected: Boolean(mcpData?.diskSync?.connected),
      state: mcpData?.diskSync?.state || 'idle',
      inSyncFiles: mcpData?.diskSync?.inSyncFiles || 0,
      globalFiles: mcpData?.diskSync?.globalFiles || 0,
      needFiles: mcpData?.diskSync?.needFiles || 0,
      needBytes: mcpData?.diskSync?.needBytes || 0,
    },
    healing: Boolean(mcpData?.healing),
    ...(ON_SERVER ? { computers: computers.list() } : {}),
    // current SSH route + p50 per node id: { route, label, p50, relayed, mode }
    routes: routeSelector.statusMap(),
    timestamp: now,
  };
}

// ============================================================================
// 4B. Remote helpers for inline chat images & Claude OAuth meta + ChatHub WebSocket
// ============================================================================
const DOCKTERM_REMOTE_PY = String.raw`
import os, sys, json, glob, base64

cfg = json.loads(base64.b64decode(CFG_B64).decode("utf-8"))
mode = cfg.get("mode", "meta")
home = os.path.expanduser("~")
proj_root = os.path.join(home, ".claude", "projects")
proj_root_real = os.path.realpath(proj_root)

def out(obj):
    sys.stdout.write(json.dumps(obj))
    sys.stdout.flush()

def queued_prompt(obj):
    a = obj.get("attachment") if isinstance(obj.get("attachment"), dict) else {}
    if a.get("type") != "queued_command" or a.get("commandMode", "prompt") != "prompt" or a.get("isMeta"):
        return None
    origin = a.get("origin") if isinstance(a.get("origin"), dict) else {}
    if origin.get("kind") != "human" and not a.get("humanTurn"):
        return None
    p = a.get("prompt")
    return p if isinstance(p, (str, list)) else None

def iter_images(content):
    found = []
    if isinstance(content, list):
        for b in content:
            if not isinstance(b, dict):
                continue
            if b.get("type") == "image":
                found.append(b)
            elif b.get("type") == "tool_result" and isinstance(b.get("content"), list):
                for ib in b["content"]:
                    if isinstance(ib, dict) and ib.get("type") == "image":
                        found.append(ib)
    return found

def safe_jsonl(p):
    if not p:
        return ""
    real = os.path.realpath(p)
    if not real.startswith(proj_root_real + os.sep) or not real.endswith(".jsonl") or not os.path.isfile(real):
        return ""
    return real

if mode == "image":
    fp = safe_jsonl(cfg.get("path", ""))
    off = int(cfg.get("off", -1))
    idx = int(cfg.get("idx", -1))
    if not fp or off < 0 or idx < 0:
        out({"error": "bad-ref"})
        sys.exit(0)
    with open(fp, "rb") as f:
        f.seek(off)
        line = f.readline()
    try:
        obj = json.loads(line.decode("utf-8", "ignore"))
    except Exception:
        obj = None
    if not isinstance(obj, dict) or (cfg.get("uuid") and obj.get("uuid") != cfg.get("uuid")):
        out({"error": "moved"})
        sys.exit(0)
    msg = obj.get("message") if isinstance(obj.get("message"), dict) else {}
    imgs = iter_images(queued_prompt(obj) if obj.get("type") == "attachment" else msg.get("content"))
    src = imgs[idx].get("source") if idx < len(imgs) and isinstance(imgs[idx].get("source"), dict) else {}
    if src.get("type") != "base64" or not isinstance(src.get("data"), str):
        out({"error": "not-inline"})
        sys.exit(0)
    out({"mediaType": src.get("media_type") or "image/png", "data": src["data"]})
    sys.exit(0)

if mode == "meta":
    want = set(cfg.get("parts") or [])
    res = {}
    try:
        with open(os.path.join(home, ".claude.json")) as f:
            cj = json.load(f)
        if not isinstance(cj, dict):
            cj = {}
    except Exception:
        cj = {}
    acct = cj.get("oauthAccount") if isinstance(cj.get("oauthAccount"), dict) else {}
    res["plan"] = acct.get("billingType") or acct.get("subscriptionType") or ""

    if "usage" in want:
        u = None
        src = ""
        err = ""
        fetched = 0
        cu = cj.get("cachedUsageUtilization") if isinstance(cj.get("cachedUsageUtilization"), dict) else {}
        if isinstance(cu.get("utilization"), dict):
            u = cu["utilization"]
            src = "cache"
            fetched = cu.get("fetchedAtMs") or 0
        def pick(key):
            v = u.get(key) if isinstance(u, dict) else None
            if isinstance(v, dict) and v.get("utilization") is not None:
                return {"pct": v.get("utilization"), "resetsAt": v.get("resets_at")}
            return None
        res["usage"] = {
            "fiveHour": pick("five_hour"),
            "week": pick("seven_day"),
            "weekOpus": pick("seven_day_opus"),
            "weekSonnet": pick("seven_day_sonnet"),
            "source": src,
            "fetchedAt": fetched,
        } if isinstance(u, dict) else None
        res["usageError"] = err if res["usage"] else "no-cache"

    if "models" in want:
        known = cj.get("additionalModelCostsCache")
        res["modelIds"] = [k for k in known if isinstance(k, str)][:200] if isinstance(known, dict) else []
        extra = cj.get("additionalModelOptionsCache")
        res["extraModels"] = [
            {"id": o.get("value"), "name": o.get("label") or o.get("value"), "description": o.get("description") or ""}
            for o in (extra if isinstance(extra, list) else []) if isinstance(o, dict) and isinstance(o.get("value"), str)
        ]

    if "commands" in want:
        cmds = []
        seen = set()
        cwd_ = (cfg.get("cwd") or home).rstrip("/") or "/"
        def scan_md(path_, default_name):
            name = default_name
            desc = ""
            try:
                with open(path_, "r", encoding="utf-8", errors="ignore") as f:
                    lines = [f.readline() for _ in range(40)]
                if lines and lines[0].strip() == "---":
                    for ln in lines[1:]:
                        s = ln.strip()
                        if s == "---":
                            break
                        if s.startswith("name:") and s[5:].strip():
                            name = s[5:].strip().strip("\"'")
                        elif s.startswith("description:") and s[12:].strip():
                            desc = s[12:].strip().strip("\"'")
                if not desc:
                    for ln in lines:
                        s = ln.strip()
                        if s and not s.startswith("#") and s != "---" and not s.startswith("name:") and not s.startswith("description:"):
                            desc = s[:120]
                            break
            except Exception:
                pass
            if name and name not in seen:
                seen.add(name)
                cmds.append({"name": name, "description": desc})

        for base in (os.path.join(cwd_, ".claude"), os.path.join(home, ".claude")):
            for p in sorted(glob.glob(os.path.join(base, "commands", "*.md"))):
                scan_md(p, os.path.splitext(os.path.basename(p))[0])
            for p in sorted(glob.glob(os.path.join(base, "skills", "*", "SKILL.md"))):
                scan_md(p, os.path.basename(os.path.dirname(p)))
        res["commands"] = cmds

    if "current" in want:
        merged = {}
        cwd_ = (cfg.get("cwd") or home).rstrip("/") or "/"
        for p in (os.path.join(home, ".claude", "settings.json"),
                  os.path.join(cwd_, ".claude", "settings.json"),
                  os.path.join(cwd_, ".claude", "settings.local.json")):
            try:
                with open(p) as f:
                    d = json.load(f)
            except Exception:
                continue
            if isinstance(d, dict):
                for key in ("model", "effortLevel", "modelSettings"):
                    if key in d:
                        merged[key] = d[key]
        res["settings"] = {
            "model": merged.get("model") if isinstance(merged.get("model"), str) else "",
            "effortLevel": merged.get("effortLevel") if isinstance(merged.get("effortLevel"), str) else "",
            "modelSettings": merged.get("modelSettings") if isinstance(merged.get("modelSettings"), dict) else {},
        }
    out(res)
    sys.exit(0)
`.trim();

function buildDocktermRemotePy(cfg) {
  const cfgB64 = Buffer.from(JSON.stringify(cfg), 'utf8').toString('base64');
  return DOCKTERM_REMOTE_PY.replace('CFG_B64', JSON.stringify(cfgB64));
}

// Options of metadata/file/transcript reads; they share the node's background connection through
// sshArgsFor(node, { mux: true }), which goes first (ssh uses the first value of an option)
const DOCKTERM_SSH_OPTS = [
  '-o', 'ConnectTimeout=4',
  '-o', 'BatchMode=yes',
  '-o', 'ClearAllForwardings=yes',
];

async function runDocktermRemotePy(host, cfg, timeoutMs) {
  const b64 = Buffer.from(buildDocktermRemotePy(cfg), 'utf8').toString('base64');
  const r = await runCmd('ssh', [
    ...sshArgsFor(host, { mux: true }),
    ...DOCKTERM_SSH_OPTS,
    host,
    `python3 -c "import base64;exec(base64.b64decode('${b64}'))"`,
  ], timeoutMs);
  if (r.exitCode !== 0 || !r.stdout.trim()) return null;
  try {
    return JSON.parse(r.stdout.trim().split('\n').pop());
  } catch {
    return null;
  }
}

const chatHub = createChatHub({
  getNodeById,
  runCmd,
  sshOpts: DOCKTERM_SSH_OPTS, // a list: the chat code adds sshArgsFor(host) itself
  sanitizeTmuxSessionId,
  activePtyTabs,
  launchGuard: (args) => sessionLife.launchGuard(args),
  snapshotCache: createSnapshotCache({ dir: path.join(BASE_TAKT_DIR, 'chat-cache') }),
  onSessionActivity: ({ nodeId, cwd, sessionId, title }) => {
    try {
      registerSessionInSqlite({ id: sessionId, nodeId, cwd, title });
    } catch {}
    // a finished turn may carry a new title (ai-title) or prompt: refresh that node's sidebar soon
    try { scanNodeAfterActivity(getNodeById(nodeId).id); } catch {}
  },
});

// Node memory + idle takt_* sessions (session-reaper.js) and one running Claude per conversation (conversation-guard.js)
const sessionLife = createSessionLife({
  db: workbenchDb,
  loadNodes,
  getNodeById,
  runCmd,
  handsOff: cfg.TRIAL,
  sshOpts: (target) => [...sshArgsFor(target, { mux: true }), ...DOCKTERM_SSH_OPTS],
  activePtyTabs,
  getChatHub: () => chatHub,
  sanitizeTmuxSessionId,
  aliases: tmuxAliases,
  // reachability from the workbench's own signals (scan, route probe, MCP probe), see nodeOnlineFor()
  isNodeOnline: (id) => isNodeReachable(id),
  sendJson: (...a) => sendJson(...a),
  readJsonBody: (...a) => readJsonBody(...a),
});
sessionLife.start();

// Live state of every takt_* session (asking / working / idle / done-unread) + desktop notifications (session-state.js)
let customTitlesCache = { mtimeMs: -1, map: {} };
function customTitlesMap() {
  let mtimeMs = 0;
  try { mtimeMs = fs.statSync(SESSION_TITLES_FILE).mtimeMs; } catch {}
  if (mtimeMs !== customTitlesCache.mtimeMs) customTitlesCache = { mtimeMs, map: mtimeMs ? loadCustomSessionTitles() : {} };
  return customTitlesCache.map;
}
// conversations whose Claude runs are read ahead, so opening one shows it at once
const chatPreloader = createChatPreloader({ warm: chatHub.warm, keep: chatHub.keepWarm });
const sessionState = createSessionState({
  onRound: chatPreloader.onRound,
  loadNodes,
  runCmd,
  sshOpts: (target) => [...sshArgsFor(target, { mux: true }), ...DOCKTERM_SSH_OPTS],
  routeStatus: () => routeSelector.snapshot().nodes,
  openTabsOnNode: (nodeId) => sessionLife.openTabsOnNode(nodeId),
  aliasEntries: () => tmuxAliases.entries(),
  tmuxNameOf: sanitizeTmuxSessionId,
  userTitleFor: ({ conversationId, tabIds }) => {
    const map = customTitlesMap();
    for (const id of [conversationId, ...(tabIds || [])]) if (id && map[id]) return map[id];
    return '';
  },
  reaper: sessionLife.reaper,
  settingsFile: path.join(BASE_TAKT_DIR, 'notify.json'),
  notifyHere: !MACHINE,
  readAsk,
  port: PORT,
  // TAKT_NOTIFY=0: no desktop notifications (dev / test instances)
  ...(process.env.TAKT_NOTIFY === '0' ? { notifyExec: (cmd, args, cb) => cb(null) } : {}),
  sendJson: (...a) => sendJson(...a),
  readJsonBody: (...a) => readJsonBody(...a),
});
sessionState.start();

// Answer, write to or stop a conversation from the overview (session-actions.js)
const sessionActions = createSessionActions({
  entry: sessionState.entry,
  getNode: getNodeById,
  hub: chatHub,
  runCmd,
  sshArgs: (host) => sshArgsFor(host, { mux: true }),
  sshOpts: DOCKTERM_SSH_OPTS,
  onDone: (e) => sessionState.lookSoon(e.nodeId),
});

// Saved prompts and pinned conversations, the same on the computer and the phones
const prefs = createPrefs({ file: path.join(BASE_TAKT_DIR, 'prefs.json'), sendJson: (...a) => sendJson(...a), readJsonBody: (...a) => readJsonBody(...a) });

// Search in what was said, over all machines (chat-search.js)
const chatSearch = createChatSearch({
  loadNodes,
  runCmd,
  sshOpts: (target) => [...sshArgsFor(target, { mux: true }), ...DOCKTERM_SSH_OPTS],
  isNodeOnline: (id) => isNodeReachable(id),
});

// Claude usage per account: Claude Code's own /usage, run in a hidden tmux on each node (see usage-probe.js)
const usagePoller = createUsagePoller({
  loadNodes,
  runCmd,
  configFile: path.join(BASE_TAKT_DIR, 'usage.json'),
  // no probe (it starts a Claude) while the node is short of memory
  shouldSkipNode: (id) => sessionLife.isMemoryLow(id),
  // offline machines are skipped (unknown = try)
  // reachability from the workbench's own signals (scan, route probe, MCP probe), see nodeOnlineFor()
  isNodeOnline: (id) => isNodeReachable(id),
});
usagePoller.start();

// 项目流转: copy / move a project (and its Claude transcripts) between nodes, see project-transfer.js
const projectTransfer = createProjectTransfer({
  getNode: (id) => loadNodes().find((n) => n.id === id) || null,
  // route selection (direct / Tailscale) without the shared background master: transfers are long bulk streams
  sshArgsFor: (node) => [...routeSelector.sshArgsFor(node), node.sshHost],
  registerProject: (node, remotePath) => upsertProjectInSqlite(node, remotePath, path.basename(remotePath), 1),
  markProjectRemoved: (node, remotePath) => {
    const clean = normalizeToTopProjectPath(node, remotePath);
    if (clean !== remotePath) return; // a sub-directory moved away: its project stays
    const now = Date.now();
    workbenchDb.prepare('UPDATE projects SET deleted = 1, pinned_visible = 0, updated_at = ? WHERE key = ?').run(now, `${node.id}::${clean}`);
    workbenchDb.prepare('UPDATE sessions SET deleted = 1, updated_at = ? WHERE node_id = ? AND project_path = ?').run(now, node.id, clean);
  },
  refreshNode: (node) => syncSingleNodeToSqlite(node, loadCustomSessionTitles()),
  log: (msg) => console.log(`[transfer] ${msg}`),
});

// ============================================================================
// 4C. Local copies on the Mac: remote files, inline chat images, Claude usage/models
//     Everything the UI previews or opens is read from the Mac's disk. Files outside the
//     Syncthing mirror (or not synced yet) are copied once over SSH into a local cache.
// ============================================================================
const TAKT_CACHE_DIR = path.join(BASE_TAKT_DIR, 'cache');
const REMOTE_FILE_CACHE_DIR = path.join(TAKT_CACHE_DIR, 'remote-files');
const CHAT_IMAGE_CACHE_DIR = path.join(TAKT_CACHE_DIR, 'chat-images');
const TAKT_CACHE_MAX_AGE_MS = 7 * 24 * 3600 * 1000;
const REMOTE_PREVIEW_MAX_BYTES = 50 * 1024 * 1024;
const REMOTE_OPEN_MAX_BYTES = 512 * 1024 * 1024;

function sha1Hex(str) {
  return crypto.createHash('sha1').update(String(str)).digest('hex');
}

function formatByteSize(n) {
  const v = Number(n) || 0;
  if (v < 1024) return `${v} B`;
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`;
  if (v < 1024 * 1024 * 1024) return `${(v / 1024 / 1024).toFixed(1)} MB`;
  return `${(v / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

// Paths that already live on this Mac (never fetched from a node)
function isLocalMacPath(p) {
  const s = String(p || '');
  return s.startsWith('/Users/') || s === BASE_TAKT_DIR || s.startsWith(`${BASE_TAKT_DIR}/`)
    || Boolean(WORKSPACE_LINK_DIR && s.startsWith(`${WORKSPACE_LINK_DIR}/`));
}

function remoteShellPath(p) {
  if (p === '~') return '"$HOME"';
  if (p.startsWith('~/')) return `"$HOME"/${shSingleQuote(p.slice(2))}`;
  return shSingleQuote(p);
}

function streamSshToFile(host, command, filePath, timeoutMs) {
  return new Promise((resolve) => {
    let fd;
    try {
      fd = fs.openSync(filePath, 'w');
    } catch {
      resolve(false);
      return;
    }
    let settled = false;
    let timer = null;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { fs.closeSync(fd); } catch {}
      resolve(ok);
    };
    const child = spawn('ssh', [...sshArgsFor(host, { mux: true }), ...DOCKTERM_SSH_OPTS, host, command], {
      env: {
        ...process.env,
        PATH: `/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:${process.env.PATH || ''}`,
      },
      stdio: ['ignore', fd, 'ignore'],
    });
    timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
    }, timeoutMs);
    child.on('error', () => finish(false));
    child.on('close', (code) => finish(code === 0));
  });
}

const remoteFiles = createRemoteFiles({
  run: (node, command, { timeoutMs, input }) => (input ? feedSsh(node, command, input, timeoutMs)
    : runCmd('ssh', [...sshArgsFor(node, { mux: true }), ...DOCKTERM_SSH_OPTS, node.sshHost, command], timeoutMs)),
  open: (node, command) => spawn('ssh', [...sshArgsFor(node, { mux: true }), ...DOCKTERM_SSH_OPTS, node.sshHost, command], { stdio: ['ignore', 'pipe', 'ignore'] }),
});

function feedSsh(node, command, input, timeoutMs) {
  return new Promise((resolve) => {
    const child = spawn('ssh', [...sshArgsFor(node, { mux: true }), ...DOCKTERM_SSH_OPTS, node.sshHost, command], { stdio: ['pipe', 'pipe', 'pipe'], timeout: timeoutMs, killSignal: 'SIGKILL' });
    const stdout = createUtf8Collector();
    const stderr = createUtf8Collector();
    child.stdout.on('data', (d) => stdout.push(d));
    child.stderr.on('data', (d) => stderr.push(d));
    child.stdin.on('error', () => {});
    child.on('error', (err) => resolve({ exitCode: -1, stdout: '', stderr: err.message }));
    child.on('close', (code) => resolve({ exitCode: code ?? -1, stdout: stdout.end(), stderr: stderr.end() }));
    child.stdin.end(input);
  });
}

let taktCacheLastPrune = 0;
async function pruneTaktCache() {
  const now = Date.now();
  if (now - taktCacheLastPrune < 3600 * 1000) return;
  taktCacheLastPrune = now;
  const walk = async (dir, depth) => {
    let entries = [];
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      try {
        if (e.isDirectory()) {
          if (depth > 0) await walk(p, depth - 1);
          const left = await fsp.readdir(p);
          if (!left.length) await fsp.rmdir(p);
        } else if (now - (await fsp.stat(p)).mtimeMs > TAKT_CACHE_MAX_AGE_MS) {
          await fsp.rm(p, { force: true });
        }
      } catch {}
    }
  };
  await walk(REMOTE_FILE_CACHE_DIR, 2);
  await walk(CHAT_IMAGE_CACHE_DIR, 0);
}

const remoteFileInflight = new Map();
const remoteFileMisses = new Map(); // short negative cache: a gallery of missing paths must not hammer SSH

/** Copy a node file into the Mac cache (re-used while size + mtime are unchanged). */
async function ensureRemoteFileCopy(node, remotePath, maxBytes = REMOTE_PREVIEW_MAX_BYTES) {
  const rp = String(remotePath || '');
  if (!node || !node.sshHost || !(rp.startsWith('/') || rp.startsWith('~/')) || isLocalMacPath(rp)) {
    return { ok: false, error: ON_SERVER ? '读不到这个文件' : 'Mac 本地没有这个文件，也没有可读取它的远端节点' };
  }
  const key = `${node.id}::${rp}`;
  const miss = remoteFileMisses.get(key);
  if (miss && Date.now() - miss.at < 15000) return miss.result;
  if (remoteFileInflight.has(key)) return remoteFileInflight.get(key);

  const job = (async () => {
    const q = remoteShellPath(rp);
    const st = await runCmd('ssh', [...sshArgsFor(node, { mux: true }), ...DOCKTERM_SSH_OPTS, node.sshHost, `stat -L -c '%s %Y %F' -- ${q}`], 8000);
    const m = (st.stdout.trim().split('\n').pop() || '').match(/^(\d+) (\d+) (.+)$/);
    if (st.exitCode !== 0 || !m) return { ok: false, error: `${ON_SERVER ? '' : 'Mac 本地和'}节点 ${node.badge || node.id} 上${ON_SERVER ? '' : '都'}没有找到这个文件`, missing: true };
    const size = Number(m[1]);
    const mtime = Number(m[2]);
    if (!/regular/.test(m[3])) {
      const isDir = /directory/.test(m[3]);
      return { ok: false, isDir, missing: true, error: isDir ? '这是一个目录' : '不是普通文件' };
    }
    if (size > maxBytes) {
      return { ok: false, tooLarge: true, size, error: `文件太大（${formatByteSize(size)}），超过 ${formatByteSize(maxBytes)} 的拷贝上限` };
    }
    const dir = path.join(REMOTE_FILE_CACHE_DIR, String(node.id).replace(/[^a-zA-Z0-9_-]/g, '_'), sha1Hex(rp).slice(0, 16));
    const localPath = path.join(dir, path.posix.basename(rp) || 'file');
    const metaPath = path.join(dir, '.meta.json');
    try {
      const meta = JSON.parse(await fsp.readFile(metaPath, 'utf8'));
      if (meta.size === size && meta.mtime === mtime && fs.existsSync(localPath)) {
        return { ok: true, localPath, size, cached: true };
      }
    } catch {}
    await fsp.mkdir(dir, { recursive: true });
    const tmp = `${localPath}.part-${process.pid}-${Date.now()}`;
    const ok = await streamSshToFile(node.sshHost, `cat -- ${q}`, tmp, 20000 + Math.ceil(size / (1024 * 1024)) * 3000);
    let got = -1;
    try { got = (await fsp.stat(tmp)).size; } catch {}
    if (!ok || got !== size) {
      await fsp.rm(tmp, { force: true });
      return { ok: false, error: '从节点拷贝文件失败（文件可能正在写入）' };
    }
    await fsp.rename(tmp, localPath);
    await fsp.writeFile(metaPath, JSON.stringify({ remotePath: rp, nodeId: node.id, size, mtime, fetchedAt: Date.now() }));
    pruneTaktCache().catch(() => {});
    return { ok: true, localPath, size, cached: false };
  })()
    .catch((err) => ({ ok: false, error: err.message }))
    .then((result) => {
      if (!result.ok && result.missing) remoteFileMisses.set(key, { at: Date.now(), result });
      else remoteFileMisses.delete(key);
      return result;
    })
    .finally(() => remoteFileInflight.delete(key));
  remoteFileInflight.set(key, job);
  return job;
}

/** Resolve a path from the conversation to something readable on this Mac. */
async function resolveReadableLocalFile(reqPath, cwd, nodeId, maxBytes = REMOTE_PREVIEW_MAX_BYTES) {
  const r = resolveAnyFilePathToLocalAndRemote(reqPath, cwd, nodeId);
  if (r.localPath) {
    try {
      const st = fs.statSync(r.localPath);
      return { ...r, readPath: r.localPath, fromRemote: false, isDir: st.isDirectory(), size: st.size };
    } catch {}
  }
  const copy = await ensureRemoteFileCopy(r.node, r.remotePath, maxBytes);
  if (!copy.ok) return { ...r, readPath: '', fromRemote: false, error: copy.error, isDir: Boolean(copy.isDir), tooLarge: Boolean(copy.tooLarge), size: copy.size };
  return { ...r, readPath: copy.localPath, fromRemote: true, isDir: false, size: copy.size };
}

const CHAT_IMAGE_EXT = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/jpg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp' };
const chatImageInflight = new Map();

/** Images pasted into the conversation live base64-encoded in the node's transcript. */
async function ensureChatImageCopy({ nodeId, path: jsonlPath, off, idx, u }) {
  const node = getNodeById(nodeId);
  const host = node && node.sshHost;
  const p = String(jsonlPath || '');
  const o = Number(off);
  const i = Number(idx);
  if (!host || !/\/\.claude\/projects\/[^/]+\/[^/]+\.jsonl$/.test(p) || !Number.isInteger(o) || o < 0 || !Number.isInteger(i) || i < 0 || i > 256) {
    return { ok: false, error: '图片引用无效' };
  }
  const key = sha1Hex(`${host}|${p}|${o}|${i}|${u || ''}`).slice(0, 24);
  for (const ext of new Set(Object.values(CHAT_IMAGE_EXT))) {
    const f = path.join(CHAT_IMAGE_CACHE_DIR, key + ext);
    if (fs.existsSync(f)) return { ok: true, localPath: f };
  }
  if (chatImageInflight.has(key)) return chatImageInflight.get(key);
  const job = (async () => {
    const raw = await runDocktermRemotePy(host, { mode: 'image', path: p, off: o, idx: i, uuid: String(u || '') }, 20000);
    if (!raw || raw.error || typeof raw.data !== 'string') {
      return { ok: false, error: raw && raw.error === 'moved' ? '对话记录已变化，找不到这张图片' : '从节点读取图片失败' };
    }
    const ext = CHAT_IMAGE_EXT[String(raw.mediaType || '').toLowerCase()];
    if (!ext) return { ok: false, error: `不支持的图片格式 ${raw.mediaType}` };
    await fsp.mkdir(CHAT_IMAGE_CACHE_DIR, { recursive: true });
    const f = path.join(CHAT_IMAGE_CACHE_DIR, key + ext);
    const tmp = `${f}.part-${process.pid}-${Date.now()}`;
    await fsp.writeFile(tmp, Buffer.from(raw.data, 'base64'));
    await fsp.rename(tmp, f);
    pruneTaktCache().catch(() => {});
    return { ok: true, localPath: f };
  })()
    .catch((err) => ({ ok: false, error: err.message }))
    .finally(() => chatImageInflight.delete(key));
  chatImageInflight.set(key, job);
  return job;
}

// Attachments for a prompt: <session cwd>/.takt/uploads/<stamp>-<name> on the node. The folder
// carries a "*" .gitignore so uploads never show up in the project's git status.
const CHAT_UPLOAD_MAX_BYTES = 50 * 1024 * 1024;

function chatUploadName(raw) {
  const base = path.posix.basename(String(raw || '').replace(/\\/g, '/')).replace(/[\x00-\x1f]/g, '').trim();
  const safe = base.replace(/[^\w.\-\u4e00-\u9fa5]+/g, '_').replace(/^[.\-]+/, '').slice(-80) || 'file';
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  return `${stamp}-${crypto.randomBytes(2).toString('hex')}-${safe}`;
}

function uploadChatAttachment(node, cwd, rawName, stream, size) {
  const dir = path.posix.join(cwd.replace(/\/+$/, '') || '/', '.takt', 'uploads');
  const name = chatUploadName(rawName);
  const remotePath = path.posix.join(dir, name);
  const qd = shSingleQuote(dir);
  const qf = shSingleQuote(remotePath);
  const qp = shSingleQuote(`${remotePath}.part`);
  const cmd = `mkdir -p ${qd} && { [ -e ${qd}/.gitignore ] || printf '*\\n' > ${qd}/.gitignore; } && cat > ${qp} && mv -f ${qp} ${qf} && echo takt-upload-ok`;
  return new Promise((resolve) => {
    let settled = false;
    let received = 0;
    let out = '';
    let err = '';
    let timer = null;
    const finish = (r) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };
    const child = spawn('ssh', [...sshArgsFor(node, { mux: true }), ...DOCKTERM_SSH_OPTS, node.sshHost, cmd], {
      env: {
        ...process.env,
        PATH: `/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:${process.env.PATH || ''}`,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      finish({ ok: false, error: '上传超时' });
    }, 30000 + Math.ceil(size / (1024 * 1024)) * 4000);
    stream.on('data', (chunk) => {
      received += chunk.length;
      if (received > CHAT_UPLOAD_MAX_BYTES) {
        try { child.kill('SIGKILL'); } catch {}
        finish({ ok: false, error: '文件太大' });
      }
    });
    stream.on('error', () => {
      try { child.kill('SIGKILL'); } catch {}
      finish({ ok: false, error: '上传中断' });
    });
    child.stdin.on('error', () => {});
    stream.pipe(child.stdin);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => finish({ ok: false, error: e.message }));
    child.on('close', (code) => {
      if (code === 0 && out.includes('takt-upload-ok') && received === size) {
        finish({ ok: true, remotePath, name, size: received });
      } else {
        finish({ ok: false, error: (err.trim().split('\n').pop() || `上传失败（${code}）`).slice(0, 200) });
      }
    });
  });
}

// Claude cached usage, models, settings & commands per node — strictly reads local files
// on the node; never reads OAuth tokens or makes external Anthropic API requests.
const claudeMetaCache = new Map(); // host -> { usage, models, commandsByCwd: Map }

async function fetchClaudeMeta({ nodeId, cwd, parts, force }) {
  const node = getNodeById(nodeId);
  const host = node && node.sshHost;
  if (!host) return { ok: false, error: '该节点没有配置 SSH 主机' };
  const want = new Set(String(parts || 'usage,models,current').split(',').map((x) => x.trim()).filter(Boolean));
  const now = Date.now();
  let c = claudeMetaCache.get(host);
  if (!c) {
    c = { commandsByCwd: new Map() };
    claudeMetaCache.set(host, c);
  }
  const cleanCwd = String(cwd || '').trim();
  const cmdCached = c.commandsByCwd.get(cleanCwd);
  const need = [];
  if (want.has('usage') && (force || !c.usage || now - c.usage.at > 60 * 1000)) need.push('usage');
  if (want.has('models') && (force || !c.models || now - c.models.at > 6 * 3600 * 1000)) need.push('models');
  if (want.has('commands') && (force || !cmdCached || now - cmdCached.at > 5 * 60 * 1000)) need.push('commands');
  if (want.has('current')) need.push('current');

  let settings = null;
  let error = '';
  if (need.length) {
    const raw = await runDocktermRemotePy(host, { mode: 'meta', parts: need, cwd: cleanCwd }, 12000);
    if (!raw) {
      error = '无法连接节点';
    } else {
      if (need.includes('usage')) c.usage = { at: now, data: { usage: raw.usage || null, error: raw.usageError || '', plan: raw.plan || '' } };
      if (need.includes('models')) c.models = { at: now, data: { models: modelList(raw.modelIds), extraModels: Array.isArray(raw.extraModels) ? raw.extraModels : [], error: '' } };
      if (need.includes('commands')) c.commandsByCwd.set(cleanCwd, { at: now, commands: Array.isArray(raw.commands) ? raw.commands : [] });
      if (need.includes('current')) settings = raw.settings || null;
    }
  }
  const out = { ok: !error || Boolean(c.usage || c.models), nodeId: node.id, error };
  if (want.has('usage')) {
    out.usage = c.usage ? c.usage.data.usage : null;
    out.usageError = c.usage ? c.usage.data.error : error;
    out.plan = c.usage ? c.usage.data.plan : '';
    out.usageCheckedAt = c.usage ? c.usage.at : 0;
  }
  if (want.has('models')) {
    out.models = c.models ? c.models.data.models : [];
    out.extraModels = c.models ? c.models.data.extraModels : [];
    out.modelsError = '';
  }
  if (want.has('commands')) {
    const entry = c.commandsByCwd.get(cleanCwd);
    out.commands = entry ? entry.commands : [];
  }
  if (want.has('current')) out.settings = settings;
  return out;
}

// ============================================================================
// 5. HTTP & WebSocket Server
// ============================================================================
// Request bodies above this are dropped (uploads arrive as base64 JSON; several copies live in memory at once)
const MAX_JSON_BODY_BYTES = 128 * 1024 * 1024;
/** Requests from the phone page (marked by remote-gateway.js): of this computer's files only the synced work folders */
function closedToPhone(req, localPath, node) {
  return Boolean(req.headers['x-takt-remote'] && localPath && !inWorkFolder(localPath, node));
}

function inWorkFolder(localPath, node) {
  const base = realPath((node && node.localWorkDir) || LOCAL_WORK_DIR);
  const p = realPath(localPath);
  return p === base || p.startsWith(base + path.sep);
}

/** Where a path really leads (links followed), also for a file that does not exist yet */
function realPath(p) {
  let head = path.resolve(p);
  const rest = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync(head), ...rest);
    } catch {
      const up = path.dirname(head);
      if (up === head) return path.resolve(p);
      rest.unshift(path.basename(head));
      head = up;
    }
  }
}

function readJsonBody(req) {
  return new Promise((resolve) => {
    const body = createUtf8Collector();
    let bytes = 0;
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      resolve(v);
    };
    req.on('data', (c) => {
      if (done) return;
      bytes += c.length;
      if (bytes > MAX_JSON_BODY_BYTES) {
        finish({});
        try { req.destroy(); } catch {}
        return;
      }
      body.push(c);
    });
    req.on('end', () => {
      try { finish(JSON.parse(body.end() || '{}')); } catch { finish({}); }
    });
    req.on('error', () => finish({}));
    req.on('aborted', () => finish({}));
  });
}

function sendJson(res, status, obj) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(obj));
}

const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);

    // --- Local-only guard: blocks DNS-rebinding (bad Host) and cross-site requests (bad Origin) ---
    if (!isLoopbackHost(req.headers.host)) {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end('Forbidden host');
      return;
    }
    if (req.headers.origin && req.method !== 'GET' && req.method !== 'HEAD' && !isSameLocalOrigin(req.headers.origin)) {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end('Forbidden origin');
      return;
    }

    // Serve vendor static files (with ~/.takt-ai/terminal-workbench fallback against iCloud dataless eviction)
    if (req.method === 'GET' && u.pathname.startsWith('/vendor/')) {
      const rel = u.pathname.slice('/vendor/'.length);
      if (!rel || rel.includes('/') || rel.includes('\\') || rel.includes('..')) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      const fileName = path.basename(rel);
      const primaryPath = path.join(VENDOR_DIR, fileName);
      const fallbackPath = path.join(BASE_TAKT_DIR, 'terminal-workbench', 'vendor', fileName);
      for (const candidate of [primaryPath, fallbackPath]) {
        try {
          if (fs.existsSync(candidate)) {
            const buf = await fsp.readFile(candidate);
            const ext = path.extname(fileName).toLowerCase();
            res.writeHead(200, { 'Content-Type': MIME_MAP[ext] || 'application/octet-stream' });
            res.end(buf);
            return;
          }
        } catch {}
      }
      res.writeHead(404);
      res.end('Not found');
      return;
    }

    // Serve Claude Chat frontend modules (with ~/.takt-ai/terminal-workbench/chat fallback)
    if (req.method === 'GET' && u.pathname.startsWith('/chat/')) {
      const rel = u.pathname.slice('/chat/'.length);
      if (!rel || rel.includes('/') || rel.includes('\\') || rel.includes('..')) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      const fileName = path.basename(rel);
      const primaryPath = path.join(CHAT_PUBLIC_DIR, fileName);
      const fallbackPath = path.join(BASE_TAKT_DIR, 'terminal-workbench', 'chat', fileName);
      for (const candidate of [primaryPath, fallbackPath]) {
        try {
          if (fs.existsSync(candidate)) {
            const buf = await fsp.readFile(candidate);
            const ext = path.extname(fileName).toLowerCase();
            res.writeHead(200, {
              'Content-Type': MIME_MAP[ext] || 'application/octet-stream',
              'Cache-Control': 'no-store',
            });
            res.end(buf);
            return;
          }
        } catch {}
      }
      res.writeHead(404);
      res.end('Not found');
      return;
    }

    // Serve main UI (with ~/.takt-ai/terminal-workbench fallback against iCloud dataless eviction)
    if (req.method === 'GET' && (u.pathname === '/' || u.pathname === '/index.html')) {
      const primaryHtmlPath = path.join(PUBLIC_DIR, 'index.html');
      const fallbackHtmlPath = path.join(BASE_TAKT_DIR, 'terminal-workbench', 'index.html');
      let html = null;
      try {
        html = await fsp.readFile(primaryHtmlPath, 'utf8');
      } catch (err) {
        html = await fsp.readFile(fallbackHtmlPath, 'utf8');
      }
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(html);
      return;
    }

    // API: node memory / takt_* sessions / one Claude per conversation (session-life.js)
    if (u.pathname.startsWith('/api/sessions-health') || u.pathname.startsWith('/api/nodes/')) {
      if (await sessionLife.handleHttp(req, res, u)) return;
    }

    if (req.method === 'POST' && u.pathname === '/api/session-state/act') {
      const r = await sessionActions.act((await readJsonBody(req)) || {});
      sendJson(res, 200, r);
      return;
    }
    if (u.pathname === '/api/prefs') {
      await prefs.handleHttp(req, res);
      return;
    }

    // API: live session states (snapshot + SSE), viewed / focus reports, notification settings (session-state.js)
    if (u.pathname.startsWith('/api/session-state') || u.pathname === '/api/ui/focus') {
      if (await sessionState.handleHttp(req, res, u)) return;
    }

    if (req.method === 'GET' && u.pathname === '/api/chat-search') {
      sendJson(res, 200, { ok: true, ...await chatSearch.search(u.searchParams.get('q')) });
      return;
    }

    // API: Get Multi-Node Projects & Conversations Tree + Active Tabs (Served from Local SQLite in <1ms)
    if (req.method === 'GET' && u.pathname === '/api/tree') {
      // Served from SQLite; the background scan keeps it current (scanTick). ?sync=1 waits for a scan that
      // started after the request (joined with any running one), at most ~10 s.
      const forceSync = u.searchParams.get('sync') === '1';
      if (forceSync || lastSqliteSyncAt === 0) {
        await Promise.race([
          syncAllNodesToSqlite({ fresh: forceSync }),
          new Promise((r) => setTimeout(r, forceSync ? 10000 : 7000)),
        ]);
      }
      const tree = readTreeFromSqlite();
      const openTabs = Array.from(activePtyTabs.values()).filter((t) => !t.passing).map((t) => ({
        tabId: t.tabId,
        sessionId: t.sessionId,
        title: t.title,
        cwd: t.cwd,
        nodeId: t.nodeId,
        nodeName: t.nodeName,
        nodeBadge: t.nodeBadge,
        sshHost: t.sshHost,
        localWorkDir: t.localWorkDir,
        localWorkAlias: t.localWorkAlias,
        mode: t.mode,
        createdAt: t.createdAt,
      }));
      sendJson(res, 200, { ...tree, ...readTagsFromSqlite(), openTabs, ...sessionLife.treeExtras() });
      return;
    }

    // API: Tags CRUD (local SQLite)
    if (u.pathname === '/api/tags' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const name = String(body.name || '').trim().slice(0, 24);
      if (!name) { sendJson(res, 400, { ok: false, error: '标签名不能为空' }); return; }
      const id = `tag_${crypto.randomUUID().slice(0, 8)}`;
      const maxSort = workbenchDb.prepare('SELECT COALESCE(MAX(sort), 0) AS m FROM tags').get().m;
      workbenchDb.prepare('INSERT INTO tags (id, name, color, sort, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(id, name, String(body.color || 'blue'), maxSort + 1, Date.now());
      sendJson(res, 200, { ok: true, id, ...readTagsFromSqlite() });
      return;
    }
    if (u.pathname === '/api/tags' && req.method === 'PATCH') {
      const body = await readJsonBody(req);
      const id = String(body.id || '');
      if (body.name !== undefined) {
        const name = String(body.name).trim().slice(0, 24);
        if (name) workbenchDb.prepare('UPDATE tags SET name = ? WHERE id = ?').run(name, id);
      }
      if (body.color) workbenchDb.prepare('UPDATE tags SET color = ? WHERE id = ?').run(String(body.color), id);
      sendJson(res, 200, { ok: true, ...readTagsFromSqlite() });
      return;
    }
    if (u.pathname === '/api/tags' && req.method === 'DELETE') {
      const id = String(u.searchParams.get('id') || '');
      workbenchDb.prepare('DELETE FROM tags WHERE id = ?').run(id);
      workbenchDb.prepare('DELETE FROM project_tags WHERE tag_id = ?').run(id);
      sendJson(res, 200, { ok: true, ...readTagsFromSqlite() });
      return;
    }
    if (u.pathname === '/api/project-tag' && req.method === 'PUT') {
      const body = await readJsonBody(req);
      const key = String(body.projectKey || '');
      const tagId = body.tagId ? String(body.tagId) : '';
      if (!key) { sendJson(res, 400, { ok: false, error: 'Missing projectKey' }); return; }
      if (tagId) {
        workbenchDb.prepare('INSERT INTO project_tags (project_key, tag_id) VALUES (?, ?) ON CONFLICT(project_key) DO UPDATE SET tag_id = excluded.tag_id').run(key, tagId);
        // Tagged projects should always stay visible in the sidebar
        workbenchDb.prepare('UPDATE projects SET pinned_visible = 1 WHERE key = ?').run(key);
      } else {
        workbenchDb.prepare('DELETE FROM project_tags WHERE project_key = ?').run(key);
      }
      sendJson(res, 200, { ok: true, ...readTagsFromSqlite() });
      return;
    }

    // API: a computer that uses this TAKT says that it is there and what it offers (hub-client.js)
    if (ON_SERVER && req.method === 'POST' && u.pathname === '/api/computer') {
      const r = computers.report((await readJsonBody(req)) || {});
      sendJson(res, r.ok ? 200 : 400, r);
      return;
    }
    // the terminals of the macOS app start there: which running session each tab belongs to
    if (ON_SERVER && req.method === 'GET' && u.pathname === '/api/tmux-aliases') {
      sendJson(res, 200, { ok: true, aliases: Object.fromEntries(tmuxAliases.entries()) });
      return;
    }
    if (ON_SERVER && ['/api/open-local', '/api/open-finder', '/api/open-system-terminal', '/api/remote-desktop'].includes(u.pathname)) {
      req.resume();
      sendJson(res, 409, { ok: false, error: '这个操作要在电脑上的 TAKT 里做' });
      return;
    }

    // API: List Configured Linux Nodes + Discovered ~/.ssh/config Hosts
    if (req.method === 'GET' && u.pathname === '/api/nodes') {
      const nodes = loadNodes();
      const sshCandidates = discoverSshConfigHosts();
      sendJson(res, 200, { ok: true, nodes, sshCandidates });
      return;
    }

    // API: Create or Update a Linux Node (binds SSH Host <-> local workN + Syncthing + MCP Reverse Tunnel)
    if (req.method === 'POST' && u.pathname === '/api/nodes') {
      const body = await readJsonBody(req);
      const nodes = loadNodes();
      const id = String(body.id || '').trim().replace(/[^a-zA-Z0-9_-]/g, '') || `linux-${Date.now().toString(36)}`;
      const name = String(body.name || '').trim() || id;
      const badge = String(body.badge || '').trim().slice(0, 8) || `LX-${nodes.length + 1}`;
      const sshHost = String(body.sshHost || '').trim();
      const remoteWorkDir = (String(body.remoteWorkDir || '/root/work').trim().replace(/\/+$/, '')) || '/root/work';
      const aliasRaw = String(body.localWorkAlias || `work${nodes.length + 1}`).trim().replace(/[^a-zA-Z0-9_-]/g, '') || `work${nodes.length + 1}`;
      const localWorkDir = path.join(BASE_TAKT_DIR, aliasRaw);
      const syncthingFolderId = String(body.syncthingFolderId || `takt-${aliasRaw}`).trim();
      const enabled = body.enabled !== undefined ? Boolean(body.enabled) : Boolean(sshHost);

      let target = nodes.find((n) => n.id === id);
      if (target) {
        target.name = name;
        target.badge = badge;
        target.sshHost = sshHost;
        target.remoteWorkDir = remoteWorkDir;
        target.localWorkAlias = aliasRaw;
        target.localWorkDir = localWorkDir;
        target.syncthingFolderId = syncthingFolderId;
        target.enabled = enabled;
      } else {
        target = {
          id,
          name,
          badge,
          sshHost,
          remoteWorkDir,
          localWorkDir,
          localWorkAlias: aliasRaw,
          syncthingFolderId,
          syncthingDeviceId: '',
          enabled,
        };
        nodes.push(target);
      }

      saveNodes(nodes);
      const prov = await provisionLinuxNode(target);
      saveNodes(nodes);
      syncAllNodesToSqlite({ fresh: true }).catch(() => {});
      // the MCP watchdog builds this node's tunnel if it has none / it points at the old host; others untouched
      if (target.enabled && target.sshHost) mcpSupervisor.heal([target.id]).catch(() => {});
      sendJson(res, 200, { ok: true, node: target, nodes, logs: prov.logs });
      return;
    }

    // API: Delete a Linux Node config, clean SQLite rows & tunnel (never deletes local workN files)
    if (req.method === 'DELETE' && u.pathname === '/api/nodes') {
      const id = String(u.searchParams.get('id') || '').trim();
      if (!id) {
        sendJson(res, 400, { ok: false, error: '缺少节点 ID' });
        return;
      }
      const allNodes = loadNodes();
      const targetNode = allNodes.find((n) => n.id === id);
      const nodes = allNodes.filter((n) => n.id !== id);
      if (nodes.length === 0) {
        sendJson(res, 400, { ok: false, error: '至少保留一个节点' });
        return;
      }
      for (const [tid, tab] of activePtyTabs.entries()) {
        if (tab && tab.nodeId === id) {
          closePtyTab(tid, id);
        }
      }
      saveNodes(nodes);
      try {
        workbenchDb.prepare('DELETE FROM projects WHERE node_id = ?').run(id);
        workbenchDb.prepare('DELETE FROM sessions WHERE node_id = ?').run(id);
        workbenchDb.prepare('DELETE FROM node_status WHERE node_id = ?').run(id);
        workbenchDb.prepare('DELETE FROM project_tags WHERE project_key LIKE ?').run(`${id}::%`);
      } catch {}
      const sock = nodeTunnelSock({ id });
      if (fs.existsSync(sock) && targetNode && targetNode.sshHost) {
        await runCmd('ssh', ['-S', sock, '-O', 'exit', ...sshArgsFor(targetNode), targetNode.sshHost], 2000).catch(() => {});
      }
      try { fs.unlinkSync(sock); } catch {}
      if (targetNode) await closeLegacyTunnelSock(targetNode.sshHost).catch(() => {});
      sendJson(res, 200, { ok: true, nodes });
      return;
    }

    // API: Instabox Remote Desktop Plugin (noVNC Web + macOS Native Screen Sharing + AI/Human Control)
    if (u.pathname === '/api/remote-desktop' && (req.method === 'GET' || req.method === 'POST')) {
      const body = req.method === 'POST' ? await readJsonBody(req) : {};
      const r = await fetch(`${MCP_URL}/remote-desktop`, {
        signal: AbortSignal.timeout(30000),
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: body.action || u.searchParams.get('action') || 'start',
          nodeId: body.nodeId || u.searchParams.get('nodeId') || '',
        }),
      });
      const data = await r.json();
      sendJson(res, r.status, data);
      return;
    }

    // API: Create a new project folder on the specified Linux node & its paired Mac local workN folder
    if (req.method === 'POST' && u.pathname === '/api/projects') {
      const body = await readJsonBody(req);
      const rawName = String(body.name || '').trim().replace(/[^a-zA-Z0-9_\-\u4e00-\u9fa5. ]/g, '').trim();
      if (!rawName) {
        sendJson(res, 400, { ok: false, error: '项目名称不能为空' });
        return;
      }
      const node = getNodeById(body.nodeId);
      const remoteRoot = (node.remoteWorkDir || '/root/work').replace(/\/+$/, '') || '/root/work';
      const localDir = ON_SERVER ? '' : path.join(node.localWorkDir, rawName);
      const remoteDir = `${remoteRoot}/${rawName}`;
      if (ON_SERVER) {
        const made = await remoteFiles.mkdir(node, remoteDir);
        if (!made.ok) {
          sendJson(res, 502, made);
          return;
        }
      } else await fsp.mkdir(localDir, { recursive: true });
      upsertProjectInSqlite(node, remoteDir, rawName, 1);
      if (!ON_SERVER && node.enabled && node.sshHost) {
        await runCmd('ssh', [...sshArgsFor(node, { mux: true }), '-o', 'ConnectTimeout=4', '-o', 'ClearAllForwardings=yes', node.sshHost, `mkdir -p ${shSingleQuote(remoteDir)}`], 5000);
      }
      sendJson(res, 200, {
        ok: true,
        key: `${node.id}::${remoteDir}`,
        nodeId: node.id,
        nodeBadge: node.badge,
        sshHost: node.sshHost,
        localWorkAlias: node.localWorkAlias,
        localPath: localDir,
        path: remoteDir,
        name: rawName,
      });
      return;
    }

    // API: 项目流转 — POST /api/transfer/check, POST /api/transfer, GET|DELETE /api/transfer/:id (project-transfer.js)
    if (u.pathname === '/api/transfer' || u.pathname.startsWith('/api/transfer/')) {
      await projectTransfer.handleHttp(req, res, u);
      return;
    }

    // API: Immediately register a newly launched session in Local SQLite (for Native SwiftTerm & Web PTY)
    if (req.method === 'POST' && u.pathname === '/api/sessions/register') {
      const body = await readJsonBody(req);
      const sid = String(body.id || '').trim();
      if (!sid) {
        sendJson(res, 400, { ok: false, error: 'Missing session id' });
        return;
      }
      const resolvedNode = getNodeById(body.nodeId);
      registerSessionInSqlite({
        id: sid,
        nodeId: resolvedNode.id,
        cwd: body.cwd || '/root/work',
        title: body.title || `会话 ${sid.slice(0, 8)}`,
      });
      sendJson(res, 200, { ok: true, id: sid });
      return;
    }

    // API: Rename a session (persists in Local SQLite + appends custom-title to remote .jsonl if present)
    if (req.method === 'POST' && u.pathname === '/api/sessions/rename') {
      const body = await readJsonBody(req);
      const sid = String(body.id || '').trim();
      const title = String(body.title || '').trim().slice(0, 120);
      const node = getNodeById(body.nodeId);
      if (!sid || !/^[a-zA-Z0-9_-]+$/.test(sid) || !title) {
        sendJson(res, 400, { ok: false, error: '会话 ID 或新名称不能为空' });
        return;
      }
      saveCustomSessionTitle(sid, title);
      sessionState.noteRename(sid, title);
      if (activePtyTabs.has(sid)) {
        activePtyTabs.get(sid).title = title;
      }
      if (node && node.enabled && node.sshHost) {
        const lineJson = JSON.stringify({ type: 'custom-title', customTitle: title });
        const b64Line = Buffer.from(lineJson + '\n', 'utf8').toString('base64');
        runCmd('ssh', [
          ...sshArgsFor(node, { mux: true }),
          '-o', 'ConnectTimeout=3',
          '-o', 'ClearAllForwardings=yes',
          node.sshHost,
          `for f in ~/.claude/projects/*/${sid}.jsonl; do [ -f "$f" ] && echo '${b64Line}' | base64 -d >> "$f"; done`,
        ], 4000).catch(() => {});
      }
      sendJson(res, 200, { ok: true, id: sid, title });
      return;
    }

    // API: Delete a session (soft-deletes in Local SQLite immediately + deletes remote .jsonl)
    if (req.method === 'DELETE' && u.pathname === '/api/sessions') {
      const sid = String(u.searchParams.get('id') || '').trim();
      const nodeId = String(u.searchParams.get('nodeId') || '').trim();
      const node = getNodeById(nodeId);
      if (!sid || !/^[a-zA-Z0-9_-]+$/.test(sid)) {
        sendJson(res, 400, { ok: false, error: 'Invalid session id' });
        return;
      }
      stmtSoftDeleteSession.run(Date.now(), sid);
      saveCustomSessionTitle(sid, '');
      closePtyTab(sid, node.id);
      if (node && node.enabled && node.sshHost) {
        await runCmd('ssh', [
          ...sshArgsFor(node, { mux: true }),
          '-o', 'ConnectTimeout=4',
          '-o', 'ClearAllForwardings=yes',
          node.sshHost,
          `find ~/.claude/projects -name ${shSingleQuote(sid + '.jsonl')} -delete`,
        ], 5000);
      }
      sendJson(res, 200, { ok: true });
      return;
    }

    // API: Close a specific Terminal Tab and terminate its CLI PTY
    if (req.method === 'DELETE' && u.pathname === '/api/tabs') {
      const tabId = String(u.searchParams.get('tabId') || '').trim();
      const nodeId = String(u.searchParams.get('nodeId') || '').trim();
      const closed = closePtyTab(tabId, nodeId);
      sendJson(res, 200, { ok: true, closed });
      return;
    }

    // API: Live file-tree change stream (SSE). The UI reloads the tree silently on each "change" event,
    // so the right-hand file panel stays current without pressing refresh.
    if (req.method === 'GET' && u.pathname === '/api/files-events') {
      const cwd = String(u.searchParams.get('cwd') || '/root/work').trim();
      const nodeId = String(u.searchParams.get('nodeId') || '').trim();
      const node = inferNodeFromPathOrId(cwd, nodeId);
      const localRoot = mapRemoteCwdToLocal(cwd, node.id);
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.write('retry: 3000\n\n');
      const changed = () => { try { res.write('event: change\ndata: 1\n\n'); } catch {} };
      const unsubscribe = ON_SERVER ? remoteFiles.watch(node, placeOnNode(cwd, '', node), changed) : subscribeFileChanges(localRoot, changed);
      res.write(unsubscribe ? 'event: ready\ndata: 1\n\n' : 'event: nowatch\ndata: 1\n\n');
      const ka = setInterval(() => { try { res.write(': ka\n\n'); } catch {} }, 20000);
      req.on('close', () => { clearInterval(ka); if (unsubscribe) unsubscribe(); });
      return;
    }

    // API: List files for a session's project directory (Mac Local Disk for that node's work/work2)
    if (req.method === 'GET' && u.pathname === '/api/files') {
      const cwd = String(u.searchParams.get('cwd') || '/root/work').trim();
      const nodeId = String(u.searchParams.get('nodeId') || '').trim();
      const node = inferNodeFromPathOrId(cwd, nodeId);
      const localRoot = mapRemoteCwdToLocal(cwd, node.id);
      const depth = Math.min(4, Math.max(1, Number(u.searchParams.get('depth')) || 4)); // the phone opens one folder at a time
      if (ON_SERVER) {
        const dir = placeOnNode(cwd, '', node);
        const r = await remoteFiles.list(node, dir, depth);
        sendJson(res, r.ok ? 200 : 502, { ...r, nodeId: node.id, nodeBadge: node.badge, nodeName: node.name, localWorkAlias: node.localWorkAlias, root: dir, localRoot: dir, remoteRoot: dir, source: 'node' });
        return;
      }
      const tree = await buildFileTree(localRoot, cwd, node, depth);
      sendJson(res, 200, tree);
      return;
    }

    // API: Read text/code file content for Right Panel Preview (100% Mac Local Path + Strict Whitelist + Fast Size Guard)
    if (req.method === 'GET' && u.pathname === '/api/file-content') {
      const reqPath = String(u.searchParams.get('path') || '').trim();
      const cwd = String(u.searchParams.get('cwd') || '/root/work').trim();
      const nodeId = String(u.searchParams.get('nodeId') || '').trim();
      if (!reqPath) {
        sendJson(res, 400, { ok: false, error: 'Missing path' });
        return;
      }
      const { localPath, remotePath, lineNum, node } = resolveAnyFilePathToLocalAndRemote(reqPath, cwd, nodeId);
      if (closedToPhone(req, localPath, node)) {
        sendJson(res, 403, { ok: false, error: '手机上只能看工作目录和服务器里的文件' });
        return;
      }
      const displayPath = localPath || remotePath;
      const baseName = path.basename(displayPath);
      const lowerBase = baseName.toLowerCase();
      const ext = path.extname(lowerBase);

      const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.bmp', '.ico']);
      const WEB_EXTS = new Set(['.html', '.htm']);
      const CODE_EXTS = new Set([
        '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.py', '.sh', '.bash', '.zsh',
        '.json', '.yaml', '.yml', '.toml', '.ini', '.conf', '.env', '.md', '.txt',
        '.css', '.scss', '.less', '.c', '.cpp', '.cc', '.h', '.hpp', '.swift', '.rs',
        '.go', '.java', '.kt', '.sql', '.xml', '.csv', '.vue', '.svelte', '.lua',
        '.rb', '.php', '.pl', '.r', '.m', '.mm', '.cmake', '.mk', '.dockerfile',
        '.gitignore', '.stignore', '.log',
      ]);
      const CODE_BASENAMES = new Set(['dockerfile', 'makefile', 'claude.md', 'readme', 'license', '.gitignore', '.stignore', '.env']);

      const isImage = IMAGE_EXTS.has(ext);
      const isWeb = WEB_EXTS.has(ext);
      const isCode = CODE_EXTS.has(ext) || CODE_BASENAMES.has(lowerBase);

      const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
      const MAX_WEB_BYTES = 2 * 1024 * 1024;
      const MAX_CODE_BYTES = 200 * 1024;

      let localStat = null;
      let readPath = localPath;
      let fromRemote = false;
      if (localPath && fs.existsSync(localPath)) {
        try { localStat = await fsp.stat(localPath); } catch {}
      }
      // Not on this Mac (outside the mirror / not synced yet): copy it from the node first
      if (!localStat && (isImage || isWeb || isCode)) {
        const copy = await ensureRemoteFileCopy(node, remotePath, isImage ? MAX_IMAGE_BYTES : isWeb ? MAX_WEB_BYTES : MAX_CODE_BYTES);
        if (copy.ok) {
          readPath = copy.localPath;
          fromRemote = true;
          try { localStat = await fsp.stat(readPath); } catch {}
        } else if (copy.isDir) {
          sendJson(res, 200, { ok: true, kind: 'directory', path: displayPath, localPath: '', remotePath, nodeId: node.id, name: baseName });
          return;
        } else if (copy.tooLarge) {
          sendJson(res, 200, {
            ok: true,
            kind: 'unsupported',
            path: displayPath,
            localPath: '',
            remotePath,
            nodeId: node.id,
            name: baseName,
            ext,
            size: copy.size,
            reason: copy.error,
          });
          return;
        } else if (remotePath && !isLocalMacPath(remotePath)) {
          sendJson(res, 404, { ok: false, error: copy.error || `没有找到该文件: ${displayPath}` });
          return;
        }
      }

      if (localStat && localStat.isDirectory()) {
        sendJson(res, 200, { ok: true, kind: 'directory', path: displayPath, localPath, remotePath, nodeId: node.id, name: baseName });
        return;
      }

      if (!isImage && !isWeb && !isCode) {
        sendJson(res, 200, {
          ok: true,
          kind: 'unsupported',
          path: displayPath,
          localPath,
          remotePath,
          nodeId: node.id,
          name: baseName,
          ext: ext || '无后缀',
          size: localStat ? localStat.size : null,
          reason: `不支持预览 ${ext || '二进制/工程'} 类型文件（仅预览图片、网页与代码文件）`,
        });
        return;
      }

      if (!localStat) {
        sendJson(res, 404, { ok: false, error: `Mac 本地路径下未找到该文件: ${displayPath}` });
        return;
      }

      if (isImage) {
        if (localStat.size > MAX_IMAGE_BYTES) {
          sendJson(res, 200, {
            ok: true,
            kind: 'unsupported',
            path: displayPath,
            localPath,
            remotePath,
            nodeId: node.id,
            name: baseName,
            ext,
            size: localStat.size,
            reason: '图片体积超过 12 MB 阈值，已跳过加载以避免界面卡顿',
          });
          return;
        }
        sendJson(res, 200, {
          ok: true,
          kind: 'image',
          fromRemote,
          path: displayPath,
          localPath,
          remotePath,
          nodeId: node.id,
          name: baseName,
          ext,
          size: localStat.size,
          rawUrl: `/api/raw-file?path=${encodeURIComponent(displayPath)}&cwd=${encodeURIComponent(cwd)}&nodeId=${encodeURIComponent(node.id)}&t=${Date.now()}`,
        });
        return;
      }

      if (isWeb) {
        if (localStat.size > MAX_WEB_BYTES) {
          sendJson(res, 200, {
            ok: true,
            kind: 'unsupported',
            path: displayPath,
            localPath,
            remotePath,
            nodeId: node.id,
            name: baseName,
            ext,
            size: localStat.size,
            reason: '网页文件超过 2 MB 阈值，已跳过内嵌渲染',
          });
          return;
        }
        sendJson(res, 200, {
          ok: true,
          kind: 'html',
          fromRemote,
          path: displayPath,
          localPath,
          remotePath,
          nodeId: node.id,
          name: baseName,
          ext,
          size: localStat.size,
          rawUrl: `/api/raw-file?path=${encodeURIComponent(displayPath)}&cwd=${encodeURIComponent(cwd)}&nodeId=${encodeURIComponent(node.id)}`,
        });
        return;
      }

      if (localStat.size > MAX_CODE_BYTES) {
        sendJson(res, 200, {
          ok: true,
          kind: 'unsupported',
          path: displayPath,
          localPath,
          remotePath,
          nodeId: node.id,
          name: baseName,
          ext,
          size: localStat.size,
          reason: '代码/文本文件超过 200 KB 大文件阈值，为保证秒开流畅不直接加载',
        });
        return;
      }

      const buf = await fsp.readFile(readPath);
      const sampleLen = Math.min(buf.length, 4096);
      for (let i = 0; i < sampleLen; i++) {
        if (buf[i] === 0) {
          sendJson(res, 200, {
            ok: true,
            kind: 'unsupported',
            path: displayPath,
            localPath,
            remotePath,
            nodeId: node.id,
            name: baseName,
            ext,
            size: localStat.size,
            reason: '检测到二进制字节内容，已跳过文本预览',
          });
          return;
        }
      }

      sendJson(res, 200, {
        ok: true,
        kind: ext === '.md' ? 'markdown' : 'code',
        fromRemote,
        path: displayPath,
        localPath,
        remotePath,
        nodeId: node.id,
        name: baseName,
        ext,
        size: localStat.size,
        lineNum,
        content: buf.toString('utf8'),
        rawUrl: `/api/raw-file?path=${encodeURIComponent(displayPath)}&cwd=${encodeURIComponent(cwd)}&nodeId=${encodeURIComponent(node.id)}`,
      });
      return;
    }

    // API: Stream raw file directly from Mac local disk
    if (req.method === 'GET' && u.pathname === '/api/raw-file') {
      const reqPath = String(u.searchParams.get('path') || '').trim();
      const cwd = String(u.searchParams.get('cwd') || '/root/work').trim();
      const nodeId = String(u.searchParams.get('nodeId') || '').trim();
      // open=1: hub-client.js fetches it to open it on the computer
      const maxBytes = u.searchParams.get('open') === '1' && !req.headers['x-takt-remote'] ? REMOTE_OPEN_MAX_BYTES : REMOTE_PREVIEW_MAX_BYTES;
      const found = await resolveReadableLocalFile(reqPath, cwd, nodeId, maxBytes);
      const ext = path.extname(found.localPath || found.remotePath || '').toLowerCase();
      if (!/^\.(?:png|jpe?g|gif|webp|avif|bmp|heic)$/.test(ext) && closedToPhone(req, found.localPath, found.node)) {
        res.writeHead(403);
        res.end('forbidden');
        return;
      }
      const contentType = MIME_MAP[ext] || 'application/octet-stream';

      if (found.readPath && !found.isDir) {
        // Pages from a node run in an opaque origin: their scripts can't drive this workbench's API
        const active = ['.html', '.htm', '.xhtml', '.svg'].includes(ext);
        res.writeHead(200, {
          'Content-Type': contentType,
          'Cache-Control': 'no-cache',
          'X-Content-Type-Options': 'nosniff',
          ...(active ? { 'Content-Security-Policy': 'sandbox allow-scripts allow-forms allow-popups allow-modals' } : {}),
        });
        pipeFileToResponse(found.readPath, res);
        return;
      }

      res.writeHead(404);
      res.end('Local file not found');
      return;
    }

    // API: image pasted into a Claude conversation (cached on the Mac after the first view)
    if (req.method === 'GET' && u.pathname === '/api/chat-image') {
      const r = await ensureChatImageCopy({
        nodeId: u.searchParams.get('nodeId') || '',
        path: u.searchParams.get('path') || '',
        off: u.searchParams.get('off'),
        idx: u.searchParams.get('idx'),
        u: u.searchParams.get('u') || '',
      });
      if (!r.ok) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(r.error || 'not found');
        return;
      }
      res.writeHead(200, {
        'Content-Type': MIME_MAP[path.extname(r.localPath).toLowerCase()] || 'application/octet-stream',
        'Cache-Control': 'private, max-age=604800, immutable',
        'X-Content-Type-Options': 'nosniff',
      });
      pipeFileToResponse(r.localPath, res);
      return;
    }

    // API: open a file from the conversation with its Mac app (or reveal it in Finder)
    if (req.method === 'POST' && u.pathname === '/api/open-local') {
      const body = await readJsonBody(req);
      let target = '';
      let fromRemote = false;
      if (body.chatImage && typeof body.chatImage === 'object') {
        const r = await ensureChatImageCopy(body.chatImage);
        if (!r.ok) {
          sendJson(res, 404, { ok: false, error: r.error });
          return;
        }
        target = r.localPath;
        fromRemote = true;
      } else {
        const r = await resolveReadableLocalFile(String(body.path || ''), String(body.cwd || ''), String(body.nodeId || ''), REMOTE_OPEN_MAX_BYTES);
        if (!r.readPath) {
          sendJson(res, 404, { ok: false, error: r.error || '没有找到该文件' });
          return;
        }
        target = r.readPath;
        fromRemote = r.fromRemote;
      }
      const how = macOpenArgs(target, Boolean(body.reveal));
      const r = await runCmd('open', how.args, 8000);
      sendJson(res, r.exitCode === 0 ? 200 : 500, {
        ok: r.exitCode === 0,
        target,
        mode: how.mode,
        fromRemote,
        error: r.exitCode === 0 ? undefined : (r.stderr.trim() || 'open 失败'),
      });
      return;
    }

    // API: file pasted / dropped into the DockTerm composer -> written straight to the node
    if (req.method === 'POST' && u.pathname === '/api/chat-upload') {
      const node = getNodeById(u.searchParams.get('nodeId') || '');
      const cwd = String(u.searchParams.get('cwd') || '').trim();
      const size = Number(req.headers['content-length'] || 0);
      if (!node || !node.sshHost || !cwd.startsWith('/')) {
        req.resume();
        sendJson(res, 400, { ok: false, error: '缺少节点或工作目录' });
        return;
      }
      if (!size || size > CHAT_UPLOAD_MAX_BYTES) {
        req.resume();
        sendJson(res, 413, { ok: false, error: size ? `文件超过 ${formatByteSize(CHAT_UPLOAD_MAX_BYTES)}` : '空文件' });
        return;
      }
      const r = await uploadChatAttachment(node, cwd, u.searchParams.get('name') || 'file', req, size);
      sendJson(res, r.ok ? 200 : 500, r);
      return;
    }

    // API: Claude usage (5h / weekly) + model list + configured model/effort for a node
    // API: the phone page (remote-gateway.js, a process of its own), when scripts/remote-access.sh has set it up
    if (req.method === 'GET' && u.pathname === '/api/remote-access') {
      const conf = await fsp.readFile(path.join(BASE_TAKT_DIR, 'remote.json'), 'utf8').then(JSON.parse).catch(() => null);
      sendJson(res, 200, conf && conf.host ? { ok: true, host: String(conf.host), adminPort: Number(conf.adminPort) || 3082 } : { ok: true, host: '' });
      return;
    }
    // API: Claude usage per account (from /usage, refreshed periodically while TAKT is open)
    if (req.method === 'GET' && u.pathname === '/api/usage') {
      sendJson(res, 200, usagePoller.snapshot());
      return;
    }
    if (req.method === 'POST' && u.pathname === '/api/usage/refresh') {
      const nodeId = u.searchParams.get('nodeId') || '';
      usagePoller.markViewed();
      const node = nodeId ? loadNodes().find((n) => n.id === nodeId) : null;
      const job = node ? usagePoller.probeNode(node, { force: true }) : usagePoller.refreshAll({ force: true });
      if (u.searchParams.get('wait') === '1') await job.catch(() => {});
      else job.catch(() => {});
      sendJson(res, 200, usagePoller.snapshot());
      return;
    }
    if (req.method === 'POST' && u.pathname === '/api/usage/config') {
      let body = {};
      try { body = (await readJsonBody(req)) || {}; } catch {}
      sendJson(res, 200, { ok: true, intervalMin: usagePoller.setInterval(body.intervalMin) });
      return;
    }

    if (req.method === 'GET' && u.pathname === '/api/claude-meta') {
      const data = await fetchClaudeMeta({
        nodeId: u.searchParams.get('nodeId') || '',
        cwd: u.searchParams.get('cwd') || '',
        parts: u.searchParams.get('parts') || '',
        force: u.searchParams.get('force') === '1',
      });
      sendJson(res, 200, data);
      return;
    }

    // API: Reveal in macOS Finder
    if (req.method === 'POST' && u.pathname === '/api/open-finder') {
      const body = await readJsonBody(req);
      const { localPath, node } = resolveAnyFilePathToLocalAndRemote(body.path || '', body.cwd || '', body.nodeId || '');
      const fallbackDir = (node && node.localWorkDir) || LOCAL_WORK_DIR;
      const target = (localPath && fs.existsSync(localPath)) ? localPath : fallbackDir;
      await runCmd('open', ['-R', target], 3000);
      sendJson(res, 200, { ok: true, target });
      return;
    }

    // API: Move / Reorganize file or folder via Drag & Drop in Right File Tree (Mac Local Disk)
    if (req.method === 'POST' && u.pathname === '/api/files/move') {
      const body = await readJsonBody(req);
      const cwd = String(body.cwd || '').trim();
      const nodeId = String(body.nodeId || '').trim();
      const srcInfo = resolveAnyFilePathToLocalAndRemote(body.sourcePath || '', cwd, nodeId);
      const dstDirInfo = resolveAnyFilePathToLocalAndRemote(body.targetDirPath || cwd, cwd, nodeId);
      if (ON_SERVER) {
        const r = await remoteFiles.move(srcInfo.node, srcInfo.remotePath, dstDirInfo.remotePath);
        sendJson(res, r.ok ? 200 : 400, { ...r, from: srcInfo.remotePath, to: path.posix.join(dstDirInfo.remotePath, path.posix.basename(srcInfo.remotePath)) });
        return;
      }
      if (!srcInfo.localPath || !dstDirInfo.localPath || !srcInfo.localPath.startsWith(BASE_TAKT_DIR) || !dstDirInfo.localPath.startsWith(BASE_TAKT_DIR)) {
        sendJson(res, 400, { ok: false, error: '非法路径：仅允许在本地工作区内拖拽移动' });
        return;
      }
      const baseName = path.basename(srcInfo.localPath);
      const newLocalPath = path.join(dstDirInfo.localPath, baseName);
      if (newLocalPath === srcInfo.localPath || newLocalPath.startsWith(srcInfo.localPath + path.sep)) {
        sendJson(res, 400, { ok: false, error: '不能将目录移动到其自身或子目录中' });
        return;
      }
      if (!fs.existsSync(srcInfo.localPath)) {
        sendJson(res, 404, { ok: false, error: '源路径不存在' });
        return;
      }
      await fsp.mkdir(path.dirname(newLocalPath), { recursive: true });
      await fsp.rename(srcInfo.localPath, newLocalPath);
      sendJson(res, 200, { ok: true, from: srcInfo.localPath, to: newLocalPath });
      return;
    }

    // API: Upload file(s) dropped from macOS Finder into Right File Tree (Mac Local Disk)
    if (req.method === 'POST' && u.pathname === '/api/files/upload') {
      const body = await readJsonBody(req);
      const cwd = String(body.cwd || '').trim();
      const nodeId = String(body.nodeId || '').trim();
      const dstDirInfo = resolveAnyFilePathToLocalAndRemote(body.targetDirPath || cwd, cwd, nodeId);
      const fileName = path.basename(String(body.fileName || '').trim());
      const contentBase64 = String(body.contentBase64 || '');
      if (ON_SERVER && fileName) {
        const to = path.posix.join(dstDirInfo.remotePath, fileName);
        const data = Buffer.from(contentBase64, 'base64');
        const r = await remoteFiles.write(dstDirInfo.node, to, data);
        sendJson(res, r.ok ? 200 : 400, { ...r, path: to, size: data.length });
        return;
      }
      if (!fileName || !dstDirInfo.localPath || !(inWorkFolder(dstDirInfo.localPath, dstDirInfo.node) || (dstDirInfo.localPath.startsWith(BASE_TAKT_DIR) && !req.headers['x-takt-remote']))) {
        sendJson(res, 400, { ok: false, error: '无效的文件名或目标目录' });
        return;
      }
      await fsp.mkdir(dstDirInfo.localPath, { recursive: true });
      const dstFileLocal = path.join(dstDirInfo.localPath, fileName);
      const buf = Buffer.from(contentBase64, 'base64');
      await fsp.writeFile(dstFileLocal, buf);
      sendJson(res, 200, { ok: true, path: dstFileLocal, size: buf.length });
      return;
    }

    // API: Create subfolder inside Right File Tree (Mac Local Disk)
    if (req.method === 'POST' && u.pathname === '/api/files/mkdir') {
      const body = await readJsonBody(req);
      const cwd = String(body.cwd || '').trim();
      const nodeId = String(body.nodeId || '').trim();
      const parentInfo = resolveAnyFilePathToLocalAndRemote(body.parentDirPath || cwd, cwd, nodeId);
      const folderName = path.basename(String(body.name || '').trim());
      if (ON_SERVER && folderName) {
        const at = path.posix.join(parentInfo.remotePath, folderName);
        const r = await remoteFiles.mkdir(parentInfo.node, at);
        sendJson(res, r.ok ? 200 : 400, { ...r, path: at });
        return;
      }
      if (!folderName || !parentInfo.localPath || !(inWorkFolder(parentInfo.localPath, parentInfo.node) || (parentInfo.localPath.startsWith(BASE_TAKT_DIR) && !req.headers['x-takt-remote']))) {
        sendJson(res, 400, { ok: false, error: '目录名不能为空' });
        return;
      }
      const newLocal = path.join(parentInfo.localPath, folderName);
      await fsp.mkdir(newLocal, { recursive: true });
      sendJson(res, 200, { ok: true, path: newLocal });
      return;
    }

    // API: Pop out active session in macOS native Terminal.app (attached to the same remote tmux session & Linux host)
    if (req.method === 'POST' && u.pathname === '/api/open-system-terminal') {
      const body = await readJsonBody(req);
      const tabId = String(body.tabId || 'default').trim();
      const cwd = String(body.cwd || '/root/work').trim();
      const node = getNodeById(body.nodeId || body.sshHost);
      const sshHost = String(body.sshHost || node.sshHost || '').trim();
      const launcherScript = path.join(__dirname, 'native-ssh-session.sh');
      const routeArgsFile = sshHost && sshHost === node.sshHost ? routeSelector.argsFileFor(node) : '';
      const cmdStr = `/bin/bash ${shSingleQuote(launcherScript)} ${shSingleQuote(tabId)} ${shSingleQuote(cwd)} ${shSingleQuote(sshHost)} ${shSingleQuote(routeArgsFile)}`;
      const osa = `tell application "Terminal"
        activate
        do script ${JSON.stringify(cmdStr)}
      end tell`;
      await runCmd('osascript', ['-e', osa], 4000);
      sendJson(res, 200, { ok: true });
      return;
    }

    // API: SSH route per node (GET /api/routes[?probe=1], POST /api/routes {nodeId, mode, probe}), see route-selector.js
    if (await routeSelector.handleApi(req, res, u, { readJsonBody, sendJson })) return;

    // API: Bottom Status Bar
    if (req.method === 'GET' && u.pathname === '/api/status') {
      noteUiStatusPoll();
      const st = await getCombinedSystemStatus();
      sendJson(res, 200, st);
      return;
    }

    // API: heal MCP tunnels. ?nodes=<id,id> (or, from the heal button, every node). Cheap and idempotent: it
    // answers from the cached health, acts only on nodes whose tunnel is not healthy, at most once per node per
    // minute (healGate; the MCP watchdog probes again before it rebuilds anything) and never on a healthy node.
    if (req.method === 'POST' && u.pathname === '/api/heal') {
      const requested = healPolicy.parseNodeList(u.searchParams.get('nodes'));
      let st = await getCombinedSystemStatus();
      if (ON_SERVER) {
        // the tunnels start on the computer: it is told with its next report
        const ids = (requested.length ? requested : Object.keys(st.nodesStatus)).filter((id) => st.nodesStatus[id] && st.nodesStatus[id].online && st.nodesStatus[id].mcpOk !== true);
        const asked = st.mcp.localHttpOk && ids.length ? computers.askHeal(ids) : false;
        if (asked) await new Promise((r) => setTimeout(r, 15000));
        sendJson(res, 200, { ...(asked ? await getCombinedSystemStatus() : st), heal: { requested, healing: asked ? ids : [], skipped: [], ...(st.mcp.localHttpOk ? {} : { reason: 'computer-offline' }) } });
        return;
      }
      if (!st.mcp.localHttpOk) {
        // the MCP server itself does not answer: the supervisor starts it unless something holds the port
        if (MCP_SUPERVISOR_ENABLED) await mcpSupervisor.ensure({ immediate: true });
        sendJson(res, 200, { ...st, heal: { requested, healing: [], skipped: [], reason: 'mcp-offline' } });
        return;
      }
      const ids = requested.length ? requested : Object.keys(st.nodesStatus);
      const skipped = [];
      const unhealthy = [];
      for (const id of ids) {
        const n = st.nodesStatus[id];
        if (!n) skipped.push({ id, reason: 'unknown node' });
        else if (n.tunnel === 'ok' || n.mcpOk === true) skipped.push({ id, reason: 'healthy' });
        else if (!n.online || n.tunnel === 'unreachable') skipped.push({ id, reason: 'unreachable' });
        else if (n.healing) skipped.push({ id, reason: 'healing' });
        else unhealthy.push(id);
      }
      const allowed = healGate.take(unhealthy);
      for (const id of unhealthy) if (!allowed.includes(id)) skipped.push({ id, reason: 'healed less than a minute ago' });
      if (allowed.length) {
        // wait a little for the result (the heal button shows it); the heal itself goes on regardless
        await mcpSupervisor.heal(allowed, { timeoutMs: 15000 }).catch(() => null);
        st = await getCombinedSystemStatus();
      }
      sendJson(res, 200, { ...st, heal: { requested, healing: allowed, skipped } });
      return;
    }

    res.writeHead(404);
    res.end('Not found');
  } catch (err) {
    sendJson(res, 500, { ok: false, error: err.message });
  }
});

// WebSocket Server for Multi-Tab Persistent Terminal Sessions & Claude Chat Stream
const wss = new WebSocketServer({ noServer: true });
const chatWss = new WebSocketServer({ noServer: true });

wss.on('error', (err) => logServerError('ws server (terminals)', err));
chatWss.on('error', (err) => logServerError('ws server (chat)', err));

server.on('upgrade', (req, socket, head) => {
  socket.on('error', () => {});
  let u;
  try {
    u = new URL(req.url, 'http://127.0.0.1');
  } catch {
    socket.destroy();
    return;
  }
  if (!isLoopbackHost(req.headers.host) || (req.headers.origin && !isSameLocalOrigin(req.headers.origin))) {
    socket.destroy();
    return;
  }
  if (u.pathname === '/ws/term') {
    wss.handleUpgrade(req, socket, head, (ws) => {
      // an invalid or oversized frame is emitted as 'error': without a listener it would crash the server
      ws.on('error', (err) => logServerError('terminal ws', err));
      wss.emit('connection', ws, req, u);
    });
  } else if (u.pathname === '/ws/chat') {
    chatWss.handleUpgrade(req, socket, head, (ws) => {
      ws.on('error', (err) => logServerError('chat ws', err));
      chatHub.handleConnection(ws, req, u);
    });
  } else {
    socket.destroy();
  }
});

wss.on('connection', (ws, _req, u) => {
  const tabId = String(u.searchParams.get('tabId') || '').trim() || crypto.randomUUID();
  const sessionId = String(u.searchParams.get('sessionId') || tabId).trim();
  const cwd = String(u.searchParams.get('cwd') || '/root/work').trim();
  const nodeId = String(u.searchParams.get('nodeId') || '').trim();
  const sshHost = String(u.searchParams.get('sshHost') || '').trim();
  const title = String(u.searchParams.get('title') || '').trim();
  const resume = u.searchParams.get('resume') !== '0';
  const mode = String(u.searchParams.get('mode') || 'claude').trim();
  const cols = Number(u.searchParams.get('cols') || 120);
  const rows = Number(u.searchParams.get('rows') || 36);

  // never a second terminal on a conversation another open tab already shows
  if (!activePtyTabs.has(tabId) && mode !== 'shell') {
    const existing = sessionLife.findOpenTabForConversation({ nodeId, sshHost, convId: sessionId, exceptTabId: tabId });
    if (existing) {
      try { ws.send(JSON.stringify({ type: 'dedupe', tabId, existingTabId: existing.tabId, tab: existing })); } catch {}
      try { ws.close(); } catch {}
      return;
    }
  }

  const isNew = !activePtyTabs.has(tabId);
  const tab = getOrCreatePtyTab({ tabId, sessionId, title, cwd, resume, mode, nodeId, sshHost });
  // A terminal opened on the phone goes when the phone leaves it; the tmux session on the machine stays
  if (u.searchParams.get('passing') !== '1') tab.passing = false;
  else if (isNew) tab.passing = true;
  tab.clients.add(ws);

  try {
    if (cols > 10 && rows > 5) {
      tab.ptyProc.resize(cols, rows);
    }
  } catch {}

  if (tab.scrollback.length > 0) {
    try {
      ws.send(JSON.stringify({
        type: 'output',
        tabId: tab.tabId,
        data: tab.scrollback.join(''),
        replay: true,
      }));
    } catch {}
  }

  ws.on('message', (raw) => {
    try {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'input' && typeof msg.data === 'string') {
        if (!tab.exited) tab.ptyProc.write(msg.data);
      } else if (msg.type === 'resize' && msg.cols > 10 && msg.rows > 4) {
        tab.ptyProc.resize(Number(msg.cols), Number(msg.rows));
      } else if (msg.type === 'kill') {
        closePtyTab(tab.tabId, tab.nodeId);
      }
    } catch {}
  });

  ws.on('close', () => {
    tab.clients.delete(ws);
    if (!tab.passing || tab.clients.size) return;
    if (activePtyTabs.get(tab.tabId) === tab) activePtyTabs.delete(tab.tabId);
    try { tab.ptyProc.kill(); } catch {}
  });
});

server.on('clientError', (err, socket) => {
  try { socket.destroy(); } catch {}
});
server.on('error', (err) => {
  if (!serverListening && err && (err.code === 'EADDRINUSE' || err.code === 'EACCES')) {
    // fatal at startup: another workbench owns the port (or it is not allowed)
    console.error(`[fatal] cannot listen on 127.0.0.1:${PORT}: ${err.message}`);
    process.exit(1);
  }
  logServerError('http server', err);
});

server.listen(PORT, '127.0.0.1', () => {
  serverListening = true;
  const url = `http://127.0.0.1:${PORT}`;
  const logLine = `[${new Date().toISOString()}] TAKT Multi-Node Workbench listening on ${url}\n`;
  try {
    fs.writeFileSync(DSH_WEB_LOG, logLine, 'utf8');
  } catch {}
  console.log(logLine.trim());
  if (MACHINE) {
    let token = '';
    try { token = fs.readFileSync(cfg.CLOUD_TOKEN_FILE, 'utf8').trim(); } catch {}
    const [node] = loadNodes();
    if (!token || !node) console.error(`[cloud] no token in ${cfg.CLOUD_TOKEN_FILE}: run scripts/cloud.sh add on the computer`);
    else createCloudLink({ url: cfg.CLOUD, node: node.id, token, port: PORT, onConfig: takeCloudConfig, log: (m) => console.log(`[${new Date().toISOString()}] [cloud] ${m}`) });
  }
});
