(function () {
  'use strict';

  // The screen of a slash command (/status, /config, /model, /resume …) shown inside the conversation.
  // Claude Code draws these over its input box; without this card the command seemed to do nothing.
  // Everything typed or clicked here goes to that panel as keys.

  const HINT_LABELS = [
    [/^navigate|^move|^select an/i, '选择'],
    [/^switch tabs/i, '切换标签'],
    [/^switch/i, '切换'],
    [/^adjust|^change/i, '调整'],
    [/^use this session only/i, '仅本次会话'],
    [/^save|^confirm|^apply/i, '保存'],
    [/^resume/i, '打开'],
    [/^view/i, '查看'],
    [/^preview/i, '预览'],
    [/^toggle/i, '开 / 关'],
    [/^search/i, '搜索'],
    [/^rename/i, '重命名'],
    [/^archive/i, '归档'],
    [/^show all projects/i, '所有项目'],
    [/^only show current branch/i, '只看当前分支'],
    [/^copy/i, '复制'],
    [/^continue/i, '继续'],
    [/^cancel/i, '取消'],
    [/^close|^exit|^dismiss/i, '关闭'],
    [/^go back|^back/i, '返回'],
  ];
  const HINT_KEYS = {
    enter: 'Enter', esc: 'Escape', escape: 'Escape', space: 'Space', tab: 'Tab', 'shift+tab': 'BTab', backspace: 'BSpace',
    '↑': 'Up', '↓': 'Down', '←': 'Left', '→': 'Right',
  };
  const DOM_KEYS = {
    ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right', Enter: 'Enter', Escape: 'Escape',
    ' ': 'Space', Backspace: 'BSpace', PageUp: 'PPage', PageDown: 'NPage', Home: 'Home', End: 'End',
  };
  const KEY_CAPS = { Enter: '↵', Escape: 'Esc', Space: '空格', Tab: 'Tab', BTab: '⇧Tab', BSpace: '⌫', Up: '↑', Down: '↓', Left: '←', Right: '→' };

  function tmuxKey(token) {
    const t = token.trim().toLowerCase();
    if (HINT_KEYS[t]) return HINT_KEYS[t];
    const ctrl = t.match(/^ctrl\+([a-z])$/);
    if (ctrl) return `C-${ctrl[1]}`;
    return [...t].length === 1 ? token.trim() : '';
  }

  // "↑/↓ to navigate · enter to save · esc to cancel" -> buttons
  function parseHints(hint) {
    const out = [];
    for (const part of String(hint || '').split(/\s+·\s+/)) {
      const m = part.trim().match(/^(\S+)\s+to\s+(.+)$/i);
      if (!m) continue;
      const raw = m[1] === '/' ? ['/'] : m[1].split('/');
      const keys = raw.map(tmuxKey).filter(Boolean);
      if (!keys.length) continue;
      const known = HINT_LABELS.find(([re]) => re.test(m[2]));
      out.push({ keys, label: known ? known[1] : m[2] });
    }
    return out;
  }

  // Rows the cursor can stop on: same text column as the row that carries it
  // (blocks: an entry is a block of lines, and only its first one counts, as in the list of /rewind)
  function selectableRows(lines, blocks = false) {
    const at = lines.findIndex((l) => /^\s*❯/.test(l));
    if (at < 0) return { at: -1, rows: [] };
    const col = lines[at].replace('❯', ' ').search(/\S/);
    const rows = [];
    lines.forEach((l, i) => {
      if (l.trim() && l.replace('❯', ' ').search(/\S/) === col && !(blocks && i > 0 && lines[i - 1].trim())) rows.push(i);
    });
    return { at, rows };
  }

  const wide = (s) => [...s].reduce((n, c) => n + (c.codePointAt(0) >= 0x1100 ? 2 : 1), 0);
  /** Text the terminal broke at its edge, as it was written: a line that fills the width goes on in the next one */
  function unwrap(lines) {
    const text = lines.map((l) => l.replace(/^ {1,4}/, '').trimEnd());
    const edge = Math.max(0, ...text.map(wide));
    const out = [];
    let fence = false;
    let joins = false;
    for (const l of text) {
      if (/^\s*```/.test(l)) fence = !fence;
      const starts = !l.trim() || fence || /^\s*(?:[-*•>#|`]|\d+[.)]\s)/.test(l);
      if (joins && !starts) {
        const prev = out[out.length - 1];
        const cjk = wide(prev.slice(-1)) === 2 && wide(l.trim().slice(0, 1)) === 2;
        out[out.length - 1] = prev + (cjk ? '' : ' ') + l.trim();
      } else out.push(l);
      joins = !fence && edge >= 60 && wide(l) >= edge * 0.82;
    }
    return out.join('\n').trim();
  }

  /** /btw keeps the questions asked before in its panel: the newest one, and its answer */
  function lastAside(question, lines) {
    for (let i = lines.length - 1; i >= 0; i--) {
      const m = /^\s*\/btw\s+(\S.*)$/.exec(lines[i]);
      if (m) return { question: m[1].trim(), lines: lines.slice(i + 1) };
    }
    return { question, lines };
  }

  function createPanelView({ mountEl, onKeys, onClosed }) {
    const root = document.createElement('div');
    root.className = 'cc-tui';
    root.tabIndex = 0;
    root.hidden = true;
    root.setAttribute('role', 'dialog');
    mountEl.prepend(root);

    let current = null;
    let sig = '';
    let buffer = [];
    let flushTimer = 0;

    function push(keys) {
      if (!current) return;
      buffer.push(...keys);
      root.classList.add('is-sending');
      if (!flushTimer) {
        flushTimer = setTimeout(() => {
          flushTimer = 0;
          const out = buffer;
          buffer = [];
          onKeys(out);
        }, 45);
      }
    }

    const CLOSE_SVG = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M4 4l8 8M12 4l-8 8"/></svg>';

    /** /btw: a question asked on the side, and its answer, instead of the terminal's picture of it */
    function buildAside(question, lines) {
      const Md = window.TaktChatMarkdown;
      const answer = unwrap(lines);
      const waiting = !answer || /^[^\n]{0,3}\s*(?:Answering|Thinking|Asking)\b[^\n]*$/i.test(answer);
      root.setAttribute('aria-label', '顺便问');
      root.innerHTML = `<div class="cc-tui-head"><span class="cc-tui-title">顺便问</span><span class="cc-tui-tab">不进对话记录</span><button type="button" class="cc-tui-close" title="关闭（Esc）" aria-label="关闭">${CLOSE_SVG}</button></div>
        <div class="cc-aside scroller"><p class="cc-aside-q">${Md.escapeHtml(question)}</p><div class="cc-aside-a">${waiting ? '<span class="shimmer-text">Claude 正在回答…</span>' : Md.renderMarkdown(answer)}</div></div>
        ${waiting ? '' : '<div class="cc-tui-foot"><button type="button" class="cc-aside-btn" data-copy>复制回答</button></div>'}`;
      root.querySelector('.cc-tui-close').addEventListener('click', () => push(['Escape']));
      const copy = root.querySelector('[data-copy]');
      if (copy) copy.addEventListener('click', () => navigator.clipboard.writeText(answer).then(() => { copy.textContent = '已复制'; }, () => { copy.textContent = '复制失败'; }));
    }

    const REWIND_OPTIONS = {
      'restore code and conversation': ['退回对话和代码', true], 'restore conversation': ['退回对话', true], 'restore code': ['只退回代码', false],
      'summarize from here': ['把这条之后的内容压成摘要', false], 'summarize up to here': ['把这条之前的内容压成摘要', false], 'never mind': ['取消', false],
    };
    const REWIND_LINES = {
      'The conversation goes back to before this message.': '对话会回到这条消息之前。',
      'The conversation will be unchanged.': '对话不会改动。',
      'The code will be unchanged.': '代码不会改动。',
    };
    /** The last step of /rewind (what to restore); null: another step, or options this page does not know */
    function rewindStep(panel) {
      if (!/^Rewind/i.test(panel.title || '')) return null;
      const options = [];
      const notes = [];
      let at = -1;
      for (const l of panel.lines) {
        const m = /^\s*(❯)?\s*\d+\.\s+(.+?)\s*$/.exec(l);
        if (m) {
          if (m[1]) at = options.length;
          options.push(m[2]);
        } else if (l.trim() && !/^\s*│/.test(l) && !/^\s*Restore\b.*to the point/i.test(l)) notes.push(REWIND_LINES[l.trim()] || l.trim());
      }
      if (options.length < 2 || at < 0 || !options.some((o) => REWIND_OPTIONS[o.toLowerCase()])) return null;
      const quote = panel.lines.filter((l) => /^\s*│/.test(l)).map((l) => l.replace(/^\s*│ ?/, '')).filter((l) => !/^\(.*ago\)$/.test(l.trim())).join('\n').trim();
      return { options, at, notes, quote };
    }
    function buildRewind(r) {
      const Md = window.TaktChatMarkdown;
      root.setAttribute('aria-label', '退回到这里');
      root.innerHTML = `<div class="cc-tui-head"><span class="cc-tui-title">退回到这条消息之前</span><button type="button" class="cc-tui-close" title="关闭（Esc）" aria-label="关闭">${CLOSE_SVG}</button></div>
        <div class="cc-aside scroller"><blockquote class="cc-user-quote">${Md.escapeHtml(r.quote)}</blockquote>${r.notes.length ? `<p class="cc-aside-q">${Md.escapeHtml(r.notes.join(' '))}</p>` : ''}
        <div class="cc-rewind">${r.options.map((o, i) => { const k = REWIND_OPTIONS[o.toLowerCase()] || [o, false]; return `<button type="button" class="cc-btn${k[1] ? ' cc-btn--primary' : ''}" data-go="${i}" title="${Md.escapeHtml(o)}">${Md.escapeHtml(k[0])}</button>`; }).join('')}</div></div>`;
      const leave = () => push(['Escape', 'Escape']); // the first one only goes back to the list of messages
      root.querySelector('.cc-tui-close').addEventListener('click', leave);
      root.querySelectorAll('[data-go]').forEach((b) => b.addEventListener('click', () => {
        if (/^never mind$/i.test(r.options[b.dataset.go])) {
          leave();
          return;
        }
        const d = Number(b.dataset.go) - r.at;
        root.querySelectorAll('[data-go]').forEach((x) => { x.disabled = true; });
        push([...Array(Math.abs(d)).fill(d > 0 ? 'Down' : 'Up'), 'Enter']);
      }));
    }

    function build(panel) {
      root.textContent = '';
      const aside = /^\/btw\s+(\S[\s\S]*)$/.exec(panel.title || '');
      root.classList.toggle('is-aside', Boolean(aside));
      if (aside) {
        const { question, lines } = lastAside(aside[1], panel.lines);
        return buildAside(question, lines);
      }
      const step = rewindStep(panel);
      if (step) return buildRewind(step);
      root.setAttribute('aria-label', panel.title);
      const head = document.createElement('div');
      head.className = 'cc-tui-head';
      const title = document.createElement('span');
      title.className = 'cc-tui-title';
      title.textContent = panel.title;
      head.appendChild(title);
      for (const t of panel.tabs || []) {
        const el = document.createElement('span');
        el.className = 'cc-tui-tab';
        el.textContent = t;
        head.appendChild(el);
      }
      const close = document.createElement('button');
      close.type = 'button';
      close.className = 'cc-tui-close';
      close.title = '关闭（Esc）';
      close.setAttribute('aria-label', '关闭');
      close.innerHTML = CLOSE_SVG;
      close.addEventListener('click', () => push(['Escape']));
      head.appendChild(close);
      root.appendChild(head);

      const body = document.createElement('div');
      body.className = 'cc-tui-body scroller';
      const { at, rows } = selectableRows(panel.lines, /^Rewind/i.test(panel.title || ''));
      panel.lines.forEach((line, i) => {
        const row = document.createElement('div');
        row.className = 'cc-tui-row';
        row.textContent = line.replace('❯', ' ') || ' ';
        if (i === at) row.classList.add('is-current');
        const pos = rows.indexOf(i);
        if (pos >= 0) {
          row.classList.add('is-pick');
          row.addEventListener('click', () => {
            const delta = pos - rows.indexOf(at);
            if (delta) push(Array(Math.min(38, Math.abs(delta))).fill(delta > 0 ? 'Down' : 'Up'));
          });
          row.addEventListener('dblclick', () => push(['Enter']));
        }
        body.appendChild(row);
      });
      root.appendChild(body);

      const hints = parseHints(panel.hint);
      if (hints.length) {
        const foot = document.createElement('div');
        foot.className = 'cc-tui-foot';
        for (const h of hints) {
          const g = document.createElement('span');
          g.className = 'cc-tui-hint';
          for (const k of h.keys) {
            const b = document.createElement('button');
            b.type = 'button';
            b.className = 'cc-tui-key';
            b.textContent = KEY_CAPS[k] || k.replace(/^C-/, '⌃').toUpperCase();
            b.title = h.label;
            b.addEventListener('click', () => { push([k]); root.focus({ preventScroll: true }); });
            g.appendChild(b);
          }
          const label = document.createElement('span');
          label.textContent = h.label;
          g.appendChild(label);
          foot.appendChild(g);
        }
        root.appendChild(foot);
      }
      const cur = body.querySelector('.is-current');
      if (cur) body.scrollTop = Math.max(0, cur.offsetTop - body.clientHeight / 2);
    }

    root.addEventListener('keydown', (e) => {
      if (!current || e.isComposing || e.keyCode === 229 || e.metaKey || e.altKey) return;
      let key = '';
      if (e.key === 'Tab') key = e.shiftKey ? 'BTab' : 'Tab';
      else if (e.ctrlKey) key = /^[a-z]$/i.test(e.key) ? `C-${e.key.toLowerCase()}` : '';
      else if (DOM_KEYS[e.key]) key = DOM_KEYS[e.key];
      else if ([...e.key].length === 1) key = e.key;
      if (!key) return;
      e.preventDefault();
      e.stopPropagation();
      push([key]);
    });

    function render(panel, { focus = false } = {}) {
      const nextSig = panel ? JSON.stringify(panel) : '';
      root.classList.remove('is-sending');
      if (nextSig === sig) return;
      const opened = panel && !current;
      const hadFocus = root.contains(document.activeElement);
      sig = nextSig;
      current = panel || null;
      if (!panel) {
        root.hidden = true;
        root.textContent = '';
        buffer = [];
        if (hadFocus && onClosed) onClosed();
        return;
      }
      build(panel);
      root.hidden = false;
      if (opened) {
        root.classList.remove('is-in');
        void root.offsetWidth;
        root.classList.add('is-in');
      }
      if (hadFocus || (opened && focus)) root.focus({ preventScroll: true });
    }

    return { render, isOpen: () => Boolean(current) };
  }

  window.TaktChatPanel = { createPanelView, parseHints, selectableRows, unwrap, lastAside };
})();
