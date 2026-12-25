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
  function selectableRows(lines) {
    const at = lines.findIndex((l) => /^\s*❯/.test(l));
    if (at < 0) return { at: -1, rows: [] };
    const col = lines[at].replace('❯', ' ').search(/\S/);
    const rows = [];
    lines.forEach((l, i) => {
      if (l.trim() && l.replace('❯', ' ').search(/\S/) === col) rows.push(i);
    });
    return { at, rows };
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

    function build(panel) {
      root.textContent = '';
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
      close.innerHTML = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M4 4l8 8M12 4l-8 8"/></svg>';
      close.addEventListener('click', () => push(['Escape']));
      head.appendChild(close);
      root.appendChild(head);

      const body = document.createElement('div');
      body.className = 'cc-tui-body scroller';
      const { at, rows } = selectableRows(panel.lines);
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

  window.TaktChatPanel = { createPanelView, parseHints, selectableRows };
})();
