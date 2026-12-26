(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const esc = (s) => window.TaktChatMarkdown.escapeHtml(String(s === undefined || s === null ? '' : s));
  const entries = new Map(); // key -> session entry of /api/session-state
  let skew = 0; // this phone's clock minus the workbench's
  let openKey = ''; // the conversation shown
  let openTab = null;
  let stream = null;
  let hiddenAt = 0;
  let toastTimer = 0;

  // ---- look ----
  const light = window.matchMedia('(prefers-color-scheme: light)');
  function theme() {
    document.documentElement.setAttribute('data-theme', light.matches ? 'light' : 'dark');
    document.querySelector('meta[name="theme-color"]').content = light.matches ? '#edf0f4' : '#0d1014';
  }
  light.addEventListener('change', theme);
  theme();
  // iOS lays the keyboard over the page instead of shrinking it
  const vv = window.visualViewport;
  function fit() {
    document.documentElement.style.setProperty('--vvh', `${Math.round(vv.height)}px`);
    if (vv.offsetTop) window.scrollTo(0, 0);
  }
  if (vv) {
    vv.addEventListener('resize', fit);
    vv.addEventListener('scroll', fit);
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

  // ---- list ----
  const STATE = { asking: '等你确认', done: '已完成', working: '执行中', idle: '空闲', offline: '机器离线', unknown: '状态未知', ended: '已结束' };
  function ago(ts) {
    const s = Math.max(0, (Date.now() - skew - Number(ts || 0)) / 1000);
    if (!ts) return '';
    if (s < 60) return '刚刚';
    if (s < 3600) return `${Math.floor(s / 60)} 分钟`;
    if (s < 86400) return `${Math.floor(s / 3600)} 小时`;
    return `${Math.floor(s / 86400)} 天`;
  }
  const lamp = (e) => (STATE[e.dot] ? e.dot : 'unknown');

  function rowHtml(e) {
    const dir = String(e.cwd || '').split('/').filter(Boolean).pop() || '';
    const wait = e.dot === 'asking';
    return `<button type="button" class="m-row${wait ? ' is-wait' : ''}" data-key="${esc(e.key)}">
      <span class="m-lamp is-${lamp(e)}"></span><b>${esc(e.title || '未命名对话')}</b><time>${esc(ago(e.since))}</time>
      <small>${[STATE[lamp(e)], e.nodeBadge, dir].filter(Boolean).map(esc).join(' · ')}</small>
      ${wait && e.ask && e.ask.question ? `<em>${esc(e.ask.question)}</em>` : ''}
    </button>`;
  }

  function renderList() {
    const all = Array.from(entries.values()).filter((e) => (e.conversationId || e.dot === 'asking') && e.dot !== 'exited').sort((a, b) => (b.since || 0) - (a.since || 0));
    const groups = [
      ['需要你', all.filter((e) => e.dot === 'asking').concat(all.filter((e) => e.dot === 'done')), 'is-wait'],
      ['执行中', all.filter((e) => e.dot === 'working'), ''],
      ['空闲', all.filter((e) => !['asking', 'done', 'working'].includes(e.dot)), ''],
    ].filter((g) => g[1].length);
    $('rows').innerHTML = groups.length
      ? groups.map(([name, list, cls]) => `<div class="m-group ${cls}"><span>${name}</span><span>${list.length}</span></div>${list.map(rowHtml).join('')}`).join('')
      : '<p class="m-empty">现在没有运行中的 Claude 会话。<br>在电脑上打开一个对话，它就会出现在这里。</p>';
    const need = groups[0] && groups[0][0] === '需要你' ? groups[0][1].length : 0;
    document.title = need ? `(${need}) TAKT` : 'TAKT';
  }

  function renderHead() {
    const e = entries.get(openKey);
    if (!openTab) return;
    const c = openTab.chat || {};
    const state = c.connected === false ? '' : e ? lamp(e) : 'ended';
    $('title').textContent = (e && e.title) || openTab.title || '对话';
    const sub = $('sub');
    sub.className = state ? `is-${state}` : '';
    sub.textContent = [state ? STATE[state] : '正在连接…', e && e.nodeBadge].filter(Boolean).join(' · ');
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
      renderList();
      renderHead();
      route();
    });
    stream.addEventListener('change', (ev) => {
      const d = JSON.parse(ev.data);
      (d.removed || []).forEach((k) => entries.delete(typeof k === 'string' ? k : k.key));
      (d.upserts || []).forEach((e) => entries.set(e.key, e));
      renderList();
      renderHead();
    });
    stream.onerror = () => {
      net('连接中断，正在重连…', true);
      // signed out on the computer: back to the pairing page
      fetch('/api/session-state', { cache: 'no-store' }).then((r) => {
        if (r.status === 401) location.replace('/');
        else if (stream && stream.readyState === EventSource.CLOSED) setTimeout(connect, 3000);
      }).catch(() => { if (stream && stream.readyState === EventSource.CLOSED) setTimeout(connect, 5000); });
    };
  }

  // ---- one conversation ----
  // the tab open on the computer, else an id that leads to the same tmux session (takt_<id, 28 characters>)
  function tabIdOf(e) {
    if (e.tabIds && e.tabIds[0]) return e.tabIds[0];
    const own = `takt_${e.conversationId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 28)}`;
    return own === e.session ? e.conversationId : e.session.replace(/^takt_/, '');
  }
  function tabFor(e) {
    const tabId = tabIdOf(e);
    return { tabId, sessionId: e.conversationId || tabId, nodeId: e.nodeId, cwd: e.cwd, title: e.title, resume: true };
  }

  function show(e) {
    openKey = e.key;
    openTab = tabFor(e);
    $('list').hidden = true;
    $('chat').hidden = false;
    renderHead();
    window.TaktChat.activateTab(openTab);
    noKeyboard();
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

  function hide() {
    if (!openTab) return;
    window.TaktChat.deactivate();
    window.TaktChat.closeTab(openTab.tabId);
    openKey = '';
    openTab = null;
    $('menu').hidden = true;
    $('chat').hidden = true;
    $('list').hidden = false;
    focusReport();
  }

  // #c=<key>: the phone's back gesture leaves the conversation
  function route() {
    const m = /^#c=(.+)$/.exec(location.hash);
    const key = m ? decodeURIComponent(m[1]) : '';
    if (key === openKey) return;
    if (openKey) hide();
    if (!key) return;
    const e = entries.get(key);
    if (e) show(e);
    else if (entries.size) history.replaceState(null, '', '/');
  }
  window.addEventListener('hashchange', route);

  // what this phone looks at: clears "done", keeps notifications quiet, keeps conversations read ahead
  let clientId = '';
  try { clientId = localStorage.getItem('takt.m.client') || ''; } catch {}
  if (!clientId) {
    clientId = 'phone-' + Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, '0')).join('');
    try { localStorage.setItem('takt.m.client', clientId); } catch {}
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

  document.addEventListener('visibilitychange', () => {
    focusReport();
    if (document.visibilityState !== 'visible') {
      hiddenAt = Date.now();
      return;
    }
    // connections of a page that was in the background are often dead without saying so
    if (hiddenAt && Date.now() - hiddenAt > 20000) {
      connect();
      if (openTab && !(document.querySelector('.cc-input') || {}).value) reopen();
    }
  });

  function reopen() {
    const tab = openTab;
    window.TaktChat.closeTab(tab.tabId);
    window.TaktChat.activateTab(tab);
    noKeyboard();
  }

  window.TaktChat.init({
    mountEl: $('stage'),
    showToast: toast,
    onTabMetaChange: renderHead,
    onSwitchToTerminal: () => toast('终端只能在电脑上打开'),
    onTasksChange: ({ count, any, shown }) => {
      $('tasks').disabled = !any;
      $('tasks').classList.toggle('is-on', shown);
      $('tasksN').hidden = !count;
      $('tasksN').textContent = String(count);
    },
  });

  // On a phone the return key makes a new line; the arrow button sends
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.metaKey && !e.ctrlKey && e.target.classList && e.target.classList.contains('cc-input')
      && window.matchMedia('(pointer: coarse)').matches) e.stopImmediatePropagation();
  }, true);

  $('rows').addEventListener('click', (ev) => {
    const b = ev.target.closest('[data-key]');
    if (b) location.hash = `c=${encodeURIComponent(b.dataset.key)}`;
  });
  $('back').addEventListener('click', () => {
    history.replaceState(null, '', '/');
    route();
  });
  $('tasks').addEventListener('click', () => window.TaktChat.toggleTasks());
  const menu = $('menu');
  function syncMenu() {
    const mode = window.TaktChat.getViewMode();
    menu.querySelectorAll('[data-view]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.view === mode)));
  }
  $('more').addEventListener('click', (ev) => {
    ev.stopPropagation();
    syncMenu();
    menu.hidden = !menu.hidden;
    $('more').setAttribute('aria-expanded', String(!menu.hidden));
  });
  document.addEventListener('click', () => { menu.hidden = true; });
  menu.addEventListener('click', async (ev) => {
    const b = ev.target.closest('button');
    if (!b) return;
    if (b.dataset.view) window.TaktChat.setViewMode(b.dataset.view);
    if (b.dataset.act === 'reload') reopen();
    if (b.dataset.act === 'logout') {
      await fetch('/logout', { method: 'POST' }).catch(() => {});
      location.replace('/');
    }
  });

  setInterval(renderList, 60000); // the "5 分钟" column
  connect();
})();
