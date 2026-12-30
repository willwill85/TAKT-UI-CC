// Files on the phone: one folder at a time, and a file as text, page, picture or download
(function () {
  'use strict';

  const P = window.TaktPhone;
  const { $, esc, api, sheet, toast } = P;
  const ICON = {
    dir: '<svg viewBox="0 0 24 24"><path d="M3.5 6.5a2 2 0 0 1 2-2h4l2 2.5h7a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"/></svg>',
    file: '<svg viewBox="0 0 24 24"><path d="M7 3.5h7l4.5 4.5V19a1.5 1.5 0 0 1-1.5 1.5H7A1.5 1.5 0 0 1 5.5 19V5A1.5 1.5 0 0 1 7 3.5z"/><path d="M13.5 3.5v5h5"/></svg>',
  };
  const size = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n || 0} B`);
  const split = (v) => [v.slice(0, v.indexOf(':')), v.slice(v.indexOf(':') + 1)];
  let dir = null; // { nodeId, path }
  let shownFile = null; // the answer of /api/file-content

  async function showDir(value) {
    const [nodeId, path] = split(value);
    const same = dir && dir.nodeId === nodeId && dir.path === path;
    dir = { nodeId, path };
    $('dirName').textContent = P.nameOf(path) || path;
    const at = dir;
    const where = (text) => { $('dirPath').innerHTML = `${P.nodeMark(nodeId)} ${esc(text)}`; };
    where(path);
    if (!same) $('dirRows').innerHTML = '<p class="m-empty">正在读取…</p>';
    try {
      const d = await api(`/api/files?${new URLSearchParams({ nodeId, cwd: path, depth: '1' })}`);
      if (dir !== at) return;
      // a folder outside the synced work folder has no copy on the computer: the workbench answers with the work folder
      if (d.remoteRoot && d.remoteRoot !== path) where(`${d.remoteRoot}（${path} 不在同步目录里）`);
      $('dirRows').innerHTML = d.items.map((it) => `<button type="button" class="m-item" data-type="${it.type}" data-path="${esc(it.remotePath)}">${ICON[it.type]}<b>${esc(it.name)}</b><small>${esc([it.type === 'file' ? size(it.size) : '', P.ago(it.mtime)].filter(Boolean).join(' · '))}</small></button>`).join('')
        || '<p class="m-empty">空文件夹</p>';
    } catch (e) {
      if (dir === at) $('dirRows').innerHTML = `<p class="m-empty">${esc(e.message)}</p>`;
    }
  }
  $('dirRows').addEventListener('click', (ev) => {
    const b = ev.target.closest('[data-path]');
    if (!b) return;
    if (b.dataset.type === 'dir') P.go('d', `${dir.nodeId}:${b.dataset.path}`);
    else P.go('f', `${dir.nodeId}:${JSON.stringify([b.dataset.path, dir.path])}`);
  });

  $('dirAdd').addEventListener('click', async () => {
    const r = await sheet({ title: P.nameOf(dir.path) || dir.path, items: [{ id: 'up', label: '上传文件' }, { id: 'mk', label: '新建文件夹' }, { id: 'copy', label: '复制路径' }] });
    if (!r) return;
    if (r.id === 'up') $('dirPick').click();
    if (r.id === 'copy') copy(dir.path);
    if (r.id === 'mk') {
      const n = await sheet({ title: '新建文件夹', fields: [{ id: 'name', label: '名称' }], ok: '新建' });
      if (!n || !n.values.name) return;
      try {
        await api('/api/files/mkdir', { method: 'POST', body: { nodeId: dir.nodeId, cwd: dir.path, parentDirPath: dir.path, name: n.values.name } });
        showDir(`${dir.nodeId}:${dir.path}`);
      } catch (e) { toast(e.message); }
    }
  });
  const base64 = (f) => new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).replace(/^[^,]*,/, ''));
    r.onerror = () => reject(new Error('读不出这个文件'));
    r.readAsDataURL(f);
  });
  $('dirPick').addEventListener('change', async () => {
    const to = dir;
    const files = Array.from($('dirPick').files);
    $('dirPick').value = '';
    try {
      const have = new Set(Array.from($('dirRows').querySelectorAll('[data-type="file"]'), (b) => P.nameOf(b.dataset.path)));
      const twice = files.filter((f) => have.has(f.name));
      if (twice.length && !await sheet({ title: '替换已有的文件？', note: twice.map((f) => f.name).join('、'), items: [{ id: 'yes', label: '替换', danger: true }] })) return;
      for (const f of files) {
        if (f.size > 60 * 1048576) throw new Error(`${f.name} 超过 60 MB`);
        toast(`正在上传 ${f.name}…`);
        await api(`/api/files/upload?nodeId=${encodeURIComponent(to.nodeId)}`, { method: 'POST', body: { nodeId: to.nodeId, cwd: to.path, targetDirPath: to.path, fileName: f.name, contentBase64: await base64(f) } });
      }
      toast('已上传');
    } catch (e) { toast(e.message); }
    if (dir === to) showDir(`${to.nodeId}:${to.path}`);
  });

  async function copy(text) {
    try { await navigator.clipboard.writeText(text); toast('已复制'); } catch { toast('复制不了，请长按选择'); }
  }

  // ---- one file ----
  let turn = 0;
  async function showFile(value) {
    const [nodeId, rest] = split(value);
    let path = '';
    let cwd = '';
    try { [path, cwd] = JSON.parse(rest); } catch {}
    const at = ++turn;
    shownFile = null;
    $('fileName').textContent = P.nameOf(path) || path;
    $('filePath').textContent = path;
    const body = $('fileBody');
    body.innerHTML = '<p class="m-empty">正在读取…</p>';
    try {
      const d = await api(`/api/file-content?${new URLSearchParams({ nodeId, path, cwd: cwd || '' })}`);
      if (at !== turn) return;
      if (d.kind === 'directory') {
        history.replaceState(history.state, '', `#d=${encodeURIComponent(`${d.nodeId}:${d.remotePath || path}`)}`);
        window.dispatchEvent(new HashChangeEvent('hashchange'));
        return;
      }
      shownFile = { ...d, raw: `/api/raw-file?${new URLSearchParams({ nodeId: d.nodeId || nodeId, path: d.remotePath || path, cwd: cwd || '' })}` };
      $('fileName').textContent = d.name;
      $('filePath').textContent = d.remotePath || path;
      if (d.kind === 'image') body.innerHTML = `<img src="${esc(shownFile.raw)}" alt="${esc(d.name)}" />`;
      else if (d.kind === 'html') body.innerHTML = `<iframe src="${esc(shownFile.raw)}" sandbox="allow-scripts allow-forms allow-popups allow-modals" title="${esc(d.name)}"></iframe>`;
      else if (d.kind === 'markdown') body.innerHTML = `<div class="m-md cc-chat"><div class="cc-md">${window.TaktChatMarkdown.renderMarkdown(d.content)}</div></div>`;
      else if (d.kind === 'code') {
        body.innerHTML = '<pre></pre>';
        body.firstElementChild.textContent = d.content;
        if (d.lineNum > 1) {
          const lines = d.content.split('\n').length;
          body.scrollTop = Math.max(0, (d.lineNum - 4) / lines * body.scrollHeight);
        }
      } else body.innerHTML = `<p class="m-empty">${esc(d.reason || '不能预览这种文件')}<br><a class="m-btn" href="${esc(shownFile.raw)}&dl=1" download>下载${d.size ? ` ${size(d.size)}` : ''}</a></p>`;
    } catch (e) {
      if (at === turn) body.innerHTML = `<p class="m-empty">${esc(e.message)}</p>`;
    }
  }
  $('fileMore').addEventListener('click', async () => {
    if (!shownFile) return;
    const d = shownFile;
    const place = d.remotePath || d.path;
    const r = await sheet({
      title: d.name,
      items: [
        ...(P.openTab() ? [{ id: 'chat', label: '在对话里提到它' }] : []),
        ...(d.kind === 'code' ? [{ id: 'wrap', label: '换行显示或横向滚动' }] : []),
        ...(d.kind === 'code' || d.kind === 'markdown' ? [{ id: 'all', label: '复制内容' }] : []),
        { id: 'copy', label: '复制路径' },
        { id: 'dl', label: '下载' },
      ],
    });
    if (!r) return;
    if (r.id === 'chat') { P.openConversation(P.openTab()); window.TaktChat.insertText(`${place} `); }
    if (r.id === 'wrap') $('fileBody').classList.toggle('is-wide');
    if (r.id === 'all') copy(d.content);
    if (r.id === 'copy') copy(place);
    if (r.id === 'dl') {
      const a = document.createElement('a');
      a.href = `${d.raw}&dl=1`;
      a.download = d.name;
      a.click();
    }
  });

  P.screens.d = { show: showDir };
  P.screens.f = { show: showFile, hide() { turn += 1; $('fileBody').innerHTML = ''; } };
})();
