'use strict';
/**
 * Answering, writing to and stopping a running conversation from a list (the overview board, the phone's first
 * page), without opening it. POST /api/session-state/act { key, action: 'answer' | 'reply' | 'stop', ... }.
 *
 * An answer names the question it was given for: the screen is read again right before the key is sent, and a
 * question that changed in the meantime gets nothing.
 */
const { classifyClaudeScreen, askSignature, buildAskKeys, sendTmuxInput, stopTurn } = require('./claude-chat/tmux-bridge');
const { shSingleQuote } = require('./remote-procs');
const { SCREEN_LINES, SCREEN_COLS } = require('./session-state');

/** The lines of a screen as the state feed cuts them -> the question on it, or null */
function readAsk(lines) {
  const ask = classifyClaudeScreen((Array.isArray(lines) ? lines : []).join('\n')).ask;
  if (!ask || !Array.isArray(ask.options) || !ask.options.length) return null;
  return {
    question: String(ask.title || '').split('\n').filter((l) => l.trim()).pop() || '',
    detail: String(ask.title || '').slice(0, 1200),
    options: ask.options.slice(0, 9).map(String),
    multiSelect: Boolean(ask.multiSelect),
    freeTextIndex: ask.freeTextIndex,
    sig: askSignature(ask),
  };
}

function lastLines(text) {
  const lines = String(text || '').split('\n');
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  return lines.slice(-SCREEN_LINES).map((l) => l.slice(0, SCREEN_COLS));
}

function createSessionActions({ entry, getNode, hub, runCmd, sshArgs, sshOpts = [], onDone = () => {} }) {
  async function answer(e, node, { index, sig }) {
    const i = Number(index);
    const look = await runCmd('ssh', [...sshArgs(node.sshHost), ...sshOpts, node.sshHost,
      `tmux capture-pane -p -J -t ${shSingleQuote(`=${e.name}:`)} -S -${SCREEN_LINES}`], 6000);
    if (look.exitCode !== 0) return { ok: false, error: '连不上这台机器，没有回答' };
    const lines = lastLines(look.stdout);
    const now = readAsk(lines);
    if (!now) return { ok: false, error: '这个确认已经结束' };
    if (now.sig !== sig) return { ok: false, error: '确认内容已变化，请重新选择' };
    if (now.multiSelect || i === now.freeTextIndex || !(i >= 0 && i < now.options.length)) return { ok: false, error: '这个问题请打开对话回答' };
    const keys = buildAskKeys(classifyClaudeScreen(lines.join('\n')).ask, { kind: 'pick', index: i });
    const r = await sendTmuxInput({ sshHost: node.sshHost, tabId: '', tmuxSess: e.name, text: keys, runCmd, sshOpts });
    return r.ok ? { ok: true } : { ok: false, error: r.error || '提交确认失败' };
  }

  async function act({ key = '', action = '', ...rest } = {}) {
    const e = entry(String(key));
    const node = e && getNode(e.nodeId);
    if (!e || !node || !node.sshHost) return { ok: false, error: '这个会话已经不在了' };
    let r;
    if (action === 'answer') r = await answer(e, node, rest);
    else if (action === 'reply') {
      const text = String(rest.text || '').trim().slice(0, 20000);
      if (!text) return { ok: false, error: '没有内容' };
      if (e.sm.state === 'asking') return { ok: false, error: 'Claude 在等确认，请先回答' };
      r = await hub.post({ nodeId: e.nodeId, tmux: e.name, tabIds: e.tabIds, conversationId: e.conversationId, cwd: e.cwd, title: e.title, running: Boolean(e.claudePid), text });
    } else if (action === 'stop') {
      const s = await stopTurn({ sshHost: node.sshHost, tmuxSess: e.name, runCmd, sshOpts });
      r = !s.ok ? { ok: false, error: '连不上这台机器，没有停止' }
        : s.stopped === false ? { ok: false, error: '按了几次 Esc，Claude 还在运行，请打开看看' } : { ok: true, sure: Boolean(s.stopped) };
    } else return { ok: false, error: '不支持的操作' };
    onDone(e);
    return r;
  }

  return { act };
}

module.exports = { createSessionActions, readAsk, lastLines };
