(function () {
  'use strict';

  // Beside the conversation: what it plans (进度), and what runs in the background (子代理、后台命令). A row opens
  // the subagent's own conversation, or the command's output, in a pane at the right.

  const ICONS = {
    agent: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"><path d="M8 2l1.2 3.3L12.5 6.5l-3.3 1.2L8 11l-1.2-3.3L3.5 6.5l3.3-1.2L8 2z"/><path d="M12.5 10.5l.6 1.4 1.4.6-1.4.6-.6 1.4-.6-1.4-1.4-.6 1.4-.6.6-1.4z"/></svg>',
    shell: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 5l3 3-3 3"/><path d="M8 11.5h4.5"/></svg>',
    monitor: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"><path d="M1.8 8s2.3-4 6.2-4 6.2 4 6.2 4-2.3 4-6.2 4-6.2-4-6.2-4z"/><circle cx="8" cy="8" r="1.8"/></svg>',
    stop: '<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><rect x="4" y="4" width="8" height="8" rx="1.6" fill="currentColor"/></svg>',
    close: '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg>',
    chev: '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 4 10 8 6 12"/></svg>',
  };
  const KIND = { agent: '子代理', shell: '后台命令', monitor: '监视' };
  const STATUS = { running: '运行中', completed: '已完成', failed: '失败', stopped: '已停止' };
  const STATUS_MARK = {
    running: '<span class="cc-task-spin"></span>',
    completed: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polyline points="3.8 8.4 6.8 11.2 12.2 5"/></svg>',
    failed: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M4.8 4.8l6.4 6.4M11.2 4.8l-6.4 6.4"/></svg>',
    stopped: '<svg viewBox="0 0 16 16"><rect x="5" y="5" width="6" height="6" rx="1.2" fill="currentColor"/></svg>',
  };
  const WIDE = 960; // room for the conversation and the column beside it
  const PANE_WIDE = 860; // room for the conversation and an open pane
  const RAIL_KEY = 'takt.chat.rail';
  const PANE_KEY = 'takt.chat.paneWidth';
  const FINISHED_SHOWN = 40;

  const esc = (s) => window.TaktChatMarkdown.escapeHtml(String(s === undefined || s === null ? '' : s));
  const read = (k) => { try { return localStorage.getItem(k) || ''; } catch { return ''; } };
  const keep = (k, v) => { try { localStorage.setItem(k, v); } catch {} };

  function took(task, skew) {
    const end = task.status === 'running' ? Date.now() - skew : task.finishedAt;
    const ms = end - task.startedAt;
    return task.startedAt && end && ms >= 0 ? window.TaktChatActivity.duration(Math.max(1000, ms)) : '';
  }

  /** The time a task runs; while it runs the ticker below keeps it going */
  function timeHtml(task, skew) {
    const t = took(task, skew);
    if (!t) return '';
    return task.status === 'running' ? `<span class="cc-task-time" data-since="${task.startedAt + skew}">${esc(t)}</span>` : `<span class="cc-task-time">${esc(t)}</span>`;
  }

  function stepText(task) {
    if (task.kind !== 'agent') return task.note || '';
    if (task.status !== 'running') return '';
    if (!task.step) return task.text || '正在开始…';
    const d = window.TaktChatActivity.describe({ toolName: task.step.name, input: task.step.input || {}, status: 'running' }, true);
    return `${d.verb}${d.target ? ` ${d.target}` : ''}`;
  }

  function metaHtml(task, skew, { kind = true } = {}) {
    const Act = window.TaktChatActivity;
    const bits = [];
    if (kind) bits.push(KIND[task.kind] || '');
    if (task.kind === 'agent') {
      if (task.agentType && task.agentType !== 'general-purpose') bits.push(task.agentType);
      if (task.model) bits.push(Act.formatModelName(task.model));
      if (task.tools) bits.push(`${task.tools} 步`);
    }
    if (task.status === 'failed') bits.push(task.exitCode ? `失败（退出码 ${task.exitCode}）` : '失败');
    else if (task.status === 'stopped') bits.push('已停止');
    const html = bits.filter(Boolean).map(esc);
    const time = timeHtml(task, skew);
    if (time) html.push(time);
    return html.join('<i aria-hidden="true"> · </i>');
  }

  function statusHtml(status) {
    const s = STATUS[status] ? status : 'stopped';
    return `<span class="cc-task-st is-${s}" role="img" aria-label="${STATUS[s]}">${STATUS_MARK[s]}</span>`;
  }

  /** Changes whenever the row would read differently (the ticking time aside) */
  function taskSig(t) {
    return [t.id, t.status, t.title, t.tools || 0, t.model || '', t.finishedAt, t.note || '', t.exitCode, t.step ? JSON.stringify(t.step) : ''].join('|');
  }

  /** The subagents a turn started, under its work row; tools: its Agent calls */
  function agentsCard(tools, tabView) {
    const tasks = (tabView && tabView.tasks) || [];
    const skew = (tabView && tabView.taskSkew) || 0;
    const rows = [];
    const seen = new Set();
    for (const tool of tools) {
      const mine = tasks.filter((t) => t.kind === 'agent' && !seen.has(t.id) && t.useId === tool.id);
      if (mine.length) {
        for (const t of mine) { seen.add(t.id); rows.push(t); }
      } else {
        // not read yet (or its record is gone): what the call itself says
        const inp = tool.input || {};
        rows.push({ id: '', kind: 'agent', title: inp.description || inp.prompt || '子代理', agentType: inp.subagent_type || '', model: '',
          status: tool.isError ? 'failed' : tool.status === 'running' ? 'running' : 'completed', startedAt: 0, finishedAt: 0, tools: 0, step: null, text: ' ' });
      }
    }
    if (!rows.length) return null;
    const live = rows.filter((t) => t.status === 'running').length;
    return {
      key: 'agents',
      sig: rows.map(taskSig).join('\n'),
      html: () => `<div class="cc-agents">${rows.length > 1 ? `<div class="cc-agents-h">${rows.length} 个子代理${live ? `<span>${live} 个运行中</span>` : ''}</div>` : ''}${rows.map((t) => `
        <button type="button" class="cc-agent-row is-${esc(t.status)}" ${t.id ? `data-open-task="${esc(t.id)}" title="查看它的完整过程"` : 'disabled'}>
          ${statusHtml(t.status)}
          <span class="cc-agent-main"><span class="cc-agent-title">${esc(t.title)}</span>${stepText(t).trim() ? `<span class="cc-task-step">${esc(stepText(t))}</span>` : ''}</span>
          <span class="cc-task-meta">${metaHtml(t, skew, { kind: rows.length === 1 })}</span>
          ${ICONS.chev}
        </button>`).join('')}</div>`,
    };
  }

  function createTasksView({ rootEl, sideEl, chipEl, actions }) {
    let cur = null; // the tab shown
    let todos = [];
    let width = 0;
    let railOver = false; // opened over a narrow conversation
    let railSig = '';
    let chipSig = '';
    let paneSig = '';
    let agentView = null;
    let onChange = () => {};

    sideEl.innerHTML = '<div class="cc-rail scroller" hidden></div><section class="cc-pane" hidden aria-label="任务详情"><div class="cc-pane-grip" aria-hidden="true"></div><header class="cc-pane-h"></header><div class="cc-pane-agent"></div><div class="cc-pane-out scroller"></div></section>';
    const railEl = sideEl.querySelector('.cc-rail');
    const paneEl = sideEl.querySelector('.cc-pane');
    const headEl = sideEl.querySelector('.cc-pane-h');
    const agentEl = sideEl.querySelector('.cc-pane-agent');
    const outEl = sideEl.querySelector('.cc-pane-out');

    const tasksOf = () => (cur && cur.tasks) || [];
    const openOf = () => (cur && cur.openTask) || null;
    const find = (id) => tasksOf().find((t) => t.id === id) || null;
    const hasContent = () => tasksOf().length > 0 || todos.length > 0;
    const hasLive = () => todos.length > 0 || tasksOf().some((t) => t.status === 'running');

    function railShown() {
      if (!cur || openOf() || !hasContent()) return false;
      if (width < WIDE) return railOver;
      const want = read(RAIL_KEY);
      return want === 'open' || (want !== 'closed' && hasLive());
    }

    // Children stand right under the subagent that started them
    function ordered(list) {
      const ids = new Set(list.map((t) => t.id));
      const rows = [];
      const add = (t, depth) => {
        rows.push({ t, depth });
        list.filter((x) => x.parent === t.id).forEach((x) => add(x, Math.min(3, depth + 1)));
      };
      list.filter((t) => !t.parent || !ids.has(t.parent) || t.parent === t.id).forEach((t) => add(t, 0));
      return rows;
    }

    function rowHtml({ t, depth }) {
      const skew = cur.taskSkew || 0;
      const step = stepText(t).trim();
      const stopping = cur.stopping && cur.stopping.has(t.id);
      return `<div class="cc-task is-${esc(t.status)}" style="--depth:${depth}">
        <button type="button" class="cc-task-open" data-open-task="${esc(t.id)}" title="${esc(t.command || t.title)}">
          ${statusHtml(t.status)}
          <span class="cc-task-main">
            <span class="cc-task-title">${esc(t.title)}</span>
            ${step ? `<span class="cc-task-step">${esc(step)}</span>` : ''}
            <span class="cc-task-meta">${metaHtml(t, skew)}</span>
          </span>
        </button>
        ${t.status === 'running' ? `<button type="button" class="cc-task-stop" data-stop-task="${esc(t.id)}" title="停止" aria-label="停止 ${esc(t.title)}"${stopping ? ' disabled' : ''}>${ICONS.stop}</button>` : ''}
      </div>`;
    }

    function renderRail() {
      const show = railShown();
      sideEl.classList.toggle('is-over', width < WIDE && show);
      if (railEl.hidden === show) railEl.hidden = !show;
      if (!show) {
        railSig = '';
        return;
      }
      const live = tasksOf().filter((t) => t.status === 'running');
      const past = tasksOf().filter((t) => t.status !== 'running');
      const pastOpen = Boolean(cur.pastOpen) || (!live.length && !todos.length);
      const sig = JSON.stringify([cur.tabId, todos, live.map(taskSig), past.length, pastOpen ? past.map(taskSig) : 0, [...(cur.stopping || [])]]);
      if (sig === railSig) return;
      railSig = sig;
      const done = todos.filter((x) => x.status === 'completed').length;
      const top = railEl.scrollTop;
      railEl.innerHTML = `
        ${todos.length ? `<section class="cc-card-s"><h3>进度<span>${done} / ${todos.length}</span></h3><div class="cc-todo-progress"><div class="cc-todo-progress-fill" style="width:${Math.round((done / todos.length) * 100)}%"></div></div><div class="cc-rail-todos">${actions.todoHtml(todos)}</div></section>` : ''}
        ${live.length || past.length ? `<section class="cc-card-s"><h3>后台任务${live.length ? `<span>${live.length} 个运行中</span>` : ''}</h3>
          ${ordered(live).map(rowHtml).join('')}
          ${past.length ? `<button type="button" class="cc-past" data-past aria-expanded="${pastOpen}">${ICONS.chev}已结束 ${past.length}</button>${pastOpen ? ordered(past.slice(0, FINISHED_SHOWN)).map(rowHtml).join('') : ''}` : ''}
        </section>` : ''}`;
      railEl.scrollTop = top;
    }

    // Where the column is closed or has no room: one line above the input box
    function renderChip() {
      const live = tasksOf().filter((t) => t.status === 'running');
      const show = Boolean(cur) && live.length > 0 && !railShown() && !(openOf() && width >= PANE_WIDE);
      const listed = show && live.length > 1 && Boolean(cur.stripOpen);
      const sig = show ? [cur.tabId, listed, ...live.map(taskSig), ...(cur.stopping || [])].join('\n') : '';
      if (sig === chipSig && chipEl.hidden === !show) return;
      chipSig = sig;
      chipEl.hidden = !show;
      if (!show) return;
      const one = live.length === 1 ? live[0] : null;
      const skew = cur.taskSkew || 0;
      const step = one ? stepText(one).trim() : '';
      const stopping = one && cur.stopping && cur.stopping.has(one.id);
      chipEl.innerHTML = `<div class="cc-strip${listed ? ' is-open' : ''}">${listed ? `<div class="cc-strip-list scroller">${ordered(live).map(rowHtml).join('')}</div>` : ''}
        <div class="cc-strip-row"><button type="button" class="cc-strip-main" ${one ? `data-open-task="${esc(one.id)}"` : `data-strip aria-expanded="${listed}"`}>${statusHtml('running')}<b>${one ? esc(one.title) : `${live.length} 个后台任务`}</b>${step ? `<span class="cc-strip-step">${esc(step)}</span>` : ''}${one ? `<span class="cc-task-meta">${timeHtml(one, skew)}</span>` : ICONS.chev}</button>
        ${one ? `<button type="button" class="cc-strip-stop" data-stop-task="${esc(one.id)}"${stopping ? ' disabled' : ''}>${stopping ? '正在停止…' : '停止'}</button>` : ''}</div></div>`;
    }

    function paneWidth() {
      const want = Number(read(PANE_KEY)) || Math.round(width * 0.44);
      return Math.max(340, Math.min(want, width - 420));
    }

    function renderPane() {
      const open = openOf();
      const over = width < PANE_WIDE;
      sideEl.classList.toggle('is-pane-over', Boolean(open) && over);
      if (!open) {
        if (!paneEl.hidden) {
          paneEl.hidden = true;
          if (agentView) agentView.pause();
        }
        paneSig = '';
        return;
      }
      paneEl.hidden = false;
      paneEl.style.width = over ? '' : `${paneWidth()}px`;
      const t = find(open.id) || open.task;
      open.task = t;
      const stopping = cur.stopping && cur.stopping.has(t.id);
      const sig = `${cur.tabId}|${taskSig(t)}|${stopping ? 1 : 0}`;
      if (sig !== paneSig) {
        paneSig = sig;
        headEl.innerHTML = `
          <span class="cc-pane-ico">${ICONS[t.kind] || ICONS.shell}</span>
          <div class="cc-pane-t"><div class="cc-pane-title" title="${esc(t.title)}">${esc(t.title)}</div><div class="cc-task-meta">${statusHtml(t.status)}${metaHtml(t, cur.taskSkew || 0)}</div></div>
          ${t.status === 'running' ? `<button type="button" class="cc-btn cc-btn--sm" data-stop-task="${esc(t.id)}"${stopping ? ' disabled' : ''}>${ICONS.stop}${stopping ? '正在停止…' : '停止'}</button>` : ''}
          <button type="button" class="cc-btn cc-btn--icon cc-pane-x" data-pane-close title="关闭 (Esc)" aria-label="关闭">${ICONS.close}</button>`;
      }
      const isAgent = t.kind === 'agent';
      agentEl.hidden = !isAgent;
      outEl.hidden = isAgent;
      if (isAgent) renderAgent(open, t);
      else renderOutput(open, t);
    }

    function renderAgent(open, t) {
      if (!agentView) {
        agentView = window.TaktChatConversation.createConversationView({
          mountEl: agentEl,
          embedded: true,
          actions: {
            onLoadOlder: () => { const o = openOf(); if (o) actions.onAgentOlder(o); },
            onLoadFullOutput: ({ toolUseId, off }) => { const o = openOf(); if (o) actions.onAgentFullOutput(o, { toolUseId, off }); },
            onSwitchTerminal: () => actions.onSwitchTerminal(),
          },
        });
      }
      const v = open.view;
      v.state.status = t.status === 'running' ? 'working' : 'idle';
      v.state.hint = t.step ? stepText(t) : '';
      const first = open.drawn !== true;
      open.drawn = true;
      agentView.render(v, { full: first });
    }

    function renderOutput(open, t) {
      const o = open.output;
      const sig = JSON.stringify([t.id, t.command, t.summary, t.note, o ? [o.ok, o.size, o.error, o.output.length] : 0]);
      if (sig === open.outSig) return;
      open.outSig = sig;
      const stick = outEl.scrollHeight - outEl.scrollTop - outEl.clientHeight < 40;
      const text = o && o.ok ? o.output.replace(/\s+$/, '') : '';
      const none = !t.hasOutput ? (t.note || '这个任务没有输出文件')
        : !o ? '正在读取输出…' : !o.ok ? o.error : t.status === 'running' ? '还没有输出' : '没有输出';
      outEl.innerHTML = `
        ${t.command ? `<div class="cc-out-h">命令</div><pre class="cc-out-cmd">${esc(t.command)}</pre>` : ''}
        <div class="cc-out-h">输出${o && o.clipped ? '<span>只显示最后 64 KB</span>' : ''}</div>
        ${text ? `<pre class="cc-out-txt">${esc(text)}</pre>` : `<div class="cc-out-none">${esc(none)}</div>`}`;
      if (stick) outEl.scrollTop = outEl.scrollHeight;
    }

    function render(tabView) {
      if (cur !== tabView) {
        railOver = false;
        railSig = '';
        paneSig = '';
        chipSig = '';
        if (cur && cur.openTask) cur.openTask.drawn = false;
      }
      cur = tabView || null;
      renderPane();
      renderRail();
      renderChip();
      sideEl.hidden = railEl.hidden && paneEl.hidden;
      onChange({ count: tasksOf().filter((t) => t.status === 'running').length, any: hasContent(), shown: !railEl.hidden || !paneEl.hidden });
    }

    function open(id) {
      const t = find(id);
      if (!t || !cur) return;
      railOver = false;
      if (openOf() && openOf().id === id) return;
      cur.openTask = { id, task: t, view: null, output: null, outSig: '', drawn: false };
      actions.onOpenTask(cur.openTask);
      render(cur);
    }

    function close() {
      if (!openOf()) return false;
      const was = cur.openTask;
      cur.openTask = null;
      actions.onCloseTask(was);
      render(cur);
      return true;
    }

    /** The button in the bar above: the column on or off (over the conversation when there is no room beside it) */
    function toggleRail() {
      if (!cur) return;
      if (openOf()) {
        close();
        if (width >= WIDE) keep(RAIL_KEY, 'open');
        else railOver = true;
      } else if (width < WIDE) {
        railOver = !railOver;
      } else {
        keep(RAIL_KEY, railShown() ? 'closed' : 'open');
      }
      render(cur);
    }

    rootEl.addEventListener('click', (e) => {
      const stopBtn = e.target.closest('[data-stop-task]');
      if (stopBtn) {
        const id = stopBtn.dataset.stopTask;
        if (!cur.stopping) cur.stopping = new Set();
        if (cur.stopping.has(id)) return;
        cur.stopping.add(id);
        if (!actions.onStopTask(id)) cur.stopping.delete(id);
        render(cur);
        return;
      }
      const openBtn = e.target.closest('[data-open-task]');
      if (openBtn) {
        open(openBtn.dataset.openTask);
        return;
      }
      if (e.target.closest('[data-pane-close]')) {
        close();
        return;
      }
      if (e.target.closest('[data-past]')) {
        cur.pastOpen = !cur.pastOpen;
        renderRail();
        return;
      }
      if (e.target.closest('[data-strip]')) {
        cur.stripOpen = !cur.stripOpen;
        renderChip();
        return;
      }
      if (railOver && !sideEl.contains(e.target)) {
        railOver = false;
        render(cur);
      }
    });

    rootEl.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || e.defaultPrevented || !paneEl.contains(e.target)) return;
      e.preventDefault();
      close();
    });

    // the left edge of the pane sets its width
    const grip = sideEl.querySelector('.cc-pane-grip');
    grip.addEventListener('pointerdown', (e) => {
      if (width < PANE_WIDE) return;
      e.preventDefault();
      const from = e.clientX;
      const was = paneEl.getBoundingClientRect().width;
      grip.setPointerCapture(e.pointerId);
      const move = (ev) => {
        keep(PANE_KEY, String(Math.round(was + from - ev.clientX)));
        paneEl.style.width = `${paneWidth()}px`;
      };
      const up = () => {
        grip.removeEventListener('pointermove', move);
        grip.removeEventListener('pointerup', up);
        grip.removeEventListener('pointercancel', up);
      };
      grip.addEventListener('pointermove', move);
      grip.addEventListener('pointerup', up);
      grip.addEventListener('pointercancel', up);
    });

    new ResizeObserver(() => {
      const w = rootEl.clientWidth;
      if (!w || w === width) return;
      width = w;
      if (cur) render(cur);
    }).observe(rootEl);

    setInterval(() => {
      if (rootEl.hidden || document.hidden) return;
      rootEl.querySelectorAll('[data-since]').forEach((el) => {
        const t = window.TaktChatActivity.duration(Math.max(1000, Date.now() - Number(el.dataset.since)));
        if (el.textContent !== t) el.textContent = t;
      });
    }, 1000);

    return {
      render,
      open,
      close,
      toggleRail,
      /** The plan as the conversation knows it; true when the column shows it (the strip above the input stays away) */
      setTodos: (list) => { todos = list; return railShown(); },
      onChange: (fn) => { onChange = fn; },
    };
  }

  window.TaktChatTasks = { createTasksView, agentsCard, taskSig };
})();
