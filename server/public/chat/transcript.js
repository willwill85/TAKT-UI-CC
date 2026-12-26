(function () {
  'use strict';

  function mergeInput(prev, next) {
    if (!next || typeof next !== 'object') return prev || {};
    if (!prev || typeof prev !== 'object') return { ...next };
    return { ...prev, ...next };
  }

  function isTodoTool(name) {
    const n = String(name || '');
    return n === 'TodoWrite' || n === 'TaskCreate' || n === 'TaskUpdate' || /(?:^|_)update_plan$/i.test(n);
  }

  function newToolObj(id, p, ts) {
    return {
      kind: 'tool',
      id,
      toolName: String(p.toolName || 'Tool'),
      input: p.input && typeof p.input === 'object' ? { ...p.input } : {},
      rawInputJson: '',
      status: 'running',
      output: '',
      images: [],
      isError: false,
      elapsedSeconds: 0,
      task: null,
      subtools: [],
      approval: null,
      startedAt: ts,
      finishedAt: null,
      parentToolUseId: p.parentToolUseId || null,
      compact: Boolean(p.compact),
    };
  }

  // Transcript state that can be fed more events later (events are append-only between snapshots).
  // dirtyMin is the lowest item index added or changed since the turns were last built.
  function newState() {
    return {
      items: [],
      toolsById: new Map(),
      pendingApprovals: new Map(),
      deliveryByClientId: new Map(),
      userIdxByClientId: new Map(),
      activeTasksMap: new Map(),
      orphansByParent: new Map(),
      todoTools: [],
      runState: 'idle',
      contextUsage: null,
      sessionMeta: {
        claudeSessionId: '',
        model: '',
        cwd: '',
        permissionMode: '',
        tools: [],
        slashCommands: [],
        totalCostUsd: null,
      },
      fed: 0,
      dirtyMin: Infinity,
    };
  }

  function markDirty(st, idx) {
    if (typeof idx === 'number' && idx < st.dirtyMin) st.dirtyMin = idx;
  }

  function pushItem(st, item) {
    item._idx = st.items.length;
    st.items.push(item);
    markDirty(st, item._idx);
    return item;
  }

  // A tool nested in a subagent card dirties the card's top-level item
  function touchTool(st, tool) {
    if (tool) markDirty(st, typeof tool._topIdx === 'number' ? tool._topIdx : tool._idx);
  }

  function appendText(st, kind, text, ts, id) {
    if (!text) return;
    const items = st.items;
    const last = items[items.length - 1];
    if (last && last.kind === kind) {
      // Two blocks of the same kind (text, hidden step, text) stay two paragraphs, never glued together
      const sep = last.lastEventId !== id ? (/\n$/.test(last.text) ? '\n' : '\n\n') : '';
      last.text += sep + text;
      last.lastEventId = id;
      last.ts = ts || last.ts;
      markDirty(st, last._idx);
      return;
    }
    pushItem(st, {
      kind,
      id: id || `${kind}-${items.length}`,
      lastEventId: id,
      text,
      ts: ts || 0,
      active: kind === 'thinking',
    });
  }

  function closeActiveThinking(st) {
    const items = st.items;
    for (let i = items.length - 1; i >= 0; i--) {
      if (items[i].kind === 'thinking') {
        if (items[i].active) {
          items[i].active = false;
          markDirty(st, i);
        } else break;
      }
    }
  }

  function applyEvent(st, ev, i) {
    if (!ev || typeof ev !== 'object') return;
    const p = ev.payload && typeof ev.payload === 'object' ? ev.payload : {};
    const ts = Number(ev.ts || 0);
    const { items, toolsById } = st;

    switch (ev.type) {
      case 'message.user': {
        closeActiveThinking(st);
        const item = pushItem(st, {
          kind: 'user',
          id: p.uuid || p.clientId || ev.id || `u-${i}`,
          clientId: p.clientId || '',
          text: String(p.text || ''),
          command: Boolean(p.command),
          attachments: Array.isArray(p.attachments) ? p.attachments : [],
          images: Array.isArray(p.images) ? p.images : [],
          ts,
        });
        if (item.clientId) st.userIdxByClientId.set(item.clientId, item._idx);
        break;
      }
      case 'message.delivery': {
        if (p.clientId) {
          st.deliveryByClientId.set(p.clientId, { state: p.state || '', error: p.error || '' });
          markDirty(st, st.userIdxByClientId.get(p.clientId));
        }
        break;
      }
      case 'thinking.delta': {
        if (p.parentToolUseId) break;
        if (p.display === 'updates') {
          // progress notes Claude Code prints as ordinary "●" lines: shown like its other prose
          closeActiveThinking(st);
          appendText(st, 'narration', String(p.text || ''), ts, ev.id);
          break;
        }
        appendText(st, 'thinking', String(p.text || ''), ts, ev.id);
        break;
      }
      case 'turn.start': {
        closeActiveThinking(st);
        pushItem(st, {
          kind: 'turnstart',
          id: ev.id || `ts-${i}`,
          origin: String(p.origin || 'auto'),
          label: String(p.label || ''),
          detail: String(p.detail || ''),
          ts,
        });
        break;
      }
      case 'text.delta': {
        if (p.parentToolUseId) break;
        closeActiveThinking(st);
        appendText(st, 'text', String(p.text || ''), ts, ev.id);
        break;
      }
      case 'tool.requested': {
        const id = String(p.toolUseId || ev.id || `tool-${i}`);
        const toolObj = newToolObj(id, p, ts);
        toolsById.set(id, toolObj);
        if (isTodoTool(toolObj.toolName)) st.todoTools.push(toolObj);
        if (p.parentToolUseId) {
          const parent = toolsById.get(p.parentToolUseId);
          if (parent) {
            toolObj._topIdx = typeof parent._topIdx === 'number' ? parent._topIdx : parent._idx;
            parent.subtools.push(toolObj);
            touchTool(st, parent);
          } else {
            // the parent Task is not known yet: hold the child until it is, instead of showing it at the top level
            if (!st.orphansByParent.has(p.parentToolUseId)) st.orphansByParent.set(p.parentToolUseId, []);
            st.orphansByParent.get(p.parentToolUseId).push(toolObj);
          }
        } else {
          closeActiveThinking(st);
          pushItem(st, toolObj);
          toolObj._topIdx = toolObj._idx;
        }
        const orphans = st.orphansByParent.get(id);
        if (orphans) {
          st.orphansByParent.delete(id);
          for (const child of orphans) {
            child._topIdx = toolObj._topIdx;
            toolObj.subtools.push(child);
          }
          touchTool(st, toolObj);
        }
        break;
      }
      case 'tool.input.delta': {
        const tool = p.toolUseId ? toolsById.get(p.toolUseId) : null;
        if (tool && typeof p.partialJson === 'string') {
          tool.rawInputJson += p.partialJson;
        }
        break;
      }
      case 'tool.input': {
        const tool = p.toolUseId ? toolsById.get(p.toolUseId) : null;
        if (tool && p.input && typeof p.input === 'object') {
          tool.input = mergeInput(tool.input, p.input);
          touchTool(st, tool);
        }
        break;
      }
      case 'tool.progress': {
        const tool = p.toolUseId ? toolsById.get(p.toolUseId) : null;
        if (tool && Number.isFinite(Number(p.elapsedSeconds))) {
          tool.elapsedSeconds = Number(p.elapsedSeconds);
          touchTool(st, tool);
        }
        break;
      }
      case 'tool.task': {
        const tool = p.toolUseId ? toolsById.get(p.toolUseId) : null;
        if (tool) {
          tool.task = {
            ...(tool.task || {}),
            taskId: p.taskId || (tool.task && tool.task.taskId) || '',
            status: p.status || '',
            description: p.description || (tool.task && tool.task.description) || '',
            summary: p.summary || (tool.task && tool.task.summary) || '',
            lastToolName: p.lastToolName || (tool.task && tool.task.lastToolName) || '',
            outputFile: p.outputFile || (tool.task && tool.task.outputFile) || '',
          };
          touchTool(st, tool);
        }
        if (p.taskId) {
          if (p.status === 'started' || p.status === 'progress') {
            st.activeTasksMap.set(p.taskId, {
              taskId: p.taskId,
              toolUseId: p.toolUseId || null,
              description: p.description || p.summary || '',
              summary: p.summary || '',
              lastToolName: p.lastToolName || '',
              status: 'running',
            });
          } else {
            st.activeTasksMap.delete(p.taskId);
          }
        }
        break;
      }
      case 'tool.pending': {
        // sent off, still running: if its end never shows up in the transcript that says nothing about it
        const tool = p.toolUseId ? toolsById.get(p.toolUseId) : null;
        if (tool) {
          tool.sentOff = true;
          touchTool(st, tool);
        }
        break;
      }
      case 'tool.result': {
        const tool = p.toolUseId ? toolsById.get(p.toolUseId) : null;
        if (tool) {
          tool.output = String(p.output || '');
          tool.isError = Boolean(p.isError);
          tool.status = tool.isError ? 'error' : 'done';
          tool.images = Array.isArray(p.images) ? p.images : [];
          tool.fullOff = Number.isInteger(p.fullOff) ? p.fullOff : null;
          tool.finishedAt = ts || tool.finishedAt;
          touchTool(st, tool);
        }
        break;
      }
      case 'approval.requested': {
        const aid = String(p.approvalId || ev.id);
        let tool = p.toolUseId ? toolsById.get(p.toolUseId) : null;
        if (!tool) {
          tool = newToolObj(String(p.toolUseId || aid), { ...p, parentToolUseId: null }, ts);
          toolsById.set(tool.id, tool);
          if (isTodoTool(tool.toolName)) st.todoTools.push(tool);
          pushItem(st, tool);
          tool._topIdx = tool._idx;
        } else if (p.input && typeof p.input === 'object' && Object.keys(p.input).length) {
          tool.input = mergeInput(tool.input, p.input);
        }
        tool.approval = {
          approvalId: aid,
          toolUseId: tool.id,
          toolName: tool.toolName,
          reason: p.reason || '',
          reasonType: p.reasonType || '',
          suggestions: Array.isArray(p.suggestions) ? p.suggestions : [],
          status: 'pending',
        };
        st.pendingApprovals.set(aid, tool);
        touchTool(st, tool);
        break;
      }
      case 'approval.resolved': {
        const aid = String(p.approvalId || '');
        let tool = aid && st.pendingApprovals.get(aid);
        if (!tool && p.toolUseId) tool = toolsById.get(p.toolUseId);
        if (aid) st.pendingApprovals.delete(aid);
        if (tool) {
          tool.approval = {
            ...(tool.approval || {}),
            approvalId: aid || (tool.approval && tool.approval.approvalId) || '',
            status: 'resolved',
            decision: p.decision || 'allow',
            answers: p.answers,
            targetMode: p.targetMode,
            feedback: p.feedback,
            plan: p.plan,
          };
          if (typeof p.plan === 'string' && p.plan.trim() && tool.input) {
            tool.input.plan = p.plan;
          }
          touchTool(st, tool);
        }
        break;
      }
      case 'native.compact': {
        closeActiveThinking(st);
        const last = items[items.length - 1];
        if (last && last.kind === 'compact' && last.status === 'compacting' && p.status === 'completed') {
          last.status = 'completed';
          last.trigger = p.trigger || last.trigger;
          last.preTokens = Number(p.preTokens || last.preTokens || 0);
          last.ts = ts || last.ts;
          markDirty(st, last._idx);
        } else {
          pushItem(st, {
            kind: 'compact',
            id: ev.id || `cmp-${i}`,
            status: p.status || 'completed',
            trigger: p.trigger || 'auto',
            preTokens: Number(p.preTokens || 0),
            ts,
          });
        }
        break;
      }
      case 'native.notice': {
        const ntext = String(p.text || '').trim();
        // "(no content)" is what an empty command output looks like; the same notice twice in a row is noise
        if (!ntext || /^\(no content\)$/i.test(ntext)) break;
        const prevItem = items[items.length - 1];
        if (prevItem && prevItem.kind === 'notice' && prevItem.text.trim() === ntext) break;
        if (p.kind === 'interrupt') {
          // tools of the interrupted run never get a result
          for (let k = items.length - 1; k >= 0 && items[k].kind !== 'user' && items[k].kind !== 'turnstart'; k--) {
            const it = items[k];
            if (it.kind === 'tool' && it.status === 'running') {
              it.status = 'error';
              it.isError = true;
              it.output = it.output || '已中断';
              markDirty(st, it._idx);
            }
          }
        }
        pushItem(st, {
          kind: 'notice',
          id: ev.id || `notice-${i}`,
          noticeKind: p.kind || 'info',
          text: String(p.text || ''),
          detail: String(p.detail || ''),
          failed: Boolean(p.failed),
          ts,
        });
        break;
      }
      case 'native.tasks': {
        st.activeTasksMap.clear();
        for (const t of (Array.isArray(p.tasks) ? p.tasks : [])) {
          if (t && t.taskId) st.activeTasksMap.set(t.taskId, t);
        }
        break;
      }
      case 'native.context': {
        st.contextUsage = p;
        break;
      }
      case 'native.session': {
        const sm = st.sessionMeta;
        if (p.claudeSessionId) sm.claudeSessionId = p.claudeSessionId;
        if (p.model) sm.model = p.model;
        if (p.cwd) sm.cwd = p.cwd;
        if (p.permissionMode) sm.permissionMode = p.permissionMode;
        if (Array.isArray(p.tools) && p.tools.length) sm.tools = p.tools;
        if (Array.isArray(p.slashCommands) && p.slashCommands.length) sm.slashCommands = p.slashCommands;
        break;
      }
      case 'native.mode': {
        if (p.permissionMode) st.sessionMeta.permissionMode = p.permissionMode;
        break;
      }
      case 'native.metrics': {
        if (typeof p.totalCostUsd === 'number') st.sessionMeta.totalCostUsd = p.totalCostUsd;
        break;
      }
      case 'turn.stats': {
        closeActiveThinking(st);
        pushItem(st, { kind: 'stats', id: ev.id || `stats-${i}`, stats: p, ts });
        break;
      }
      case 'run.status': {
        st.runState = p.state || 'idle';
        if (st.runState !== 'running') closeActiveThinking(st);
        break;
      }
      case 'run.error': {
        closeActiveThinking(st);
        pushItem(st, {
          kind: 'error',
          id: ev.id || `err-${i}`,
          message: String(p.message || '执行失败'),
          ts,
        });
        break;
      }
      default:
        break;
    }
  }

  function feedEvents(st, list, from) {
    for (let i = from; i < list.length; i++) applyEvent(st, list[i], i);
    st.fed = list.length;
  }

  function transcriptView(st) {
    return {
      items: st.items,
      pendingApprovals: st.pendingApprovals,
      deliveryByClientId: st.deliveryByClientId,
      activeTasks: Array.from(st.activeTasksMap.values()),
      runState: st.runState,
      contextUsage: st.contextUsage,
      sessionMeta: st.sessionMeta,
    };
  }

  function transcript(events) {
    const st = newState();
    feedEvents(st, Array.isArray(events) ? events : [], 0);
    return transcriptView(st);
  }

  function isPlanFileWrite(item) {
    if (!item || item.kind !== 'tool' || item.toolName !== 'Write') return false;
    const fp = String((item.input && item.input.file_path) || '');
    return /\/\.claude\/plans\/[^/]+\.md$/i.test(fp);
  }

  function isInteractiveCardTool(item) {
    return Boolean(item && item.kind === 'tool' && (
      item.toolName === 'AskUserQuestion'
      || item.toolName === 'ExitPlanMode'
      || isPlanFileWrite(item)
    ));
  }

  function normalizeTodoStatus(raw) {
    const s = String(raw || '').toLowerCase();
    if (s === 'completed' || s === 'done') return 'completed';
    if (s === 'in_progress' || s === 'in-progress' || s === 'running') return 'in_progress';
    if (s === 'deleted') return 'deleted';
    return 'pending';
  }

  function stepNumbers(v) {
    return [].concat(v == null ? [] : v).map(Number).filter((n) => Number.isInteger(n) && n > 0);
  }

  // Todo list as the last todo tool left it. source: 'todo' (TodoWrite), 'task' (TaskCreate/TaskUpdate) or
  // 'plan' (update_plan, scoped to one turn); tool: the last tool that changed it.
  function todoState(tools) {
    let todos = [];
    let source = '';
    let lastTool = null;
    let taskSeq = 1;
    for (const it of tools) {
      if (!it || it.kind !== 'tool') continue;
      const inp = it.input && typeof it.input === 'object' ? it.input : {};
      const name = String(it.toolName || '');
      if (name === 'TodoWrite' && Array.isArray(inp.todos)) {
        todos = inp.todos
          .filter((x) => x && (x.content || x.step || x.title))
          .map((x, idx) => ({
            id: String(x.id || `td-${idx}`),
            content: String(x.content || x.step || x.title || ''),
            status: normalizeTodoStatus(x.status),
            activeForm: String(x.activeForm || ''),
          }))
          .filter((x) => x.status !== 'deleted');
        source = 'todo';
        lastTool = it;
      } else if (/(?:^|_)update_plan$/i.test(name)) {
        if (Array.isArray(inp.items)) {
          todos = inp.items
            .filter((x) => x && (x.content || x.step || x.title))
            .map((x, idx) => ({
              id: String(x.id || `plan-${idx}`),
              content: String(x.content || x.step || x.title || ''),
              status: normalizeTodoStatus(x.status),
              activeForm: '',
            }))
            .filter((x) => x.status !== 'deleted');
          source = 'plan';
          lastTool = it;
        } else if (source === 'plan' && todos.length) {
          // the short form updates steps by number: {"done": [1, 2], "start": 3}
          let touched = false;
          for (const n of stepNumbers(inp.done)) {
            if (todos[n - 1]) { todos[n - 1].status = 'completed'; touched = true; }
          }
          for (const n of stepNumbers(inp.start)) {
            if (todos[n - 1] && todos[n - 1].status !== 'completed') { todos[n - 1].status = 'in_progress'; touched = true; }
          }
          if (touched) lastTool = it;
        }
      } else if (name === 'TaskCreate') {
        const content = String(inp.subject || inp.description || '').trim();
        if (content) {
          // the id the CLI assigned is in the result ("Task #4 created …"): task lists outlive a conversation,
          // so it does not have to start at 1
          const fromOut = /#(\d+)\b/.exec(String(it.output || ''));
          todos.push({
            id: String(inp.taskId || (fromOut ? fromOut[1] : taskSeq)),
            content,
            status: normalizeTodoStatus(inp.status),
            activeForm: String(inp.activeForm || ''),
          });
          taskSeq += 1;
          source = 'task';
          lastTool = it;
        }
      } else if (name === 'TaskUpdate') {
        const tid = inp.taskId != null ? String(inp.taskId) : '';
        const subj = inp.subject ? String(inp.subject) : '';
        const target = todos.find((x) => (tid && x.id === tid) || (subj && x.content === subj));
        if (target) {
          if (inp.status) target.status = normalizeTodoStatus(inp.status);
          if (inp.subject) target.content = String(inp.subject);
          if (inp.activeForm) target.activeForm = String(inp.activeForm);
          if (target.status === 'deleted') {
            todos = todos.filter((x) => x !== target);
          }
          lastTool = it;
        }
      }
    }
    return { todos, source, tool: lastTool };
  }

  function extractTodos(items) {
    return todoState(items).todos;
  }

  function countWorkSteps(parts) {
    let steps = 0;
    let notes = 0;
    for (const part of parts) {
      if (part.kind === 'work') steps += part.tools.length;
      else if (part.kind === 'thinking') notes += 1;
    }
    return { steps, notes };
  }

  function newTurn(id, user, startedAt) {
    return {
      id,
      user,
      rawItems: [],
      startedAt: startedAt || 0,
      finishedAt: 0,
      stats: null,
      errors: [],
      active: false,
      heldOpen: false,
      hasError: false,
    };
  }

  // Groups items [from, items.length) into turns (a user item starts a turn)
  function groupTurns(items, from, deliveryByClientId) {
    const turns = [];
    const starts = [];
    let current = null;
    for (let i = from; i < items.length; i++) {
      const item = items[i];
      if (item.kind === 'turnstart') {
        current = newTurn(`turn-${item.id}`, null, item.ts);
        current.origin = { origin: item.origin, label: item.label, detail: item.detail };
        turns.push(current);
        starts.push(i);
        continue;
      }
      if (item.kind === 'user') {
        current = newTurn(`turn-${item.id}`, {
          ...item,
          delivery: item.clientId ? (deliveryByClientId.get(item.clientId) || null) : null,
        }, item.ts);
        turns.push(current);
        starts.push(i);
        continue;
      }
      if (!current) {
        current = newTurn(`turn-${item.id || i}`, null, item.ts);
        turns.push(current);
        starts.push(i);
      }
      if (item.kind === 'stats') {
        current.stats = item.stats;
        if (item.ts) current.finishedAt = item.ts;
      } else if (item.kind === 'error') {
        current.errors.push(item);
        current.hasError = true;
        if (item.ts) current.finishedAt = item.ts;
      } else {
        current.rawItems.push(item);
        if (item.ts) current.finishedAt = Math.max(current.finishedAt || 0, item.ts);
      }
    }
    return { turns, starts };
  }

  // ---- 简洁 (Claude Desktop-like) reading of a turn ----
  // The final answer (text after the turn's last tool call) stays in full. `flow` is the turn in the order it
  // happened, as the terminal prints it: what Claude said, the group of tool calls that followed, questions,
  // errors, background tasks that ended, the answer. `steps` is the same work as one flat list. Notices nobody
  // needs to read (recaps, informational lines) are left out.
  const BRIEF_HIDDEN_NOTICES = new Set(['task', 'recap', 'info', 'fork']);
  const SLASH_RE = /^\/[\w:.-]+(?:\s|$)/;

  function briefTurn(turn, raw) {
    let lastTool = -1;
    for (let i = raw.length - 1; i >= 0; i--) {
      if (raw[i].kind === 'tool') { lastTool = i; break; }
    }
    const steps = [];
    const cards = [];
    const marks = [];
    const answer = [];
    const commandOut = [];
    const flow = [];
    let group = null;
    const intoGroup = (step) => {
      // a script (Code Mode) is a piece of work of its own: the calls it makes follow it
      if (group && step.kind === 'tool' && step.tool.toolName === 'REPL' && group.steps.some((s) => s.kind === 'tool')) group = null;
      if (!group) {
        group = { kind: 'work', id: step.id, steps: [] };
        flow.push(group);
      }
      group.steps.push(step);
      steps.push(step);
    };
    const put = (block) => {
      group = null;
      flow.push(block);
    };
    const addNote = (note) => {
      steps.push(note);
      put(note);
    };
    let tools = 0;
    let failed = 0;
    let running = null;
    raw.forEach((it, i) => {
      switch (it.kind) {
        case 'tool':
          if (isInteractiveCardTool(it)) {
            const card = { kind: it.toolName === 'AskUserQuestion' ? 'question' : 'plan', id: `${turn.id}:${it.id}`, tool: it };
            cards.push(card);
            put({ kind: 'card', id: card.id, card });
          } else {
            intoGroup({ kind: 'tool', id: it.id, tool: it });
            tools += 1;
            if (it.isError) failed += 1;
            if ((it.status === 'running' && !(it.sentOff && turn.stats)) || (it.approval && it.approval.status === 'pending')) running = it;
          }
          break;
        case 'text':
          if (i > lastTool) {
            answer.push(it);
            if (answer.length === 1) put({ kind: 'answer', id: it.id });
          } else addNote({ kind: 'note', id: it.id, text: it.text });
          break;
        case 'narration':
          addNote({ kind: 'note', id: it.id, text: it.text, narration: true });
          break;
        case 'thinking':
          intoGroup({ kind: 'thinking', id: it.id, text: it.text, active: Boolean(it.active) });
          break;
        case 'compact':
          marks.push(it);
          put({ kind: 'mark', id: it.id, mark: it });
          break;
        case 'notice': {
          const k = it.noticeKind || 'info';
          if (k === 'command' || k === 'command-error') commandOut.push(it);
          else if (k === 'task') put({ kind: 'task', id: it.id, text: it.text, failed: Boolean(it.failed) });
          else if (!BRIEF_HIDDEN_NOTICES.has(k)) { // interrupts, errors
            marks.push(it);
            put({ kind: 'mark', id: it.id, mark: it });
          }
          break;
        }
        default:
          break;
      }
    });
    // a finished turn whose last words came before some housekeeping (a todo update, a commit): those words
    // are still the answer
    if (!answer.length && !running && turn.stats) {
      let at = -1;
      for (let i = steps.length - 1; i >= 0; i--) {
        if (steps[i].kind === 'note' && !steps[i].narration && !steps[i].output) { at = i; break; }
      }
      if (at >= 0 && steps.length - at - 1 <= 4) {
        const [note] = steps.splice(at, 1);
        answer.push({ id: note.id, text: note.text });
        flow.splice(flow.indexOf(note), 1);
        flow.push({ kind: 'answer', id: note.id });
      }
    }
    for (const er of turn.errors || []) {
      const mark = { kind: 'notice', id: er.id, noticeKind: 'error', text: er.message || '执行失败', ts: er.ts };
      marks.push(mark);
      flow.push({ kind: 'mark', id: er.id, mark });
    }
    const u = turn.user;
    const isCommand = Boolean(u && (u.command || (SLASH_RE.test(u.text || '') && !/\n/.test(u.text || '')))
      && tools === 0 && answer.length === 0);
    let command = null;
    if (isCommand) {
      const out = commandOut.map((n) => String(n.text || '').trim()).filter(Boolean).join('\n');
      command = { text: u.text, output: out, isError: commandOut.some((n) => n.noticeKind === 'command-error') };
    } else {
      // what a command printed outside a command turn ("! cmd" output without its input)
      for (const n of commandOut) {
        if (n.noticeKind === 'command-error') {
          marks.push(n);
          flow.push({ kind: 'mark', id: n.id, mark: n });
        } else {
          const note = { kind: 'note', id: n.id, text: n.text, output: true };
          steps.push(note);
          flow.push(note);
        }
      }
    }
    return {
      steps,
      flow,
      tools,
      failed,
      running,
      cards,
      marks,
      command,
      answer: answer.length ? { id: answer[0].id, text: answer.map((a) => a.text).join('\n\n') } : null,
    };
  }

  function segmentTurn(turn) {
    const raw = turn.rawItems;
    turn.brief = briefTurn(turn, raw);
    for (const it of raw) {
      if (it.kind === 'tool') it._turnId = turn.id;
    }
    // Closing prose is the trailing text block at the end (preserving any post-reply notices after it)
    let closing = null;
    let bodyEnd = raw.length;
    const trailingNotices = [];
    while (bodyEnd > 0 && (raw[bodyEnd - 1].kind === 'notice' || raw[bodyEnd - 1].kind === 'compact')) {
      trailingNotices.unshift(raw[bodyEnd - 1]);
      bodyEnd -= 1;
    }
    if (bodyEnd > 0 && raw[bodyEnd - 1].kind === 'text') {
      closing = raw[bodyEnd - 1];
      bodyEnd -= 1;
    } else {
      bodyEnd = raw.length;
      trailingNotices.length = 0;
    }
    turn.closing = closing;
    turn.trailingNotices = trailingNotices;

    // Segment body into process groups vs standalone QuestionCard / PlanCard / Compact / Notice
    const segments = [];
    let procBuf = [];
    let workBuf = null;

    const flushWork = () => {
      if (workBuf && workBuf.tools.length) {
        procBuf.push(workBuf);
        workBuf = null;
      }
    };

    const flushProc = () => {
      flushWork();
      if (!procBuf.length) return;
      const { steps, notes } = countWorkSteps(procBuf);
      const hasPendingTool = procBuf.some((p) => {
        if (p.kind === 'work') {
          return p.tools.some((tl) => tl.status === 'running' || (tl.approval && tl.approval.status === 'pending'));
        }
        return Boolean(p.active);
      });
      const hasPendingApproval = procBuf.some((p) =>
        p.kind === 'work' && p.tools.some((tl) => tl.approval && tl.approval.status === 'pending')
      );
      if (hasPendingApproval) turn.heldOpen = true;
      segments.push({
        kind: 'process',
        // keyed by its first part: stays the same while the running segment grows
        id: `${turn.id}:proc:${procBuf[0].id}`,
        parts: procBuf,
        steps,
        notes,
        hasPendingTool,
        hasPendingApproval,
      });
      procBuf = [];
    };

    for (let idx = 0; idx < bodyEnd; idx++) {
      const it = raw[idx];
      if (isInteractiveCardTool(it)) {
        flushProc();
        if (it.approval && it.approval.status === 'pending') {
          turn.heldOpen = true;
        }
        segments.push({
          kind: it.toolName === 'AskUserQuestion' ? 'question' : 'plan',
          id: `${turn.id}:${it.id}`,
          tool: it,
        });
      } else if (it.kind === 'compact' || it.kind === 'notice') {
        flushProc();
        segments.push(it);
      } else if (it.kind === 'text' || it.kind === 'narration') {
        // what Claude says between steps stays visible, as in the terminal; only tool runs fold
        flushProc();
        segments.push({ kind: 'prose', id: `${turn.id}:prose:${it.id}`, text: it.text, narration: it.kind === 'narration' });
      } else if (it.kind === 'tool') {
        if (!workBuf) {
          workBuf = { kind: 'work', id: `${turn.id}:work:${it.id}`, tools: [] };
        }
        workBuf.tools.push(it);
        if (it.approval && it.approval.status === 'pending') {
          turn.heldOpen = true;
        }
      } else {
        flushWork();
        procBuf.push(it);
      }
    }
    flushProc();

    // Compute turn total elapsed duration for the process summary
    const durationMs = turn.stats && Number(turn.stats.durationMs) > 0
      ? Number(turn.stats.durationMs)
      : (turn.startedAt && turn.finishedAt && turn.finishedAt > turn.startedAt
        ? turn.finishedAt - turn.startedAt
        : 0);
    turn.durationMs = durationMs;
    turn.segments = segments;
    delete turn.rawItems;
    return turn;
  }

  function finishConversation(st, turns) {
    for (let ti = 0; ti < turns.length; ti++) {
      turns[ti].active = Boolean(ti === turns.length - 1 && st.runState === 'running');
    }
    const ts = todoState(st.todoTools);
    return {
      turns,
      todos: ts.todos,
      todoSource: ts.source,
      todoTurnId: (ts.tool && ts.tool._turnId) || '',
      pendingApprovals: st.pendingApprovals,
      activeTasks: Array.from(st.activeTasksMap.values()),
      runState: st.runState,
      contextUsage: st.contextUsage,
      sessionMeta: st.sessionMeta,
    };
  }

  function conversation(events) {
    const st = newState();
    feedEvents(st, Array.isArray(events) ? events : [], 0);
    const { turns } = groupTurns(st.items, 0, st.deliveryByClientId);
    turns.forEach(segmentTurn);
    return finishConversation(st, turns);
  }

  // Incremental conversation for a live tab: only new events are parsed, and only turns from the first one
  // that changed are rebuilt; finished turns keep their objects. A new events array (snapshot, older history
  // prepended) starts over.
  function createConversationCache() {
    return { events: null, st: null, turns: [], starts: [], conv: null };
  }

  function conversationIncremental(cache, events) {
    const list = Array.isArray(events) ? events : [];
    if (!cache.st || cache.events !== list || list.length < cache.st.fed) {
      cache.st = newState();
      cache.events = list;
      cache.turns = [];
      cache.starts = [];
      cache.conv = null;
    }
    const st = cache.st;
    if (list.length > st.fed) feedEvents(st, list, st.fed);
    if (cache.conv && st.dirtyMin === Infinity) return cache.conv;

    let k = cache.starts.length - 1;
    while (k > 0 && cache.starts[k] > st.dirtyMin) k -= 1;
    k = Math.max(0, k);
    const from = cache.starts.length ? cache.starts[k] : 0;
    const rebuilt = groupTurns(st.items, from, st.deliveryByClientId);
    rebuilt.turns.forEach(segmentTurn);
    cache.turns = cache.turns.slice(0, k).concat(rebuilt.turns);
    cache.starts = cache.starts.slice(0, k).concat(rebuilt.starts);
    st.dirtyMin = Infinity;
    cache.conv = finishConversation(st, cache.turns);
    return cache.conv;
  }

  window.TaktChatTranscript = {
    transcript,
    conversation,
    createConversationCache,
    conversationIncremental,
    extractTodos,
    todoState,
  };
})();
