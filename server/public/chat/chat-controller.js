(function () {
  'use strict';

  function createController() {
    const tabViews = new Map();
    const metaByNode = new Map(); // `${nodeId}::${cwd}` -> { usage, models, extraModels, settings, commands, fetchedAt }
    let callbacks = {};
    let mountEl = null;
    let convSlot = null;
    let compSlot = null;
    let panelView = null;
    let convView = null;
    let compView = null;
    let tasksView = null;
    let activeTabId = '';
    let renderRaf = 0;

    function activeView() {
      return activeTabId ? (tabViews.get(activeTabId) || null) : null;
    }

    // queue: a message typed while the socket reconnects waits in tv.outbox (shown as 等待连接…)
    // and goes out once the server sent its snapshot, instead of being dropped
    function sendWs(tv, payload, { queue = false } = {}) {
      if (!tv || !tv.ws || tv.ws.readyState !== WebSocket.OPEN) {
        if (tv) ensureConnected(tv);
        if (queue && tv) {
          tv.outbox = (tv.outbox || []).concat([payload]);
          if (activeView() === tv) scheduleRender(false);
          return true;
        }
        if (callbacks.showToast) callbacks.showToast('对话连接尚未就绪，正在重连…');
        return false;
      }
      try {
        tv.ws.send(JSON.stringify(payload));
        return true;
      } catch {
        if (queue) {
          tv.outbox = (tv.outbox || []).concat([payload]);
          return true;
        }
        return false;
      }
    }

    function flushOutbox(tv) {
      if (!tv.outbox || !tv.outbox.length || !tv.ws || tv.ws.readyState !== WebSocket.OPEN) return;
      const items = tv.outbox;
      tv.outbox = [];
      for (const p of items) {
        try {
          tv.ws.send(JSON.stringify(p));
        } catch {
          tv.outbox.push(p);
        }
      }
    }

    // A background tab's socket (and the server-side watcher polling its node) is closed after a minute
    // of idling; it reconnects when the tab is shown again. Busy tabs stay connected.
    const PARK_AFTER_MS = 60 * 1000;
    function scheduleParking(tv) {
      if (!tv) return;
      clearTimeout(tv.parkTimer);
      tv.parkTimer = setTimeout(() => {
        tv.parkTimer = null;
        if (!tabViews.has(tv.tabId) || activeTabId === tv.tabId) return;
        const st = tv.state || {};
        const busy = st.status === 'working' || st.status === 'asking'
          || (Array.isArray(st.pendingUsers) && st.pendingUsers.length > 0)
          || (tv.outbox && tv.outbox.length > 0);
        if (busy) {
          scheduleParking(tv);
          return;
        }
        tv.parked = true;
        if (tv.reconnectTimer) {
          clearTimeout(tv.reconnectTimer);
          tv.reconnectTimer = null;
        }
        try { if (tv.ws) tv.ws.close(); } catch {}
        syncTabObj(tv);
      }, PARK_AFTER_MS);
    }

    function syncTabObj(tv) {
      if (!tv || !tv.tabObj) return;
      const st = tv.state || {};
      const status = st.status || 'idle';
      tv.nodeId = st.nodeId || tv.tabObj.nodeId || '';
      tv.jsonlPath = st.jsonlPath || '';
      const prev = tv.tabObj.chat || {};
      const changed = prev.status !== status
        || prev.connected !== tv.connected
        || prev.jsonlPath !== tv.jsonlPath
        || prev.claudeRunning !== Boolean(st.claudeRunning)
        || prev.stale !== Boolean(st.stale)
        || prev.parked !== Boolean(tv.parked);
      tv.tabObj.chat = {
        status,
        connected: tv.connected,
        claudeRunning: Boolean(st.claudeRunning),
        stale: Boolean(st.stale),
        parked: Boolean(tv.parked),
        resolvedSessionId: st.sessionId || tv.tabObj.sessionId,
        jsonlPath: tv.jsonlPath,
      };
      if (changed && callbacks.onTabMetaChange) {
        callbacks.onTabMetaChange(tv.tabObj);
      }
    }

    function scheduleRender(full = false) {
      const tv = activeView();
      if (!tv || !convView || !compView || mountEl.hidden) return;
      if (full) {
        if (renderRaf) {
          cancelAnimationFrame(renderRaf);
          renderRaf = 0;
        }
        tasksView.render(tv);
        convView.render(tv, { full: true });
        renderComposer(tv);
        return;
      }
      if (renderRaf) return;
      renderRaf = requestAnimationFrame(() => {
        renderRaf = 0;
        const cur = activeView();
        if (!cur || mountEl.hidden) return;
        tasksView.render(cur);
        convView.render(cur);
        renderComposer(cur);
      });
    }

    async function loadOfflineMeta(tv, force = false) {
      const t = tv && tv.tabObj;
      if (!t || !t.nodeId) return;
      const key = `${t.nodeId}::${t.cwd || ''}`;
      const cached = metaByNode.get(key);
      if (!force && cached && Date.now() - cached.fetchedAt < 5 * 60 * 1000) {
        tv.offlineMeta = cached;
        if (activeView() === tv && compView) renderComposer(tv);
        return;
      }
      try {
        const q = new URLSearchParams({
          nodeId: t.nodeId || '',
          cwd: t.cwd || '',
          parts: 'models,current,commands', // usage comes from /usage (window.TaktUsage), not the cache
        });
        if (force) q.set('force', '1');
        const res = await fetch(`/api/claude-meta?${q.toString()}`, { cache: 'no-store' });
        const data = await res.json();
        const meta = {
          usage: (data && data.usage) || null,
          models: (data && Array.isArray(data.models) && data.models) || [],
          extraModels: (data && Array.isArray(data.extraModels) && data.extraModels) || [],
          settings: (data && data.settings) || {},
          commands: (data && Array.isArray(data.commands) && data.commands) || [],
          fetchedAt: Date.now(),
        };
        metaByNode.set(key, meta);
        tv.offlineMeta = meta;
        if (activeView() === tv && compView) renderComposer(tv);
        if (activeView() === tv && convView) convView.render(tv);
      } catch {}
    }

    function ensureConnected(tv) {
      if (!tv || !tv.tabObj) return;
      if (tv.ws && (tv.ws.readyState === WebSocket.OPEN || tv.ws.readyState === WebSocket.CONNECTING)) {
        return;
      }
      if (tv.reconnectTimer) {
        clearTimeout(tv.reconnectTimer);
        tv.reconnectTimer = null;
      }

      const t = tv.tabObj;
      const qs = new URLSearchParams({
        tabId: t.tabId,
        sessionId: t.sessionId || t.tabId,
        cwd: t.cwd || '/root/work',
        nodeId: t.nodeId || '',
        sshHost: t.sshHost || '',
        title: t.title || '',
        resume: t.resume ? '1' : '0',
      });
      const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
      // the phone page keeps a connection ready
      const ws = callbacks.openSocket ? callbacks.openSocket(`/ws/chat?${qs}`) : new WebSocket(`${proto}//${location.host}/ws/chat?${qs}`);
      tv.ws = ws;

      ws.addEventListener('open', () => {
        if (tv.ws !== ws) return;
        tv.connected = true;
        tv.parked = false;
        tv.reconnectDelay = 1000;
        if (activeTabId === tv.tabId) {
          try { ws.send(JSON.stringify({ type: 'focus', active: true })); } catch {}
        }
        syncTabObj(tv);
        scheduleRender();
      });

      ws.addEventListener('message', (ev) => {
        if (tv.ws !== ws) return;
        let msg;
        try {
          msg = JSON.parse(ev.data);
        } catch {
          return;
        }
        if (!msg || typeof msg !== 'object') return;

        if (msg.type === 'snapshot') {
          // a reconnect keeps how much history was shown and where the reader was (the render restores it)
          const firstLoad = !tv.events.length;
          tv.events = Array.isArray(msg.events) ? msg.events : [];
          tv.state = msg.state || {};
          tv.lastLiveTextId = '';
          tv.eventsVersion = (tv.eventsVersion || 0) + 1;
          if (firstLoad) tv.visibleTurnLimit = 24;
          syncTabObj(tv);
          flushOutbox(tv);
          // the subagent opened beside it belongs to this connection
          if (tv.openTask) watchTask(tv, tv.openTask);
          // turns already on screen (the copy kept on this computer, or a reconnect) stay; only what differs is redrawn
          if (activeView() === tv) scheduleRender(firstLoad);
          return;
        }

        if (msg.type === 'event' && msg.event) {
          tv.events.push(msg.event);
          tv.eventsVersion = (tv.eventsVersion || 0) + 1;
          if (msg.event.type === 'text.delta') {
            tv.lastLiveTextId = msg.event.id || '';
            tv.liveTextEventSeq = (tv.liveTextEventSeq || 0) + 1;
          }
          if (msg.event.type === 'turn.stats' && callbacks.onSessionActivity) {
            callbacks.onSessionActivity(tv.tabObj);
          }
          if (activeView() === tv) scheduleRender(false);
          return;
        }

        if (msg.type === 'rewound') {
          if (activeView() === tv && !tv.draft && compView) compView.insertText(String(msg.text || ''));
          return;
        }

        if (msg.type === 'history.prepended') {
          const older = Array.isArray(msg.events) ? msg.events : [];
          if (older.length) {
            tv.events = older.concat(tv.events);
            tv.eventsVersion = (tv.eventsVersion || 0) + 1;
            const addedUsers = older.filter((e) => e.type === 'message.user').length;
            tv.visibleTurnLimit = (tv.visibleTurnLimit || 24) + Math.max(12, addedUsers + 4);
          }
          if (msg.state) tv.state = msg.state;
          tv.lastLiveTextId = '';
          syncTabObj(tv);
          if (activeView() === tv && convView) {
            convView.prependEventsPreserveScroll(tv);
            renderComposer(tv);
          }
          return;
        }

        if (msg.type === 'state' && msg.state) {
          tv.state = msg.state;
          syncTabObj(tv);
          if (activeView() === tv) scheduleRender(false);
          return;
        }

        if (msg.type === 'tasks') {
          tv.tasks = Array.isArray(msg.tasks) ? msg.tasks : [];
          tv.taskSkew = msg.now ? Date.now() - Number(msg.now) : 0;
          tv.tasksVersion = (tv.tasksVersion || 0) + 1;
          if (tv.stopping) for (const id of [...tv.stopping]) if (!tv.tasks.some((t) => t.id === id && t.status === 'running')) tv.stopping.delete(id);
          if (activeView() === tv) scheduleRender(false);
          return;
        }

        if (msg.type === 'task.stopped') {
          if (!msg.ok) {
            if (tv.stopping) tv.stopping.delete(msg.id);
            if (callbacks.showToast) callbacks.showToast(msg.error || '没能停止');
          }
          if (activeView() === tv) scheduleRender(false);
          return;
        }

        if (msg.type === 'task.output' || String(msg.type).startsWith('agent.')) {
          onTaskMessage(tv, msg);
          return;
        }

        if (msg.type === 'tool.full' && tv.openTask && tv.openTask.view && tv.openTask.view.fullPending && tv.openTask.view.fullPending.has(msg.toolUseId)) {
          const v = tv.openTask.view;
          v.fullPending.delete(msg.toolUseId);
          if (msg.ok) {
            if (!v.fullOutputs) v.fullOutputs = new Map();
            v.fullOutputs.set(msg.toolUseId, String(msg.output || ''));
          } else if (callbacks.showToast) {
            callbacks.showToast(msg.error || '加载完整输出失败');
          }
          v.fullOutputsVer = (v.fullOutputsVer || 0) + 1;
          if (activeView() === tv) scheduleRender(false);
          return;
        }

        if (msg.type === 'tool.full') {
          if (tv.fullPending) tv.fullPending.delete(msg.toolUseId);
          if (msg.ok) {
            if (!tv.fullOutputs) tv.fullOutputs = new Map();
            tv.fullOutputs.set(msg.toolUseId, String(msg.output || ''));
          } else if (callbacks.showToast) {
            callbacks.showToast(msg.error || '加载完整输出失败');
          }
          tv.fullOutputsVer = (tv.fullOutputsVer || 0) + 1;
          if (activeView() === tv) scheduleRender(false);
          return;
        }

        if (msg.type === 'toast' && msg.message && callbacks.showToast) {
          callbacks.showToast(msg.message);
        }
      });

      ws.addEventListener('close', () => {
        if (tv.ws !== ws) return;
        tv.connected = false;
        // nothing reported from here on is current: no spinner, no ticking timer, no live prompt
        if (!tv.parked) tv.state = { ...(tv.state || {}), status: 'offline', liveStreamText: '' };
        syncTabObj(tv);
        if (activeView() === tv) scheduleRender(false);
        if (tabViews.has(tv.tabId) && activeTabId === tv.tabId) {
          const delay = Math.min(8000, tv.reconnectDelay || 1000);
          tv.reconnectDelay = delay * 1.5;
          tv.reconnectTimer = setTimeout(() => ensureConnected(tv), delay);
        }
      });
    }

    // ---- the task opened beside the conversation ----

    // A subagent's transcript in the shape the conversation view draws
    function agentTabView(tv, id) {
      return {
        tabId: `${tv.tabId}:agent:${id}`,
        tabObj: tv.tabObj,
        nodeId: tv.nodeId,
        jsonlPath: '',
        events: [],
        eventsVersion: 0,
        state: { status: 'idle', claudeRunning: true, loading: true, pendingUsers: [], hasOlder: false },
        openKeys: new Set(),
        closedKeys: new Set(),
        expandedUsers: new Set(),
        planExpanded: new Set(),
        visibleTurnLimit: 24,
      };
    }

    const OUTPUT_MS = 2000;
    function watchTask(tv, open) {
      clearTimeout(open.timer);
      if (open.task.kind === 'agent') {
        sendWs(tv, { type: 'agent_open', id: open.id });
      } else if (open.task.hasOutput) {
        sendWs(tv, { type: 'task_output', id: open.id });
      }
    }

    function onTaskMessage(tv, msg) {
      const open = tv.openTask;
      if (!open || open.id !== msg.id) return;
      const v = open.view;
      if (msg.type === 'task.output') {
        open.output = msg;
        const t = (tv.tasks || []).find((x) => x.id === open.id) || open.task;
        // one more read after it ended: its last lines
        if (t.status === 'running' || !open.settled) {
          open.settled = t.status !== 'running';
          open.timer = setTimeout(() => {
            if (tv.openTask === open && activeView() === tv && tv.connected) watchTask(tv, open);
          }, OUTPUT_MS);
        }
      } else if (msg.type === 'agent.snapshot') {
        v.events = msg.events || [];
        v.eventsVersion += 1;
        v.state = { ...v.state, loading: false, hasOlder: Boolean(msg.hasOlder), loadingOlder: false, error: msg.error || '' };
      } else if (msg.type === 'agent.events') {
        v.events.push(...msg.events);
        v.eventsVersion += 1;
      } else if (msg.type === 'agent.older') {
        v.events = (msg.events || []).concat(v.events);
        v.eventsVersion += 1;
        v.visibleTurnLimit += 24;
        v.state = { ...v.state, hasOlder: Boolean(msg.hasOlder), loadingOlder: false };
        if (msg.error && callbacks.showToast) callbacks.showToast(msg.error);
      }
      if (activeView() === tv) scheduleRender(false);
    }

    function getOrCreateView(tabObj) {
      let tv = tabViews.get(tabObj.tabId);
      if (!tv) {
        tv = {
          tabId: tabObj.tabId,
          tabObj,
          nodeId: tabObj.nodeId || '',
          jsonlPath: '',
          events: [],
          state: {
            tabId: tabObj.tabId,
            nodeId: tabObj.nodeId || '',
            cwd: tabObj.cwd || '/root/work',
            claudeRunning: true,
            loading: true,
            status: 'idle',
            permissionMode: 'default',
            pendingUsers: [],
          },
          ws: null,
          connected: false,
          reconnectTimer: null,
          reconnectDelay: 1000,
          draft: '',
          attachments: [],
          promptHistory: [],
          histCursor: -1,
          openKeys: new Set(),
          closedKeys: new Set(),
          expandedUsers: new Set(),
          planExpanded: new Set(),
          askDraft: null,
          globalExpand: false,
          scrollTop: 0,
          offlineMeta: null,
          liveTextEventSeq: 0,
          lastLiveTextId: '',
          eventsVersion: 0,
          visibleTurnLimit: 24,
        };
        tabViews.set(tabObj.tabId, tv);
      } else {
        tv.tabObj = tabObj;
      }
      return tv;
    }

    function init(opts = {}) {
      callbacks = opts;
      mountEl = opts.mountEl || document.getElementById('docktermChatStage');
      if (!mountEl) return;

      mountEl.innerHTML = '';
      convSlot = document.createElement('div');
      convSlot.className = 'cc-conv-slot';
      compSlot = document.createElement('div');
      compSlot.className = 'cc-comp-slot';
      const mainEl = document.createElement('div');
      mainEl.className = 'cc-main';
      const chipSlot = document.createElement('div');
      chipSlot.className = 'cc-chip-slot';
      chipSlot.hidden = true;
      const sideEl = document.createElement('aside');
      sideEl.className = 'cc-side';
      sideEl.hidden = true;
      mainEl.append(convSlot, chipSlot, compSlot);
      mountEl.append(mainEl, sideEl);

      tasksView = window.TaktChatTasks.createTasksView({
        rootEl: mountEl,
        sideEl,
        chipEl: chipSlot,
        actions: {
          todoHtml: (list) => convView.todoHtml(list),
          onOpenTask: (open) => {
            const tv = activeView();
            if (open.task.kind === 'agent') open.view = agentTabView(tv, open.id);
            watchTask(tv, open);
          },
          onCloseTask: (open) => {
            clearTimeout(open.timer);
            const tv = activeView();
            if (open.task.kind === 'agent' && tv && tv.connected) sendWs(tv, { type: 'agent_close' });
          },
          onStopTask: (id) => {
            const tv = activeView();
            return Boolean(tv && sendWs(tv, { type: 'task_stop', id }));
          },
          onAgentOlder: (open) => {
            const tv = activeView();
            open.view.state.loadingOlder = true;
            if (tv) sendWs(tv, { type: 'agent_older' });
          },
          onAgentFullOutput: (open, { toolUseId, off }) => {
            const tv = activeView();
            if (tv && !sendWs(tv, { type: 'tool_full', agentId: open.id, toolUseId, off })) open.view.fullPending.delete(toolUseId);
          },
          onSwitchTerminal: () => {
            if (callbacks.onSwitchToTerminal && activeTabId) callbacks.onSwitchToTerminal(activeTabId);
          },
        },
      });
      let columnShown = false;
      tasksView.onChange((info) => {
        if (callbacks.onTasksChange) callbacks.onTasksChange(info);
        if (info.shown === columnShown) return;
        columnShown = info.shown;
        convView.refreshTodos(); // the strip above the input gives way to the column, and comes back
      });

      convView = window.TaktChatConversation.createConversationView({
        mountEl: convSlot,
        actions: {
          onSwitchTerminal: () => {
            if (callbacks.onSwitchToTerminal && activeTabId) {
              callbacks.onSwitchToTerminal(activeTabId);
            }
          },
          onLaunchClaude: () => {
            const tv = activeView();
            if (tv) sendWs(tv, { type: 'launch_claude' });
          },
          onResend: (id) => {
            const tv = activeView();
            if (tv) sendWs(tv, { type: 'resend', id });
          },
          onRewind: ({ text, skip }) => {
            const tv = activeView();
            if (tv) sendWs(tv, { type: 'rewind_to', text, skip });
          },
          // askSig names the card the user saw; the server refuses the answer if the prompt changed since
          onAnswerAsk: (action) => sendAnswer(action),
          onLoadOlder: () => {
            const tv = activeView();
            if (tv) sendWs(tv, { type: 'load_older' });
          },
          onLoadFullOutput: ({ toolUseId, off }) => {
            const tv = activeView();
            if (tv && !sendWs(tv, { type: 'tool_full', toolUseId, off }) && tv.fullPending) tv.fullPending.delete(toolUseId);
          },
          onInterrupt: () => {
            const tv = activeView();
            if (tv) sendWs(tv, { type: 'interrupt' });
          },
          getProjectSessions: (tabObj) => (callbacks.getProjectSessions ? callbacks.getProjectSessions(tabObj) : []),
          onOpenSession: (sess) => { if (callbacks.onOpenSession) callbacks.onOpenSession(sess); },
          // true: the column beside the conversation shows the plan
          onTodos: (list) => {
            const sig = JSON.stringify(list);
            if (sig !== shownTodos) {
              shownTodos = sig;
              tasksView.setTodos(list);
              tasksView.render(activeView());
            }
            return tasksView.setTodos(list);
          },
          onExpandChange: (on) => { if (callbacks.onExpandChange) callbacks.onExpandChange(on); },
        },
      });

      compView = window.TaktChatComposer.createComposerView({
        mountEl: compSlot,
        actions: {
          // true when the message was sent or queued; the composer only clears its text then
          onSend: ({ text, attachments }) => {
            const tv = activeView();
            if (!tv) return false;
            const sent = sendWs(tv, {
              type: 'send',
              text,
              attachments: (attachments || []).map((a) => ({ name: a.name, remotePath: a.remotePath })),
              clientId: `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
            }, { queue: true });
            if (sent && convView) convView.scrollToBottom(false);
            return sent;
          },
          onInterrupt: () => {
            const tv = activeView();
            if (tv) sendWs(tv, { type: 'interrupt' });
          },
          onRefresh: () => refreshActiveTab(),
          onCyclePermissionMode: () => {
            const tv = activeView();
            if (tv) sendWs(tv, { type: 'cycle_permission_mode' });
          },
          onSetModel: (model) => {
            const tv = activeView();
            if (tv) sendWs(tv, { type: 'set_model', model });
          },
          onSetEffort: (effort) => {
            const tv = activeView();
            if (tv) sendWs(tv, { type: 'set_effort', effort });
          },
          onToast: (message) => { if (callbacks.showToast) callbacks.showToast(message); },
          onAnswerAsk: (action) => sendAnswer(action),
          getAskShownAt: () => {
            const tv = activeView();
            return tv && tv.renderedAskSig ? Number(tv.askShownAt || 0) : 0;
          },
          onSwitchTerminal: () => {
            if (callbacks.onSwitchToTerminal && activeTabId) {
              callbacks.onSwitchToTerminal(activeTabId);
            }
          },
          onUploadFile: async (file) => {
            const tv = activeView();
            if (!tv || !tv.tabObj) return { ok: false, error: '未选中标签页' };
            const q = new URLSearchParams({
              nodeId: tv.tabObj.nodeId || '',
              cwd: tv.tabObj.cwd || '',
              name: file.name || 'image.png',
            });
            const res = await fetch(`/api/chat-upload?${q.toString()}`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/octet-stream' },
              body: file,
            });
            return res.json();
          },
        },
      });
      mountPanel();
      window.TaktChatExtras.quoteButton({ rootEl: mountEl, onQuote: (text) => compView.quote(text) });
      window.TaktPrefs.load().catch(() => {});
    }

    function renderComposer(tv) {
      compView.render(tv);
      if (!panelView || !tv) return;
      const el = document.activeElement;
      const idle = !el || el === document.body || (compView && compView.isFocused() && !tv.draft);
      panelView.render((tv.state && tv.state.panel) || null, { focus: idle });
    }

    function mountPanel() {
      panelView = window.TaktChatPanel ? window.TaktChatPanel.createPanelView({
        mountEl: compSlot,
        onKeys: (keys) => {
          const tv = activeView();
          if (tv) sendWs(tv, { type: 'panel_key', keys });
        },
        onClosed: () => { if (compView) compView.focusInput(); },
      }) : null;
    }

    function sendAnswer(action) {
      const tv = activeView();
      if (!tv) return;
      const payload = { type: 'answer_ask', action };
      if (tv.renderedAskSig) payload.askSig = tv.renderedAskSig;
      sendWs(tv, payload);
    }

    let shownTodos = '[]';
    let renderedTabId = '';
    function activateTab(tabObj) {
      if (!tabObj || !mountEl) return;
      const prevView = activeView();
      if (prevView && prevView.tabObj && prevView.tabObj.tabId !== tabObj.tabId && prevView.ws && prevView.ws.readyState === WebSocket.OPEN) {
        try { prevView.ws.send(JSON.stringify({ type: 'focus', active: false })); } catch {}
      }
      for (const other of tabViews.values()) {
        if (other.tabId !== tabObj.tabId && !other.parked && !other.parkTimer) scheduleParking(other);
      }
      activeTabId = tabObj.tabId;
      const tv = getOrCreateView(tabObj);
      clearTimeout(tv.parkTimer);
      tv.parkTimer = null;
      ensureConnected(tv);
      if (tv.ws && tv.ws.readyState === WebSocket.OPEN) {
        try { tv.ws.send(JSON.stringify({ type: 'focus', active: true })); } catch {}
      }
      syncTabObj(tv);
      if (convView && compView) {
        // the tab already on screen (clicked again, or back from the terminal) is updated, not rebuilt
        tasksView.render(tv);
        convView.render(tv, { full: renderedTabId !== tv.tabId });
        renderedTabId = tv.tabId;
        renderComposer(tv);
        compView.focusInput();
      }
      loadOfflineMeta(tv, false);
    }

    function deactivate() {
      const prevView = activeView();
      activeTabId = '';
      if (convView) convView.pause();
      if (prevView && prevView.ws && prevView.ws.readyState === WebSocket.OPEN) {
        try { prevView.ws.send(JSON.stringify({ type: 'focus', active: false })); } catch {}
      }
    }

    function refreshActiveTab() {
      const tv = activeView();
      if (!tv) return;
      sendWs(tv, { type: 'refresh' });
      loadOfflineMeta(tv, true);
    }

    /** After a while in the background sockets are often dead without saying so: connect again, keep what is on screen */
    function reconnect() {
      for (const tv of tabViews.values()) {
        const old = tv.ws;
        tv.ws = null;
        tv.connected = false;
        tv.reconnectDelay = 1000;
        if (tv.tabId !== activeTabId) tv.parked = true;
        try { if (old) old.close(); } catch {}
      }
      if (activeView()) ensureConnected(activeView());
    }

    function closeTab(tabId) {
      const tv = tabViews.get(tabId);
      if (!tv) return;
      if (tv.openTask) clearTimeout(tv.openTask.timer);
      if (tv.reconnectTimer) clearTimeout(tv.reconnectTimer);
      clearTimeout(tv.parkTimer);
      try { if (tv.ws) tv.ws.close(); } catch {}
      tabViews.delete(tabId);
      if (renderedTabId === tabId) renderedTabId = '';
      if (activeTabId === tabId) activeTabId = '';
    }

    function insertText(snippet) {
      if (compView) compView.insertText(snippet);
    }

    function uploadFiles(files) {
      if (compView) compView.uploadFiles(files);
    }

    function toggleFind() {
      if (convView) convView.toggleFind();
    }

    /** In the conversation on screen: go to the newest place with this text */
    function findText(text) {
      const tv = activeView();
      if (tv && convView) convView.findText(tv, text);
    }

    // "展开 / 折叠全部步骤" lives in the context bar above the conversation
    function toggleExpandAll() {
      const tv = activeView();
      if (!tv) return false;
      tv.globalExpand = !tv.globalExpand;
      tv.openKeys.clear();
      tv.closedKeys.clear();
      scheduleRender(true);
      return tv.globalExpand;
    }

    // usage numbers changed (status bar poller): redraw the composer / empty state
    function rerender() {
      scheduleRender(false);
    }

    // 简洁 (default: the turn as the terminal prints it, each group of steps in one row) or 详细 (every step): one setting for all tabs
    const VIEW_KEY = 'takt.chat.view';
    function getViewMode() {
      try {
        return localStorage.getItem(VIEW_KEY) === 'full' ? 'full' : 'brief';
      } catch {
        return 'brief';
      }
    }

    function setViewMode(mode) {
      try {
        localStorage.setItem(VIEW_KEY, mode === 'full' ? 'full' : 'brief');
      } catch {}
      scheduleRender(true);
      return getViewMode();
    }

    function isExpandAll() {
      const tv = activeView();
      return Boolean(tv && tv.globalExpand);
    }

    /** The column with the plan and the background tasks: shown or hidden */
    function toggleTasks() {
      if (tasksView && activeView()) tasksView.toggleRail();
    }

    function hasActiveFocus() {
      return Boolean(compView && compView.isFocused());
    }

    return {
      init,
      activateTab,
      deactivate,
      refreshActiveTab,
      reconnect,
      closeTab,
      insertText,
      uploadFiles,
      toggleFind,
      findText,
      toggleExpandAll,
      isExpandAll,
      getViewMode,
      setViewMode,
      rerender,
      toggleTasks,
      hasActiveFocus,
    };
  }

  window.TaktChat = createController();
})();
