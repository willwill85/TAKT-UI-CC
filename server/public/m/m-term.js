// The terminal of a conversation on the phone. xterm.js is only fetched when one is opened.
(function () {
  'use strict';

  const P = window.TaktPhone;
  const { $, esc, toast } = P;
  const KEYS = [['⌨', 'keyboard'], ['Esc', '\x1b'], ['Tab', '\t'], ['⇧Tab', '\x1b[Z'], ['Ctrl', null], ['↑', '\x1b[A'], ['↓', '\x1b[B'], ['←', '\x1b[D'], ['→', '\x1b[C'], ['^C', '\x03'], ['粘贴', 'paste'], ['⏎', '\r']];
  let loaded = null;
  let cur = null; // { tab, term, fit, ws, timer, watch }
  let ctrl = false;
  // without a mouse the page's own field takes the typing: iOS opens its keyboard for nothing less than a real one
  const touch = window.matchMedia('(pointer: coarse)').matches;

  function load() {
    if (!loaded) {
      const css = document.createElement('link');
      css.rel = 'stylesheet';
      css.href = '/vendor/xterm.css';
      document.head.append(css);
      const js = (src) => new Promise((ok, no) => {
        const s = document.createElement('script');
        s.src = src;
        s.onload = ok;
        s.onerror = () => no(new Error('终端没有下载完，请重试'));
        document.head.append(s);
      });
      loaded = js('/vendor/xterm.js').then(() => js('/vendor/addon-fit.js')).catch((e) => { loaded = null; throw e; });
    }
    return loaded;
  }

  function colors() {
    const v = (n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
    const light = document.documentElement.getAttribute('data-theme') === 'light';
    const base = { background: light ? '#ffffff' : v('--term-bg'), foreground: v('--text-primary'), cursor: v('--text-primary'), selectionBackground: light ? 'rgba(60,90,160,0.22)' : 'rgba(255,255,255,0.2)' };
    return light
      ? { ...base, black: '#1f2328', red: '#c4302b', green: '#1a7f37', yellow: '#8a6100', blue: '#0a58ca', magenta: '#8250df', cyan: '#1b7c83', white: '#59636e', brightBlack: '#6e7781', brightRed: '#a40e26', brightGreen: '#116329', brightYellow: '#633c01', brightBlue: '#0550ae', brightMagenta: '#6639ba', brightCyan: '#0f5a60', brightWhite: '#24292f' }
      : { ...base, black: '#18181b', red: '#f87171', green: '#6bd08f', yellow: '#fbbf24', blue: '#93c5fd', magenta: '#c4b5fd', cyan: '#7dd3fc', white: '#e4e4e7', brightBlack: '#71717a', brightRed: '#fca5a5', brightGreen: '#a7e8bd', brightYellow: '#fde68a', brightBlue: '#bfdbfe', brightMagenta: '#ddd6fe', brightCyan: '#bae6fd', brightWhite: '#ffffff' };
  }

  const send = (o) => { if (cur && cur.ws && cur.ws.readyState === WebSocket.OPEN) cur.ws.send(JSON.stringify(o)); };
  function input(data) {
    if (ctrl && data.length === 1) {
      const c = data.toUpperCase().charCodeAt(0);
      if (c >= 64 && c <= 95) data = String.fromCharCode(c - 64);
      setCtrl(false);
    }
    send({ type: 'input', data });
  }
  function setCtrl(on) {
    ctrl = on;
    const b = $('termKeys').querySelector('[data-k="Ctrl"]');
    if (b) b.setAttribute('aria-pressed', String(on));
  }

  function connect(c, delay = 1000) {
    const t = c.tab;
    const ws = P.openSocket(`/ws/term?${new URLSearchParams({
      tabId: t.tabId, sessionId: t.sessionId, cwd: t.cwd || '', nodeId: t.nodeId, title: t.title || '', resume: t.resume ? '1' : '0', mode: 'claude', cols: String(c.term.cols), rows: String(c.term.rows),
    })}`);
    c.ws = ws;
    $('termSub').textContent = '正在连接…';
    ws.addEventListener('open', () => {
      if (cur !== c) { ws.close(); return; }
      c.term.reset(); // the last screen is sent again on every connection
      $('termSub').innerHTML = P.whereHtml(t.nodeId, t.cwd);
      delay = 1000;
      send({ type: 'resize', cols: c.term.cols, rows: c.term.rows });
    });
    ws.addEventListener('message', (ev) => {
      if (cur !== c || c.ws !== ws) return;
      let m;
      try { m = JSON.parse(ev.data); } catch { return; }
      if (m.type === 'output' && m.replay) {
        c.replaying += 1;
        c.term.write(m.data, () => { c.replaying -= 1; });
      } else if (m.type === 'output') c.term.write(m.data);
      if (m.type === 'exit') { c.over = true; $('termSub').textContent = '终端已结束'; }
      if (m.type === 'dedupe' && m.existingTabId) { t.tabId = m.existingTabId; } // open under another tab: the reconnect goes there
    });
    ws.addEventListener('close', () => {
      if (cur !== c || c.ws !== ws || c.over) return;
      $('termSub').textContent = '连接中断，正在重连…';
      c.timer = setTimeout(() => connect(c, Math.min(8000, delay * 1.5)), delay);
    });
  }

  async function show(key) {
    const tab = P.tabs.get(key);
    if (!tab) { P.back(); return; }
    hide();
    $('termName').textContent = tab.title || '终端';
    $('termSub').textContent = '正在打开…';
    const c = cur = { tab: { ...tab }, term: null, over: false, replaying: 0 };
    try { await load(); } catch (e) { toast(e.message); }
    if (cur !== c || !window.Terminal) return;
    const box = $('termBox');
    box.innerHTML = '';
    c.term = new window.Terminal({ fontSize: 12, fontFamily: getComputedStyle(document.documentElement).getPropertyValue('--font-mono'), theme: colors(), scrollback: 3000, cursorBlink: true, cursorInactiveStyle: 'block' });
    c.fit = new window.FitAddon.FitAddon();
    c.term.loadAddon(c.fit);
    c.term.open(box);
    if (touch) c.term.textarea.disabled = true; // xterm.js would take the focus for its hidden field at every tap
    c.fit.fit();
    c.term.onData((data) => {
      // answers to questions in the replayed screen: they were answered long ago, and would be typed into the shell
      if (c.replaying && /^\x1b(?:\[[?>=]?[\d;]*[$]?[cnRtuy]|[\]P])/.test(data)) return;
      input(data);
    });
    c.term.onResize(({ cols, rows }) => send({ type: 'resize', cols, rows }));
    let again = 0;
    c.watch = new ResizeObserver(() => { clearTimeout(again); again = setTimeout(() => { if (cur === c) { c.fit.fit(); c.term.scrollToBottom(); } }, 120); });
    c.watch.observe(box);
    connect(c);
  }

  // a finger scrolls what the wheel scrolls on the computer
  let lastY = null;
  $('termBox').addEventListener('touchstart', (e) => { lastY = e.touches.length === 1 ? e.touches[0].clientY : null; }, { passive: true });
  $('termBox').addEventListener('touchmove', (e) => {
    if (lastY === null || !cur || !cur.term) return;
    const t = e.touches[0];
    const step = lastY - t.clientY;
    if (Math.abs(step) < 14) return;
    lastY = t.clientY;
    const screen = $('termBox').querySelector('.xterm-screen');
    if (screen) screen.dispatchEvent(new WheelEvent('wheel', { deltaY: step * 1.5, clientX: t.clientX, clientY: t.clientY, bubbles: true, cancelable: true }));
    e.preventDefault();
  }, { passive: false });

  // ---- typing ----
  // 整行: the text goes out when it is sent, so every keyboard, dictation and Chinese input work as usual.
  // 逐键: each key goes out at once, for programs that react to single keys.
  const field = $('termText');
  const BLANK = String.fromCharCode(0x200b); // in 逐键 the field is never empty: deleting it is how the delete key is noticed
  const NAMED = { Escape: '\x1b', Tab: '\t', ArrowUp: '\x1b[A', ArrowDown: '\x1b[B', ArrowRight: '\x1b[C', ArrowLeft: '\x1b[D', Backspace: '\x7f' };
  let direct = false;
  let composing = false;
  let newline = false; // Shift+Enter

  const key = (data) => send({ type: 'input', data });
  const online = () => Boolean(cur && cur.ws && cur.ws.readyState === WebSocket.OPEN);

  function setDirect(on) {
    direct = on;
    P.store.set('termDirect', on);
    $('termMode').setAttribute('aria-pressed', String(on));
    $('termLine').classList.toggle('is-direct', on);
    field.placeholder = on ? '' : '输入命令或文字';
    field.value = on ? BLANK : '';
    grow();
  }
  function grow() {
    field.style.height = 'auto';
    field.style.height = `${Math.min(field.scrollHeight + 2, 112)}px`;
  }

  /** 逐键: what the field holds goes out */
  function drain() {
    if (!direct || composing || field.value === BLANK) return;
    const text = field.value.split(BLANK).join('').replace(/\r?\n/g, '\r');
    if (!field.value.includes(BLANK)) key('\x7f');
    if (text) input(text);
    field.value = BLANK;
    field.setSelectionRange(1, 1);
  }

  function enter() {
    if (direct || !field.value) {
      key('\r');
      return;
    }
    if (!online()) { toast('终端还没有连上'); return; }
    const c = cur;
    const text = field.value;
    field.value = '';
    grow();
    if (text.includes('\n')) c.term.paste(text);
    else key(text);
    // on its own: together with the text Claude Code takes it for a new line of a paste
    setTimeout(() => { if (cur === c) key('\r'); }, 120);
  }

  field.addEventListener('compositionstart', () => { composing = true; });
  field.addEventListener('compositionend', () => { composing = false; setTimeout(drain, 0); });
  field.addEventListener('input', (e) => {
    if (direct) { drain(); return; }
    if (ctrl && !composing && e.data && e.data.length === 1) { // Ctrl + a letter is a key, not text
      const at = field.selectionStart;
      field.value = field.value.slice(0, at - 1) + field.value.slice(at);
      input(e.data);
    }
    grow();
  });
  field.addEventListener('beforeinput', (e) => {
    if (e.inputType !== 'insertLineBreak') return;
    if (newline) { newline = false; return; }
    e.preventDefault();
    enter();
  });
  field.addEventListener('keydown', (e) => { // a real keyboard, too
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter') {
      newline = e.shiftKey && !direct;
      if (newline) return;
      e.preventDefault();
      enter();
      return;
    }
    const seq = e.ctrlKey && /^[a-z]$/i.test(e.key) ? String.fromCharCode(e.key.toUpperCase().charCodeAt(0) - 64) : direct ? NAMED[e.key] : '';
    if (!seq) return;
    e.preventDefault();
    key(seq);
  });
  $('termLine').addEventListener('submit', (e) => { e.preventDefault(); enter(); });
  $('termLine').addEventListener('pointerdown', (e) => { if (e.target !== field) e.preventDefault(); });
  $('termMode').addEventListener('click', () => {
    setDirect(!direct);
    field.focus();
    toast(direct ? '逐键：按一个键就发一个' : '整行：写完再发送');
  });
  $('termBox').addEventListener('click', () => { if (touch) field.focus(); });
  setDirect(P.store.get('termDirect', false));

  function hide() {
    field.blur();
    const c = cur;
    cur = null;
    if (!c) return;
    clearTimeout(c.timer);
    if (c.watch) c.watch.disconnect();
    if (c.ws) c.ws.close();
    if (c.term) c.term.dispose();
    setCtrl(false);
  }

  $('termKeys').innerHTML = KEYS.map(([k]) => `<button type="button" data-k="${esc(k)}">${esc(k)}</button>`).join('');
  // pressing a key must not close the keyboard
  $('termKeys').addEventListener('pointerdown', (e) => e.preventDefault());
  $('termKeys').addEventListener('click', async (ev) => {
    const b = ev.target.closest('[data-k]');
    if (!b || !cur) return;
    const [k, seq] = KEYS.find((x) => x[0] === b.dataset.k);
    if (seq === 'keyboard') {
      if (document.activeElement === field) field.blur();
      else field.focus();
    } else if (k === 'Ctrl') setCtrl(!ctrl);
    else if (seq === 'paste') {
      try { if (cur.term) cur.term.paste(await navigator.clipboard.readText()); } catch { toast('浏览器不允许读取剪贴板'); }
    } else if (k === '⏎') enter();
    else {
      // Tab completes what was written so far, ^C drops it
      if (!direct && (k === 'Tab' || k === '^C')) {
        if (k === 'Tab' && field.value) key(field.value);
        field.value = '';
        grow();
      }
      key(seq);
    }
  });

  P.screens.t = { show, hide };
})();
