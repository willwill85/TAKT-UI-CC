(function () {
  'use strict';

  const FALLBACK_COMMANDS = [
    { name: 'clear', description: '清空当前对话上下文（开始新会话）' },
    { name: 'compact', description: '压缩对话上下文，节省 Token' },
    { name: 'resume', description: '恢复历史会话' },
    { name: 'model', description: '切换模型' },
    { name: 'effort', description: '调整思考强度' },
    { name: 'status', description: '查看会话与账户状态' },
    { name: 'cost', description: '查看本次会话的 Token 与费用' },
    { name: 'context', description: '查看上下文占用' },
    { name: 'diff', description: '查看未提交的 Git 变更' },
    { name: 'review', description: '审查当前代码变更' },
    { name: 'init', description: '为项目生成 / 更新 CLAUDE.md' },
    { name: 'memory', description: '编辑 CLAUDE.md 记忆' },
    { name: 'permissions', description: '查看或修改工具权限' },
    { name: 'mcp', description: '管理 MCP 服务' },
    { name: 'doctor', description: '诊断 Claude Code 环境' },
    { name: 'btw', description: '顺便问一句：不打断 Claude，也不进对话记录', argumentHint: '<问题>' },
    { name: 'rewind', description: '退回到之前的某条消息' },
    { name: 'help', description: '显示内置命令帮助' },
  ];


  function createComposerView({ mountEl, actions }) {
    const Act = window.TaktChatActivity;
    const Md = window.TaktChatMarkdown;

    mountEl.innerHTML = `
      <div class="cc-composer">
        <div class="cc-composer-inner">
          <div class="cc-slash-menu scroller" hidden></div>

          <div class="cc-composer-box">
            <div class="cc-attach-strip" hidden></div>
            <textarea
              class="cc-input"
              rows="1"
              placeholder="回复 Claude…"
              aria-label="给 Claude 发消息（输入 / 查看命令，可粘贴或拖入图片和文件）"
            ></textarea>
            <div class="cc-composer-foot">
              <div class="cc-foot-left">
                <button type="button" class="cc-attach-btn" title="添加图片或文件（也可以粘贴或拖进来）" aria-label="添加图片或文件">
                  <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><path d="M8 3.25v9.5M3.25 8h9.5"/></svg>
                </button>
                <input type="file" class="cc-file-input" multiple hidden />
                <div class="cc-pick cc-saved-pick">
                  <button type="button" class="cc-attach-btn cc-saved-btn" title="常用指令" aria-label="常用指令" aria-haspopup="true" aria-expanded="false">
                    <svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.5 2.75h7v10.5L8 10.6l-3.5 2.65z"/></svg>
                  </button>
                  <div class="cc-popover cc-saved-menu scroller" hidden></div>
                </div>
                <button type="button" class="cc-pick-btn cc-perm-btn" title="切换终端 Claude 权限模式 (⇧Tab)">
                  <span class="cc-perm-dot"></span>
                  <span class="cc-perm-label">默认模式</span>
                  <span class="cc-perm-kbd">⇧Tab</span>
                </button>
              </div>

              <div class="cc-foot-right">
                <button type="button" class="cc-suggest-btn" tabindex="-1" title="Claude Code 猜你接下来要说的话，按 Tab 填入输入框" hidden><kbd>Tab</kbd>填入</button>
                <div class="cc-pick cc-model-pick">
                  <button type="button" class="cc-pick-btn cc-model-btn" aria-haspopup="true" aria-expanded="false" title="模型与思考强度">
                    <span class="cc-model-label">模型</span>
                    <span class="cc-effort-label"></span>
                    <svg class="cc-pick-chev" viewBox="0 0 24 24"><polyline points="6 9 12 15 18 9"/></svg>
                  </button>
                  <div class="cc-popover cc-model-menu scroller" hidden></div>
                </div>
                <div class="cc-pick cc-ctx-pick">
                  <button type="button" class="cc-ctx-btn" title="上下文与用量" hidden>
                    <svg class="cc-ctx-svg" viewBox="0 0 24 24">
                      <circle class="cc-ctx-track" cx="12" cy="12" r="9" />
                      <circle class="cc-ctx-arc" cx="12" cy="12" r="9" />
                    </svg>
                    <span class="cc-ctx-pct">0%</span>
                  </button>
                  <div class="cc-popover cc-ctx-menu" hidden></div>
                </div>

                <button type="button" class="cc-btw-btn" title="单独问 Claude 一句：不打断它手上的事，也不进对话记录（/btw）" hidden>顺便问</button>
                <div class="cc-send-slot">
                  <button type="button" class="cc-stop-btn" title="中断 Claude (Esc Esc)" aria-label="中断 Claude" hidden>
                    <svg viewBox="0 0 16 16" width="12" height="12" fill="currentColor" aria-hidden="true"><rect x="3.5" y="3.5" width="9" height="9" rx="2"/></svg>
                  </button>
                  <button type="button" class="cc-send-btn" title="发送 (Enter)" aria-label="发送" disabled>
                    <svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 13V3"/><path d="M3.5 7.5 8 3l4.5 4.5"/></svg>
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    `;

    const slashMenu = mountEl.querySelector('.cc-slash-menu');
    const composerBox = mountEl.querySelector('.cc-composer-box');
    const attachStrip = mountEl.querySelector('.cc-attach-strip');
    const textarea = mountEl.querySelector('.cc-input');
    const permBtn = mountEl.querySelector('.cc-perm-btn');
    const permDot = mountEl.querySelector('.cc-perm-dot');
    const permLabel = mountEl.querySelector('.cc-perm-label');
    const modelBtn = mountEl.querySelector('.cc-model-btn');
    const modelLabel = mountEl.querySelector('.cc-model-label');
    const modelMenu = mountEl.querySelector('.cc-model-menu');
    const effortLabel = mountEl.querySelector('.cc-effort-label');
    const suggestBtn = mountEl.querySelector('.cc-suggest-btn');
    const ctxBtn = mountEl.querySelector('.cc-ctx-btn');
    const ctxArc = mountEl.querySelector('.cc-ctx-arc');
    const ctxPct = mountEl.querySelector('.cc-ctx-pct');
    const ctxMenu = mountEl.querySelector('.cc-ctx-menu');
    const stopBtn = mountEl.querySelector('.cc-stop-btn');
    const sendBtn = mountEl.querySelector('.cc-send-btn');

    let currentTab = null;
    let openPopover = '';
    let slashMatches = [];
    let slashIdx = 0;
    let lastRenderSig = '';

    const DEFAULT_PLACEHOLDER = textarea.placeholder;
    const attachBtn = mountEl.querySelector('.cc-attach-btn');
    const savedBtn = mountEl.querySelector('.cc-saved-btn');
    const savedMenu = mountEl.querySelector('.cc-saved-menu');
    const btwBtn = mountEl.querySelector('.cc-btw-btn');
    const Prefs = window.TaktPrefs;
    const Extras = window.TaktChatExtras;
    const fileInput = mountEl.querySelector('.cc-file-input');
    // a conversation with nothing in it yet asks what to do today
    function basePlaceholder() {
      return currentTab && !(currentTab.events && currentTab.events.length) ? '今天想做什么？' : DEFAULT_PLACEHOLDER;
    }

    let showOlderModels = false;
    function closePopovers() {
      openPopover = '';
      showOlderModels = false;
      modelMenu.hidden = true;
      ctxMenu.hidden = true;
      modelBtn.setAttribute('aria-expanded', 'false');
      savedMenu.hidden = true;
      savedEdit = null;
      savedBtn.setAttribute('aria-expanded', 'false');
    }

    // ---- 常用指令: a click puts one into the box, ↑ sends it at once; edited in place ----
    let savedEdit = null; // the texts while they are being edited
    const oneLine = (s) => String(s).replace(/\s+/g, ' ').trim();
    function renderSaved() {
      const list = Prefs.get().prompts;
      const draft = textarea.value.trim();
      const canAdd = draft && !list.some((p) => p.text === draft);
      savedMenu.innerHTML = savedEdit
        ? `<div class="cc-menu-sec">编辑常用指令</div>${savedEdit.map((p, i) => `<div class="cc-saved-row is-edit"><textarea rows="1" data-saved-text="${i}" aria-label="常用指令">${Md.escapeHtml(p.text)}</textarea><button type="button" data-saved-up="${i}" title="上移" aria-label="上移"${i ? '' : ' disabled'}>↑</button><button type="button" data-saved-del="${i}" title="删除" aria-label="删除">×</button></div>`).join('')}
          <div class="cc-menu-sep"></div><div class="cc-saved-foot"><button type="button" data-saved-add>添加一条</button><button type="button" class="is-primary" data-saved-done>完成</button></div>`
        : `<div class="cc-menu-sec">常用指令</div>${list.length ? list.map((p) => `<div class="cc-saved-row"><button type="button" class="cc-saved-use" data-saved-use="${Md.escapeHtml(p.id)}" title="${Md.escapeHtml(p.text)}">${Md.escapeHtml(oneLine(p.text).slice(0, 200))}</button><button type="button" class="cc-saved-send" data-saved-send="${Md.escapeHtml(p.id)}" title="直接发送" aria-label="直接发送">↑</button></div>`).join('') : `<div class="cc-menu-empty">${Prefs.get().loaded ? '还没有常用指令' : '正在读取…'}</div>`}
          <div class="cc-menu-sep"></div><div class="cc-saved-foot">${canAdd ? '<button type="button" data-saved-keep>存下输入框里的这句</button>' : ''}<button type="button" data-saved-edit>编辑</button></div>`;
      savedMenu.querySelectorAll('textarea').forEach(growSaved);
    }
    function growSaved(t) {
      t.style.height = 'auto';
      t.style.height = `${Math.min(160, t.scrollHeight)}px`;
    }
    const saveFailed = (err) => { if (actions.onToast) actions.onToast(`常用指令没有保存：${err.message}`); };
    savedBtn.addEventListener('click', () => {
      const show = savedMenu.hidden;
      closePopovers();
      if (!show) return;
      openPopover = 'saved';
      savedMenu.hidden = false;
      savedBtn.setAttribute('aria-expanded', 'true');
      renderSaved();
      Prefs.load().catch(() => {});
    });
    Prefs.onChange(() => { if (!savedMenu.hidden && !savedEdit) renderSaved(); });
    savedMenu.addEventListener('input', (e) => {
      const i = e.target.dataset.savedText;
      if (i === undefined) return;
      savedEdit[Number(i)].text = e.target.value;
      growSaved(e.target);
    });
    savedMenu.addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (!b) return;
      e.stopPropagation(); // the menu is drawn anew: the click must not count as one outside it
      const d = b.dataset;
      const byId = (id) => Prefs.get().prompts.find((p) => p.id === id);
      if (d.savedUse || d.savedSend) {
        const p = byId(d.savedUse || d.savedSend);
        closePopovers();
        if (!p) return;
        if (d.savedSend) { send(p.text); return; }
        insertText(textarea.value && !/\s$/.test(textarea.value) ? `\n${p.text}` : p.text);
      } else if (d.savedKeep !== undefined) {
        Prefs.setPrompts([{ text: textarea.value.trim() }, ...Prefs.get().prompts]).then(renderSaved, saveFailed);
      } else if (d.savedEdit !== undefined) {
        savedEdit = Prefs.get().prompts.map((p) => ({ ...p }));
        renderSaved();
      } else if (d.savedAdd !== undefined) {
        savedEdit.push({ text: '' });
        renderSaved();
        [...savedMenu.querySelectorAll('textarea')].pop().focus();
      } else if (d.savedDel !== undefined) {
        savedEdit.splice(Number(d.savedDel), 1);
        renderSaved();
      } else if (d.savedUp !== undefined) {
        const i = Number(d.savedUp);
        savedEdit.splice(i - 1, 0, savedEdit.splice(i, 1)[0]);
        renderSaved();
      } else if (d.savedDone !== undefined) {
        Prefs.setPrompts(savedEdit).then(() => { savedEdit = null; renderSaved(); }, saveFailed);
      }
    });

    // ---- quotes, 顺便问 ----
    const quotesOf = () => (currentTab && currentTab.quotes) || [];
    function quote(text) {
      if (!currentTab) return;
      currentTab.quotes = quotesOf().concat([text]).slice(-6);
      renderAttachments();
      textarea.focus();
    }
    btwBtn.addEventListener('click', () => {
      const text = oneLine(textarea.value);
      if (!text || !currentTab) return;
      const about = quotesOf().map((q) => `「${oneLine(q).slice(0, 600)}」`).join('、');
      if (actions.onSend({ text: `/btw ${about ? `关于${about}：` : ''}${text}`, attachments: [] }) === false) return;
      textarea.value = '';
      currentTab.draft = '';
      currentTab.quotes = [];
      renderAttachments();
      autoGrow();
    });

    /** One message as it is, whatever stands in the box */
    function send(text) {
      if (!currentTab) return;
      if (actions.onSend({ text, attachments: [] }) !== false) focusInput();
    }

    // Claude Code's prompt suggestion for this tab (read from its screen): shown as the placeholder while the
    // box is empty, Tab or the badge fills it in. Never offered while Claude works or right after sending.
    function currentSuggestion() {
      if (!currentTab) return '';
      const st = currentTab.state || {};
      const sug = String(st.suggestion || '').trim();
      if (!sug || st.status !== 'idle' || !st.claudeRunning) return '';
      // right after sending, the suggestion of the turn that just ended may still arrive once — only that one is held back
      if (sug === currentTab.suggestionAtSend && Date.now() < (currentTab.suggestionHoldUntil || 0)) return '';
      if (Array.isArray(st.pendingUsers) && st.pendingUsers.some((p) => !p.failed)) return '';
      return sug;
    }

    function updateSuggestion() {
      const sug = !textarea.value ? currentSuggestion() : '';
      composerBox.classList.toggle('has-suggestion', Boolean(sug));
      suggestBtn.hidden = !sug;
      textarea.placeholder = sug || basePlaceholder();
    }

    function acceptSuggestion() {
      const sug = textarea.value ? '' : currentSuggestion();
      if (!sug) return false;
      textarea.value = sug;
      if (currentTab) currentTab.draft = sug;
      autoGrow();
      updateSendState();
      textarea.focus();
      textarea.setSelectionRange(sug.length, sug.length);
      return true;
    }

    suggestBtn.addEventListener('mousedown', (e) => e.preventDefault());
    suggestBtn.addEventListener('click', () => acceptSuggestion());

    document.addEventListener('click', (e) => {
      if (!e.target.closest('.cc-pick')) closePopovers();
      if (!e.target.closest('.cc-composer-inner')) slashMenu.hidden = true;
    });

    function autoGrow() {
      textarea.style.height = 'auto';
      const next = Math.min(Math.max(200, Math.round(window.innerHeight * 0.4)), Math.max(38, textarea.scrollHeight));
      textarea.style.height = `${next}px`;
    }

    function updateSendState() {
      if (!currentTab) return;
      const st = currentTab.state || {};
      const hasText = Boolean(textarea.value.trim());
      const hasAtt = currentTab.attachments.length > 0;
      const uploading = currentTab.attachments.some((a) => a.uploading);
      const isBusy = st.status === 'working' || st.status === 'asking';
      // one round button: send (muted while empty), turning into stop while Claude works and nothing is typed
      const stopping = isBusy && !hasText && !hasAtt;
      stopBtn.hidden = !stopping;
      sendBtn.hidden = stopping;
      sendBtn.disabled = uploading || (!hasText && !hasAtt);
      btwBtn.hidden = !(st.status === 'working' && hasText && !hasAtt && !/^[/!]/.test(textarea.value.trim()));
      composerBox.classList.toggle('has-text', hasText || hasAtt);
      updateSuggestion();
    }

    function renderAttachments() {
      if (!currentTab || !(currentTab.attachments.length || quotesOf().length)) {
        attachStrip.hidden = true;
        attachStrip.innerHTML = '';
        updateSendState();
        return;
      }
      attachStrip.hidden = false;
      attachStrip.innerHTML = quotesOf().map((q, idx) => `
        <div class="cc-quote-chip"><span title="${Md.escapeHtml(q)}">${Md.escapeHtml(oneLine(q))}</span><button type="button" class="cc-att-rm" data-quote-rm="${idx}" title="不引用" aria-label="不引用">×</button></div>
      `).join('') + currentTab.attachments.map((att, idx) => `
        <div class="cc-att-chip${att.error ? ' is-error' : ''}">
          ${att.thumbUrl ? `<img class="cc-att-thumb" src="${Md.escapeHtml(att.thumbUrl)}" alt="" />` : ''}
          <span class="cc-att-name" title="${Md.escapeHtml(att.remotePath || att.name)}">${Md.escapeHtml(att.name)}</span>
          ${att.uploading ? '<span class="cc-att-stat">上传中…</span>' : (att.error ? `<span class="cc-att-stat">${Md.escapeHtml(att.error)}</span>` : '')}
          <button type="button" class="cc-att-rm" data-att-rm="${idx}" title="移除">×</button>
        </div>
      `).join('');
      updateSendState();
    }

    attachStrip.addEventListener('click', (e) => {
      const q = e.target.closest('[data-quote-rm]');
      if (q && currentTab) {
        currentTab.quotes.splice(Number(q.dataset.quoteRm), 1);
        renderAttachments();
        return;
      }
      const btn = e.target.closest('[data-att-rm]');
      if (!btn || !currentTab) return;
      const [gone] = currentTab.attachments.splice(Number(btn.dataset.attRm), 1);
      if (gone && gone.thumbUrl) URL.revokeObjectURL(gone.thumbUrl);
      renderAttachments();
    });

    function allSlashCommands() {
      const localCmds = (currentTab && currentTab.offlineMeta && Array.isArray(currentTab.offlineMeta.commands))
        ? currentTab.offlineMeta.commands
        : [];
      const seen = new Set();
      const out = [{ name: 'refresh', description: '重新加载对话记录', argumentHint: '' }];
      seen.add('refresh');
      for (const c of FALLBACK_COMMANDS) {
        if (!seen.has(c.name)) {
          seen.add(c.name);
          out.push(c);
        }
      }
      for (const c of localCmds) {
        if (!c || !c.name || seen.has(c.name)) continue;
        seen.add(c.name);
        out.push(c);
      }
      return out;
    }

    // The first match is what Enter runs: exact name, then names starting with the text, then names containing
    // it, and only then descriptions ("/co" must offer /compact and /cost before a command that mentions "code")
    function rankSlash(list, query) {
      if (!query) return list;
      const score = (c) => {
        const n = c.name.toLowerCase();
        if (n === query) return 0;
        if (n.startsWith(query)) return 1;
        if (n.split(/[:\-_]/).some((p) => p.startsWith(query))) return 2;
        if (n.includes(query)) return 3;
        return c.description && c.description.toLowerCase().includes(query) ? 4 : -1;
      };
      return list.map((c, i) => ({ c, i, s: score(c) })).filter((x) => x.s >= 0)
        .sort((a, b) => a.s - b.s || a.i - b.i).map((x) => x.c);
    }

    function updateSlashMenu() {
      const val = textarea.value;
      if (!val.startsWith('/') || val.includes('\n') || val.slice(1).includes(' ')) {
        slashMenu.hidden = true;
        slashMatches = [];
        return;
      }
      const query = val.slice(1).toLowerCase();
      slashMatches = rankSlash(allSlashCommands(), query).slice(0, 40);

      if (!slashMatches.length) {
        slashMenu.hidden = true;
        return;
      }
      if (slashIdx >= slashMatches.length) slashIdx = 0;
      slashMenu.innerHTML = slashMatches.map((c, idx) => `
        <button type="button" class="cc-slash-item${idx === slashIdx ? ' is-focus' : ''}" data-slash-idx="${idx}">
          <span class="cc-slash-name">/${Md.escapeHtml(c.name)}</span>
          <span class="cc-slash-desc">${Md.escapeHtml(c.description || '')}</span>
        </button>
      `).join('');
      slashMenu.hidden = false;
      const cur = slashMenu.querySelector('.is-focus');
      if (cur) cur.scrollIntoView({ block: 'nearest' });
    }

    // Enter or a click runs the command; one that needs arguments ("<name>") is only filled in, as is any with Tab
    function runSlash(idx) {
      const cmd = slashMatches[idx];
      if (!cmd) return;
      if (/^\s*</.test(String(cmd.argumentHint || ''))) {
        acceptSlash(idx);
        return;
      }
      textarea.value = `/${cmd.name}`;
      if (currentTab) currentTab.draft = textarea.value;
      submit();
    }

    function acceptSlash(idx) {
      const cmd = slashMatches[idx];
      if (!cmd) return;
      textarea.value = `/${cmd.name} `;
      if (currentTab) currentTab.draft = textarea.value;
      slashMenu.hidden = true;
      autoGrow();
      updateSendState();
      textarea.focus();
    }

    slashMenu.addEventListener('click', (e) => {
      const item = e.target.closest('[data-slash-idx]');
      if (item) runSlash(Number(item.dataset.slashIdx));
    });

    function submit() {
      if (!currentTab) return;
      const text = textarea.value.trim();
      if (text === '/refresh') {
        textarea.value = '';
        currentTab.draft = '';
        slashMenu.hidden = true;
        autoGrow();
        updateSendState();
        actions.onRefresh();
        return;
      }
      // the composer has its own picker for these two
      if ((text === '/model' || text === '/effort') && !modelBtn.disabled) {
        textarea.value = '';
        currentTab.draft = '';
        slashMenu.hidden = true;
        autoGrow();
        updateSendState();
        if (openPopover !== 'model') modelBtn.click();
        return;
      }
      // Enter while an image uploads would send without it and drop the upload
      if (currentTab.attachments.some((a) => a.uploading)) {
        if (actions.onToast) actions.onToast('图片上传中，传完再发送');
        return;
      }
      const readyAtts = currentTab.attachments.filter((a) => !a.uploading && !a.error && a.remotePath);
      if (!text && !readyAtts.length) return;

      // the text and attachments are only cleared once the message was sent or queued
      const quotes = /^[/!]/.test(text) ? [] : quotesOf(); // a command takes no quote
      if (actions.onSend({ text: text ? Extras.joinQuotes(quotes, text) : text, attachments: readyAtts }) === false) return;
      if (text && quotes.length) currentTab.quotes = [];

      if (text) {
        currentTab.promptHistory.push(text);
        if (currentTab.promptHistory.length > 60) currentTab.promptHistory.shift();
        currentTab.histCursor = -1;
      }

      // the suggestion on screen belongs to the turn that just ended; a state update in flight may still carry it
      currentTab.suggestionAtSend = String((currentTab.state && currentTab.state.suggestion) || '').trim();
      currentTab.suggestionHoldUntil = Date.now() + 8000;
      const heldTab = currentTab;
      setTimeout(() => { if (currentTab === heldTab) updateSuggestion(); }, 8050);
      textarea.value = '';
      currentTab.draft = '';
      for (const a of currentTab.attachments) {
        if (a.thumbUrl) URL.revokeObjectURL(a.thumbUrl);
      }
      currentTab.attachments = [];
      slashMenu.hidden = true;
      renderAttachments();
      autoGrow();
      updateSendState();
    }

    sendBtn.addEventListener('click', submit);
    stopBtn.addEventListener('click', () => actions.onInterrupt());
    permBtn.addEventListener('click', () => actions.onCyclePermissionMode());

    let lastInputAt = 0;
    let escArmedAt = 0;
    textarea.addEventListener('input', () => {
      lastInputAt = Date.now();
      if (currentTab) currentTab.draft = textarea.value;
      autoGrow();
      updateSendState();
      slashIdx = 0;
      updateSlashMenu();
    });

    textarea.addEventListener('keydown', (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      const st = (currentTab && currentTab.state) || {};

      if (e.key === 'Tab' && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey && slashMenu.hidden && acceptSuggestion()) {
        e.preventDefault();
        return;
      }

      if (!slashMenu.hidden && slashMatches.length) {
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          slashIdx = (slashIdx + 1) % slashMatches.length;
          updateSlashMenu();
          return;
        }
        if (e.key === 'ArrowUp') {
          e.preventDefault();
          slashIdx = (slashIdx - 1 + slashMatches.length) % slashMatches.length;
          updateSlashMenu();
          return;
        }
        if (e.key === 'Tab') {
          e.preventDefault();
          acceptSlash(slashIdx);
          return;
        }
        if (e.key === 'Enter' && !e.shiftKey && !e.altKey) {
          e.preventDefault();
          runSlash(slashIdx);
          return;
        }
      }

      // Single-key 1-9 answer when a non-multi tmux ask prompt is waiting and input is empty. The card must have
      // been on screen for a moment and nothing typed since, so the first digit of a new message is not an answer.
      const askShownAt = actions.getAskShownAt ? actions.getAskShownAt() : 0;
      const askSettled = askShownAt > 0 && Date.now() - askShownAt > 800 && lastInputAt < askShownAt;
      if (st.status === 'asking' && st.ask && askSettled && !textarea.value && /^[1-9]$/.test(e.key) && !e.metaKey && !e.ctrlKey && !e.altKey) {
        const idx = Number(e.key) - 1;
        if (idx < (st.ask.options || []).length && !st.ask.multiSelect && idx !== st.ask.freeTextIndex) {
          e.preventDefault();
          actions.onAnswerAsk({ kind: 'pick', index: idx });
          return;
        }
      }

      if (e.key === 'Enter' && !e.shiftKey && !e.altKey) {
        e.preventDefault();
        submit();
        return;
      }

      if (e.key === 'Escape') {
        if (!slashMenu.hidden) {
          slashMenu.hidden = true;
          return;
        }
        // a single Esc (leaving the box) must not stop Claude: a second one within a second does
        if (st.status === 'working' || st.status === 'asking') {
          e.preventDefault();
          if (Date.now() - escArmedAt < 1000) {
            escArmedAt = 0;
            actions.onInterrupt();
          } else {
            escArmedAt = Date.now();
            if (actions.onToast) actions.onToast(st.status === 'asking' ? '再按一次 Esc 取消这个确认' : '再按一次 Esc 中断 Claude');
          }
          return;
        }
      }

      if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && currentTab && !e.shiftKey && !e.metaKey && !e.altKey) {
        const hist = currentTab.promptHistory;
        if (!hist.length) return;
        const browsing = currentTab.histCursor >= 0;
        if (!browsing && textarea.value !== '') return;
        if (e.key === 'ArrowUp') {
          e.preventDefault();
          currentTab.histCursor = browsing ? Math.max(0, currentTab.histCursor - 1) : hist.length - 1;
          textarea.value = hist[currentTab.histCursor] || '';
        } else if (browsing) {
          e.preventDefault();
          if (currentTab.histCursor >= hist.length - 1) {
            currentTab.histCursor = -1;
            textarea.value = '';
          } else {
            currentTab.histCursor += 1;
            textarea.value = hist[currentTab.histCursor] || '';
          }
        }
        currentTab.draft = textarea.value;
        autoGrow();
        updateSendState();
      }
    });

    async function handleFiles(fileList) {
      if (!currentTab || !fileList || !fileList.length) return;
      for (const file of Array.from(fileList)) {
        const item = {
          name: file.name || 'image.png',
          uploading: true,
          remotePath: '',
          error: '',
          thumbUrl: file.type && file.type.startsWith('image/') ? URL.createObjectURL(file) : '',
        };
        currentTab.attachments.push(item);
        renderAttachments();
        try {
          const r = await actions.onUploadFile(file);
          item.uploading = false;
          if (r && r.ok && r.remotePath) {
            item.remotePath = r.remotePath;
            item.name = r.name || item.name;
          } else {
            item.error = (r && r.error) || '上传失败';
          }
        } catch (err) {
          item.uploading = false;
          item.error = err.message || '上传失败';
        }
        renderAttachments();
      }
    }

    attachBtn.addEventListener('click', () => fileInput.click());
    fileInput.addEventListener('change', () => {
      const files = fileInput.files;
      if (files && files.length) handleFiles(Array.from(files));
      fileInput.value = '';
    });

    textarea.addEventListener('paste', (e) => {
      const files = e.clipboardData && e.clipboardData.files;
      if (files && files.length > 0) {
        e.preventDefault();
        handleFiles(files);
      }
    });

    composerBox.addEventListener('dragover', (e) => {
      e.preventDefault();
      composerBox.classList.add('is-drag');
    });
    composerBox.addEventListener('dragleave', () => composerBox.classList.remove('is-drag'));
    composerBox.addEventListener('drop', (e) => {
      composerBox.classList.remove('is-drag');
      if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length > 0) {
        e.preventDefault();
        handleFiles(e.dataTransfer.files);
      }
    });

    function resolvedModelAndEffort() {
      const st = (currentTab && currentTab.state) || {};
      const off = (currentTab && currentTab.offlineMeta) || {};
      const sets = off.settings || {};
      const model = st.model || st.launchModel || sets.model || 'default';
      const effort = st.effort || st.launchEffort || sets.effortLevel || '';
      return { model, effort };
    }

    const EFFORT_LABELS = {
      low: '低', medium: '中', high: '高', xhigh: '超高', max: '最大', auto: '自动',
    };

    // Entries come by version (Opus 5.6, Opus 5.5…); the bare names only cover the moment before they are read
    function modelEntries() {
      const off = (currentTab && currentTab.offlineMeta) || {};
      const baseModels = Array.isArray(off.models) && off.models.length
        ? off.models
        : [
          { id: 'default', name: '默认（由 Claude Code 决定）', line: '' },
          { id: 'opus', name: 'Opus（最新）', line: 'opus', latest: true },
          { id: 'sonnet', name: 'Sonnet（最新）', line: 'sonnet', latest: true },
          { id: 'haiku', name: 'Haiku（最新）', line: 'haiku', latest: true, efforts: ['low', 'medium', 'high'] },
        ];
      const seen = new Set(baseModels.map((m) => m.id));
      const extra = (Array.isArray(off.extraModels) ? off.extraModels : []).filter((m) => m.id && !seen.has(m.id))
        .map((m) => (/^claude-/.test(m.id) ? { ...m, name: Act.formatModelName(m.id) } : m));
      return [...baseModels, ...extra];
    }

    // "opus" means the newest Opus, "claude-opus-5-5-20260101" is Opus 5.5, "[1m]" is a variant of its own
    function currentModelEntry(all, curModel) {
      const cur = String(curModel || '').toLowerCase();
      if (!cur || cur === 'default') return all.find((m) => m.id === 'default');
      const plain = (s) => String(s).toLowerCase().replace(/-\d{8}(?=$|\[)/, '');
      return all.find((m) => plain(m.id) === plain(cur))
        || all.find((m) => m.latest && m.line === cur.replace(/\[1m\]$/, ''))
        || all.find((m) => m.id !== 'default' && plain(m.id) === plain(cur).replace(/\[1m\]$/, ''));
    }

    function modelDisplayName(model) {
      if (!model || model === 'default') return '默认模型';
      if (/^claude-/.test(model)) return Act.formatModelName(model);
      const hit = currentModelEntry(modelEntries(), model);
      return hit && hit.id !== 'default' && /^claude-/.test(hit.id) ? hit.name : Act.formatModelName(model);
    }

    function renderModelMenu() {
      const { model: curModel, effort: curEff } = resolvedModelAndEffort();
      const all = modelEntries();
      const cur = currentModelEntry(all, curModel);
      const levels = (cur && Array.isArray(cur.efforts) && cur.efforts.length ? cur.efforts : ['low', 'medium', 'high', 'xhigh', 'max']).concat('auto');
      const check = '<svg class="cc-menu-check" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3.5 8.5 6.5 11.5 12.5 4.5"/></svg>';
      modelMenu.innerHTML = `
        <div class="cc-menu-sec">模型</div>
        ${all.filter((m) => !m.older || m === cur || showOlderModels).map((m) => {
          const on = cur === m;
          return `
          <button type="button" class="cc-menu-item${on ? ' is-current' : ''}" data-pick-model="${Md.escapeHtml(m.id)}" title="${Md.escapeHtml(m.id)}">
            <div class="cc-menu-item-top">
              <span>${Md.escapeHtml(m.name || m.id)}</span>
              ${on ? check : (m.latest ? '<span class="cc-menu-tag">最新</span>' : '')}
            </div>
            ${m.description ? `<div class="cc-menu-desc">${Md.escapeHtml(m.description)}</div>` : ''}
          </button>`;
        }).join('')}
        ${!showOlderModels && all.some((m) => m.older && m !== cur) ? '<button type="button" class="cc-menu-item cc-menu-more" data-more-models>更多型号…</button>' : ''}
        <div class="cc-menu-sep"></div>
        <div class="cc-menu-sec">思考强度</div>
        <div class="cc-effort-seg" role="radiogroup" aria-label="思考强度">
          ${levels.map((lv) => `<button type="button" class="cc-effort-opt${lv === curEff ? ' is-current' : ''}" data-pick-effort="${Md.escapeHtml(lv)}" role="radio" aria-checked="${lv === curEff}" title="${Md.escapeHtml(lv)}">${Md.escapeHtml(EFFORT_LABELS[lv] || lv)}</button>`).join('')}
        </div>
      `;
    }

    function formatResetIn(resetsAt) {
      if (!resetsAt) return '';
      const t = typeof resetsAt === 'number' ? (resetsAt < 1e12 ? resetsAt * 1000 : resetsAt) : Date.parse(resetsAt);
      if (!Number.isFinite(t)) return '';
      const mins = Math.max(0, Math.round((t - Date.now()) / 60000));
      if (mins < 60) return `${mins} 分钟后重置`;
      const h = Math.floor(mins / 60);
      if (h < 24) return `${h} 小时 ${mins % 60} 分后重置`;
      return `${Math.round(h / 24)} 天后重置`;
    }

    // usage of the account this tab's node is logged into, read by TAKT through Claude Code's /usage
    function currentUsage(tab) {
      const t = tab && tab.tabObj;
      return (t && window.TaktUsage && window.TaktUsage.forNode(t.nodeId)) || null;
    }

    function usageRowsHtml(usage) {
      if (!usage) return '';
      // shown as remaining, like UsageBar
      const row = (label, item) => {
        if (!item || typeof item.pct !== 'number') return '';
        const rem = Math.max(0, Math.min(100, Math.round(100 - item.pct)));
        const tone = rem <= 10 ? ' is-crit' : rem <= 25 ? ' is-warn' : '';
        const reset = item.resetsAt ? formatResetIn(item.resetsAt) : (item.resetsText ? `${item.resetsText} 重置` : '');
        return `
          <div class="cc-quota${tone}">
            <div class="cc-quota-top"><span>${label}</span><span><b>${rem}%</b>${reset ? ` · ${Md.escapeHtml(reset)}` : ''}</span></div>
            <div class="cc-meter"><i style="width:${rem}%"></i></div>
          </div>`;
      };
      const rows = [row('5 小时余量', usage.fiveHour), row('1 周余量', usage.week), row('1 周 · Opus', usage.weekOpus)].filter(Boolean).join('');
      if (!rows) return '';
      const ago = usage.fetchedAt ? Math.max(0, Math.round((Date.now() - usage.fetchedAt) / 60000)) : -1;
      return `
        <div class="cc-menu-sep"></div>
        <div class="cc-ctx-head"><span>用量${usage.plan ? ` · ${Md.escapeHtml(usage.plan)}` : ''}</span><span class="cc-ctx-nums">${ago >= 0 ? `/usage · ${ago < 1 ? '刚刚' : `${ago} 分钟前`}` : ''}</span></div>
        ${rows}`;
    }

    function renderCtxMenu() {
      const st = (currentTab && currentTab.state) || {};
      const ctx = st.contextUsage;
      const usage = currentUsage(currentTab);
      let html = '';
      if (ctx) {
        const total = Number(ctx.totalTokens || 0);
        const max = Number(ctx.rawMaxTokens || 200000);
        const pct = Math.min(100, Math.round(Number(ctx.percentage || (max ? (total / max) * 100 : 0))));
        const cats = Array.isArray(ctx.categories) ? ctx.categories : [];
        const tone = pct >= 90 ? ' is-crit' : pct >= 75 ? ' is-warn' : '';
        html += `
          <div class="cc-ctx-head">
            <span>上下文 ${pct}%</span>
            <span class="cc-ctx-nums">${Act.formatTokens(total)} / ${Act.formatTokens(max)}</span>
          </div>
          <div class="cc-quota${tone}"><div class="cc-meter"><i style="width:${pct}%"></i></div></div>
          <div class="cc-ctx-cats">
            ${cats.map((c) => `
              <div class="cc-ctx-cat-row">
                <span>${Md.escapeHtml(c.name)}</span>
                <span>${Act.formatTokens(c.tokens)}</span>
              </div>
            `).join('')}
          </div>
          <button type="button" class="cc-btn cc-btn--sm cc-ctx-compact-btn" data-ctx-compact>压缩上下文 (/compact)</button>
        `;
      } else {
        html += '<div class="cc-menu-empty">还没有可估算的上下文</div>';
      }
      html += usageRowsHtml(usage);
      ctxMenu.innerHTML = html;
    }

    modelBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const willOpen = openPopover !== 'model';
      closePopovers();
      if (willOpen) {
        openPopover = 'model';
        renderModelMenu();
        modelMenu.hidden = false;
        modelBtn.setAttribute('aria-expanded', 'true');
      }
    });

    ctxBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const willOpen = openPopover !== 'ctx';
      closePopovers();
      if (willOpen) {
        openPopover = 'ctx';
        renderCtxMenu();
        ctxMenu.hidden = false;
      }
    });

    modelMenu.addEventListener('click', (e) => {
      if (e.target.closest('[data-more-models]')) {
        e.stopPropagation(); // the button is gone after the redraw: the outside-click check would close the menu
        showOlderModels = true;
        renderModelMenu();
        return;
      }
      const btn = e.target.closest('[data-pick-model]');
      if (btn) {
        closePopovers();
        actions.onSetModel(btn.dataset.pickModel);
        return;
      }
      const eff = e.target.closest('[data-pick-effort]');
      if (eff) {
        closePopovers();
        actions.onSetEffort(eff.dataset.pickEffort);
      }
    });

    ctxMenu.addEventListener('click', (e) => {
      if (e.target.closest('[data-ctx-compact]')) {
        closePopovers();
        actions.onSend({ text: '/compact', attachments: [] });
      }
    });

    function render(tabView) {
      const changedTab = currentTab !== tabView;
      currentTab = tabView;
      if (!tabView) return;
      const st = tabView.state || {};

      if (changedTab) {
        lastRenderSig = '';
        textarea.value = tabView.draft || '';
        autoGrow();
        renderAttachments();
        closePopovers();
        slashMenu.hidden = true;
      }

      const { model, effort } = resolvedModelAndEffort();
      const ctx = st.contextUsage;
      const sig = JSON.stringify([
        tabView.tabId,
        st.permissionMode || 'default',
        model || '',
        effort || '',
        Boolean(st.claudeRunning),
        st.status || 'idle',
        Boolean(tabView.globalExpand),
        ctx ? Math.round(Number(ctx.percentage || 0)) : -1,
        ctx ? Number(ctx.totalTokens || 0) : 0,
        ctx ? Number(ctx.rawMaxTokens || 0) : 0,
        tabView.offlineMeta ? tabView.offlineMeta.fetchedAt : 0,
        tabView.attachments.length,
        (tabView.quotes || []).length,
        st.suggestion || '',
        (st.pendingUsers || []).length,
        JSON.stringify(currentUsage(tabView)),
      ]);
      if (!changedTab && sig === lastRenderSig) {
        updateSuggestion();
        return;
      }
      lastRenderSig = sig;

      const modeId = st.permissionMode || 'default';
      const modeMeta = Act.getPermissionModeMeta(modeId);
      permLabel.textContent = modeMeta.shortLabel;
      permDot.className = `cc-perm-dot${modeId === 'plan' ? ' is-plan' : modeMeta.danger ? ' is-danger' : ''}`;
      permBtn.disabled = !st.claudeRunning;

      modelLabel.textContent = modelDisplayName(model);
      effortLabel.textContent = effort ? EFFORT_LABELS[effort] || effort : '';
      effortLabel.hidden = !effort;
      const busy = st.status === 'working' || st.status === 'asking';
      modelBtn.disabled = !st.claudeRunning || busy;
      modelBtn.title = busy ? 'Claude 工作时不能切换模型' : `模型与思考强度${effort ? `（当前 ${effort}）` : ''}`;

      // One meter for context; usage (5h / week) lives in its popover and only tints the meter when it runs low
      const usage = currentUsage(tabView);
      const u5 = usage && usage.fiveHour && typeof usage.fiveHour.pct === 'number' ? usage.fiveHour.pct : -1;
      const uw = usage && usage.week && typeof usage.week.pct === 'number' ? usage.week.pct : -1;
      const quotaHigh = Math.max(u5, uw);
      const hasCtx = Boolean(ctx && typeof ctx.percentage === 'number');
      // the ring is the context meter; the account's usage (status bar) only tints it when it runs low
      if (hasCtx) {
        const pct = Math.min(100, Math.max(0, Math.round(ctx.percentage)));
        const circ = 2 * Math.PI * 9;
        ctxArc.style.strokeDasharray = `${circ}`;
        ctxArc.style.strokeDashoffset = `${circ * (1 - pct / 100)}`;
        const crit = pct >= 90 || quotaHigh >= 90;
        ctxBtn.classList.toggle('is-crit', crit);
        ctxBtn.classList.toggle('is-warn', !crit && (pct >= 75 || quotaHigh >= 75));
        ctxPct.textContent = `${pct}%`;
        ctxBtn.title = `上下文 ${pct}%${u5 >= 0 ? ` · 5 小时余量 ${Math.round(100 - u5)}%` : ''}${uw >= 0 ? ` · 1 周余量 ${Math.round(100 - uw)}%` : ''}`;
        ctxBtn.hidden = false;
      } else {
        ctxBtn.hidden = true;
      }
      if (openPopover === 'ctx') renderCtxMenu();

      updateSendState();
    }

    function insertText(snippet) {
      if (!snippet) return;
      const start = typeof textarea.selectionStart === 'number' ? textarea.selectionStart : textarea.value.length;
      const end = typeof textarea.selectionEnd === 'number' ? textarea.selectionEnd : textarea.value.length;
      const next = textarea.value.slice(0, start) + snippet + textarea.value.slice(end);
      textarea.value = next;
      const caret = start + snippet.length;
      textarea.setSelectionRange(caret, caret);
      if (currentTab) currentTab.draft = next;
      autoGrow();
      updateSendState();
      textarea.focus();
    }

    function focusInput() {
      setTimeout(() => { try { textarea.focus(); } catch {} }, 25);
    }

    return {
      render,
      insertText,
      quote,
      uploadFiles: handleFiles,
      focusInput,
      isFocused: () => document.activeElement === textarea,
    };
  }

  window.TaktChatComposer = {
    createComposerView,
  };
})();
