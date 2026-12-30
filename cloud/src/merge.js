'use strict';

/** Answers of several machines, each about itself, put together as the one answer the pages expect (docs/CLOUD.md). */

const OFFLINE = '离线';
const concat = (parts, key) => parts.flatMap((p) => (p && Array.isArray(p[key]) ? p[key] : []));
const publicNode = ({ token, ...n }) => ({ localWorkDir: '', syncthingFolderId: '', syncthingDeviceId: '', ...n });

/** answers: Map node id -> answer now; kept: Map node id -> the last one it sent, for machines that are off */
function mergeTree(nodes, answers, kept, { tags = [], projectTags = {} } = {}) {
  const live = [];
  const folders = [];
  const list = nodes.map((n) => {
    const now = answers.get(n.id);
    const t = now || kept.get(n.id) || {};
    if (now) live.push(now);
    const own = { nodeName: n.name, nodeBadge: n.badge, sshHost: n.sshHost || '' };
    for (const f of t.folders || []) {
      folders.push({ ...f, ...own, online: Boolean(now), pinnedVisible: Boolean(f.pinnedVisible || projectTags[f.key]), sessions: (f.sessions || []).map((s) => ({ ...s, ...own })) });
    }
    const st = (t.nodes || [])[0] || {};
    return { ...publicNode(n), online: Boolean(now), lastSyncAt: st.lastSyncAt || 0, projectCount: st.projectCount || 0, sessionCount: st.sessionCount || 0 };
  });
  const host = new Map(nodes.map((n) => [n.id, n.sshHost || '']));
  return {
    ok: true,
    source: 'cloud',
    nodes: list,
    folders,
    tags,
    projectTags,
    openTabs: concat(live, 'openTabs').map((t) => ({ ...t, sshHost: host.get(t.nodeId) || '' })),
    dormant: concat(live, 'dormant'),
    tabConversations: concat(live, 'tabConversations'),
  };
}

const needsYou = (sessions) => sessions.filter((s) => s.dot === 'asking' || s.dot === 'done').length;

/** states: Map node id -> { sessions, nodes } */
function mergeStates(nodes, states, settings, now = Date.now()) {
  const known = new Set(nodes.map((n) => n.id));
  const sessions = Array.from(states).filter(([id]) => known.has(id)).flatMap(([, s]) => s.sessions).sort((a, b) => a.key.localeCompare(b.key));
  return { sessions, nodes: nodeLights(nodes, states), settings, needsYou: needsYou(sessions), serverNow: now };
}

const nodeLights = (nodes, states) => nodes.map((n) => {
  const s = states.get(n.id);
  const l = s && s.on !== false ? (s.nodes || [])[0] : null;
  return l ? { ...l, id: n.id, badge: n.badge || n.id } : { id: n.id, badge: n.badge || n.id, online: false, error: OFFLINE, at: 0 };
});

/** Feeds of the machines, held together; change() returns what to tell the pages, or null */
function createFeed() {
  const states = new Map(); // node id -> { sessions: Map key -> session, nodes, on }
  const view = () => new Map(Array.from(states, ([id, s]) => [id, { sessions: Array.from(s.sessions.values()), nodes: s.nodes, on: s.on }]));
  const total = () => needsYou(Array.from(states.values()).flatMap((s) => Array.from(s.sessions.values())));
  // a machine speaks for itself only
  const own = (id, list) => (Array.isArray(list) ? list.filter((s) => s && s.nodeId === id && typeof s.key === 'string') : []);
  return {
    view,
    total,
    has: (id) => Boolean(states.get(id) && states.get(id).on),
    snapshot(id, snap) {
      const had = states.get(id);
      const sessions = new Map(own(id, snap.sessions).map((s) => [s.key, s]));
      states.set(id, { sessions, nodes: snap.nodes || [], on: true });
      const removed = had ? Array.from(had.sessions.keys()).filter((k) => !sessions.has(k)) : [];
      return { upserts: Array.from(sessions.values()), removed, needsYou: total(), nodes: true };
    },
    change(id, msg) {
      const s = states.get(id);
      if (!s) return null;
      const upserts = own(id, msg.upserts);
      const removed = (msg.removed || []).filter((k) => s.sessions.delete(k));
      for (const e of upserts) s.sessions.set(e.key, e);
      if (msg.nodes) s.nodes = msg.nodes;
      return { upserts, removed, needsYou: total(), nodes: Boolean(msg.nodes) };
    },
    off(id) {
      const s = states.get(id);
      if (!s || !s.on) return null;
      s.on = false;
      return { upserts: [], removed: [], needsYou: total(), nodes: true };
    },
    forget(id) { states.delete(id); },
  };
}

/** The bottom bar. computer: the status document of a computer whose tools are on, or null */
function mergeStatus(nodes, answers, { computers = [], computer = null, rtt = {}, now = Date.now() } = {}) {
  const nodesStatus = {};
  for (const n of nodes) {
    const a = answers.get(n.id);
    const s = (a && a.nodesStatus && a.nodesStatus[n.id]) || null;
    const c = (computer && computer.nodesStatus && computer.nodesStatus[n.id]) || null;
    nodesStatus[n.id] = {
      mcpOk: null, tunnel: 'unknown', healing: false, lastHealAt: 0, edaOk: false, egressIp: '', processCount: 0, tailscaleOk: false, tailscaleIp: '', lastScanAt: 0,
      ...(s || {}),
      ...(c ? { healing: Boolean(c.healing), egressIp: c.egressIp || '', lastHealAt: c.lastHealAt || 0 } : {}),
      id: n.id,
      name: n.name || n.id,
      badge: n.badge || n.id,
      sshHost: n.sshHost || '',
      online: Boolean(s),
      needsHeal: Boolean(s && s.mcpOk !== true && c && c.needsHeal && !c.healing),
      pingMs: s && Number.isFinite(rtt[n.id]) ? rtt[n.id] : null,
    };
  }
  const all = Object.values(nodesStatus);
  const on = all.filter((n) => n.online);
  const withTools = on.filter((n) => n.mcpOk === true);
  const pings = on.map((n) => n.pingMs).filter(Number.isFinite);
  const sum = (f) => Array.from(answers.values()).reduce((t, a) => t + (Number(f(a)) || 0), 0);
  const ts = Array.from(answers.values()).find((a) => a && a.tailscale && a.tailscale.ok);
  const sync = (computer && computer.diskSync) || {};
  return {
    ok: true,
    cloud: true,
    ssh: {
      online: on.length > 0,
      host: on.map((n) => n.sshHost || n.id).join('+'),
      egressIp: '',
      pingMs: pings.length ? Math.min(...pings) : null,
      remoteCliProcesses: sum((a) => a && a.ssh && a.ssh.remoteCliProcesses),
      activeWorkbenchTabs: sum((a) => a && a.ssh && a.ssh.activeWorkbenchTabs),
      onlineNodesCount: on.length,
      totalNodesCount: all.length || 1,
    },
    nodesStatus,
    healNodes: all.filter((n) => n.needsHeal).map((n) => n.id),
    tailscale: ts ? ts.tailscale : { ok: false, remoteDaemonActive: false, remoteIp: '', localIp: '' },
    mcp: {
      ok: withTools.length > 0,
      localHttpOk: Boolean(computer) || withTools.length > 0,
      remoteTunnelOk: withTools.length > 0,
      edaBridgeOk: on.some((n) => n.edaOk),
      tools: (computer && computer.mcpStatus && computer.mcpStatus.tools) || 23,
      failedHosts: computer ? on.filter((n) => n.mcpOk !== true).map((n) => n.sshHost || n.id) : [],
      healthyHosts: withTools.map((n) => n.sshHost || n.id),
    },
    syncthing: {
      ok: Boolean(sync.connected) || sync.inSyncFiles > 0,
      connected: Boolean(sync.connected),
      state: sync.state || 'idle',
      inSyncFiles: sync.inSyncFiles || 0,
      globalFiles: sync.globalFiles || 0,
      needFiles: sync.needFiles || 0,
      needBytes: sync.needBytes || 0,
    },
    healing: Boolean(computer && computer.healing),
    computers,
    routes: {},
    timestamp: now,
  };
}

function mergeHealth(nodes, answers) {
  return {
    ok: true,
    nodes: nodes.map((n) => {
      const a = answers.get(n.id);
      const s = a && (a.nodes || [])[0];
      return { ...(s || { takenAt: 0, error: OFFLINE, mem: null, sessionCount: 0, detachedCount: 0, claudeRssKb: 0, autoClose: '' }), id: n.id, badge: n.badge || n.id, name: n.name || '' };
    }),
    dormant: concat(Array.from(answers.values()), 'dormant'),
    tabConversations: concat(Array.from(answers.values()), 'tabConversations'),
  };
}

/** Machines signed in to the same account are one entry, with the numbers read last */
function mergeUsage(nodes, answers, intervalMin) {
  const accounts = new Map();
  const parts = nodes.map((n) => answers.get(n.id)).filter(Boolean);
  for (const a of concat(parts, 'accounts')) {
    const had = accounts.get(a.id);
    if (!had) { accounts.set(a.id, { ...a, nodes: [...(a.nodes || [])], windows: a.windows || [] }); continue; }
    had.nodes.push(...(a.nodes || []));
    had.running = had.running || Boolean(a.running);
    if ((a.windows || []).length && (a.fetchedAt || 0) >= (had.fetchedAt || 0)) Object.assign(had, { windows: a.windows, fetchedAt: a.fetchedAt || 0, plan: a.plan || had.plan, error: a.error || '' });
  }
  return { ok: true, intervalMin, accounts: Array.from(accounts.values()), unavailable: concat(parts, 'unavailable'), pending: concat(parts, 'pending') };
}

function mergeSearch(nodes, answers, q) {
  const hits = concat(Array.from(answers.values()), 'hits').sort((a, b) => (a.ts < b.ts ? 1 : a.ts > b.ts ? -1 : 0));
  return {
    ok: true,
    q,
    hits,
    nodes: nodes.map((n) => {
      const a = answers.get(n.id);
      return { ...((a && (a.nodes || [])[0]) || { pending: 0, total: 0, error: OFFLINE }), id: n.id, badge: n.badge || n.id };
    }),
  };
}

module.exports = { publicNode, mergeTree, mergeStates, nodeLights, createFeed, mergeStatus, mergeHealth, mergeUsage, mergeSearch };
