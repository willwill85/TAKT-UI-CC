'use strict';
/**
 * TAKT-UI-CC — shared runtime configuration.
 *
 * Every path / port the system uses is derived from here, so nothing is tied to one user's machine.
 * All values can be overridden with environment variables (see docs/CONFIGURATION.md).
 */
const os = require('node:os');
const path = require('node:path');

const HOME = os.homedir();

// Runtime data directory (nodes.json, SQLite DB, logs, per-node work folders live here).
const TAKT_HOME = path.resolve(process.env.TAKT_HOME || path.join(HOME, '.takt-ai'));

const fs = require('node:fs');
const crypto = require('node:crypto');

/**
 * Optional per-machine settings in `$TAKT_HOME/config.json`, e.g. {"workspaceLinkDir": "~/Documents/Servers"}.
 * Environment variables always win over the file. A missing file is normal; an invalid one is ignored.
 */
const CONFIG_FILE = path.join(TAKT_HOME, 'config.json');
function readConfigFile() {
  try {
    const parsed = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch (err) {
    if (err && err.code !== 'ENOENT') console.warn(`[config] ignoring ${CONFIG_FILE}: ${err.message}`);
    return {};
  }
}
const fileConfig = readConfigFile();

// "~", "~/x" -> home; relative -> absolute; '' stays '' (= setting off)
function resolveUserPath(p) {
  const s = String(p || '').trim();
  if (!s) return '';
  if (s === '~') return HOME;
  if (s.startsWith('~/')) return path.join(HOME, s.slice(2));
  return path.resolve(s);
}

function syncthingConfigCandidates() {
  return [
    path.join(HOME, 'Library/Application Support/Syncthing/config.xml'), // macOS
    path.join(HOME, '.local/state/syncthing/config.xml'), // Linux (new)
    path.join(HOME, '.config/syncthing/config.xml'), // Linux (old)
  ];
}

/**
 * Shared secret protecting the MCP endpoint (which can run commands on this machine).
 * Generated once, stored with mode 0600, written into each remote node's ~/.claude.json on provisioning.
 */
function getMcpToken() {
  if (process.env.TAKT_MCP_TOKEN) return process.env.TAKT_MCP_TOKEN;
  const file = path.join(TAKT_HOME, 'mcp-token');
  try {
    const existing = fs.readFileSync(file, 'utf8').trim();
    if (existing) return existing;
  } catch {}
  const token = crypto.randomBytes(24).toString('hex');
  fs.mkdirSync(TAKT_HOME, { recursive: true });
  fs.writeFileSync(file, token + '\n', { mode: 0o600 });
  return token;
}

// Where TAKT itself runs. On a server that is always on: {"role": "hub"} (docs/HUB.md). In Cloudflare: each machine has
// {"role": "machine", "cloud": "https://<host>"} and looks after itself only (docs/CLOUD.md). A computer that uses one
// of these: {"hub": "<ssh host>"} or {"cloud": "https://<host>"}; nothing but the door to it then runs here.
const ROLE = ['hub', 'machine'].find((r) => r === String(process.env.TAKT_ROLE || fileConfig.role || '')) || '';
const CLOUD = ROLE === 'hub' ? '' : String(process.env.TAKT_CLOUD || fileConfig.cloud || '').trim().replace(/\/+$/, '');
if (CLOUD && !/^https:\/\/[a-z0-9.-]+$|^http:\/\/(?:127\.0\.0\.1|localhost|[a-z0-9-]+)(?::\d+)?$/.test(CLOUD)) throw new Error(`not an address of a TAKT in Cloudflare: ${CLOUD}`);
if (ROLE === 'machine' && !CLOUD) throw new Error('config.json: "role": "machine" needs "cloud"');
const HUB = ROLE || CLOUD ? '' : String(process.env.TAKT_HUB || fileConfig.hub || '').trim();
if (HUB && !/^[A-Za-z0-9][A-Za-z0-9._@-]*$/.test(HUB)) throw new Error(`not an ssh host: ${HUB}`);

module.exports = {
  HOME,
  ROLE,
  HUB,
  CLOUD,
  CLOUD_TOKEN_FILE: path.join(TAKT_HOME, 'cloud-token'), // a machine's own
  CLOUD_DEVICE_FILE: path.join(TAKT_HOME, 'cloud-device'), // a computer's own
  // another TAKT looks after the same machines at the moment: this one closes no idle conversations
  TRIAL: fileConfig.trial === true,
  HUB_PORT: Number(process.env.TAKT_HUB_PORT || fileConfig.hubPort || 3080),
  getMcpToken,
  MCP_HOST: process.env.TAKT_MCP_HOST || '127.0.0.1',
  TAKT_HOME,
  REPO_ROOT: __dirname,

  // Web workbench (browser / desktop shell loads this)
  PORT: Number(process.env.TAKT_PORT || process.env.PORT || 3080),
  // Local MCP server, reverse-tunnelled to every Linux node
  MCP_PORT: Number(process.env.TAKT_MCP_PORT || process.env.MAC_MCP_PORT || 18765),
  // EasyEDA bridge (optional MCP tool pack)
  EDA_PORT: Number(process.env.TAKT_EDA_PORT || 49620),

  NODES_FILE: path.join(TAKT_HOME, 'nodes.json'),
  SESSION_TITLES_FILE: path.join(TAKT_HOME, 'session-titles.json'),
  DB_FILE: path.join(TAKT_HOME, 'takt-workbench.sqlite'),
  LOG_DIR: path.join(TAKT_HOME, 'logs'),
  DEFAULT_WORK_DIR: path.join(TAKT_HOME, 'work'),

  // ControlMaster sockets for the MCP reverse tunnels (one per node)
  SSH_SOCKET_DIR: path.join(HOME, '.ssh', 'sockets'),

  // Optional: also drop a convenience symlink "<alias> -> <local work dir>" into this folder, and accept
  // "<folder>/<alias>/..." paths as that node's files. Env TAKT_WORKSPACE_LINK_DIR, else config.json
  // "workspaceLinkDir"; '' = off.
  WORKSPACE_LINK_DIR: resolveUserPath(
    process.env.TAKT_WORKSPACE_LINK_DIR || (typeof fileConfig.workspaceLinkDir === 'string' ? fileConfig.workspaceLinkDir : '')
  ),
  CONFIG_FILE,

  // First node created on a fresh install (no SSH host bound yet)
  PRIMARY_NODE_ID: 'node-1',

  syncthingConfigCandidates,
  findSyncthingConfig() {
    if (process.env.TAKT_SYNCTHING_CONFIG) return process.env.TAKT_SYNCTHING_CONFIG;
    return syncthingConfigCandidates().find((p) => fs.existsSync(p)) || syncthingConfigCandidates()[0];
  },
  SYNCTHING_URL: process.env.TAKT_SYNCTHING_URL || 'http://127.0.0.1:8384',

  // Optional external tool locations for the MCP tool pack
  EASYEDA_BRIDGE_SCRIPT: process.env.TAKT_EASYEDA_BRIDGE || '',
  IDF_EXPORT_SH: process.env.TAKT_IDF_EXPORT || path.join(HOME, 'esp/esp-idf/export.sh'),
  ESP_PYTHON_ENV: process.env.TAKT_ESP_PYTHON_ENV || path.join(HOME, '.espressif/python_env/idf5.1_py3.9_env'),
};
