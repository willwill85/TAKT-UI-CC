'use strict';

/**
 * Gives a connected server what it needs to be let in by the MCP server: the token, in a file only the SSH user can
 * read (~/.takt/mcp-token), and in the Authorization header of an HTTP entry in ~/.claude.json. Also updates TAKT's
 * stdio client there, where it is installed.
 *
 * The token goes through the standard input of ssh: on a command line every user of the server could see it.
 *
 *   node mcp-server/node-access.js        all servers, e.g. after a new token
 */

const fs = require('node:fs');
const path = require('node:path');

const CLIENT = path.join(__dirname, 'node-client.js');

const ACCESS_PY = String.raw`
import json, os, subprocess, sys, tempfile
cfg = json.loads(sys.stdin.read())
token, source = cfg["token"], cfg["client"]
home = os.path.expanduser("~")
out = {"ok": True, "token": "same", "client": "none", "http": 0}

def put(path, text, mode):
    fd, tmp = tempfile.mkstemp(prefix=".takt-", dir=os.path.dirname(path))  # 0600 from the start
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(text)
        os.chmod(tmp, mode)
        os.replace(tmp, path)
    except Exception:
        os.unlink(tmp)
        raise

def read(path):
    try:
        with open(path, "r", encoding="utf-8") as f:
            return f.read()
    except Exception:
        return None

folder = os.path.join(home, ".takt")
os.makedirs(folder, mode=0o700, exist_ok=True)
token_file = os.path.join(folder, "mcp-token")
if (read(token_file) or "").strip() != token or os.stat(token_file).st_mode & 0o077:
    put(token_file, token + "\n", 0o600)
    out["token"] = "written"

client = cfg["clientPath"]
have = read(client)
if have is not None:
    if have == source:
        out["client"] = "same"
    elif "mac-industrial" not in have:
        out["client"] = "foreign"
    else:
        keep = os.path.join(folder, "mac-industrial-mcp-client.before")
        if not os.path.exists(keep):
            put(keep, have, 0o600)
        if os.access(os.path.dirname(client), os.W_OK):
            put(client, source, os.stat(client).st_mode & 0o777)
            out["client"] = "updated"
        else:  # installed by root: keeps its owner and mode
            new = os.path.join(folder, "mac-industrial-mcp-client.new")
            put(new, source, 0o600)
            r = subprocess.run(["sudo", "-n", "cp", new, client], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            os.unlink(new)
            out["client"] = "updated" if r.returncode == 0 else "same" if "mcp-token" in have else "not writable"

path = os.path.join(home, ".claude.json")
text = read(path)
try:
    conf = json.loads(text) if text else None
except Exception:
    conf = None
if isinstance(conf, dict):
    places = [conf] + [p for p in (conf.get("projects") or {}).values() if isinstance(p, dict)]
    want = "Bearer " + token
    for p in places:
        e = (p.get("mcpServers") or {}).get("mac-industrial") if isinstance(p.get("mcpServers"), dict) else None
        if not isinstance(e, dict) or e.get("type") != "http" or not str(e.get("url", "")).startswith(cfg["urlStart"]):
            continue
        if (e.get("headers") or {}).get("Authorization") != want:
            e["headers"] = dict(e.get("headers") or {}, Authorization=want)
            out["http"] += 1
    if out["http"]:
        put(os.path.realpath(path), json.dumps(conf, indent=2, ensure_ascii=False), 0o600)
print(json.dumps(out))
`.trim();

/** run(remoteCommand, input) -> { exitCode, stdout, stderr }: the command on the node, with text on its standard input */
async function pushNodeAccess({ run, token, port, clientPath = '/usr/local/bin/mac-industrial-mcp-client' }) {
  const input = JSON.stringify({ token, client: fs.readFileSync(CLIENT, 'utf8'), clientPath, urlStart: `http://127.0.0.1:${port}/` });
  const code = Buffer.from(ACCESS_PY, 'utf8').toString('base64');
  const r = await run(`python3 -c "import base64;exec(base64.b64decode('${code}'))"`, input);
  try {
    return JSON.parse(String(r.stdout || '').trim().split('\n').pop());
  } catch {
    return { ok: false, error: String((r && r.stderr) || '').trim().split('\n').pop() || `exit ${r && r.exitCode}` };
  }
}

async function main() {
  const { spawnSync } = require('node:child_process');
  const cfg = require('../config');
  const file = path.join(cfg.TAKT_HOME, 'nodes.json');
  const all = JSON.parse(fs.readFileSync(file, 'utf8'));
  let failed = 0;
  for (const n of (Array.isArray(all) ? all : all.nodes || []).filter((x) => x.enabled !== false && x.sshHost)) {
    const run = (cmd, input) => {
      const r = spawnSync('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-o', 'ClearAllForwardings=yes', n.sshHost, cmd], { input, encoding: 'utf8', timeout: 40000 });
      return { exitCode: r.status, stdout: r.stdout, stderr: r.stderr };
    };
    const r = await pushNodeAccess({ run, token: cfg.getMcpToken(), port: cfg.MCP_PORT });
    if (!r.ok) failed += 1;
    console.log(`${n.badge || n.id}: ${JSON.stringify(r)}`);
  }
  process.exit(failed ? 1 : 0);
}

if (require.main === module) main().catch((e) => { console.error(e.message); process.exit(1); });

module.exports = { ACCESS_PY, pushNodeAccess };
