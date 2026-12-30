'use strict';
/**
 * Session life: wires the idle reaper (session-reaper.js) and the one-Claude-per-conversation guard
 * (conversation-guard.js) into the server, and serves their HTTP API:
 *
 *   GET  /api/sessions-health?tabs=<node~tab,...>   memory + session counts of every node (cached, no SSH);
 *                                                   the UI also reports the tabs it has open
 *   GET  /api/nodes/:id/sessions-health[?refresh=1] memory + takt_* sessions (idle, RSS, busy, attached)
 *   POST /api/nodes/:id/sessions-settings           { autoClose: '2h'|'6h'|'12h'|'24h'|'3d'|'off' }
 *   POST /api/nodes/:id/sessions/close              { session: 'takt_…', force }
 *   POST /api/nodes/:id/conversations/launch        start Claude in a tab, unless its conversation runs already
 *   POST /api/nodes/:id/conversations/open          a tab was opened for a conversation: attach to the running
 *                                                   one, or resume it (claude -r) when the reaper closed it
 */

const path = require('node:path');
const { createSessionReaper, IDLE_OPTIONS, decideClosures, TAKT_SESSION_RE } = require('./session-reaper');
const { createTmuxAliasStore, runGuard } = require('./conversation-guard');
const { buildClaudeLaunchCmd, launchChoiceShell, uncertainResumeId } = require('./claude-chat/tmux-bridge');
const P = require('./remote-procs');

const UI_TAB_TTL_MS = 3 * 60 * 1000;
const SNAPSHOT_CONV_TTL_MS = 6 * 60 * 1000;

function createTmuxAliases(taktHome) {
  const dir = process.env.TAKT_TMUX_ALIAS_DIR || path.join(taktHome, 'tmux-alias');
  // the terminal launcher (native-ssh-session.sh) reads the alias of its tab before every (re)connect
  process.env.TAKT_TMUX_ALIAS_DIR = dir;
  return createTmuxAliasStore(dir);
}

function createSessionLife({
  db,
  loadNodes,
  getNodeById,
  runCmd,
  sshOpts = [],
  handsOff = false,
  activePtyTabs,
  getChatHub = () => null,
  sanitizeTmuxSessionId,
  aliases,
  isNodeOnline = () => true,
  sendJson,
  readJsonBody,
  log = (msg) => console.log(`[session-life] ${msg}`),
}) {
  const uiTabs = new Map(); // "<nodeId>::<tabId>" -> last seen (tabs the browser has open)

  function chat() {
    try { return getChatHub() || null; } catch { return null; }
  }

  function chatTabs() {
    const h = chat();
    if (!h || typeof h.listTabs !== 'function') return [];
    try { return h.listTabs() || []; } catch { return []; }
  }

  function allNodes() {
    try { return loadNodes() || []; } catch { return []; }
  }

  function exactNode(id) {
    return allNodes().find((n) => n.id === id) || null;
  }

  function resolveNodeId(nodeId, sshHost) {
    try {
      const n = getNodeById(nodeId || sshHost);
      return (n && n.id) || nodeId || '';
    } catch {
      return nodeId || '';
    }
  }

  function tmuxOf(tabId) {
    try { return sanitizeTmuxSessionId(tabId); } catch { return ''; }
  }

  // every tab TAKT has open on a node, keyed by the tmux session it shows
  function openTabsOnNode(nodeId) {
    const out = new Map();
    const add = (tabId, info) => {
      const tmux = tmuxOf(tabId);
      if (!tmux || out.has(tmux)) return;
      out.set(tmux, { tabId, tmux, nodeId, ...info });
    };
    for (const t of (activePtyTabs ? activePtyTabs.values() : [])) {
      if (!t || t.exited || t.nodeId !== nodeId) continue;
      add(t.tabId, {
        source: 'pty',
        sessionId: t.sessionId || t.tabId,
        title: t.title || '',
        cwd: t.cwd || '',
        mode: t.mode || 'claude',
        nodeBadge: t.nodeBadge || '',
        sshHost: t.sshHost || '',
        localWorkAlias: t.localWorkAlias || '',
      });
    }
    for (const c of chatTabs()) {
      if (!c || c.nodeId !== nodeId || !(c.clients > 0)) continue;
      add(c.tabId, { source: 'chat', sessionId: c.sessionId || c.tabId, title: c.title || '', cwd: c.cwd || '', mode: 'claude' });
    }
    const now = Date.now();
    for (const [key, seen] of uiTabs) {
      if (now - seen > UI_TAB_TTL_MS) {
        uiTabs.delete(key);
        continue;
      }
      const i = key.indexOf('::');
      if (key.slice(0, i) !== nodeId) continue;
      const tabId = key.slice(i + 2);
      add(tabId, { source: 'ui', sessionId: tabId, title: '', cwd: '', mode: 'claude' });
    }
    return Array.from(out.values());
  }

  function openTmuxSessions(nodeId) {
    return new Set(openTabsOnNode(nodeId).map((t) => t.tmux));
  }

  function lookupTitle(nodeId, convId) {
    if (!convId) return '';
    try {
      const r = db.prepare('SELECT title, custom_title FROM sessions WHERE node_id = ? AND id = ?').get(String(nodeId), String(convId));
      return r ? String(r.custom_title || r.title || '') : '';
    } catch {
      return '';
    }
  }

  const reaper = createSessionReaper({
    db,
    loadNodes,
    runCmd,
    sshOpts,
    isNodeOnline,
    openTmuxSessions,
    handsOff,
    describeSession: (nodeId, sess) => ({ title: lookupTitle(nodeId, sess.claude && sess.claude.conversationId) }),
    onSessionsClosed: ({ records }) => {
      for (const rec of records) aliases.deleteTarget(rec.tmuxSession);
    },
  });

  function freshSnapshot(nodeId, maxAgeMs = SNAPSHOT_CONV_TTL_MS) {
    const st = reaper.cached(nodeId);
    return st && st.snapshot && Date.now() - st.takenAt < maxAgeMs ? st.snapshot : null;
  }

  // conversation ids a tab is known to show: the id it was opened with, the transcript the conversation view
  // follows, the Claude process running in its tmux session (last snapshot)
  function conversationIdsOfTab(nodeId, t) {
    const ids = new Set();
    if (t.sessionId) ids.add(String(t.sessionId));
    const h = chat();
    if (h && typeof h.getSession === 'function') {
      try {
        const s = h.getSession(nodeId, t.tabId);
        if (s && s.resolvedSessionId && s.jsonlPath) ids.add(String(s.resolvedSessionId));
      } catch {}
    }
    const snap = freshSnapshot(nodeId);
    if (snap) {
      const s = snap.sessions.find((x) => x.name === t.tmux);
      if (s && s.claude && s.claude.conversationId) ids.add(s.claude.conversationId);
    }
    return ids;
  }

  function publicTab(t) {
    return {
      tabId: t.tabId,
      sessionId: t.sessionId || t.tabId,
      title: t.title || '',
      cwd: t.cwd || '',
      nodeId: t.nodeId,
      nodeBadge: t.nodeBadge || '',
      sshHost: t.sshHost || '',
      localWorkAlias: t.localWorkAlias || '',
      mode: t.mode || 'claude',
    };
  }

  function findOpenTabForConversation({ nodeId = '', sshHost = '', convId = '', exceptTabId = '' } = {}) {
    if (!P.isUuid(convId)) return null;
    const nid = resolveNodeId(nodeId, sshHost);
    for (const t of openTabsOnNode(nid)) {
      if (t.tabId === exceptTabId || t.mode === 'shell') continue;
      if (conversationIdsOfTab(nid, t).has(convId)) return publicTab(t);
    }
    return null;
  }

  function tabForTmux(nodeId, tmux, exceptTabId) {
    const t = openTabsOnNode(nodeId).find((x) => x.tmux === tmux && x.tabId !== exceptTabId);
    return t ? publicTab(t) : null;
  }

  // the tab's conversation is open in another tab: drop this tab's terminal without touching tmux
  function detachTab(tabId, owner) {
    const t = activePtyTabs && activePtyTabs.get(tabId);
    if (t) {
      activePtyTabs.delete(tabId);
      const msg = JSON.stringify({ type: 'dedupe', tabId, existingTabId: owner.tabId, tab: owner });
      for (const ws of t.clients || []) {
        try { ws.send(msg); } catch {}
        try { ws.close(); } catch {}
      }
      try { t.clients.clear(); } catch {}
      try { t.ptyProc.kill(); } catch {}
    }
    aliases.delete(tabId);
  }

  /**
   * mode 'launch': start Claude in the tab (the "启动 Claude" buttons) unless the conversation runs already.
   * mode 'open':   the tab was just opened for a conversation: attach to it when it runs in another takt_*
   *                session; when the reaper closed it, resume it with claude -r in the tab's fresh tmux.
   * fromHttp: the caller (the page) handles { state: 'open-elsewhere' } itself.
   */
  async function guardTab({ nodeId = '', tabId = '', sessionId = '', resolvedSessionId = '', jsonlPath = '', cwd = '', resume = true, mode = 'launch', fromHttp = false } = {}) {
    const node = exactNode(nodeId);
    tabId = String(tabId || '').trim();
    if (!node || !node.sshHost || !tabId) return { handled: false, ok: false, error: '这台机器没有配置 SSH' };
    const convId = (jsonlPath && P.isUuid(resolvedSessionId)) ? String(resolvedSessionId)
      : P.isUuid(sessionId) ? String(sessionId) : '';
    if (!convId) return { handled: false, ok: false, error: '没有对话 id' };
    const self = tmuxOf(tabId);
    let launchCmd = '';
    let launchChoice = '';
    let dormant = null;
    if (mode === 'launch') {
      const launchOpts = { sessionId, resolvedSessionId, jsonlPath, resume };
      launchCmd = buildClaudeLaunchCmd(launchOpts);
      if (uncertainResumeId(launchOpts)) launchChoice = launchChoiceShell(launchOpts);
    } else {
      dormant = reaper.dormantRecord(node.id, convId);
      if (dormant) launchCmd = dormant.cwd ? `cd ${P.shSingleQuote(dormant.cwd)} 2>/dev/null; claude -r ${convId}` : `claude -r ${convId}`;
    }
    const r = await runGuard({
      runCmd,
      sshOpts,
      sshHost: node.sshHost,
      convId,
      self,
      cwd: (dormant && dormant.cwd) || cwd || '',
      launchCmd,
      launchChoice,
      waitSec: mode === 'open' ? 8 : 0,
    });
    const elsewhereNote = r.elsewhere ? '（注意：TAKT 之外也有一个 Claude 在运行这个对话）' : '';
    switch (r.state) {
      case 'already':
        reaper.markReopened(node.id, convId);
        return { handled: true, ok: true, state: 'already', session: r.session, conversationId: convId, message: '这个对话已经在此标签页运行' };
      case 'self-busy':
        return { handled: true, ok: false, state: 'self-busy', conversationId: convId, message: '此标签页里已经在运行另一个 Claude' };
      case 'free':
        return { handled: true, ok: true, state: 'free', conversationId: convId, elsewhere: r.elsewhere, message: elsewhereNote };
      case 'launched':
        if (r.cmd) launchCmd = r.cmd; // the command the node actually ran
        reaper.markReopened(node.id, convId);
        return {
          handled: true,
          ok: true,
          state: 'launched',
          cmd: launchCmd,
          resumed: Boolean(dormant),
          conversationId: convId,
          elsewhere: r.elsewhere,
          message: (dormant ? '已恢复休眠的对话' : `已在终端执行：${launchCmd}`) + elsewhereNote,
        };
      case 'dup': {
        reaper.markReopened(node.id, convId);
        const owner = tabForTmux(node.id, r.session, tabId);
        if (owner && (fromHttp || (activePtyTabs && activePtyTabs.has(tabId)))) {
          detachTab(tabId, owner);
          log(`${node.id}: tab ${tabId.slice(0, 8)} -> already open in tab ${owner.tabId.slice(0, 8)} (${r.session})`);
          return { handled: true, ok: true, state: 'open-elsewhere', existingTabId: owner.tabId, tab: owner, conversationId: convId, message: '这个对话已在另一个标签页打开，已切换过去' };
        }
        aliases.set(tabId, r.session);
        const h = chat();
        if (h && typeof h.refreshTab === 'function') {
          try { h.refreshTab(tabId); } catch {}
        }
        log(`${node.id}: tab ${tabId.slice(0, 8)} attached to running ${r.session} (conversation ${convId.slice(0, 8)})`);
        return { handled: true, ok: true, state: 'attached', session: r.session, conversationId: convId, message: '这个对话已经在运行，已连接到正在运行的会话' };
      }
      default:
        return { handled: true, ok: false, state: 'error', unreachable: Boolean(r.unreachable), conversationId: convId, message: `检查重复会话失败：${r.error || '未知错误'}` };
    }
  }

  // hook for the conversation view's "启动 Claude" (chat-hub launch_claude)
  async function launchGuard(args) {
    try {
      const r = await guardTab({ ...args, mode: 'launch' });
      return r.handled ? r : null;
    } catch (err) {
      return { handled: true, ok: false, message: `检查重复会话失败：${err && err.message}` };
    }
  }

  function treeExtras() {
    const tabConversations = [];
    for (const t of (activePtyTabs ? activePtyTabs.values() : [])) {
      if (!t || t.exited || t.mode === 'shell') continue;
      const tmux = tmuxOf(t.tabId);
      const ids = conversationIdsOfTab(t.nodeId, { ...t, tmux });
      ids.delete(t.sessionId);
      for (const id of ids) tabConversations.push({ tabId: t.tabId, nodeId: t.nodeId, conversationId: id });
    }
    return {
      dormant: reaper.dormantList().map((d) => ({ nodeId: d.nodeId, id: d.id, closedAt: d.closedAt, reason: d.reason })),
      tabConversations,
    };
  }

  // ---------------------------------------------------------------------------------------------------
  // HTTP
  // ---------------------------------------------------------------------------------------------------
  function nodeSummary(n) {
    const st = reaper.cached(n.id);
    const snap = st && st.snapshot;
    const open = openTmuxSessions(n.id);
    const sessions = snap ? snap.sessions : [];
    return {
      id: n.id,
      badge: n.badge || n.id,
      name: n.name || '',
      takenAt: (st && st.takenAt) || 0,
      error: (st && st.error) || '',
      mem: snap ? { ...snap.mem, low: reaper.isMemoryLow(n.id) } : null,
      sessionCount: sessions.length,
      detachedCount: sessions.filter((s) => !(s.attached > 0) && !open.has(s.name)).length,
      claudeRssKb: sessions.reduce((a, s) => a + (s.claude ? s.claude.rssKb : 0), 0),
      autoClose: reaper.getSettings(n.id).autoClose,
    };
  }

  function healthPayload(node, st) {
    const snap = st && st.snapshot;
    const settings = reaper.getSettings(node.id);
    const base = {
      ok: true,
      node: { id: node.id, badge: node.badge || node.id, name: node.name || '' },
      settings: { ...settings, options: Object.keys(IDLE_OPTIONS) },
      takenAt: (st && st.takenAt) || 0,
      error: (st && st.error) || '',
      closures: reaper.recentClosures(node.id, 15),
    };
    if (!snap) return { ...base, mem: null, sessions: [] };
    const ageSec = Math.max(0, Math.round((Date.now() - st.takenAt) / 1000));
    const openTabs = openTabsOnNode(node.id);
    const tabByTmux = new Map(openTabs.map((t) => [t.tmux, t]));
    const decision = decideClosures(snap, { autoClose: settings.autoClose, openTmux: new Set(tabByTmux.keys()) });
    const plan = new Map(decision.closures.map((c) => [c.name, c.reason]));
    const keep = new Map(decision.keep.map((k) => [k.name, k.why]));
    return {
      ...base,
      ageSec,
      mem: { ...snap.mem, low: reaper.isMemoryLow(node.id) },
      pressure: decision.pressure,
      projectedPct: decision.projectedPct,
      sessions: snap.sessions.map((s) => {
        const tab = tabByTmux.get(s.name);
        const conv = (s.claude && s.claude.conversationId) || '';
        return {
          name: s.name,
          tabId: tab ? tab.tabId : '',
          openInTakt: Boolean(tab),
          title: (tab && tab.title) || lookupTitle(node.id, conv),
          conversationId: conv,
          cwd: (s.claude && s.claude.cwd) || s.cwd || '',
          attached: s.attached,
          busy: s.busy,
          busyReason: s.busyReason,
          status: s.status,
          hasClaude: Boolean(s.claude),
          idleSec: Number.isFinite(s.idleSec) ? s.idleSec + ageSec : null,
          lastActivity: s.lastActivity,
          rssKb: s.rssKb,
          claudeRssKb: s.claude ? s.claude.rssKb : 0,
          plan: plan.get(s.name) || '',
          keep: keep.get(s.name) || '',
        };
      }),
      otherSessionCount: snap.otherSessionCount,
      outsideClaude: snap.outsideClaude,
      usageProbe: snap.usageProbe,
    };
  }

  function noteUiTabs(param) {
    const now = Date.now();
    for (const part of String(param || '').split(',').slice(0, 200)) {
      const i = part.indexOf('~');
      if (i <= 0) continue;
      const nodeId = part.slice(0, i).replace(/[^a-zA-Z0-9_.-]/g, '');
      const tabId = part.slice(i + 1).replace(/[^a-zA-Z0-9_-]/g, '');
      if (nodeId && tabId) uiTabs.set(`${nodeId}::${tabId}`, now);
    }
  }

  const ROUTE_RE = /^\/api\/nodes\/([^/]+)\/(sessions-health|sessions-settings|sessions\/close|conversations\/launch|conversations\/open)$/;

  async function handleHttp(req, res, u) {
    if (req.method === 'GET' && u.pathname === '/api/sessions-health') {
      noteUiTabs(u.searchParams.get('tabs'));
      const nodes = allNodes().filter((n) => n.enabled !== false && n.sshHost).map(nodeSummary);
      sendJson(res, 200, { ok: true, nodes, ...treeExtras() });
      return true;
    }
    const m = u.pathname.match(ROUTE_RE);
    if (!m) return false;
    let nodeId = '';
    try { nodeId = decodeURIComponent(m[1]); } catch {}
    const node = exactNode(nodeId);
    if (!node) {
      sendJson(res, 404, { ok: false, error: '没有这台机器' });
      return true;
    }
    const action = m[2];
    if (action === 'sessions-health' && req.method === 'GET') {
      const st = u.searchParams.get('refresh') === '1'
        ? await reaper.refresh(node.id, { maxAgeMs: 15000 })
        : (reaper.cached(node.id) || await reaper.refresh(node.id, { maxAgeMs: 60000 }));
      if (!st) {
        sendJson(res, 200, { ok: true, node: { id: node.id, badge: node.badge || node.id, name: node.name || '' }, disabled: true, sessions: [], mem: null, settings: { ...reaper.getSettings(node.id), options: Object.keys(IDLE_OPTIONS) }, closures: reaper.recentClosures(node.id, 15), error: '这台机器没有启用或没有配置 SSH' });
        return true;
      }
      sendJson(res, 200, healthPayload(node, st));
      return true;
    }
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' });
      return true;
    }
    const body = await readJsonBody(req);
    if (action === 'sessions-settings') {
      if (!Object.prototype.hasOwnProperty.call(IDLE_OPTIONS, String(body.autoClose))) {
        sendJson(res, 400, { ok: false, error: `autoClose 只能是 ${Object.keys(IDLE_OPTIONS).join(' / ')}` });
        return true;
      }
      sendJson(res, 200, { ok: true, settings: reaper.setSettings(node.id, { autoClose: body.autoClose }) });
      return true;
    }
    if (action === 'sessions/close') {
      const name = String(body.session || '');
      if (!TAKT_SESSION_RE.test(name)) {
        sendJson(res, 400, { ok: false, error: '只能关闭 takt_* 会话' });
        return true;
      }
      const r = await reaper.closeNow(node.id, name, { force: body.force === true, evenOpen: body.evenOpen === true });
      sendJson(res, r.ok ? 200 : (r.status || 500), r);
      return true;
    }
    // conversations/launch | conversations/open
    const r = await guardTab({
      nodeId: node.id,
      tabId: String(body.tabId || ''),
      sessionId: String(body.sessionId || body.tabId || ''),
      resolvedSessionId: String(body.resolvedSessionId || ''),
      jsonlPath: String(body.jsonlPath || ''),
      cwd: String(body.cwd || ''),
      resume: body.resume !== false,
      mode: action === 'conversations/open' ? 'open' : 'launch',
      fromHttp: true,
    });
    sendJson(res, 200, { ...r, ok: Boolean(r.ok) });
    return true;
  }

  return {
    reaper,
    start: () => reaper.start(),
    handleHttp,
    treeExtras,
    findOpenTabForConversation,
    openTabsOnNode,
    launchGuard,
    guardTab,
    isMemoryLow: (nodeId) => reaper.isMemoryLow(nodeId),
    forgetTab: (tabId) => aliases.delete(tabId),
  };
}

module.exports = { createSessionLife, createTmuxAliases };
