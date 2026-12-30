// Home screen pages of the phone: all conversations, projects to browse, machines and usage
(function () {
  'use strict';

  const P = window.TaktPhone;
  const { $, esc, api, sheet, toast, store } = P;

  // ---- projects and conversations (the sidebar of the workbench) ----
  let tree = store.get('tree', { folders: [], nodes: [], tags: [], projectTags: {} });
  let treeAt = 0;
  let loading = null;
  let query = '';
  const opened = new Set(); // projects shown with all their conversations
  const SHOWN = 5;

  function slim(d) {
    return {
      nodes: d.nodes.filter((n) => n.enabled !== false).map((n) => ({ id: n.id, badge: n.badge || n.id, name: n.name || '', color: n.color || '', online: n.online, root: n.remoteWorkDir })),
      tags: d.tags || [],
      projectTags: d.projectTags || {},
      folders: d.folders.map((f) => ({
        key: f.key,
        path: f.path,
        name: f.name,
        nodeId: f.nodeId,
        badge: f.nodeBadge,
        sessions: (f.sessions || []).map((s) => ({ id: s.id, title: s.title, at: s.updatedAt, cwd: s.cwd || f.path, disk: s.existsOnDisk !== false })),
      })),
    };
  }
  function loadTree(sync) {
    if (!loading) {
      loading = api(`/api/tree${sync ? '?sync=1' : ''}`).then((d) => {
        tree = slim(d);
        treeAt = Date.now();
        store.set('tree', tree);
        renderAll();
        renderFiles();
        P.renderPlaces();
      }).catch((e) => { if (!tree.folders.length) toast(e.message); }).finally(() => { loading = null; });
    }
    return loading;
  }
  P.reloadTree = () => loadTree(false);
  P.sessionsOf = (t) => {
    const f = tree.folders.find((x) => x.nodeId === t.nodeId && x.path === t.cwd);
    return f ? f.sessions.filter((s) => s.id !== t.sessionId).slice(0, 8).map((s) => ({ ...s, updatedAt: s.at, nodeId: f.nodeId })) : [];
  };

  function tabForSession(s) {
    const e = P.runningOf(s.nodeId, s.id, '');
    return e ? P.tabFor(e) : { tabId: s.id, sessionId: s.id, nodeId: s.nodeId, cwd: s.cwd, title: s.title, resume: s.disk !== false };
  }
  P.tabForSession = tabForSession;

  const tagOf = (f) => {
    const v = tree.projectTags[f.key];
    const id = typeof v === 'string' ? v : (v && (v.id || v.tagId)) || '';
    return tree.tags.some((t) => t.id === id) ? id : '';
  };
  const many = () => tree.nodes.length > 1;

  // ---- machines and tags look the same everywhere: a bar in the machine's colour, a tag in its own ----
  const nodeColor = (id) => window.TaktColors.node(id, (tree.nodes.find((n) => n.id === id) || {}).color);
  const nodeMark = (id, badge) => `<i class="m-node" style="--c:${esc(nodeColor(id))}">${esc(badge || (tree.nodes.find((n) => n.id === id) || {}).badge || id)}</i>`;
  const tagMark = (id) => {
    const t = tree.tags.find((x) => x.id === id);
    return t ? `<i class="m-tag" style="--c:${window.TaktColors.tag(t)}">${esc(t.name)}</i>` : '';
  };
  P.nodeMark = (id) => (many() ? nodeMark(id) : '');
  /** Machine, project and tag of a folder */
  P.whereHtml = (nodeId, cwd, badge) => {
    let f = null;
    for (const x of tree.folders) if (x.nodeId === nodeId && (cwd === x.path || String(cwd).startsWith(`${x.path}/`)) && (!f || x.path.length > f.path.length)) f = x;
    const tag = f ? tagOf(f) : '';
    return [nodeMark(nodeId, badge), esc(f ? f.name : P.nameOf(cwd))].filter(Boolean).join(' · ') + tagMark(tag);
  };

  // ---- the list: by machine, by tag or by time ----
  const VIEWS = { node: '按机器', tag: '按标签', time: '按时间' };
  let view = store.get('view', '');
  let only = { node: '', tag: '', ...store.get('only', {}) }; // tag '-': projects without one
  const shut = new Set(store.get('shut', [])); // closed sections and projects
  let recent = 60; // conversations shown by time
  const passes = (f) => (!only.node || only.node === f.nodeId) && (!only.tag || only.tag === (tagOf(f) || '-'));
  const chevron = '<svg viewBox="0 0 24 24"><path d="M7 10l5 5 5-5"/></svg>';
  const more = '<svg viewBox="0 0 24 24"><path d="M6 12h.01M12 12h.01M18 12h.01"/></svg>';
  const latest = (list) => Math.max(0, ...list.map((s) => s.at || 0));

  function renderFilters() {
    if (!tree.nodes.some((n) => n.id === only.node)) only.node = '';
    if (only.tag !== '-' && !tree.tags.some((t) => t.id === only.tag)) only.tag = '';
    const views = Object.keys(VIEWS).filter((v) => (v !== 'node' || many()) && (v !== 'tag' || tree.tags.length));
    if (!views.includes(view)) view = views[0];
    $('views').hidden = views.length < 2;
    $('views').innerHTML = views.map((v) => `<button type="button" data-view-to="${v}" aria-pressed="${v === view}">${VIEWS[v]}</button>`).join('');
    const chip = (kind, id, mark) => `<button type="button" data-only="${kind}" data-id="${esc(id)}" aria-pressed="${only[kind] === id}">${mark}</button>`;
    const chips = [
      ...(many() ? tree.nodes.map((n) => chip('node', n.id, nodeMark(n.id))) : []),
      ...tree.tags.map((t) => chip('tag', t.id, `<i class="m-dot" style="--c:${window.TaktColors.tag(t)}"></i>${esc(t.name)}`)),
      ...(tree.tags.length && tree.folders.some((f) => !tagOf(f)) ? [chip('tag', '-', '未分类')] : []),
    ];
    $('chips').hidden = !chips.length;
    $('chips').innerHTML = `<button type="button" data-only="" aria-pressed="${!only.node && !only.tag}">全部</button>${chips.join('')}`;
  }

  function sessionRow(s, f, where) {
    const e = P.runningOf(f.nodeId, s.id, '');
    return P.rowHtml({ key: `${f.key}|${s.id}`, state: e ? P.lamp(e) : 'ended', title: s.title, time: P.ago(s.at), small: e ? [P.STATE[P.lamp(e)]] : [], where });
  }
  function projectHtml({ f, list }, q) {
    const closed = !q && shut.has(f.key);
    const all = q || opened.has(f.key);
    return `<section class="m-proj${closed ? ' is-shut' : ''}" data-proj="${esc(f.key)}">
      <header><button type="button" class="m-fold" data-fold="${esc(f.key)}" aria-expanded="${!closed}">${chevron}<b>${esc(f.name)}</b>${view === 'tag' ? (many() ? nodeMark(f.nodeId) : '') : tagMark(tagOf(f))}<small>${list.length || ''}</small></button>
        <button type="button" class="m-row-more" data-proj-menu aria-label="项目操作">${more}</button></header>
      ${closed ? '' : `${(all ? list.slice(0, 200) : list.slice(0, SHOWN)).map((s) => sessionRow(s, f)).join('')}
      ${!all && list.length > SHOWN ? `<button type="button" class="m-link" data-all>另外 ${list.length - SHOWN} 个对话</button>` : ''}`}
    </section>`;
  }
  function sectionHtml({ id, color, name, note, off, menu }, found, q) {
    const closed = !q && shut.has(id);
    const n = found.reduce((sum, x) => sum + x.list.length, 0);
    return `<section class="m-sec${off ? ' is-off' : ''}" style="--c:${esc(color)}">
      <header><button type="button" class="m-fold" data-fold="${esc(id)}" aria-expanded="${!closed}">${chevron}<b>${esc(name)}</b><span>${esc(note || '')}</span><small>${off ? '离线 · ' : ''}${n}</small></button>
        ${menu ? `<button type="button" class="m-row-more" data-tag-menu="${esc(menu)}" aria-label="标签操作">${more}</button>` : ''}</header>
      ${closed ? '' : found.map((x) => projectHtml(x, q)).join('')}
    </section>`;
  }
  function byTime(found) {
    const list = found.flatMap(({ f, list: l }) => l.map((s) => ({ s, f }))).sort((a, b) => (b.s.at || 0) - (a.s.at || 0));
    const today = new Date().setHours(0, 0, 0, 0);
    const day = (t) => (t >= today ? '今天' : t >= today - 86400000 ? '昨天' : t >= today - 6 * 86400000 ? '最近 7 天' : '更早');
    let last = '';
    return list.slice(0, recent).map(({ s, f }) => {
      const d = day(s.at || 0);
      const head = d === last ? '' : `<div class="m-group"><span>${d}</span></div>`;
      last = d;
      return head + sessionRow(s, f, P.whereHtml(f.nodeId, f.path));
    }).join('') + (list.length > recent ? `<button type="button" class="m-link" data-more>再显示 ${Math.min(100, list.length - recent)} 个</button>` : '');
  }

  function renderAll() {
    renderFilters();
    const q = query.trim().toLowerCase();
    const found = tree.folders.filter(passes).map((f) => ({
      f,
      list: q && !f.name.toLowerCase().includes(q) ? f.sessions.filter((s) => String(s.title || '').toLowerCase().includes(q)) : f.sessions,
    })).filter(({ f, list }) => list.length || (!q && tagOf(f))).sort((a, b) => latest(b.list) - latest(a.list));
    let html = '';
    if (view === 'time') html = byTime(found);
    else {
      const sections = view === 'tag'
        ? [...tree.tags.map((t) => ({ id: `t:${t.id}`, color: window.TaktColors.tag(t), name: t.name, menu: t.id, mine: (f) => tagOf(f) === t.id })), { id: 't:-', color: 'transparent', name: '未分类', mine: (f) => !tagOf(f) }]
        : tree.nodes.map((n) => ({ id: `n:${n.id}`, color: nodeColor(n.id), name: n.badge, note: n.name === n.badge ? '' : n.name, off: n.online === false, mine: (f) => f.nodeId === n.id }));
      html = sections.map((sec) => {
        const mine = found.filter((x) => sec.mine(x.f));
        if (!mine.length) return '';
        return many() || view === 'tag' ? sectionHtml(sec, mine, q) : mine.map((x) => projectHtml(x, q)).join('');
      }).join('');
    }
    const talk = q ? saidHtml() : '';
    $('all').innerHTML = html + talk || `<p class="m-empty">${q || only.node || only.tag ? '没有找到' : loading ? '正在读取…' : '还没有对话。'}</p>`;
  }

  // what was said, below the matches in names (chat/search.js)
  const said = window.TaktChatSearch.create({ fetchJson: (url) => api(url), onChange: () => renderAll() });
  function saidHit(nodeId, id) {
    for (const f of tree.folders) {
      if (f.nodeId !== nodeId) continue;
      const s = f.sessions.find((x) => x.id === id);
      if (s) return { f, s };
    }
    return null;
  }
  function saidHtml() {
    const rows = said.hits.map((h) => ({ h, at: saidHit(h.nodeId, h.id) })).filter((x) => x.at && passes(x.at.f));
    if (!rows.length && !said.busy && !said.note) return '';
    return `<div class="m-group"><span>聊过的内容</span><span>${esc([said.busy ? '正在搜索' : '', said.note].filter(Boolean).join(' · '))}</span></div>${rows.map(({ h, at }) =>
      `<button type="button" class="m-said" data-said="${esc(`${h.nodeId}|${h.id}|${h.word}`)}"><b>${esc(at.s.title || '未命名对话')}</b><time>${h.n > 1 ? `${h.n} 处 · ` : ''}${esc(P.ago(Date.parse(h.ts)))}</time><span>${h.who === 'user' ? '你：' : ''}${window.TaktChatSearch.hitHtml(h)}</span></button>`).join('')}`;
  }

  const folderOf = (el) => tree.folders.find((f) => f.key === el.closest('[data-proj]').dataset.proj);
  $('q').addEventListener('input', () => { query = $('q').value; said.set(query); renderAll(); });
  $('views').addEventListener('click', (ev) => {
    const b = ev.target.closest('[data-view-to]');
    if (!b) return;
    view = b.dataset.viewTo;
    store.set('view', view);
    renderAll();
  });
  $('chips').addEventListener('click', (ev) => {
    const b = ev.target.closest('[data-only]');
    if (!b) return;
    const { only: kind, id } = b.dataset;
    if (kind) only[kind] = only[kind] === id ? '' : id;
    else only = { node: '', tag: '' };
    store.set('only', only);
    const x = $('chips').scrollLeft;
    renderAll();
    $('chips').scrollLeft = x;
  });
  $('all').addEventListener('click', (ev) => {
    const hit = ev.target.closest('[data-said]');
    if (hit) {
      const [nodeId, id] = hit.dataset.said.split('|', 2);
      const at = saidHit(nodeId, id);
      if (!at) return;
      P.openConversation(tabForSession({ ...at.s, nodeId }));
      P.findNext = hit.dataset.said.slice(nodeId.length + id.length + 2);
      return;
    }
    const row = ev.target.closest('[data-key]');
    if (row) {
      const f = folderOf(row);
      const s = f && f.sessions.find((x) => `${f.key}|${x.id}` === row.dataset.key);
      if (!s) return;
      const tab = tabForSession({ ...s, nodeId: f.nodeId });
      if (ev.target.closest('.m-row-more')) P.conversationMenu(tab);
      else P.openConversation(tab);
    } else if (ev.target.closest('[data-all]')) {
      opened.add(folderOf(ev.target).key);
      renderAll();
    } else if (ev.target.closest('[data-proj-menu]')) projectMenu(folderOf(ev.target));
    else if (ev.target.closest('[data-tag-menu]')) editTag(tree.tags.find((t) => t.id === ev.target.closest('[data-tag-menu]').dataset.tagMenu));
    else if (ev.target.closest('[data-more]')) {
      recent += 100;
      renderAll();
    } else if (ev.target.closest('[data-fold]')) {
      const id = ev.target.closest('[data-fold]').dataset.fold;
      if (!shut.delete(id)) shut.add(id);
      store.set('shut', Array.from(shut));
      renderAll();
    }
  });

  /** Name and colour of a tag, new or existing. Resolves to its id */
  async function editTag(t) {
    const names = Object.keys(window.TaktColors.TAGS);
    const r = await sheet({
      title: t ? '编辑标签' : '新建标签',
      fields: [{ id: 'name', label: '名称', value: t && t.name, placeholder: '例如：公司开发' }, { id: 'color', label: '颜色', value: (t && t.color) || names[tree.tags.length % names.length], colors: window.TaktColors.TAGS }],
      ok: t ? '保存' : '新建',
    });
    if (!r || !r.values.name) return '';
    try {
      const d = await api('/api/tags', { method: t ? 'PATCH' : 'POST', body: { ...(t ? { id: t.id } : {}), ...r.values } });
      await loadTree();
      return d.id || '';
    } catch (e) {
      toast(e.message);
      return '';
    }
  }

  const nodeName = (id) => { const n = tree.nodes.find((x) => x.id === id); return n ? [n.badge, n.name === n.badge ? '' : n.name].filter(Boolean).join(' · ') : ''; };
  async function projectMenu(f) {
    const r = await sheet({
      title: f.name,
      note: many() ? nodeName(f.nodeId) : '',
      items: [{ id: 'new', label: '在这里新建对话' }, { id: 'files', label: '项目文件' }, { id: 'tag', label: '标签', mark: tagMark(tagOf(f)) }],
    });
    if (!r) return;
    if (r.id === 'new') newConversation(f);
    if (r.id === 'files') P.go('d', `${f.nodeId}:${f.path}`);
    if (r.id !== 'tag') return;
    const cur = tagOf(f);
    const t = await sheet({ title: '标签', items: [...tree.tags.map((x) => ({ id: x.id, label: x.name, color: window.TaktColors.tag(x), checked: x.id === cur })), { id: '-', label: '不加标签', color: 'transparent', checked: !cur }, { id: '+', label: '新建标签…', color: 'transparent' }] });
    if (!t) return;
    if (t.id === '+') t.id = await editTag(null);
    if (!t.id) return;
    try {
      await api('/api/project-tag', { method: 'PUT', body: { projectKey: f.key, tagId: t.id === '-' ? '' : t.id } });
      loadTree();
    } catch (e) { toast(e.message); }
  }

  // ---- new conversation ----
  async function newConversation(f) {
    const id = crypto.randomUUID();
    const tab = { tabId: id, sessionId: id, nodeId: f.nodeId, cwd: f.path, title: '新对话', resume: false };
    try {
      await api('/api/sessions/register', { method: 'POST', body: { id, nodeId: f.nodeId, cwd: f.path, title: `${f.name.replace(/\s*\(.*?\)\s*/, '')} · 新对话` } });
    } catch (e) {
      toast(e.message);
      return;
    }
    P.openConversation(tab);
    loadTree();
  }
  $('new').addEventListener('click', async () => {
    if (!tree.nodes.length) await loadTree();
    const recent = tree.folders.slice().sort((a, b) => Math.max(0, ...b.sessions.map((s) => s.at || 0)) - Math.max(0, ...a.sessions.map((s) => s.at || 0)));
    const r = await sheet({
      title: '新对话',
      note: '在哪个项目里？',
      items: [{ id: '+', label: '新建项目…' }, ...recent.slice(0, 40).map((f) => ({ id: f.key, label: f.name, mark: tagMark(tagOf(f)) + (many() ? nodeMark(f.nodeId) : '') }))],
    });
    if (!r) return;
    if (r.id !== '+') {
      newConversation(tree.folders.find((f) => f.key === r.id));
      return;
    }
    const p = await sheet({
      title: '新建项目',
      note: '会在机器的工作目录下建一个文件夹。',
      fields: [{ id: 'name', label: '项目名称' }, { id: 'nodeId', label: '机器', value: (tree.nodes[0] || {}).id, options: tree.nodes.map((n) => ({ value: n.id, label: n.badge })) }],
      ok: '新建并开始对话',
    });
    if (!p || !p.values.name) return;
    try {
      const f = await api('/api/projects', { method: 'POST', body: p.values });
      newConversation({ key: f.key, nodeId: f.nodeId, path: f.path, name: f.name });
    } catch (e) { toast(e.message); }
  });

  // ---- files: which project ----
  function renderFiles() {
    const by = tree.nodes.map((n) => [n, tree.folders.filter((f) => f.nodeId === n.id)]);
    $('pFiles').innerHTML = by.map(([n, list]) => `<section class="m-sec${n.online === false ? ' is-off' : ''}" style="--c:${esc(nodeColor(n.id))}">
      <header><div class="m-fold"><b>${esc(n.badge)}</b><span>${esc(n.name === n.badge ? '' : n.name)}</span><small>${n.online === false ? '离线' : ''}</small></div></header>
      ${[{ path: n.root, name: '工作目录', nodeId: n.id }, ...list.filter((f) => f.path !== n.root)].map((f) => `<button type="button" class="m-item" data-dir="${esc(`${f.nodeId}:${f.path}`)}"><svg viewBox="0 0 24 24"><path d="M3.5 6.5a2 2 0 0 1 2-2h4l2 2.5h7a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"/></svg><b>${esc(f.name)} ${f.key ? tagMark(tagOf(f)) : ''}</b><small>${esc(f.path)}</small></button>`).join('')}</section>`).join('')
      || '<p class="m-empty">正在读取…</p>';
  }
  $('pFiles').addEventListener('click', (ev) => {
    const b = ev.target.closest('[data-dir]');
    if (b) P.go('d', b.dataset.dir);
  });

  // ---- usage ----
  let usage = store.get('usage', { accounts: [], unavailable: [], pending: [] });
  let usageTimer = 0;
  const win = (a, k) => (a.windows || []).find((w) => w.key === k || w.id === k) || null;
  const remaining = (w) => (w && Number.isFinite(Number(w.pct)) ? Math.max(0, Math.min(100, Math.round(100 - Number(w.pct)))) : null);
  function resetIn(w) {
    const t = w.resetsAt ? Date.parse(w.resetsAt) : NaN;
    if (!Number.isFinite(t)) return w.resetsText ? `${w.resetsText} 重置` : '';
    const mins = Math.max(0, Math.round((t - Date.now()) / 60000));
    return mins < 60 ? `${mins} 分钟后重置` : mins < 1440 ? `${Math.floor(mins / 60)} 小时 ${mins % 60} 分后重置` : `${Math.floor(mins / 1440)} 天 ${Math.floor(mins / 60) % 24} 小时后重置`;
  }
  // the composer shows the limits of the account the machine is signed in to
  window.TaktUsage = {
    forNode(nodeId) {
      const a = usage.accounts.find((x) => x.nodes.some((n) => n.id === nodeId));
      if (!a || !a.windows.length) return null;
      const pick = (k) => { const w = win(a, k); return w ? { pct: w.pct, resetsAt: w.resetsAt || '', resetsText: w.resetsText || '' } : null; };
      return { fiveHour: pick('session'), week: pick('week'), weekOpus: pick('week_opus'), fetchedAt: a.fetchedAt, plan: a.plan, source: 'usage' };
    },
    open() { P.go('p', 'nodes'); },
  };
  async function loadUsage(refresh) {
    clearTimeout(usageTimer);
    if (document.visibilityState !== 'visible') return;
    try {
      usage = { accounts: [], unavailable: [], pending: [], ...await api(refresh ? '/api/usage/refresh' : '/api/usage', refresh ? { method: 'POST' } : {}) };
      store.set('usage', usage);
      window.TaktChat.rerender();
      renderNodes();
    } catch (e) { if (refresh) toast(e.message); }
    const busy = refresh || usage.pending.length || usage.accounts.some((a) => a.running);
    usageTimer = setTimeout(loadUsage, busy ? 3000 : 60000);
  }
  function usageHtml() {
    const rows = [['session', '5 小时'], ['week', '1 周'], ['week_opus', '1 周 · Opus'], ['week_sonnet', '1 周 · Sonnet']];
    const cards = usage.accounts.map((a) => `<div class="m-card"><header><b>${esc((a.email || '').split('@')[0] || a.name || 'Claude')}</b><span>${esc(a.plan || '')}</span></header>
      <div class="m-marks">${a.nodes.map((n) => nodeMark(n.id, n.badge)).join('')}</div>
      ${rows.map(([k, name]) => {
        const w = win(a, k);
        const left = remaining(w);
        return left === null ? '' : `<div class="m-meter${left <= 10 ? ' is-low' : ''}"><span>${name}</span><b>剩 ${left}%</b><i><u style="width:${left}%"></u></i><small>${esc(resetIn(w))}</small></div>`;
      }).join('') || '<small>还没有读到用量</small>'}
      ${a.error ? `<small class="is-bad">${esc(a.error)}</small>` : ''}</div>`).join('');
    const busy = usage.pending.length || usage.accounts.some((a) => a.running);
    return `<div class="m-group"><span>用量</span><button type="button" class="m-link" data-act="usage"${busy ? ' disabled' : ''}>${busy ? '正在读取…' : '刷新'}</button></div>${cards}
      ${(usage.unavailable || []).map((u) => `<p class="m-note">${esc(u.badge)}：${esc(u.error || '没有读到用量')}</p>`).join('')}`;
  }

  // ---- machines ----
  const IDLE = { '2h': '空闲 2 小时', '6h': '空闲 6 小时', '12h': '空闲 12 小时', '24h': '空闲 1 天', '3d': '空闲 3 天', off: '不自动关闭' };
  let status = null;
  let health = new Map(); // node id -> summary
  const details = new Map(); // node id -> its sessions, once opened
  const gb = (kb) => (kb >= 1048576 ? `${(kb / 1048576).toFixed(1)} GB` : `${Math.round(kb / 1024)} MB`);

  async function loadNodes() {
    try {
      const [s, h] = await Promise.all([api('/api/status'), api('/api/sessions-health')]);
      status = s;
      health = new Map(h.nodes.map((n) => [n.id, n]));
      renderNodes();
    } catch (e) { toast(e.message); }
  }
  async function loadDetail(id, refresh) {
    try {
      details.set(id, await api(`/api/nodes/${encodeURIComponent(id)}/sessions-health${refresh ? '?refresh=1' : ''}`));
      renderNodes();
    } catch (e) { toast(e.message); }
  }

  function nodeHtml(n) {
    const s = (status && status.nodesStatus[n.id]) || {};
    const h = health.get(n.id) || {};
    const route = status && status.routes && status.routes[n.id];
    const d = details.get(n.id);
    const mem = h.mem && h.mem.totalKb ? `内存剩 ${gb(h.mem.availableKb)} / ${gb(h.mem.totalKb)}` : '';
    const tunnel = !s.online ? '' : s.healing ? 'Mac 工具正在修复' : s.tunnel === 'ok' || s.mcpOk === true ? 'Mac 工具正常' : s.tunnel && s.tunnel !== 'unknown' ? 'Mac 工具没有连上' : '';
    return `<div class="m-card m-card--node" data-node="${esc(n.id)}" style="--c:${esc(nodeColor(n.id))}">
      <header><span class="m-lamp is-${!status ? 'unknown' : s.online ? 'done' : 'offline'}"></span><b>${nodeMark(n.id)}</b><span>${esc(!status ? '' : s.online ? (route && route.label) || '在线' : '离线')}</span></header>
      <small${h.mem && h.mem.low ? ' class="is-bad"' : ''}>${esc([mem, tunnel, h.sessionCount !== undefined ? `${h.sessionCount} 个会话` : ''].filter(Boolean).join(' · '))}</small>
      <div class="m-card-acts"><button type="button" class="m-link" data-act="sessions">${d ? '收起会话' : '查看会话'}</button>
        ${s.needsHeal ? '<button type="button" class="m-link" data-act="heal">修复 Mac 工具</button>' : ''}
        <button type="button" class="m-link" data-act="idle">${esc(IDLE[h.autoClose] ? (h.autoClose === 'off' ? IDLE.off : `${IDLE[h.autoClose]}后关闭`) : '自动关闭')}</button></div>
      ${d ? (d.sessions || []).map((x) => `<div class="m-sess" data-session="${esc(x.name)}"><b>${esc(x.title || P.nameOf(x.cwd) || x.name)}</b><small>${esc([x.busy ? '执行中' : x.hasClaude ? '空闲' : '只有终端', x.rssKb ? gb(x.rssKb) : ''].filter(Boolean).join(' · '))}</small><button type="button" class="m-link is-danger" data-act="kill">关闭</button></div>`).join('') || '<small>没有会话</small>' : ''}
    </div>`;
  }
  // Where the phone enters Cloudflare, and how long a trip takes to there and on to the computer
  const ENTRY = { ICN: '首尔', NRT: '东京', KIX: '大阪', HKG: '香港', TPE: '台北', SIN: '新加坡', LAX: '洛杉矶', SJC: '圣何塞', SEA: '西雅图', AMS: '阿姆斯特丹', FRA: '法兰克福', LHR: '伦敦' };
  let line = '';
  async function trip(url) {
    let best = Infinity;
    let text = '';
    for (let i = 0; i < 4; i++) {
      const t0 = performance.now();
      const r = await fetch(url, { cache: 'no-store' });
      text = await r.text();
      if (!r.ok) return null;
      if (i) best = Math.min(best, performance.now() - t0); // the first may still be connecting
    }
    return { ms: Math.round(best), text };
  }
  async function measureLine() {
    try {
      const entry = await trip('/cdn-cgi/trace');
      const whole = await trip('/sw.js');
      const colo = ((entry && entry.text.match(/^colo=([A-Z]{3})$/m)) || [])[1];
      if (!whole) return;
      line = `${colo ? `经${ENTRY[colo] || ` ${colo} `}，到那里 ${entry.ms} 毫秒，` : ''}到 TAKT ${whole.ms} 毫秒`;
    } catch {
      line = '';
    }
    const el = document.getElementById('line');
    if (el) el.textContent = line && `线路：${line}`;
  }

  // only where TAKT runs on a server: the computers that bring their tools along
  function computersHtml() {
    const list = (status && status.computers) || [];
    if (!list.length) return '';
    return `<div class="m-group"><span>电脑</span></div>${list.map((c) => `<div class="m-card"><header><span class="m-lamp is-${c.online ? 'done' : 'offline'}"></span><b>${esc(c.name)}</b><span>${c.online ? '在线' : '离线'}</span></header>
      <small>${c.online ? (c.tools ? 'Mac 工具可用' : 'Mac 工具没有运行') : 'Mac 工具和文件同步暂停，其他功能照常'}</small></div>`).join('')}`;
  }

  function renderNodes() {
    if ($('pNodes').hidden) return;
    const t = store.get('theme', 'auto');
    $('pNodes').innerHTML = `${usageHtml()}
      <div class="m-group"><span>机器</span><button type="button" class="m-link" data-act="nodes">刷新</button></div>
      ${tree.nodes.map(nodeHtml).join('')}${computersHtml()}
      <div class="m-group"><span>这台手机</span></div>
      <div class="m-card"><div class="m-seg" role="group" aria-label="外观">${[['auto', '跟随系统'], ['light', '浅色'], ['dark', '深色']].map(([k, name]) => `<button type="button" data-theme-to="${k}" aria-pressed="${k === t}">${name}</button>`).join('')}</div>
        ${P.push.cardHtml()}
        <small id="line">${line && `线路：${line}`}</small>
        <div class="m-card-acts"><button type="button" class="m-link" data-act="line">测线路</button><button type="button" class="m-link" data-act="pair">配对新设备</button><button type="button" class="m-link is-danger" data-act="logout">退出这台设备</button></div></div>`;
  }
  $('pNodes').addEventListener('click', async (ev) => {
    const b = ev.target.closest('button');
    if (!b) return;
    if (b.dataset.themeTo) {
      P.theme(b.dataset.themeTo);
      renderNodes();
      return;
    }
    const act = b.dataset.act;
    const card = b.closest('[data-node]');
    const id = card && card.dataset.node;
    if (act === 'line') { toast('正在测…'); measureLine(); }
    if (act === 'usage') loadUsage(true);
    if (act === 'nodes') { loadNodes(); for (const k of details.keys()) loadDetail(k, true); }
    if (act === 'sessions') {
      if (details.delete(id)) renderNodes();
      else loadDetail(id);
    }
    if (act === 'kill') {
      const name = b.closest('[data-session]').dataset.session;
      const s = details.get(id).sessions.find((x) => x.name === name);
      if (await P.closeSession(id, name, s && s.title)) { loadDetail(id, true); loadNodes(); }
    }
    if (act === 'heal') {
      toast('正在修复，最多半分钟…');
      try { status = await api(`/api/heal?nodes=${encodeURIComponent(id)}`, { method: 'POST' }); renderNodes(); } catch (e) { toast(e.message); }
    }
    if (act === 'idle') {
      const cur = (health.get(id) || {}).autoClose;
      const r = await sheet({ title: '自动关闭空闲的会话', note: '正在执行、在等你确认或在电脑上开着的不会被关。关闭的对话之后可以接着聊。', items: Object.entries(IDLE).map(([k, label]) => ({ id: k, label, checked: k === cur })) });
      if (!r) return;
      try { await api(`/api/nodes/${encodeURIComponent(id)}/sessions-settings`, { method: 'POST', body: { autoClose: r.id } }); loadNodes(); } catch (e) { toast(e.message); }
    }
    if (act === 'pair') {
      try {
        const r = await api('/pair-code', { method: 'POST' });
        const pick = await sheet({ title: `配对码 ${r.code}`, note: `5 分钟内有效，只能用一次。在新设备上打开 ${r.host}，输入它。`, items: [{ id: 'copy', label: '复制配对码' }] });
        if (pick) navigator.clipboard.writeText(r.code).then(() => toast('已复制'), () => toast('没能复制，请手动输入'));
      } catch (e) { toast(e.message); }
    }
    if (act === 'logout') {
      const r = await sheet({ title: '退出这台设备？', note: '之后要重新配对才能用。', items: [{ id: 'yes', label: '退出', danger: true }] });
      if (!r) return;
      await fetch('/logout', { method: 'POST' }).catch(() => {});
      P.leave();
    }
  });

  P.onPage = (page) => {
    if (page === 'all') renderAll();
    if (page === 'files') renderFiles();
    if (page === 'nodes') { renderNodes(); loadNodes(); }
    if (page !== 'run' && Date.now() - treeAt > 15000) loadTree();
  };
  P.onStates = () => { if (!$('pAll').hidden) renderAll(); };
  P.onPush = () => renderNodes();
  P.onRevive = () => { loadUsage(); if (!$('home').hidden) loadTree(); };
  // after the first screen is up, so these do not slow it down
  P.later = () => { loadTree(); loadUsage(); };
})();
