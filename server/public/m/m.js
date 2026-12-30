// The phone page: screens, connections, the running conversations and one conversation.
// m-pages.js: all conversations and machines · m-files.js: files · m-term.js: terminal · m-start.js: starts it
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const esc = (s) => window.TaktChatMarkdown.escapeHtml(String(s === undefined || s === null ? '' : s));
  const entries = new Map(); // key -> session entry of /api/session-state
  let skew = 0; // this phone's clock minus the workbench's
  let openTab = null; // the conversation shown, or behind the file / terminal opened from it
  let stream = null;
  let toastTimer = 0;

  // ---- what stays on the phone: the last lists, so that opening the page shows something at once ----
  const store = {
    get(k, fallback) { try { return JSON.parse(localStorage.getItem(`takt.m.${k}`)) || fallback; } catch { return fallback; } },
    set(k, v) { try { localStorage.setItem(`takt.m.${k}`, JSON.stringify(v)); } catch {} },
  };

  // ---- look ----
  const light = window.matchMedia('(prefers-color-scheme: light)');
  function theme(choice) {
    if (choice) store.set('theme', choice);
    const want = store.get('theme', 'auto');
    const isLight = want === 'auto' ? light.matches : want === 'light';
    document.documentElement.setAttribute('data-theme', isLight ? 'light' : 'dark');
    document.querySelector('meta[name="theme-color"]').content = isLight ? '#edf0f4' : '#0d1014';
    return want;
  }
  light.addEventListener('change', () => theme());
  theme();
  // iOS lays the keyboard over the page instead of shrinking it
  const vv = window.visualViewport;
  const root = document.documentElement;
  /**
   * An icon added while the page still asked for a transparent status bar gets a page that is too short by the
   * height of that bar, with an empty strip at the bottom (WebKit bug 313800). The strip already keeps clear of
   * the home indicator, so no more room is left for it.
   */
  function isShort() {
    const top = parseFloat(getComputedStyle(root).getPropertyValue('--sat')) || 0;
    const { width, height } = window.screen;
    const missing = (window.innerHeight > window.innerWidth ? Math.max(width, height) : Math.min(width, height)) - window.innerHeight;
    return Boolean(navigator.standalone) && top > 0 && missing >= top - 3 && missing < 100;
  }
  function fit() {
    root.style.setProperty('--vvh', `${Math.round(vv.height)}px`);
    root.classList.toggle('is-typing', window.innerHeight - vv.height > 120);
    root.classList.toggle('is-short', isShort());
    if (vv.offsetTop) window.scrollTo(0, 0);
  }
  if (vv) {
    vv.addEventListener('resize', fit);
    vv.addEventListener('scroll', fit);
    window.addEventListener('pageshow', fit);
    document.addEventListener('visibilitychange', fit);
    fit();
  }

  function toast(text) {
    const el = $('toast');
    el.textContent = String(text || '');
    el.hidden = !text;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, 3500);
  }

  function net(text, bad) {
    $('net').textContent = text;
    $('net').classList.toggle('is-bad', Boolean(bad));
  }

  /** A sheet from the bottom: choices, or a small form. Resolves to { id, values } or null. */
  const dot = (color) => `<i class="m-dot" style="--c:${esc(color)}"></i>`;
  function sheet({ title, note = '', items = [], fields = [], ok = '确定' }) {
    const el = $('sheet');
    return new Promise((resolve) => {
      el.innerHTML = `<form class="m-sheet-box" role="dialog" aria-modal="true" aria-label="${esc(title)}">
        <b>${esc(title)}</b>${note ? `<p>${esc(note)}</p>` : ''}
        ${fields.map((f) => f.colors
          ? `<div class="m-swatches" role="radiogroup" aria-label="${esc(f.label)}">${Object.entries(f.colors).map(([k, c]) => `<label style="--c:${c}"><input type="radio" name="${f.id}" value="${k}" aria-label="${k}"${k === f.value ? ' checked' : ''} /><i></i></label>`).join('')}</div>`
          : `<label><span>${esc(f.label)}</span>${f.options
          ? `<select name="${f.id}">${f.options.map((o) => `<option value="${esc(o.value)}"${o.value === f.value ? ' selected' : ''}>${esc(o.label)}</option>`).join('')}</select>`
          : `<input name="${f.id}" value="${esc(f.value || '')}" placeholder="${esc(f.placeholder || '')}" autocomplete="off" />`}</label>`).join('')}
        <div class="m-sheet-items">${items.map((it) => `<button type="button" data-id="${esc(it.id)}"${it.danger ? ' class="is-danger"' : ''}${it.checked ? ' aria-pressed="true"' : ''}>${it.color ? dot(it.color) : ''}<span>${esc(it.label)}</span>${it.note || it.mark ? `<small>${esc(it.note || '')}${it.mark || ''}</small>` : ''}</button>`).join('')}</div>
        ${fields.length ? `<button type="submit" class="m-btn">${esc(ok)}</button>` : ''}
        <button type="button" class="m-sheet-cancel">取消</button>
      </form>`;
      el.hidden = false;
      const form = el.firstElementChild;
      const done = (v) => {
        el.hidden = true;
        el.innerHTML = '';
        el.onclick = null;
        resolve(v);
      };
      const values = () => Object.fromEntries(fields.map((f) => [f.id, form.elements[f.id].value.trim()]));
      form.addEventListener('submit', (e) => { e.preventDefault(); done({ id: 'ok', values: values() }); });
      el.onclick = (e) => {
        const b = e.target.closest('[data-id]');
        if (b) done({ id: b.dataset.id, values: values() });
        else if (e.target === el || e.target.closest('.m-sheet-cancel')) done(null);
      };
      const first = form.querySelector('input');
      if (first) { first.focus(); first.select(); }
    });
  }

  // ---- the workbench ----
  /** This phone was removed, or signs out: nothing of TAKT stays on it */
  async function leave() {
    try { for (const k of Object.keys(localStorage)) if (k.startsWith('takt.')) localStorage.removeItem(k); } catch {}
    try { for (const k of await caches.keys()) await caches.delete(k); } catch {}
    location.replace('/');
  }

  async function api(url, { method = 'GET', body } = {}) {
    let r;
    try {
      r = await fetch(url, { method, cache: 'no-store', ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}) });
    } catch {
      throw new Error('连接不上 TAKT，请稍后再试');
    }
    if (r.status === 401) { leave(); throw new Error('这台设备已退出'); }
    const o = await r.json().catch(() => null);
    if (!o || (o.ok === false && !o.needsForce && !o.openTab)) throw new Error((o && o.error) || (r.status === 502 ? 'TAKT 没有在运行' : `出错了 (${r.status})`));
    return o;
  }

  // A connection made ahead of time: opening a conversation then costs one trip to the computer instead of five
  const wsBase = `${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}`;
  let ready = null;
  function warm() {
    if (ready || document.visibilityState !== 'visible') return;
    const ws = new WebSocket(`${wsBase}/ws/ready`);
    ready = ws;
    const gone = () => { if (ready === ws) ready = null; };
    ws.addEventListener('close', gone);
    ws.addEventListener('error', gone);
  }
  function openSocket(target) {
    const ws = ready;
    ready = null;
    setTimeout(warm, 1500);
    if (!ws || ws.readyState > WebSocket.OPEN) return new WebSocket(wsBase + target);
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(target);
      setTimeout(() => ws.dispatchEvent(new Event('open')), 0);
      // it may have died unnoticed since it was made
      const dead = setTimeout(() => ws.close(), 5000);
      ws.addEventListener('message', () => clearTimeout(dead), { once: true });
    } else ws.addEventListener('open', () => ws.send(target), { once: true });
    return ws;
  }

  // ---- running conversations ----
  const STATE = { asking: '等你确认', done: '已完成', working: '执行中', idle: '空闲', offline: '机器离线', unknown: '状态未知', ended: '没有在运行，发消息会接着聊' };
  function ago(ts) {
    const s = Math.max(0, (Date.now() - skew - Number(ts || 0)) / 1000);
    if (!ts) return '';
    if (s < 60) return '刚刚';
    if (s < 3600) return `${Math.floor(s / 60)} 分钟`;
    if (s < 86400) return `${Math.floor(s / 3600)} 小时`;
    return `${Math.floor(s / 86400)} 天`;
  }
  const lamp = (e) => (STATE[e.dot] ? e.dot : 'unknown');
  const nameOf = (dir) => String(dir || '').split('/').filter(Boolean).pop() || '';

  function rowHtml({ key, state, title, time, small, where = '', ask = '', diff = '' }) {
    return `<div class="m-row${state === 'asking' ? ' is-wait' : ''}" data-key="${esc(key)}">
      <button type="button" class="m-row-main"><span class="m-lamp is-${state}"></span><b>${esc(title || '未命名对话')}</b><time>${esc(time)}</time>
        <small>${[...small.filter(Boolean).map(esc), where].filter(Boolean).join(' · ')}${diff}</small>${ask ? `<em>${esc(ask)}</em>` : ''}</button>
      <button type="button" class="m-row-more" aria-label="更多操作"><svg viewBox="0 0 24 24"><path d="M6 12h.01M12 12h.01M18 12h.01"/></svg></button>
    </div>`;
  }

  function renderRun() {
    const all = Array.from(entries.values()).filter((e) => (e.conversationId || e.dot === 'asking') && e.dot !== 'exited').sort((a, b) => (b.since || 0) - (a.since || 0));
    const groups = [
      ['需要你', all.filter((e) => e.dot === 'asking').concat(all.filter((e) => e.dot === 'done')), 'is-wait'],
      ['执行中', all.filter((e) => e.dot === 'working'), ''],
      ['空闲', all.filter((e) => !['asking', 'done', 'working'].includes(e.dot)), ''],
    ].filter((g) => g[1].length);
    const row = (e) => rowHtml({ key: e.key, state: lamp(e), title: e.title, time: ago(e.since), small: [STATE[lamp(e)], e.muted && '不通知'], where: P.whereHtml(e.nodeId, e.cwd, e.nodeBadge), ask: ['asking', 'working', 'done'].includes(e.dot) ? window.TaktBoard.lineOf(e) : '', diff: window.TaktBoard.changesHtml(e, 'm-diff') });
    $('pRun').innerHTML = P.push.hintHtml() + (groups.length
      ? groups.map(([name, list, cls]) => `<div class="m-group ${cls}"><span>${name}</span><span>${list.length}</span></div>${list.map(row).join('')}`).join('')
      : '<p class="m-empty">现在没有运行中的 Claude 会话。<br>点右上角的加号新建，或在「对话」里打开以前的。</p>');
    const need = groups[0] && groups[0][0] === '需要你' ? groups[0][1].length : 0;
    document.title = need ? `(${need}) TAKT` : 'TAKT';
    $('navN').hidden = !need;
    $('navN').textContent = String(need);
  }

  let changed = 0;
  function onStates() {
    renderRun();
    renderHead();
    if (P.onStates) P.onStates();
    P.push.onStates();
    clearTimeout(changed);
    changed = setTimeout(() => store.set('states', Array.from(entries.values())), 1000);
  }

  function connect() {
    if (stream) stream.close();
    stream = new EventSource('/api/session-state/stream');
    stream.addEventListener('snapshot', (ev) => {
      const d = JSON.parse(ev.data);
      skew = Date.now() - Number(d.serverNow || Date.now());
      entries.clear();
      d.sessions.forEach((e) => entries.set(e.key, e));
      net('');
      onStates();
      warm();
    });
    stream.addEventListener('change', (ev) => {
      const d = JSON.parse(ev.data);
      (d.removed || []).forEach((k) => entries.delete(typeof k === 'string' ? k : k.key));
      (d.upserts || []).forEach((e) => entries.set(e.key, e));
      onStates();
    });
    stream.onerror = () => {
      net('连接中断，正在重连…', true);
      // signed out on the computer: back to the pairing page
      fetch('/api/session-state', { cache: 'no-store' }).then((r) => {
        if (r.status === 401) leave();
        else if (stream && stream.readyState === EventSource.CLOSED) setTimeout(connect, 3000);
      }).catch(() => { if (stream && stream.readyState === EventSource.CLOSED) setTimeout(connect, 5000); });
    };
  }

  // ---- one conversation ----
  // the tab open on the computer, else an id that leads to the same tmux session (takt_<id, 28 characters>)
  const tmuxOf = (id) => `takt_${String(id || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 28)}`;
  function tabFor(e) {
    const tabId = (e.tabIds && e.tabIds[0]) || (tmuxOf(e.conversationId) === e.session ? e.conversationId : e.session.replace(/^takt_/, ''));
    return { tabId, sessionId: e.conversationId || tabId, nodeId: e.nodeId, cwd: e.cwd, title: e.title, resume: true };
  }
  /** The running session of a conversation */
  function runningOf(nodeId, conversationId, tabId) {
    for (const e of entries.values()) {
      if (e.nodeId !== nodeId || e.dot === 'exited') continue;
      if ((conversationId && e.conversationId === conversationId) || (tabId && ((e.tabIds || []).includes(tabId) || e.session === tmuxOf(tabId)))) return e;
    }
    return null;
  }
  const openEntry = () => (openTab ? runningOf(openTab.nodeId, openTab.sessionId, openTab.tabId) : null);

  function renderHead() {
    if (!openTab) return;
    const e = openEntry();
    const c = openTab.chat || {};
    const state = c.connected === false ? '' : e ? lamp(e) : 'ended';
    $('title').textContent = (e && e.title) || openTab.title || '对话';
    $('sub').className = state ? `is-${state}` : '';
    $('sub').innerHTML = [state ? STATE[state] : '正在连接…', P.whereHtml(openTab.nodeId, openTab.cwd, e && e.nodeBadge)].filter(Boolean).join(' · ');
    $('menu').querySelector('[data-act="close"]').hidden = !e;
    $('menu').querySelector('[data-act="mute"]').textContent = e && e.muted ? '恢复通知' : '不再通知';
    $('menu').querySelector('[data-act="mute"]').hidden = !e;
  }

  // Tabs opened on this phone, so that a reload or a link in the history finds them again
  const tabs = new Map(store.get('tabs', []).map((t) => [`${t.nodeId}/${t.tabId}`, t]));
  function openConversation(tab) {
    const key = `${tab.nodeId}/${tab.tabId}`;
    tabs.delete(key);
    tabs.set(key, tab);
    while (tabs.size > 30) tabs.delete(tabs.keys().next().value);
    store.set('tabs', Array.from(tabs.values(), ({ tabId, sessionId, nodeId, cwd, title, resume }) => ({ tabId, sessionId, nodeId, cwd, title, resume })));
    go('c', key);
  }

  const kept = []; // conversations whose view stays in memory: going back to one is immediate
  function showChat(tab) {
    const same = openTab && openTab.tabId === tab.tabId && openTab.nodeId === tab.nodeId;
    if (!same) openTab = tab;
    renderHead();
    window.TaktChat.activateTab(openTab);
    if (P.findNext) { // opened from a search
      window.TaktChat.findText(P.findNext);
      P.findNext = '';
    }
    noKeyboard();
    if (same) return;
    const i = kept.indexOf(openTab.tabId);
    if (i >= 0) kept.splice(i, 1);
    kept.push(openTab.tabId);
    while (kept.length > 6) window.TaktChat.closeTab(kept.shift());
    focusReport();
  }

  // the view puts the cursor into its input box, which would open the keyboard over the conversation
  function noKeyboard() {
    const until = Date.now() + 400;
    const drop = () => {
      const el = document.activeElement;
      if (el && el.classList.contains('cc-input')) el.blur();
      if (Date.now() < until) setTimeout(drop, 30);
    };
    drop();
  }

  function leaveChat() {
    if (!openTab) return;
    window.TaktChat.deactivate();
    openTab = null;
    $('menu').hidden = true;
    focusReport();
  }

  // ---- screens: #<kind>=<value>, so the phone's back gesture works ----
  // p: a page of the home screen · c: conversation · d: folder · f: file · t: terminal
  const PAGES = { run: '运行', all: '对话', files: '文件', nodes: '机器' };
  const screens = { d: null, f: null, t: null }; // filled by the other files: { show(value), hide() }
  let shown = '';
  let steps = 0; // how far this screen is from the first one; kept in the history entry
  function go(kind, value = '') {
    location.hash = `${kind}=${encodeURIComponent(value)}`;
  }
  function back() {
    if (steps > 0) {
      history.back();
      return;
    }
    history.replaceState({ n: 0 }, '', '#p=run');
    route();
  }
  function route() {
    if (history.state && Number.isInteger(history.state.n)) steps = history.state.n;
    else history.replaceState({ n: shown ? ++steps : 0 }, '');
    const m = /^#([pcdfto])=(.+)$/.exec(location.hash);
    let kind = m ? m[1] : 'p';
    let value = 'run';
    try { if (m) value = decodeURIComponent(m[2]); } catch {}
    if (kind === 'o') { // a tapped notification: the conversation goes on top of the first page
      const key = value;
      history.replaceState({ n: steps }, '', '#p=run');
      kind = 'p';
      value = 'run';
      setTimeout(() => P.push.open(key), 0);
    }
    if (kind === 'c' && !tabs.has(value)) kind = 'p';
    const id = { p: 'home', c: 'chat', d: 'dir', f: 'file', t: 'term' }[kind];
    if (shown && shown !== kind && screens[shown] && screens[shown].hide) screens[shown].hide();
    shown = kind;
    for (const s of ['home', 'chat', 'dir', 'file', 'term']) $(s).hidden = s !== id;
    if (!$('sheet').hidden) $('sheet').click();
    if (kind === 'p') {
      const page = PAGES[value] ? value : 'run';
      leaveChat();
      $('pageName').textContent = page === 'run' ? 'TAKT' : PAGES[page];
      for (const [k, el] of [['run', 'pRun'], ['all', 'pAll'], ['files', 'pFiles'], ['nodes', 'pNodes']]) $(el).hidden = k !== page;
      $('nav').querySelectorAll('[data-page]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.page === page)));
      if (P.onPage) P.onPage(page);
    } else if (kind === 'c') showChat(tabs.get(value));
    else screens[kind].show(value);
  }
  window.addEventListener('hashchange', route);
  document.querySelectorAll('[data-back]').forEach((b) => b.addEventListener('click', back));
  $('nav').addEventListener('click', (ev) => {
    const b = ev.target.closest('[data-page]');
    if (!b) return;
    history.replaceState({ n: steps }, '', `#p=${b.dataset.page}`); // the pages are one place: back does not walk through them
    route();
  });

  // what this phone looks at: clears "done", keeps notifications quiet, keeps conversations read ahead
  let clientId = store.get('client', '');
  if (!clientId) {
    clientId = 'phone-' + Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, '0')).join('');
    store.set('client', clientId);
  }
  function focusReport() {
    const visible = document.visibilityState === 'visible';
    fetch('/api/ui/focus', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientId, tabId: openTab ? openTab.tabId : '', nodeId: openTab ? openTab.nodeId : '', visible: visible && Boolean(openTab) }),
      keepalive: true,
    }).catch(() => {});
  }
  setInterval(() => { if (document.visibilityState === 'visible') focusReport(); }, 30000);

  // connections of a page that was in the background are often dead without saying so
  let hiddenAt = 0;
  function revive() {
    if (ready) { ready.close(); ready = null; }
    connect();
    window.TaktChat.reconnect();
    if (P.onRevive) P.onRevive();
  }
  document.addEventListener('visibilitychange', () => {
    focusReport();
    if (document.visibilityState !== 'visible') hiddenAt = Date.now();
    else if (hiddenAt && Date.now() - hiddenAt > 20000) revive();
    else warm();
  });
  window.addEventListener('online', revive);

  // ---- actions on a conversation ----
  async function renameConversation(tab) {
    const r = await sheet({ title: '重命名对话', fields: [{ id: 'title', label: '名称', value: tab.title }] });
    if (!r || !r.values.title || r.values.title === tab.title) return;
    try {
      await api('/api/sessions/rename', { method: 'POST', body: { id: tab.sessionId, nodeId: tab.nodeId, title: r.values.title } });
      tab.title = r.values.title;
      const e = runningOf(tab.nodeId, tab.sessionId, tab.tabId);
      if (e) e.title = tab.title;
      onStates();
      if (P.reloadTree) P.reloadTree();
    } catch (err) { toast(err.message); }
  }

  async function closeSession(nodeId, session, title) {
    const sure = await sheet({ title: `关闭「${title || session}」？`, note: '里面的 Claude 会退出，对话记录保留，之后发消息可以接着聊。', items: [{ id: 'close', label: '关闭会话', danger: true }] });
    if (!sure) return false;
    const url = `/api/nodes/${encodeURIComponent(nodeId)}/sessions/close`;
    try {
      let r = await api(url, { method: 'POST', body: { session } });
      if (!r.ok) {
        const why = r.openTab ? '它在电脑上开着，或刚在这里看过' : r.error || '这个会话正在使用';
        const force = await sheet({ title: '仍然关闭？', note: `${why}。`, items: [{ id: 'close', label: '仍然关闭', danger: true }] });
        if (!force) return false;
        r = await api(url, { method: 'POST', body: { session, force: true, evenOpen: true } });
      }
      toast('已关闭');
      return true;
    } catch (err) {
      toast(err.message);
      return false;
    }
  }

  async function mute(tab) {
    const e = runningOf(tab.nodeId, tab.sessionId, tab.tabId);
    const muted = !(e && e.muted);
    try {
      await api('/api/session-state/mute', { method: 'POST', body: { id: (e && e.conversationId) || tab.sessionId, muted } });
      if (e) e.muted = muted;
      onStates();
      toast(muted ? '这个对话不再通知，电脑和手机都不提醒' : '已恢复通知');
    } catch (err) { toast(err.message); }
  }

  async function conversationMenu(tab) {
    const e = runningOf(tab.nodeId, tab.sessionId, tab.tabId);
    const r = await sheet({
      title: tab.title || '对话',
      items: [
        { id: 'rename', label: '重命名' },
        ...(e ? [{ id: 'mute', label: e.muted ? '恢复通知' : '不再通知' }] : []),
        { id: 'files', label: '项目文件' },
        { id: 'term', label: '终端' },
        ...(e ? [{ id: 'close', label: '关闭会话', danger: true }] : []),
      ],
    });
    if (!r) return;
    if (r.id === 'rename') renameConversation(tab);
    if (r.id === 'mute') mute(tab);
    if (r.id === 'files') go('d', `${tab.nodeId}:${tab.cwd}`);
    if (r.id === 'term') openTerminal(tab);
    if (r.id === 'close') closeSession(tab.nodeId, e.session, tab.title);
  }

  function openTerminal(tab) {
    const key = `${tab.nodeId}/${tab.tabId}`;
    if (!tabs.has(key)) tabs.set(key, tab);
    go('t', key);
  }

  $('pRun').addEventListener('click', (ev) => {
    const row = ev.target.closest('[data-key]');
    const e = row && entries.get(row.dataset.key);
    if (!e) return;
    if (ev.target.closest('.m-row-more')) conversationMenu(tabFor(e));
    else openConversation(tabFor(e));
  });

  // On a phone the return key makes a new line; the arrow button sends
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.metaKey && !e.ctrlKey && e.target.classList && e.target.classList.contains('cc-input')
      && window.matchMedia('(pointer: coarse)').matches) e.stopImmediatePropagation();
  }, true);

  // a file named in the conversation opens on its own screen
  $('stage').addEventListener('click', (ev) => {
    const a = ev.target.closest('[data-file-path]');
    if (!a || !openTab) return;
    ev.preventDefault();
    ev.stopPropagation();
    go('f', `${openTab.nodeId}:${JSON.stringify([a.dataset.filePath, openTab.cwd])}`);
  }, true);

  $('tasks').addEventListener('click', () => window.TaktChat.toggleTasks());
  const menu = $('menu');
  $('more').addEventListener('click', (ev) => {
    ev.stopPropagation();
    const mode = window.TaktChat.getViewMode();
    menu.querySelectorAll('[data-view]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.view === mode)));
    menu.hidden = !menu.hidden;
    $('more').setAttribute('aria-expanded', String(!menu.hidden));
  });
  document.addEventListener('click', () => { menu.hidden = true; });
  menu.addEventListener('click', async (ev) => {
    const b = ev.target.closest('button');
    const tab = openTab;
    if (!b || !tab) return;
    const act = b.dataset.act;
    if (b.dataset.view) window.TaktChat.setViewMode(b.dataset.view);
    if (act === 'find') window.TaktChat.toggleFind();
    if (act === 'expand') window.TaktChat.toggleExpandAll();
    if (act === 'files') go('d', `${tab.nodeId}:${tab.cwd}`);
    if (act === 'term') openTerminal(tab);
    if (act === 'rename') renameConversation(tab);
    if (act === 'mute') mute(tab);
    if (act === 'reload') {
      window.TaktChat.closeTab(tab.tabId);
      window.TaktChat.activateTab(tab);
      noKeyboard();
    }
    if (act === 'close') {
      const e = openEntry();
      if (e && await closeSession(tab.nodeId, e.session, tab.title)) back();
    }
  });

  const P = window.TaktPhone = {
    /** the names or colours of machines, projects or tags changed */
    renderPlaces() { renderRun(); renderHead(); },
    $, esc, api, ago, sheet, toast, theme, store, screens, entries, tabs, STATE, lamp, nameOf, rowHtml,
    go, back, leave, runningOf, tabFor, openConversation, conversationMenu, closeSession, openTerminal, openSocket,
    openTab: () => openTab,
    onStates: null, onPage: null, onRevive: null, onPush: null, reloadTree: null, findNext: '',

    start() {
      window.TaktChat.init({
        mountEl: $('stage'),
        showToast: toast,
        openSocket,
        onTabMetaChange: renderHead,
        onSwitchToTerminal: () => { if (openTab) openTerminal(openTab); },
        getProjectSessions: (t) => (P.sessionsOf ? P.sessionsOf(t) : []),
        onOpenSession: (s) => openConversation(P.tabForSession(s)),
        onTasksChange: ({ count, any, shown: on }) => {
          $('tasks').disabled = !any;
          $('tasks').classList.toggle('is-on', on);
          $('tasksN').hidden = !count;
          $('tasksN').textContent = String(count);
        },
      });
      connect();
      const last = store.get('states', []);
      if (last.length) {
        last.forEach((e) => entries.set(e.key, e));
        net('正在更新…');
        renderRun();
      }
      P.push.start(() => { renderRun(); if (P.onPush) P.onPush(); });
      warm();
      route();
      setInterval(renderRun, 60000); // the "5 分钟" column
      if ('serviceWorker' in navigator) {
        const at = Date.now();
        navigator.serviceWorker.register('/sw.js').catch(() => {});
        // a newer version arrived right after opening: show it, unless something is already open
        navigator.serviceWorker.addEventListener('message', (e) => {
          if (e.data === 'new-version' && Date.now() - at < 15000 && shown === 'p' && $('sheet').hidden) location.reload();
        });
      }
    },
  };
})();
