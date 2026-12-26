'use strict';

// Keeps the conversation view's tasks pane current: the list of subagents and background commands, the subagent
// a window has open, and the output of a command. The node is only asked while someone looks at the conversation.

const { readRemoteAgentChunk } = require('./remote-jsonl');
const { parseJsonlRecordsToEvents } = require('./terminal-transcript');
const { readSessionTasks, readTaskOutput, stopTaskInPanel } = require('./session-tasks');
const { sendComposed, stripAnsiCodes } = require('./tmux-bridge');

const RUNNING_MS = 3000; // something runs: its steps change without a word in the conversation
const CHANGED_MS = 900; // the conversation got new records
const FAILED_MS = 10000;
const AGENT_MS = 1800;

const TASK_TEXT_RE = /^\[(?:Code Mode|Workflow harness)[\s\S]*?computed task text follows:\n/;

/** The task a subagent was given, without the wrapper the CLI puts around it */
function agentPrompt(text) {
  const m = TASK_TEXT_RE.exec(String(text || ''));
  return m ? text.slice(m[0].length).replace(/^ {2}/gm, '').trim() : text;
}

function agentEvents(parsed) {
  for (const ev of parsed.events) {
    if (ev.type === 'message.user') ev.payload.text = agentPrompt(ev.payload.text);
  }
  return parsed.events;
}

function createTaskFeed({ runCmd, sshOpts, broadcast, sendWs, inOrder, tmuxSessOf }) {
  const later = (fn, ms) => {
    const t = setTimeout(fn, ms);
    if (typeof t.unref === 'function') t.unref();
    return t;
  };
  const watched = (s) => s.clients.size > 0 && s.focused && Boolean(s.jsonlPath) && Boolean(s.sshHost);
  const running = (s) => (s.tasks || []).some((t) => t.status === 'running');
  const message = (s) => ({ type: 'tasks', tasks: s.tasks || [], now: s.tasksNow || 0 });

  function schedule(s, ms) {
    const at = Date.now() + ms;
    if (s.tasksTimer && s.tasksDueAt <= at) return;
    clearTimeout(s.tasksTimer);
    s.tasksDueAt = at;
    s.tasksTimer = later(() => {
      s.tasksTimer = null;
      refresh(s).catch(() => {});
    }, ms);
  }

  async function refresh(s, { force = false } = {}) {
    if (!watched(s) && !(force && s.jsonlPath && s.sshHost)) return;
    if (s.tasksBusy) {
      s.tasksAgain = true;
      return;
    }
    s.tasksBusy = true;
    const path = s.jsonlPath;
    let r = null;
    try {
      r = await readSessionTasks({
        sshHost: s.sshHost,
        jsonlPath: path,
        proc: s.proc ? { startedAt: s.proc.startedAt || 0 } : null,
        alive: s.claudeRunning,
        runCmd,
        sshOpts,
      });
    } finally {
      s.tasksBusy = false;
    }
    if (s.jsonlPath !== path) {
      schedule(s, 100);
      return;
    }
    if (r && r.ok) {
      const sig = JSON.stringify(r.tasks);
      s.tasks = r.tasks;
      s.tasksNow = Number(r.now || 0);
      if (sig !== s.tasksSig) {
        s.tasksSig = sig;
        broadcast(s, message(s));
      }
    }
    if (s.tasksAgain || (r && r.partial)) {
      s.tasksAgain = false;
      schedule(s, 400);
    } else if (!r || !r.ok) {
      if (running(s)) schedule(s, FAILED_MS);
    } else if (running(s)) {
      schedule(s, RUNNING_MS);
    }
  }

  /** The conversation changed (or another one is shown): look again soon */
  function changed(s, { reset = false } = {}) {
    if (reset && s.tasksPath !== s.jsonlPath) {
      s.tasksPath = s.jsonlPath;
      s.tasks = [];
      s.tasksSig = '';
      if (s.clients.size) broadcast(s, message(s));
    }
    if (watched(s)) schedule(s, reset ? 60 : CHANGED_MS);
  }

  function stop(s) {
    clearTimeout(s.tasksTimer);
    s.tasksTimer = null;
  }

  // ---- the subagent a window has open ----

  function closeAgent(ws) {
    if (ws.taktAgent) clearTimeout(ws.taktAgent.timer);
    ws.taktAgent = null;
  }

  const readAgent = (s, a, range) => readRemoteAgentChunk({ sshHost: s.sshHost, jsonlPath: a.path, agentId: a.id, ...range, runCmd, sshOpts });

  async function openAgent(ws, s, id) {
    closeAgent(ws);
    const a = { id: String(id || ''), path: s.jsonlPath, start: 0, end: 0, seq: 1, names: new Map(), seen: new Set(), carry: null, timer: null };
    ws.taktAgent = a;
    const r = await readAgent(s, a, {});
    if (ws.taktAgent !== a) return;
    if (!r.ok) {
      closeAgent(ws);
      sendWs(ws, { type: 'agent.snapshot', id: a.id, events: [], hasOlder: false, error: r.error || '没能读取子代理的记录' });
      return;
    }
    a.start = r.chunkStart;
    a.end = r.chunkEnd;
    sendWs(ws, { type: 'agent.snapshot', id: a.id, events: take(a, r.records), hasOlder: Boolean(r.hasOlder) });
    follow(ws, s, a);
  }

  function take(a, records) {
    const parsed = parseJsonlRecordsToEvents(records || [], {
      startSeq: a.seq,
      idPrefix: `ag-${a.id}`,
      existingToolNames: a.names,
      existingSeenMsgIds: a.seen,
      carry: a.carry,
    });
    a.seq = parsed.nextSeq;
    a.carry = parsed.carry;
    return agentEvents(parsed);
  }

  function follow(ws, s, a) {
    if (ws.taktAgent !== a || ws.readyState !== 1) return;
    a.timer = later(async () => {
      const task = (s.tasks || []).find((t) => t.id === a.id);
      const live = !task || task.status === 'running';
      // finished: one more look for its last words, then only if it is woken again
      if (ws.taktFocused && (live || !a.settled)) {
        const r = await readAgent(s, a, { from: a.end }).catch(() => null);
        if (ws.taktAgent !== a) return;
        if (r && r.ok) {
          a.end = r.chunkEnd;
          a.settled = !live;
          const events = r.records.length ? take(a, r.records) : [];
          if (events.length) sendWs(ws, { type: 'agent.events', id: a.id, events });
        }
      }
      if (live) a.settled = false;
      follow(ws, s, a);
    }, AGENT_MS);
  }

  async function olderAgent(ws, s) {
    const a = ws.taktAgent;
    if (!a || a.loading || a.start <= 0) return;
    a.loading = true;
    const r = await readAgent(s, a, { before: a.start }).catch(() => null);
    a.loading = false;
    if (ws.taktAgent !== a) return;
    if (!r || !r.ok) {
      sendWs(ws, { type: 'agent.older', id: a.id, events: [], hasOlder: true, error: (r && r.error) || '加载更早记录失败' });
      return;
    }
    a.start = r.chunkStart;
    const parsed = parseJsonlRecordsToEvents(r.records, { startSeq: 1, idPrefix: `ag-${a.id}-${r.chunkStart}`, existingToolNames: new Map(a.names) });
    sendWs(ws, { type: 'agent.older', id: a.id, events: agentEvents(parsed), hasOlder: Boolean(r.hasOlder) });
  }

  // ---- one task ----

  async function output(ws, s, id) {
    const r = await readTaskOutput({ sshHost: s.sshHost, jsonlPath: s.jsonlPath, id, runCmd, sshOpts });
    sendWs(ws, { type: 'task.output', id: String(id), ok: Boolean(r.ok), output: stripAnsiCodes(r.output || ''), clipped: Boolean(r.clipped), size: Number(r.size || 0), error: r.ok ? '' : (r.error || '读取失败') });
  }

  /** Through Claude Code's own /tasks panel; the row is found by its name, so it must be the only one of that name */
  async function stopTask(ws, s, id) {
    const t = (s.tasks || []).find((x) => x.id === String(id));
    const fail = (error) => sendWs(ws, { type: 'task.stopped', id: String(id), ok: false, error });
    if (!t || t.status !== 'running') return fail('它已经结束了');
    if (s.ask) return fail('Claude 正在等你确认，请先回答再停止任务');
    const names = [t.title, t.command, String(t.command || '').split('\n')[0]].filter(Boolean);
    const twin = s.tasks.some((x) => x !== t && x.status === 'running' && (names.includes(x.title) || (t.command && x.command === t.command)));
    if (twin) return fail('有几个同名的任务，分不清是哪一个，请在终端里用 /tasks 停止');
    const tmuxSess = tmuxSessOf(s);
    s.quietPanelUntil = Date.now() + 30000; // the panel opens and closes by itself: not shown in the conversation
    const r = await inOrder(s, async () => {
      const sent = await sendComposed({ sshHost: s.sshHost, tmuxSess, text: '/tasks', claudeRunning: s.claudeRunning, isAsk: Boolean(s.ask), runCmd, sshOpts });
      return sent.ok ? stopTaskInPanel({ sshHost: s.sshHost, tmuxSess, names, runCmd, sshOpts }) : sent;
    }).catch(() => ({ ok: false, error: '没能停止' }));
    s.quietPanelUntil = Date.now() + 1500;
    schedule(s, 300);
    if (!r.ok) return fail(r.error || '没能停止');
    sendWs(ws, { type: 'task.stopped', id: t.id, ok: true });
  }

  /** true when the message was one of ours */
  async function handle(ws, s, msg) {
    switch (msg.type) {
      case 'agent_open': await openAgent(ws, s, msg.id); return true;
      case 'agent_older': await olderAgent(ws, s); return true;
      case 'agent_close': closeAgent(ws); return true;
      case 'task_output': await output(ws, s, msg.id); return true;
      case 'task_stop': await stopTask(ws, s, msg.id); return true;
      default: return false;
    }
  }

  return { changed, stop, handle, closeAgent, message, refresh };
}

module.exports = { createTaskFeed, agentPrompt };
