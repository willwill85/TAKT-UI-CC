'use strict';

const crypto = require('node:crypto');
const {
  readRemoteTranscriptChunk,
  readRemoteTranscriptOlder,
  readRemoteTurnsPage,
  readRemoteToolOutput,
  startRemoteStreamWatcher,
} = require('./remote-jsonl');
const { parseJsonlRecordsToEvents } = require('./terminal-transcript');
const { rewindsTo, findPrompt, cutEvents, makeCut, flat } = require('./rewind');
const { selectSnapshot, acceptIncrement, selectOlder, stateFromPage } = require('./branch');
const {
  classifyClaudeScreen,
  normalizeForStreamCompare,
  buildAskKeys,
  askSignature,
  sendTmuxInput,
  stopTurn,
  sendComposed,
  sendPanelKeys,
  captureScreen,
  launchClaudeInTmux,
} = require('./tmux-bridge');

const { createTaskFeed } = require('./task-feed');

const SESSION_SWEEP_MS = 5 * 60 * 1000;
const SESSION_IDLE_TTL_MS = 30 * 60 * 1000;
const POLL_INTERVAL_MS = 1150;
const POLL_BACKGROUND_MS = 2500;
// A tab nobody looks at and where Claude is idle: its screen only changes when someone types into it
// (sending from the conversation view wakes it at once)
const POLL_IDLE_MS = 20000;
// Remote timestamps come from the node's clock: only trusted this loosely when matching a snapshot
const PENDING_SNAPSHOT_SKEW_MS = 5 * 60 * 1000;
const MAX_WATCHERS_PER_HOST = 3;
const PENDING_IDLE_TTL_MS = 8000;
const WARM_MAX_EVENTS = 2500; // a conversation kept ready that grew past this is read anew (its newest turns only)
const CACHE_EVERY_MS = 20000; // a running conversation is written to the snapshot cache at most this often
const RECONNECT_SEND_MS = 2 * 60 * 1000; // how long a message waits for a machine that cannot be reached
const ASK_BEFORE_SEND_MS = 10 * 60 * 1000; // how long a message waits for the answer to a question asked while Claude starts

// "!ls" typed in the chat is recorded as "! ls"
function normPrompt(t) {
  return String(t || '').trim().replace(/^!\s*/, '! ');
}

function createChatHub({
  getNodeById,
  runCmd,
  sshOpts = [],
  sanitizeTmuxSessionId,
  activePtyTabs = null,
  onSessionActivity,
  // optional: (args) -> { handled, ok, message } — checks that the conversation isn't running elsewhere and
  // launches in the same remote command (session-life.js); null/handled:false = launch the usual way
  launchGuard = null,
  // optional: the end of each conversation as last shown (snapshot-cache.js), shown until the node has answered
  snapshotCache = null,
} = {}) {
  // Every send, stop, answer and launch spreads this list; a function here made all of them throw
  if (!Array.isArray(sshOpts)) throw new TypeError('createChatHub: sshOpts must be an array');
  const sessions = new Map(); // `${nodeId}::${tabId}` -> session state
  let processHooksInstalled = false;

  const feed = createTaskFeed({
    runCmd,
    sshOpts,
    broadcast,
    sendWs,
    inOrder,
    tmuxSessOf: (s) => (typeof sanitizeTmuxSessionId === 'function' ? sanitizeTmuxSessionId(s.tabId) : ''),
  });

  function cacheKey(s) {
    return s.resolvedSessionId || s.sessionId;
  }

  function saveSnapshot(s, delayMs) {
    if (!snapshotCache || s.cacheTimer || s.fromCache) return;
    s.cacheTimer = setTimeout(() => {
      s.cacheTimer = null;
      if (s.events.length && !s.fromCache) snapshotCache.save(s.nodeId, cacheKey(s), s);
    }, delayMs);
    if (typeof s.cacheTimer.unref === 'function') s.cacheTimer.unref();
  }

  function stopWatcher(s) {
    if (!s) return;
    if (s.watcherRetryTimer) {
      clearTimeout(s.watcherRetryTimer);
      s.watcherRetryTimer = null;
    }
    if (s.watcher) {
      const w = s.watcher;
      s.watcher = null;
      w.stop();
    }
  }

  function stopAllWatchers() {
    for (const s of sessions.values()) {
      stopPollTimer(s);
      stopWatcher(s);
    }
  }

  function installProcessHooks() {
    if (processHooksInstalled) return;
    processHooksInstalled = true;
    process.once('exit', stopAllWatchers);
    const onTerm = (sig) => {
      stopAllWatchers();
      try { process.kill(process.pid, sig); } catch {}
    };
    process.once('SIGTERM', () => onTerm('SIGTERM'));
    process.once('SIGINT', () => onTerm('SIGINT'));
  }

  function sweep() {
    const now = Date.now();
    for (const [key, s] of sessions) {
      if (s.clients.size > 0) continue;
      stopPollTimer(s);
      stopWatcher(s);
      if (now - Math.max(s.touchedAt, s.warmAt || 0) > SESSION_IDLE_TTL_MS) {
        feed.stop(s);
        sessions.delete(key);
      }
    }
    if (snapshotCache) snapshotCache.prune();
  }

  const sweepTimer = setInterval(sweep, SESSION_SWEEP_MS);
  if (typeof sweepTimer.unref === 'function') sweepTimer.unref();

  function sessionKey(nodeId, tabId) {
    return `${String(nodeId || 'default')}::${String(tabId || 'default')}`;
  }

  function resolveNode(nodeId, sshHost) {
    const node = typeof getNodeById === 'function' ? getNodeById(nodeId || sshHost) : null;
    return {
      nodeId: (node && node.id) || nodeId || 'default',
      sshHost: sshHost || (node && node.sshHost) || '',
    };
  }

  function buildPublicState(s) {
    return {
      tabId: s.tabId,
      nodeId: s.nodeId,
      sshHost: s.sshHost,
      cwd: s.cwd,
      sessionId: s.resolvedSessionId || s.sessionId,
      jsonlPath: s.jsonlPath,
      hasOlder: s.hasOlder,
      loadingOlder: s.loadingOlder,
      loading: !s.loadedAt && !s.lastError,
      turnsTotal: s.turnsTotal || 0,
      claudeRunning: s.claudeRunning,
      tmuxAlive: s.tmuxAlive,
      status: s.status,
      ask: s.ask,
      panel: s.claudeRunning && !s.stale && !(s.quietPanelUntil > Date.now()) ? (s.panel || null) : null,
      tail: s.tail,
      activity: s.activity || '',
      waitingAgents: s.status === 'working' ? (s.waitingAgents || 0) : 0,
      liveStreamText: s.liveStreamText || '',
      forkAhead: Boolean(s.forkAhead),
      procName: (s.proc && s.proc.name) || '',
      permissionMode: s.screenMode || s.jsonlMode || '',
      model: s.model || '',
      effort: s.effort || '',
      launchModel: s.launchModel || '',
      launchEffort: s.launchEffort || '',
      contextUsage: s.contextUsage || null,
      suggestion: s.status === 'idle' && s.claudeRunning && !s.stale ? (s.suggestion || '') : '',
      pendingUsers: s.pendingUsers,
      stale: s.stale,
      error: s.lastError || '',
    };
  }

  function sendWs(ws, msg) {
    if (ws && ws.readyState === 1) {
      try { ws.send(JSON.stringify(msg)); } catch {}
    }
  }

  function broadcast(s, msg) {
    const raw = JSON.stringify(msg);
    for (const ws of s.clients) {
      if (ws.readyState === 1) {
        try { ws.send(raw); } catch {}
      }
    }
  }

  function stopPollTimer(s) {
    if (s.pollTimer) {
      clearTimeout(s.pollTimer);
      s.pollTimer = null;
    }
  }

  function nextPollDelay(s) {
    if (s.focused) return POLL_INTERVAL_MS;
    if (s.status === 'working' || s.status === 'asking' || s.pendingUsers.length > 0) return POLL_BACKGROUND_MS;
    return POLL_IDLE_MS;
  }

  function schedulePoll(s, delayMs = POLL_INTERVAL_MS) {
    stopPollTimer(s);
    if (s.clients.size === 0) return;
    if (s.watcher && s.watcher.isAlive()) return;
    s.pollTimer = setTimeout(() => {
      s.pollTimer = null;
      if (s.clients.size === 0 || (s.watcher && s.watcher.isAlive())) return;
      pollSession(s, { incremental: s.events.length > 0 || Boolean(s.jsonlPath) })
        .catch(() => {})
        .finally(() => {
          if (s.clients.size > 0 && !s.pollTimer && !(s.watcher && s.watcher.isAlive())) {
            schedulePoll(s, nextPollDelay(s));
          }
        });
    }, delayMs);
  }

  function resolveLiveStreamText(s, sc) {
    if (s.status !== 'working' || !sc || !sc.liveText) return '';
    const cand = sc.liveText;
    const normCand = normalizeForStreamCompare(cand);
    if (!normCand) return '';
    let checked = 0;
    for (let i = s.events.length - 1; i >= 0 && checked < 6; i--) {
      const ev = s.events[i];
      // the screen shows text and progress notes ("● …"); either may already be in the transcript
      if (!ev || (ev.type !== 'text.delta' && ev.type !== 'thinking.delta') || !ev.payload || !ev.payload.text) continue;
      checked += 1;
      const normPrev = normalizeForStreamCompare(ev.payload.text);
      if (!normPrev) continue;
      if (
        normCand === normPrev
        || (normCand.length >= 24 && normPrev.startsWith(normCand.slice(0, 24)))
        || (normPrev.length >= 24 && normCand.startsWith(normPrev.slice(0, 24)))
        || (normCand.length >= 24 && normPrev.includes(normCand.slice(0, 32)))
      ) {
        return '';
      }
    }
    return cand;
  }

  // Records parsed incrementally arrived after the message was queued, so their (node clock) timestamps
  // don't matter; a snapshot re-reads old history, where only recent records can be the queued message.
  function reconcilePendingUsers(s, emittedUsers, { fromSnapshot = false } = {}) {
    if (!s.pendingUsers.length) return false;
    let changed = false;
    const now = Date.now();
    const unmatched = [];
    const used = new Set();
    for (const p of s.pendingUsers) {
      let hitIdx = -1;
      for (let i = emittedUsers.length - 1; i >= 0; i--) {
        const u = emittedUsers[i];
        if (
          !used.has(i)
          && (!p.normText || normPrompt(u.text) === normPrompt(p.normText) || (p.normAttName && u.text.includes(p.normAttName)))
          && (!fromSnapshot || !u.ts || u.ts >= p.createdAt - PENDING_SNAPSHOT_SKEW_MS)
        ) {
          hitIdx = i;
          break;
        }
      }
      const hit = hitIdx >= 0;
      if (hit) used.add(hitIdx);
      if (hit) {
        changed = true;
        continue;
      }
      if (!p.failed && !p.inflight && s.status === 'idle' && (now - (p.sentAt || p.createdAt)) > PENDING_IDLE_TTL_MS) {
        changed = true;
        continue;
      }
      unmatched.push(p);
    }
    if (changed) s.pendingUsers = unmatched;
    return changed;
  }

  function cutToRewind(s, events) {
    if (!s.cut) return events;
    const kept = cutEvents(events, s.cut);
    if (!kept) s.cut = null;
    return kept || events;
  }

  // The conversation went back to before a message: that message and what followed leave the view, and its text goes
  // back into the input box, as it does in the terminal
  function onRewound(s, quote) {
    const t = s.rewindTarget;
    s.rewindTarget = null;
    const prompt = (t && flat(t.text).startsWith(quote) && findPrompt(s.events, t.text, t.skip)) || findPrompt(s.events, quote);
    if (!prompt) return;
    s.cut = makeCut(s.events, prompt);
    s.events = cutToRewind(s, s.events);
    s.pendingUsers = [];
    broadcast(s, { type: 'snapshot', state: buildPublicState(s), events: s.events });
    broadcast(s, { type: 'rewound', text: prompt.payload.text });
    saveSnapshot(s, 1500);
  }

  function applyRemoteChunk(s, r, { incremental = false } = {}) {
    if (!r || !r.ok) {
      s.stale = true;
      s.lastError = (r && r.error) || '连接节点超时';
      const localTab = activePtyTabs && activePtyTabs.get(s.tabId);
      if (localTab && Array.isArray(localTab.scrollback) && localTab.scrollback.length) {
        const sc = classifyClaudeScreen(localTab.scrollback.slice(-40).join(''));
        s.status = sc.status;
        s.ask = sc.ask;
        s.panel = sc.panel;
        s.tail = sc.tail;
        s.activity = sc.activity || '';
        if (sc.permissionMode) s.screenMode = sc.permissionMode;
        s.liveStreamText = resolveLiveStreamText(s, sc);
      }
      broadcast(s, { type: 'state', state: buildPublicState(s) });
      return;
    }

    const prevStatus = s.status;
    const wasCached = Boolean(s.fromCache);
    s.fromCache = false;
    s.stale = false;
    if (r.proc !== undefined) s.proc = r.proc || null;
    s.lastError = '';
    const firstRead = !s.loadedAt;
    s.loadedAt = Date.now();
    const liveOf = () => [s.claudeRunning, s.tmuxAlive, s.launchModel, s.launchEffort].join('|');
    const liveBefore = liveOf();
    s.claudeRunning = Boolean(r.claudeRunning);
    s.tmuxAlive = Boolean(r.tmuxAlive);
    s.launchModel = r.launchModel || '';
    s.launchEffort = r.launchEffort || '';
    if (r.resolvedSessionId) s.resolvedSessionId = r.resolvedSessionId;

    const paneText = r.paneChanged === false
      ? (s.lastPaneText || '')
      : (typeof r.paneText === 'string' ? r.paneText : (s.lastPaneText || ''));
    const prevSuggestion = s.suggestion || '';
    if (r.paneChanged !== false && typeof r.paneText === 'string') {
      s.lastPaneText = r.paneText;
      // Claude Code's prompt suggestion (Tab fills it in) is read from the same screen
      s.suggestion = typeof r.suggestion === 'string' ? r.suggestion.slice(0, 400) : '';
    }

    const sc = classifyClaudeScreen(paneText);
    const panelBefore = JSON.stringify(s.panel || null);
    const stateSigBefore = JSON.stringify({
      claudeRunning: s.claudeRunning,
      status: s.status,
      ask: s.ask,
      tail: s.tail,
      activity: s.activity,
      waitingAgents: s.waitingAgents || 0,
      liveStreamText: s.liveStreamText,
      screenMode: s.screenMode,
      jsonlMode: s.jsonlMode,
      model: s.model,
      effort: s.effort,
      contextUsage: s.contextUsage,
      jsonlPath: s.jsonlPath,
      suggestion: prevSuggestion,
    });

    s.status = sc.status;
    // Claude Code's own status file says it is working although the screen shows no spinner (it can be
    // pushed off the bottom by the background-task panel)
    if (s.status === 'idle' && s.proc && s.proc.status === 'busy' && s.claudeRunning) s.status = 'working';
    s.ask = sc.ask;
    s.panel = sc.panel;
    s.tail = sc.tail;
    s.activity = sc.activity || '';
    s.waitingAgents = sc.waitingAgents || 0;
    s.screenMode = sc.permissionMode || '';

    const prevJsonlPath = s.jsonlPath;
    const wasReset = Boolean(
      (r.jsonlPath && (r.reset || !incremental || r.jsonlPath !== prevJsonlPath))
      || (!r.jsonlPath && (prevJsonlPath || wasCached))
    );
    if (wasReset) {
      s.jsonlPath = r.jsonlPath || '';
      s.startOffset = Number(r.chunkStart || 0);
      s.endOffset = Number(r.chunkEnd || 0);
      s.histSeq = 1;
      // indexed: the node already cut the newest turns of the tab's branch out of the whole file
      s.indexed = Boolean(r.indexed);
      s.turnsTotal = Number(r.turnsTotal || 0);
      const sel = s.indexed ? stateFromPage(r.records || [], r.proc || null) : selectSnapshot(r.records || [], r.proc ? { ...r.proc, ahead: Number(r.aheadBytes || 0) > 0 } : null);
      s.branch = sel.state;
      s.forkAhead = Number(r.aheadBytes || 0) > 0;
      // the branch reached its first record: nothing older in this file belongs to it
      s.hasOlder = s.indexed ? Boolean(r.hasOlder) : (Boolean(r.hasOlder) && !(sel.state.leaf && !sel.state.head));
      // the index was not ready in time (first read of a very large file): read again once it is
      if (r.indexPending && r.jsonlPath) scheduleIndexRetry(s);
      const parsed = parseJsonlRecordsToEvents(sel.records, {
        startSeq: s.histSeq,
        idPrefix: 'hist',
      });
      s.histSeq = parsed.nextSeq;
      s.histToolNames = parsed.toolNameById;
      s.histSeenMsgIds = parsed.seenMsgIds || new Set();
      s.histCarry = parsed.carry || null;
      if (parsed.meta.model) s.model = parsed.meta.model;
      if (parsed.meta.effort) s.effort = parsed.meta.effort;
      if (parsed.meta.permissionMode) s.jsonlMode = parsed.meta.permissionMode;
      s.contextUsage = parsed.meta.contextUsage || null;
      s.events = cutToRewind(s, parsed.events);
      s.liveStreamText = resolveLiveStreamText(s, sc);
      reconcilePendingUsers(s, parsed.emittedUserTexts, { fromSnapshot: true });
      broadcast(s, { type: 'snapshot', state: buildPublicState(s), events: s.events });
      feed.changed(s, { reset: true });
      saveSnapshot(s, 1500);
    } else {
      s.endOffset = Math.max(s.endOffset, Number(r.chunkEnd || s.endOffset));
      // Most watcher ticks only carry a new screen: nothing to parse then
      const acc = Array.isArray(r.records) && r.records.length
        ? (s.branch ? acceptIncrement(s.branch, r.records) : { records: r.records, rewind: false })
        : { records: [], rewind: false };
      // this tab's Claude went on after what looked like another window's messages: they may have been its own
      if (s.forkAhead && s.branch && acc.records.some((x) => x.type === 'assistant')) {
        s.forkAhead = false;
        s.needsResync = true;
      }
      if (acc.rewind) {
        s.needsResync = true;
        s.cut = null;
      }
      const parsed = acc.records.length
        ? parseJsonlRecordsToEvents(acc.records, {
          startSeq: s.histSeq,
          idPrefix: 'hist',
          existingToolNames: s.histToolNames,
          existingSeenMsgIds: s.histSeenMsgIds,
          carry: s.histCarry,
        })
        : { events: [], nextSeq: s.histSeq, emittedUserTexts: [], meta: {}, carry: s.histCarry };
      s.histSeq = parsed.nextSeq;
      s.histCarry = parsed.carry || null;
      if (parsed.meta.model) s.model = parsed.meta.model;
      if (parsed.meta.effort) s.effort = parsed.meta.effort;
      if (parsed.meta.permissionMode) s.jsonlMode = parsed.meta.permissionMode;
      if (parsed.meta.contextUsage !== undefined && parsed.meta.contextUsage !== null) {
        s.contextUsage = parsed.meta.contextUsage;
      } else if (parsed.events.some((e) => e.type === 'native.compact')) {
        s.contextUsage = null;
      }
      const pendingChanged = reconcilePendingUsers(s, parsed.emittedUserTexts);
      if (parsed.events.length > 0) {
        s.events.push(...parsed.events);
        feed.changed(s);
        saveSnapshot(s, CACHE_EVERY_MS);
        for (const ev of parsed.events) {
          broadcast(s, { type: 'event', event: ev });
        }
        if (parsed.events.some((e) => e.type === 'turn.stats') && s.clients.size > 0 && typeof onSessionActivity === 'function') {
          onSessionActivity({
            nodeId: s.nodeId,
            cwd: s.cwd,
            sessionId: s.resolvedSessionId || s.sessionId,
            title: s.title,
          });
        }
      }

      s.liveStreamText = resolveLiveStreamText(s, sc);
      const stateSigAfter = JSON.stringify({
        claudeRunning: s.claudeRunning,
        status: s.status,
        ask: s.ask,
        tail: s.tail,
        activity: s.activity,
        waitingAgents: s.waitingAgents || 0,
        liveStreamText: s.liveStreamText,
        screenMode: s.screenMode,
        jsonlMode: s.jsonlMode,
        model: s.model,
        effort: s.effort,
        contextUsage: s.contextUsage,
        jsonlPath: s.jsonlPath,
        suggestion: s.suggestion || '',
      });
      if (liveBefore !== liveOf()) feed.changed(s);
      if (firstRead || pendingChanged || liveBefore !== liveOf() || stateSigBefore !== stateSigAfter || panelBefore !== JSON.stringify(s.panel || null)) {
        broadcast(s, { type: 'state', state: buildPublicState(s) });
      }
    }

    if (s.status !== prevStatus || wasReset) {
      reconcileWatchers(s.sshHost);
    }
    if (s.needsResync) {
      s.needsResync = false;
      resync(s);
    }
  }

  function scheduleIndexRetry(s) {
    if (s.indexRetryTimer || (s.indexRetries || 0) >= 6) return;
    s.indexRetries = (s.indexRetries || 0) + 1;
    s.indexRetryTimer = setTimeout(() => {
      s.indexRetryTimer = null;
      if ((s.clients.size > 0 || s.warmAt) && !s.indexed) resync(s);
    }, 1500);
    if (typeof s.indexRetryTimer.unref === 'function') s.indexRetryTimer.unref();
  }

  function procWindow(s) {
    const p = s.proc;
    return p ? { runId: p.runId || '', startedAt: p.startedAt || 0, status: p.status || '', statusUpdatedAt: p.statusUpdatedAt || 0 } : null;
  }

  // An older page through the turn index: the turns before the first one shown
  async function loadOlderIndexed(s) {
    const r = await readRemoteTurnsPage({
      sshHost: s.sshHost,
      jsonlPath: s.jsonlPath,
      before: s.startOffset,
      proc: procWindow(s),
      runCmd,
      sshOpts,
    });
    if (!r || !r.ok) throw new Error((r && r.error) || '加载更早记录失败');
    const parsed = parseJsonlRecordsToEvents((r.records || []).filter((x) => x && x.type !== 'link'), {
      startSeq: 1,
      idPrefix: `older-${r.chunkStart}`,
      existingToolNames: new Map(s.histToolNames), // names of tools whose result sits in a newer page
    });
    s.startOffset = Math.min(s.startOffset, Number(r.chunkStart || 0));
    s.hasOlder = Boolean(r.hasOlder);
    if (r.turnsTotal) s.turnsTotal = Number(r.turnsTotal);
    return parsed.events;
  }

  // The user rewound the conversation: read it again so the abandoned turns go away
  function resync(s) {
    stopWatcher(s);
    s.jsonlPath = '';
    s.endOffset = 0;
    pollSession(s, { incremental: false, force: true })
      .catch(() => {})
      .finally(() => { if (s.clients.size > 0) reconcileWatchers(s.sshHost); });
  }

  function wantsWatcher(s) {
    return Boolean(
      s
      && s.clients.size > 0
      && s.sshHost
      && (s.focused || s.status === 'working' || s.pendingUsers.length > 0)
    );
  }

  function startWatcher(s) {
    if (!s || !s.sshHost || (s.watcher && s.watcher.isAlive()) || s.watcherRetryTimer) return;
    installProcessHooks();
    stopPollTimer(s);
    const tmuxSess = typeof sanitizeTmuxSessionId === 'function' ? sanitizeTmuxSessionId(s.tabId) : '';
    const claimedPaths = claimedByOthers(s);

    let handle = null;
    handle = startRemoteStreamWatcher({
      sshHost: s.sshHost,
      sessionId: s.resolvedSessionId || s.sessionId,
      cwd: s.cwd,
      knownPath: s.jsonlPath || '',
      knownEnd: s.endOffset || 0,
      knownRun: (s.branch && s.branch.runId) || '',
      claimedPaths,
      tmuxSess,
      sshOpts,
      onChunk: (r) => {
        if (s.watcher !== handle) return;
        s.watcherRetryMs = 1500;
        applyRemoteChunk(s, r, { incremental: s.events.length > 0 || Boolean(s.jsonlPath) });
      },
      onClose: ({ expected }) => {
        if (s.watcher === handle) s.watcher = null;
        if (!expected && s.clients.size > 0) {
          const retryDelay = Math.min(8000, s.watcherRetryMs || 1500);
          s.watcherRetryMs = Math.min(8000, retryDelay * 2);
          if (!s.pollTimer) schedulePoll(s, 300);
          if (!s.watcherRetryTimer) {
            s.watcherRetryTimer = setTimeout(() => {
              s.watcherRetryTimer = null;
              if (s.clients.size > 0) reconcileWatchers(s.sshHost);
            }, retryDelay);
            if (typeof s.watcherRetryTimer.unref === 'function') s.watcherRetryTimer.unref();
          }
        }
      },
    });
    if (handle) {
      s.watcher = handle;
    } else if (s.clients.size > 0 && !s.pollTimer) {
      schedulePoll(s, POLL_INTERVAL_MS);
    }
  }

  function reconcileWatchers(sshHost) {
    if (!sshHost) return;
    const hostSessions = Array.from(sessions.values()).filter((o) => o.sshHost === sshHost);
    const candidates = [];
    for (const o of hostSessions) {
      if (!wantsWatcher(o)) {
        stopWatcher(o);
        if (o.clients.size > 0 && !o.pollTimer) {
          schedulePoll(o, nextPollDelay(o));
        }
      } else {
        candidates.push(o);
      }
    }

    candidates.sort((a, b) => {
      const pa = (a.focused ? 4 : 0) + (a.status === 'working' ? 2 : 0) + (a.pendingUsers.length ? 1 : 0);
      const pb = (b.focused ? 4 : 0) + (b.status === 'working' ? 2 : 0) + (b.pendingUsers.length ? 1 : 0);
      if (pb !== pa) return pb - pa;
      return (b.touchedAt || 0) - (a.touchedAt || 0);
    });

    for (let i = 0; i < candidates.length; i++) {
      const o = candidates[i];
      if (i < MAX_WATCHERS_PER_HOST) {
        if (!o.watcher || !o.watcher.isAlive()) {
          startWatcher(o);
        } else {
          stopPollTimer(o);
        }
      } else {
        stopWatcher(o);
        if (o.clients.size > 0 && !o.pollTimer) {
          schedulePoll(o, nextPollDelay(o));
        }
      }
    }
  }

  // keys and messages of one tab reach its terminal one after the other
  function inOrder(s, job) {
    const run = (s.inputChain || Promise.resolve()).then(job, job);
    s.inputChain = run.catch(() => {});
    return run;
  }

  // Starts Claude in the tab's terminal, unless the conversation already runs somewhere (launchGuard attaches to it)
  async function startClaude(s) {
    if (typeof launchGuard === 'function') {
      let g = null;
      try {
        g = await launchGuard({
          nodeId: s.nodeId,
          tabId: s.tabId,
          sessionId: s.sessionId,
          resolvedSessionId: s.resolvedSessionId,
          jsonlPath: s.jsonlPath,
          cwd: s.cwd,
          resume: s.resume,
        });
      } catch {}
      if (g && g.handled) {
        if (g.ok && g.state === 'launched') s.launchedAt = Date.now(); // a new terminal needs a moment before Claude shows
        if (g.ok && sessions.get(sessionKey(s.nodeId, s.tabId)) === s) {
          stopWatcher(s);
          wakeSession(s);
          reconcileWatchers(s.sshHost);
        }
        return { ok: Boolean(g.ok), lost: g.state === 'error' && Boolean(g.unreachable), message: g.message || (g.ok ? '已启动' : '启动失败') };
      }
    }
    const r = await launchClaudeInTmux({
      sshHost: s.sshHost,
      tabId: s.tabId,
      tmuxSess: sanitizeTmuxSessionId(s.tabId),
      cwd: s.cwd,
      sessionId: s.sessionId,
      resume: s.resume,
      resolvedSessionId: s.resolvedSessionId,
      jsonlPath: s.jsonlPath,
      activePtyTabs: null, // see 'send': typed text is lost while the tab's ssh reconnects
      runCmd,
      sshOpts,
    });
    if (!r.ok) return { ok: false, message: r.error || '在终端启动 Claude 失败' };
    s.launchedAt = Date.now();
    wakeSession(s);
    reconcileWatchers(s.sshHost);
    return { ok: true, message: `已在终端执行：${r.cmd}` };
  }

  // A message sent before Claude runs (a new tab, a conversation just reopened) starts it and goes out once its
  // input box is there. A question Claude asks on the way (trust this folder? resume from a summary?) is shown
  // as usual, and the message follows the answer.
  async function sendStarting(s, entry, text) {
    const note = (waiting) => {
      if (entry.waiting === waiting) return;
      entry.waiting = waiting;
      broadcast(s, { type: 'state', state: buildPublicState(s) });
    };
    // kept when the outcome is unknown, so that sending it again by hand cannot make two of it either
    const id = entry.sendId || crypto.randomUUID();
    entry.sendId = id;
    const once = (waitSec) => sendComposed({
      sshHost: s.sshHost,
      tmuxSess: sanitizeTmuxSessionId(s.tabId), // looked up each time: starting can attach the tab to another session
      text,
      id,
      claudeRunning: s.claudeRunning,
      drop: (s.cut && s.cut.text) || '',
      isAsk: Boolean(s.ask),
      booting: Date.now() - (s.launchedAt || 0) < 15000,
      waitSec,
      runCmd,
      sshOpts,
    });
    // The connection to the machine is gone (network change, sleep, a dead shared ssh): keep trying for a while.
    // The node remembers the id of the last message sent, so one that did get through is not sent twice.
    const lostUntil = Date.now() + RECONNECT_SEND_MS;
    const overLink = async (run, isLost) => {
      let r = await run();
      const was = entry.waiting || '';
      for (let i = 0; isLost(r) && Date.now() < lostUntil; i++) {
        note('net');
        await new Promise((resolve) => setTimeout(resolve, Math.min(8000, 1000 * 2 ** i)));
        r = await run();
        if (!isLost(r)) note(was);
      }
      return r;
    };
    const attempt = (waitSec) => overLink(() => once(waitSec), (r) => !r.ok && r.code === 'ssh');
    const askedBefore = Boolean(s.ask);
    if (!s.claudeRunning) note('start');
    let sent = await attempt(20);
    if (!sent.ok && (sent.code === 'not_running' || sent.code === 'no_session')) {
      note('start');
      const started = await overLink(() => startClaude(s), (r) => !r.ok && r.lost);
      if (!started.ok) return { ok: false, error: started.message };
      sent = await attempt(45);
    }
    const giveUpAt = Date.now() + ASK_BEFORE_SEND_MS;
    while (!sent.ok && sent.code === 'asking' && !askedBefore && Date.now() < giveUpAt && s.clients.size > 0) {
      note('ask');
      wakeSession(s);
      await new Promise((resolve) => setTimeout(resolve, 1500));
      if (!s.ask) sent = await attempt(45);
    }
    return sent;
  }

  // Gets a message of the conversation view into Claude; its bubble shows how that goes
  async function deliver(ws, s, entry) {
    const fullText = [entry.normText, ...(entry.attachments || []).map((a) => `[附件] ${a.remotePath}`)].filter(Boolean).join('\n');
    broadcast(s, { type: 'state', state: buildPublicState(s) });

    // Always through tmux (one multiplexed ssh): writing into the tab's local pty loses the text while that
    // pty's ssh is reconnecting (input is flushed, or eaten by the "press Enter to retry" prompt), and the
    // tmux path reports failure instead. One message at a time per tab: two at once would mix in the input box
    const sent = await inOrder(s, () => sendStarting(s, entry, fullText)).catch((err) => ({ ok: false, error: `发送失败：${(err && err.message) || err}` })); // never left on 发送中…

    entry.inflight = false;
    entry.waiting = '';
    entry.sentAt = Date.now();
    if (sent.code !== 'ssh') entry.sendId = '';
    // /btw leaves nothing in the transcript the message could be matched with: its answer is a panel
    if (sent.ok && /^\/btw\s/.test(entry.text)) s.pendingUsers = s.pendingUsers.filter((p) => p !== entry);
    if (!sent.ok && sent.stuck) {
      entry.failed = 'pasting';
      sendWs(ws, { type: 'toast', level: 'error', message: sent.error });
    } else if (!sent.ok) {
      entry.failed = 'error';
      sendWs(ws, { type: 'toast', level: 'error', message: sent.error || '发送失败' });
    }
    broadcast(s, { type: 'state', state: buildPublicState(s) });

    if (typeof onSessionActivity === 'function') {
      onSessionActivity({
        nodeId: s.nodeId,
        cwd: s.cwd,
        sessionId: s.resolvedSessionId || s.sessionId,
        title: s.title,
      });
    }
    wakeSession(s);
    reconcileWatchers(s.sshHost);
    return sent;
  }

  /**
   * A message from outside an open conversation (the overview board). It goes the same way as one typed there,
   * so opening the conversation shows it, also when it failed.
   */
  async function post({ nodeId, tmux, tabIds = [], conversationId = '', cwd, title, running, text }) {
    const known = sessionOf({ nodeId, tabIds, conversationId });
    // the tab id has to lead to exactly this terminal
    const s = known && sanitizeTmuxSessionId(known.tabId) === tmux ? known : getOrCreateSession({
      tabId: tabIds[0] || String(tmux).replace(/^takt_/, ''), sessionId: conversationId, cwd, nodeId, title, resume: true,
    });
    if (sanitizeTmuxSessionId(s.tabId) !== tmux) return { ok: false, error: '没有找到这个会话的终端，请打开对话发送' };
    if (conversationId && !s.resolvedSessionId) s.resolvedSessionId = conversationId;
    if (!s.clients.size) s.claudeRunning = Boolean(running); // not followed right now: the state feed knows better
    s.touchedAt = Date.now();
    s.suggestion = '';
    const entry = { id: `post-${crypto.randomUUID()}`, text, normText: text, normAttName: '', attachments: [], inflight: true, failed: '', createdAt: Date.now(), sentAt: 0 };
    s.pendingUsers.push(entry);
    const sent = await deliver(null, s, entry);
    return sent.ok ? { ok: true } : { ok: false, error: sent.error || '发送失败' };
  }

  // Claude Code's own /rewind, with the cursor put on the message meant. What to restore is chosen in its panel,
  // which the conversation shows; nothing has changed before that.
  async function openRewind(s, { text, skip = 0 }) {
    const tmuxSess = sanitizeTmuxSessionId(s.tabId);
    const flat = (x) => String(x || '').replace(/\s+/g, ' ').trim();
    const want = flat(text);
    if (!want) return { ok: false, error: '没有找到这条消息' };
    const press = async (keys) => {
      const r = await sendPanelKeys({ sshHost: s.sshHost, tmuxSess, keys, runCmd, sshOpts });
      const panel = r.ok ? classifyClaudeScreen(r.paneText).panel : null;
      if (panel) s.panel = panel;
      return panel;
    };
    let panel = null;
    // a panel left open (or an earlier /rewind at some row) goes first: the list is read upwards from its end
    const open = await captureScreen({ sshHost: s.sshHost, tmuxSess, runCmd, sshOpts });
    panel = open ? classifyClaudeScreen(open).panel : null;
    for (let i = 0; i < 3 && panel; i++) panel = await press(['Escape']);
    if (panel) return { ok: false, error: '先关掉打开着的面板' };
    const sent = await sendComposed({ sshHost: s.sshHost, tmuxSess, text: '/rewind', runCmd, sshOpts });
    if (!sent.ok) return { ok: false, error: sent.error || '没有打开 /rewind' };
    for (let i = 0; i < 12 && !(panel && /^Rewind/i.test(panel.title)); i++) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      const r = await captureScreen({ sshHost: s.sshHost, tmuxSess, runCmd, sshOpts });
      panel = r ? classifyClaudeScreen(r).panel : null;
    }
    if (!panel || !/^Rewind/i.test(panel.title)) return { ok: false, error: '没有打开 /rewind，请在终端里试' };
    let left = Math.max(0, Number(skip) || 0);
    let still = 0;
    for (let i = 0; i < 200; i++) {
      const was = JSON.stringify(panel.lines);
      panel = await press(['Up']);
      if (!panel) return { ok: false, error: '回退面板已关闭' };
      const row = flat((panel.lines.find((l) => /^\s*❯/.test(l)) || '').replace('❯', '')).replace(/\s*(?:…|\.\.\.)$/, '');
      const moved = JSON.stringify(panel.lines) !== was;
      if (moved && row && want.startsWith(row) && (row.length >= 12 || row === want) && left-- <= 0) {
        panel = await press(['Enter']);
        s.rewindTarget = panel ? { text, skip: Math.max(0, Number(skip) || 0) } : null;
        return panel ? { ok: true } : { ok: false, error: '没能选中这条消息' };
      }
      still = moved ? 0 : still + 1;
      if (still >= 2) break;
    }
    await press(['Escape']);
    s.panel = null;
    return { ok: false, error: '回退列表里没有这条消息（只能退回到这次启动 Claude 之后、并且没有被压缩掉的消息）' };
  }

  function wakeSession(s) {
    if (!s) return;
    if (s.watcher && s.watcher.isAlive()) {
      s.watcher.wake();
    } else {
      schedulePoll(s, 200);
    }
  }

  async function pollSession(s, { incremental = false, force = false } = {}) {
    if (!s.sshHost) return;
    if (s.pollInflight) {
      if (force) s.pollAgain = true;
      return s.pollInflight;
    }

    const tmuxSess = typeof sanitizeTmuxSessionId === 'function' ? sanitizeTmuxSessionId(s.tabId) : '';
    const claimedPaths = claimedByOthers(s);

    s.pollInflight = (async () => {
      const r = await readRemoteTranscriptChunk({
        sshHost: s.sshHost,
        sessionId: s.resolvedSessionId || s.sessionId,
        cwd: s.cwd,
        knownPath: incremental ? s.jsonlPath : '',
        knownEnd: incremental ? s.endOffset : 0,
        knownRun: (incremental && s.branch && s.branch.runId) || '',
        claimedPaths,
        tmuxSess,
        runCmd,
        sshOpts,
      });
      applyRemoteChunk(s, r, { incremental });
    })().finally(() => {
      s.pollInflight = null;
      if (s.pollAgain) {
        s.pollAgain = false;
        schedulePoll(s, 200);
      }
    });

    return s.pollInflight;
  }

  // paths other tabs show: not a guess for this one. A conversation only kept ready claims nothing.
  function claimedByOthers(s) {
    return Array.from(sessions.values())
      .filter((o) => o !== s && o.sshHost === s.sshHost && o.jsonlPath && !(o.warmAt && o.clients.size === 0))
      .map((o) => o.jsonlPath);
  }

  function findConversation(nodeId, conversationId) {
    for (const s of sessions.values()) {
      if (s.nodeId === nodeId && conversationId && (s.resolvedSessionId || s.sessionId) === conversationId) return s;
    }
    return null;
  }

  function sessionOf({ nodeId, tabIds = [], conversationId }) {
    for (const id of tabIds) {
      const s = sessions.get(sessionKey(nodeId, id));
      if (s) return s;
    }
    return findConversation(nodeId, conversationId);
  }

  /** Reads a running conversation nobody has open (or what was added to it), see chat-preload.js */
  async function warm(x) {
    const s = sessionOf(x) || getOrCreateSession({
      tabId: (x.tabIds && x.tabIds[0]) || x.conversationId, sessionId: x.conversationId, cwd: x.cwd, nodeId: x.nodeId, title: x.title, resume: true,
    });
    s.warmAt = Date.now();
    if (s.clients.size > 0) return true; // it is kept current while a window has it
    await pollSession(s, { incremental: Boolean(s.loadedAt && s.jsonlPath && s.events.length <= WARM_MAX_EVENTS) });
    if (s.loadedAt && !s.jsonlPath && s.events.length) await pollSession(s, { incremental: false }); // it was rewound
    const ok = Boolean(s.loadedAt) && !s.stale;
    if (s.clients.size === 0) {
      s.stale = false;
      s.lastError = '';
      if (ok) await feed.refresh(s, { force: true });
    }
    return ok;
  }

  function keepWarm(x) {
    const s = sessionOf(x);
    if (s && s.warmAt) s.warmAt = Date.now();
  }

  // A window opens a conversation that was kept ready under another tab id
  function adoptWarm({ tabId, sessionId, nodeId, sshHost }) {
    const node = resolveNode(nodeId, sshHost).nodeId;
    const key = sessionKey(node, tabId);
    if (!sessions.has(key)) {
      const s = findConversation(node, sessionId);
      if (!s || !s.warmAt || s.clients.size > 0) return;
      sessions.delete(s.key);
      s.key = key;
      s.tabId = tabId;
      sessions.set(key, s);
    }
  }

  function getOrCreateSession({ tabId, sessionId, cwd, nodeId, sshHost, title, resume }) {
    const resolved = resolveNode(nodeId, sshHost);
    const key = sessionKey(resolved.nodeId, tabId);
    let s = sessions.get(key);
    if (!s) {
      s = {
        key,
        tabId,
        sessionId: sessionId || tabId,
        resolvedSessionId: '',
        cwd: cwd || '/root/work',
        nodeId: resolved.nodeId,
        sshHost: resolved.sshHost,
        title: title || '',
        resume: resume !== false,
        jsonlPath: '',
        startOffset: 0,
        endOffset: 0,
        hasOlder: false,
        loadingOlder: false,
        loadedAt: 0,
        pollInflight: null,
        pollAgain: false,
        pollTimer: null,
        claudeRunning: false,
        tmuxAlive: false,
        stale: false,
        lastError: '',
        events: [],
        histSeq: 1,
        histToolNames: new Map(),
        histSeenMsgIds: new Set(),
        histCarry: null,
        branch: null,
        indexed: false,
        turnsTotal: 0,
        indexRetryTimer: null,
        indexRetries: 0,
        proc: null,
        forkAhead: false,
        needsResync: false,
        status: 'idle',
        ask: null,
        tail: '',
        activity: '',
        lastPaneText: '',
        liveStreamText: '',
        focused: false,
        watcher: null,
        watcherRetryTimer: null,
        watcherRetryMs: 1500,
        screenMode: '',
        jsonlMode: '',
        model: '',
        effort: '',
        launchModel: '',
        launchEffort: '',
        contextUsage: null,
        pendingUsers: [],
        clients: new Set(),
        touchedAt: Date.now(),
      };
      sessions.set(key, s);
    }
    if (cwd) s.cwd = cwd;
    if (title) s.title = title;
    if (resolved.sshHost) s.sshHost = resolved.sshHost;
    s.touchedAt = Date.now();
    return s;
  }

  async function handleCommand(ws, s, msg) {
    if (!msg || typeof msg !== 'object') return;
    s.touchedAt = Date.now();
    const tmuxSess = typeof sanitizeTmuxSessionId === 'function' ? sanitizeTmuxSessionId(s.tabId) : '';
    const type = msg.type;

    if (await feed.handle(ws, s, msg)) return;

    if (type === 'ping') {
      sendWs(ws, { type: 'pong', ts: Date.now() });
      return;
    }

    if (type === 'focus') {
      ws.taktFocused = Boolean(msg.active);
      s.focused = Array.from(s.clients).some((c) => c.taktFocused);
      reconcileWatchers(s.sshHost);
      if (s.focused) {
        wakeSession(s);
        feed.changed(s);
      }
      return;
    }

    if (type === 'refresh') {
      stopWatcher(s);
      s.jsonlPath = '';
      s.endOffset = 0;
      s.lastPaneText = '';
      s.liveStreamText = '';
      await pollSession(s, { incremental: false, force: true });
      if (s.clients.size > 0) reconcileWatchers(s.sshHost);
      return;
    }

    if (type === 'load_older') {
      if (s.loadingOlder || !s.hasOlder || !s.jsonlPath || s.startOffset <= 0) {
        sendWs(ws, { type: 'history.prepended', events: [], hasOlder: false, state: buildPublicState(s) });
        return;
      }
      s.loadingOlder = true;
      broadcast(s, { type: 'state', state: buildPublicState(s) });
      try {
        const added = [];
        let attempts = 0;
        if (s.indexed) {
          added.push(...await loadOlderIndexed(s));
          attempts = 3;
        }
        while (attempts < 3 && s.startOffset > 0 && added.length < 15) {
          attempts += 1;
          const r = await readRemoteTranscriptOlder({
            sshHost: s.sshHost,
            jsonlPath: s.jsonlPath,
            beforeOffset: s.startOffset,
            runCmd,
            sshOpts,
          });
          if (!r || !r.ok) {
            if (!added.length) throw new Error((r && r.error) || '加载更早记录失败');
            break;
          }
          const older = s.branch ? selectOlder(s.branch, r.records || []) : { records: r.records || [], done: false };
          const parsed = parseJsonlRecordsToEvents(older.records, {
            startSeq: 1,
            idPrefix: `older-${r.chunkStart}`,
            existingToolNames: new Map(s.histToolNames), // names of tools whose result sits in a newer page
          });
          s.startOffset = Math.min(s.startOffset, Number(r.chunkStart || 0));
          // the branch shown starts here (older lines in the file belong to other conversations)
          s.hasOlder = Boolean(r.hasOlder && s.startOffset > 0 && !older.done);
          if (parsed.events.length) added.unshift(...parsed.events);
          if (older.done) break;
        }
        if (added.length) {
          s.events = added.concat(s.events);
        }
        broadcast(s, {
          type: 'history.prepended',
          events: added,
          hasOlder: s.hasOlder,
          state: buildPublicState(s),
        });
      } catch (err) {
        sendWs(ws, { type: 'toast', level: 'error', message: err.message });
      } finally {
        s.loadingOlder = false;
        broadcast(s, { type: 'state', state: buildPublicState(s) });
      }
      return;
    }

    // the whole output of a step whose output the page clipped
    if (type === 'tool_full') {
      const off = Number(msg.off);
      const toolUseId = String(msg.toolUseId || '');
      const r = s.jsonlPath && Number.isInteger(off) && off >= 0 && toolUseId
        ? await readRemoteToolOutput({ sshHost: s.sshHost, jsonlPath: s.jsonlPath, agentId: String(msg.agentId || ''), off, toolUseId, runCmd, sshOpts })
        : { ok: false, error: '没有找到这条输出' };
      sendWs(ws, { type: 'tool.full', toolUseId, ok: Boolean(r && r.ok), output: (r && r.output) || '', error: (r && !r.ok && r.error) || '' });
      return;
    }

    if (type === 'launch_claude') {
      const r = await inOrder(s, () => startClaude(s));
      if (r.message) sendWs(ws, { type: 'toast', level: r.ok ? 'ok' : 'error', message: r.message });
      return;
    }

    if (type === 'send') {
      const rawText = String(msg.text || '').trim();
      const atts = (Array.isArray(msg.attachments) ? msg.attachments : []).filter((a) => a && a.remotePath);
      if (!rawText && !atts.length) return;

      s.suggestion = ''; // belongs to the turn that just ended
      const pendingEntry = {
        id: msg.clientId || `pending-${Date.now()}`,
        text: rawText || atts.map((a) => `[附件] ${a.name}`).join('\n'),
        normText: rawText,
        normAttName: atts[0] ? atts[0].remotePath : '',
        attachments: atts,
        inflight: true,
        failed: '',
        createdAt: Date.now(),
        sentAt: 0,
      };
      s.pendingUsers.push(pendingEntry);
      await deliver(ws, s, pendingEntry);
      return;
    }

    if (type === 'resend') {
      const entry = s.pendingUsers.find((p) => p.id === msg.id && p.failed && !p.inflight);
      if (!entry) return;
      entry.failed = '';
      entry.inflight = true;
      entry.createdAt = Date.now();
      await deliver(ws, s, entry);
      return;
    }

    if (type === 'rewind_to') {
      if (!s.claudeRunning || (s.status !== 'idle' && !s.panel)) {
        sendWs(ws, { type: 'toast', level: 'error', message: s.claudeRunning ? 'Claude 空闲时才能回退' : 'Claude 没有在运行，发条消息启动它之后再回退' });
        return;
      }
      sendWs(ws, { type: 'toast', level: 'ok', message: '正在打开回退…' });
      const r = await inOrder(s, () => openRewind(s, { text: msg.text, skip: msg.skip }));
      if (!r.ok) sendWs(ws, { type: 'toast', level: 'error', message: r.error });
      broadcast(s, { type: 'state', state: buildPublicState(s) });
      wakeSession(s);
      return;
    }

    if (type === 'panel_key') {
      if (!s.panel) return;
      const backTo = rewindsTo(s.panel, msg.keys);
      const r = await inOrder(s, () => sendPanelKeys({ sshHost: s.sshHost, tmuxSess, keys: msg.keys, runCmd, sshOpts }));
      if (!r.ok) {
        sendWs(ws, { type: 'toast', level: 'error', message: r.error || '按键没有送到终端' });
      } else {
        const sc = classifyClaudeScreen(r.paneText);
        s.panel = sc.panel;
        s.ask = sc.ask;
        if (backTo && !sc.panel) onRewound(s, backTo);
        broadcast(s, { type: 'state', state: buildPublicState(s) });
      }
      wakeSession(s);
      return;
    }

    if (type === 'answer_ask') {
      // The answer belongs to the prompt the user saw; a newer prompt (or none) must not receive it
      const shownSig = typeof msg.askSig === 'string' ? msg.askSig : null;
      if (!s.ask || (shownSig !== null && shownSig !== askSignature(s.ask))) {
        sendWs(ws, { type: 'toast', level: 'error', message: s.ask ? '确认内容已变化，请重新选择' : '这个确认已经结束' });
        sendWs(ws, { type: 'state', state: buildPublicState(s) });
        wakeSession(s);
        return;
      }
      const keys = buildAskKeys(s.ask, msg.action || {});
      if (!keys) return;
      const r = await sendTmuxInput({
        sshHost: s.sshHost,
        tabId: s.tabId,
        tmuxSess,
        text: keys,
        submitEnter: false,
        activePtyTabs: null,
        runCmd,
        sshOpts,
      });
      if (!r.ok) sendWs(ws, { type: 'toast', level: 'error', message: r.error || '提交确认失败' });
      wakeSession(s);
      return;
    }

    if (type === 'interrupt') {
      // through tmux, not the tab's own pty: that one may be reconnecting, or its session gone
      if (s.stoppingTurn) return; // pressed again while the last one is still being checked
      s.stoppingTurn = true;
      try {
        const r = await stopTurn({ sshHost: s.sshHost, tmuxSess, runCmd, sshOpts });
        sendWs(ws, !r.ok
          ? { type: 'toast', level: 'error', message: r.sshFailed ? '连不上节点，没有中断' : '这个标签的终端已经不在了，没有可以中断的 Claude' }
          : r.stopped === false
            ? { type: 'toast', level: 'error', message: '按了几次 Esc，Claude 还在运行，请到终端里看看' }
            : { type: 'toast', level: 'ok', message: r.stopped ? '已停止' : '已发送 Esc，没能确认是否停下' });
      } finally {
        s.stoppingTurn = false;
      }
      wakeSession(s);
      return;
    }

    if (type === 'cycle_permission_mode') {
      const r = await sendTmuxInput({
        sshHost: s.sshHost,
        tabId: s.tabId,
        tmuxSess,
        rawKeys: ['BTab'],
        activePtyTabs,
        runCmd,
        sshOpts,
      });
      if (!r.ok) sendWs(ws, { type: 'toast', level: 'error', message: r.error || '切换权限模式失败' });
      wakeSession(s);
      return;
    }

    if (type === 'set_model' || type === 'set_effort') {
      if (!s.claudeRunning) {
        sendWs(ws, { type: 'toast', level: 'error', message: '终端中尚未运行 Claude，无法切换' });
        return;
      }
      if (s.status !== 'idle') {
        sendWs(ws, { type: 'toast', level: 'error', message: 'Claude 正在运行中，请等待空闲后再切换' });
        return;
      }
      const cmdName = type === 'set_model' ? '/model' : '/effort';
      const val = String(type === 'set_model' ? (msg.model || '') : (msg.effort || '')).trim();
      if (!val) return;
      const r = await inOrder(s, () => sendComposed({ sshHost: s.sshHost, tmuxSess, text: `${cmdName} ${val}`, runCmd, sshOpts }));
      if (!r.ok) {
        sendWs(ws, { type: 'toast', level: 'error', message: r.error || `执行 ${cmdName} 失败` });
      } else {
        if (type === 'set_model') s.model = val;
        else s.effort = val;
        broadcast(s, { type: 'state', state: buildPublicState(s) });
      }
      wakeSession(s);
    }
  }

  function handleConnection(ws, _req, u) {
    const tabId = String(u.searchParams.get('tabId') || '').trim() || 'default';
    const sessionId = String(u.searchParams.get('sessionId') || tabId).trim();
    const cwd = String(u.searchParams.get('cwd') || '/root/work').trim();
    const nodeId = String(u.searchParams.get('nodeId') || '').trim();
    const sshHost = String(u.searchParams.get('sshHost') || '').trim();
    const title = String(u.searchParams.get('title') || '').trim();
    const resume = u.searchParams.get('resume') !== '0';

    adoptWarm({ tabId, sessionId, nodeId, sshHost });
    const s = getOrCreateSession({ tabId, sessionId, cwd, nodeId, sshHost, title, resume });
    if (s.warmAt && s.clients.size === 0) {
      s.sessionId = sessionId;
      s.resume = resume;
    }
    s.clients.add(ws);
    // focus comes from the client ({type:'focus'}) — the tab it shows; background tabs poll slowly
    ws.taktFocused = false;

    if (snapshotCache && !s.loadedAt && !s.events.length) {
      const was = snapshotCache.load(s.nodeId, cacheKey(s));
      if (was) {
        s.events = was.events;
        s.fromCache = true;
        s.model = was.model || '';
        s.effort = was.effort || '';
        s.contextUsage = was.contextUsage || null;
      }
    }
    sendWs(ws, { type: 'snapshot', state: buildPublicState(s), events: s.events });
    if (s.tasks && s.tasks.length) sendWs(ws, feed.message(s));

    if (s.events.length === 0 || Date.now() - s.loadedAt > 1200) {
      pollSession(s, { incremental: s.events.length > 0 && Boolean(s.jsonlPath) })
        .catch(() => {})
        .finally(() => {
          if (s.clients.size > 0) reconcileWatchers(s.sshHost);
        });
    } else {
      reconcileWatchers(s.sshHost);
    }

    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString('utf8'));
      } catch {
        return;
      }
      handleCommand(ws, s, msg).catch((err) => {
        sendWs(ws, { type: 'toast', level: 'error', message: err.message });
      });
    });

    ws.on('close', () => {
      s.clients.delete(ws);
      feed.closeAgent(ws);
      s.touchedAt = Date.now();
      s.focused = Array.from(s.clients).some((c) => c.taktFocused);
      if (s.clients.size === 0) {
        stopPollTimer(s);
        stopWatcher(s);
      } else {
        reconcileWatchers(s.sshHost);
      }
    });
  }

  function closeTab(tabId, explicitNodeId = '') {
    const suffix = `::${tabId}`;
    for (const [key, s] of sessions) {
      if (explicitNodeId ? key === sessionKey(explicitNodeId, tabId) : key.endsWith(suffix)) {
        stopPollTimer(s);
        stopWatcher(s);
        feed.stop(s);
        for (const ws of s.clients) {
          try { ws.close(); } catch {}
        }
        s.clients.clear();
        sessions.delete(key);
      }
    }
  }

  return {
    handleConnection,
    post,
    warm,
    keepWarm,
    closeTab,
    getSession: (nodeId, tabId) => sessions.get(sessionKey(nodeId, tabId)) || null,
    listTabs: () => Array.from(sessions.values()).map((s) => ({
      nodeId: s.nodeId,
      tabId: s.tabId,
      sessionId: s.sessionId,
      resolvedSessionId: s.resolvedSessionId || '',
      title: s.title || '',
      cwd: s.cwd || '',
      clients: s.clients.size,
    })),
    // the tab now shows another tmux session (see session-life.js): restart its watcher on the new one
    refreshTab: (tabId) => {
      for (const s of sessions.values()) {
        if (s.tabId !== tabId) continue;
        stopWatcher(s);
        s.lastPaneText = '';
        if (s.clients.size > 0) {
          schedulePoll(s, 300);
          reconcileWatchers(s.sshHost);
        }
      }
    },
  };
}

module.exports = {
  createChatHub,
};
