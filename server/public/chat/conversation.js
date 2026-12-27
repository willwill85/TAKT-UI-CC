(function () {
  'use strict';

  // embedded: a subagent's conversation in the pane beside the main one (no greeting, no plan strip)
  function createConversationView({ mountEl, actions, embedded = false }) {
    const Act = window.TaktChatActivity;
    const Md = window.TaktChatMarkdown;
    const Tr = window.TaktChatTranscript;
    const Extras = window.TaktChatExtras;

    // our own "working" mark: three dots turning slowly, each breathing in turn
    const WORK_MARK_SVG = '<svg class="cc-mark" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><circle cx="8" cy="3.6" r="1.75"/><circle cx="11.81" cy="10.2" r="1.75"/><circle cx="4.19" cy="10.2" r="1.75"/></svg>';

    mountEl.innerHTML = `
      <div class="cc-reading">
        <div class="cc-launch-banner" hidden>
          <span class="cc-launch-dot"></span>
          <span class="cc-launch-msg">此标签页终端尚未启动 Claude（对话与终端共享同一个 tmux 会话，可随时 ⌘E 无缝切换）</span>
          <div class="cc-tmux-actions">
            <button type="button" class="cc-btn cc-btn--sm cc-btn--primary" data-act="launch-claude">在终端中启动 Claude</button>
            <button type="button" class="cc-btn cc-btn--sm" data-act="switch-term">切到终端</button>
          </div>
        </div>

        <div class="cc-conn-banner" hidden>
          <span class="cc-launch-dot"></span>
          <span class="cc-conn-msg">对话连接已断开，正在重连…（下面是断开前的内容）</span>
        </div>

        <div class="cc-findbar" hidden>
          <input type="text" class="cc-find-input" placeholder="在当前对话中查找… (⌘F)" />
          <span class="cc-find-count">0 / 0</span>
          <button type="button" class="cc-btn cc-btn--icon" data-find="prev" title="上一个 (⇧↵)">↑</button>
          <button type="button" class="cc-btn cc-btn--icon" data-find="next" title="下一个 (↵)">↓</button>
          <button type="button" class="cc-btn cc-btn--icon" data-find="close" title="关闭 (Esc)">✕</button>
        </div>

        <div class="cc-scroll-wrap">
        <div class="cc-scroll scroller">
          <div class="cc-inner">
            <button type="button" class="cc-older-btn" hidden>加载更早的对话</button>
            <button type="button" class="cc-older-btn cc-window-btn" hidden></button>
            <div class="cc-begin" hidden>— 对话开始 —</div>
            <div class="cc-empty" hidden></div>
            <div class="cc-turns"></div>
            <div class="cc-pending-users" hidden></div>
            <div class="cc-live-stream" hidden><span class="cc-live-text"></span><span class="cc-stream-caret" aria-hidden="true"></span></div>
            <div class="cc-run-status" hidden>
              <span class="cc-claude-burst" aria-hidden="true">${WORK_MARK_SVG}</span>
              <span class="cc-run-status-text">Claude 正在思考…</span>
              <span class="cc-run-status-timer"></span>
              <span class="cc-run-status-note"></span>
            </div>
            <div class="cc-live-ask cc-card is-pending" hidden></div>
          </div>
        </div>
        <button type="button" class="cc-jump" title="回到最新" aria-label="回到最新" hidden><svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 3v10"/><path d="M3.5 8.5 8 13l4.5-4.5"/></svg></button>
        </div>

        <div class="cc-todo-dock" hidden></div>

        <nav class="cc-outline" hidden aria-label="提问大纲"><div class="cc-outline-ticks"></div><div class="cc-outline-panel scroller"></div></nav>

        <dialog class="cc-plan-modal">
          <div class="cc-plan-modal-card">
            <div class="cc-plan-modal-head">
              <span>实现计划全文</span>
              <button type="button" class="cc-btn cc-btn--sm" data-plan-modal-close>关闭 (Esc)</button>
            </div>
            <div class="cc-plan-modal-body scroller"></div>
          </div>
        </dialog>
      </div>
    `;

    const launchBanner = mountEl.querySelector('.cc-launch-banner');
    const findBar = mountEl.querySelector('.cc-findbar');
    const findInput = mountEl.querySelector('.cc-find-input');
    const findCount = mountEl.querySelector('.cc-find-count');
    const scrollEl = mountEl.querySelector('.cc-scroll');
    const olderBtn = mountEl.querySelector('.cc-older-btn');
    const windowBtn = mountEl.querySelector('.cc-window-btn');
    const beginEl = mountEl.querySelector('.cc-begin');
    const emptyEl = mountEl.querySelector('.cc-empty');
    const turnsEl = mountEl.querySelector('.cc-turns');
    const pendingEl = mountEl.querySelector('.cc-pending-users');
    const liveStreamEl = mountEl.querySelector('.cc-live-stream');
    const liveTextEl = liveStreamEl.querySelector('.cc-live-text');
    const scrollInner = mountEl.querySelector('.cc-inner');
    const connBanner = mountEl.querySelector('.cc-conn-banner');
    const runStatusEl = mountEl.querySelector('.cc-run-status');
    const runStatusText = mountEl.querySelector('.cc-run-status-text');
    const runStatusTimer = mountEl.querySelector('.cc-run-status-timer');
    const runStatusNote = mountEl.querySelector('.cc-run-status-note');
    const todoDockEl = mountEl.querySelector('.cc-todo-dock');
    const liveAskEl = mountEl.querySelector('.cc-live-ask');
    const jumpBtn = mountEl.querySelector('.cc-jump');
    const planModal = mountEl.querySelector('.cc-plan-modal');
    const planModalBody = mountEl.querySelector('.cc-plan-modal-body');
    const outlineEl = mountEl.querySelector('.cc-outline');
    const outlineTicks = mountEl.querySelector('.cc-outline-ticks');
    const outlinePanel = mountEl.querySelector('.cc-outline-panel');
    let lastEmptySig = '';
    let lastOutlineSig = null;

    let currentTab = null;
    let lastConversation = null;
    let cachedConvTab = null;
    let cachedConvVer = -1;
    let cachedConv = null;
    let lastTurnsUiSig = '';
    let pinnedToBottom = true;
    let openStatsTurnId = '';
    let lastHiddenTurns = 0;
    let lastTodoArgs = [null, false, null];
    // key of a collapsed <details> -> fill(bodyEl), run when it is first opened
    const lazyBodies = new Map();
    let lastPendingSig = '';
    let lastTodoSig = '';
    let lastAskSig = '';
    let lastAskCoreSig = '';

    // Live stream state
    let streamTarget = '';
    let streamShown = 0;
    let streamLastRenderTs = 0;
    let streamRaf = 0;
    let streamLastTs = 0;
    let streamPeakChars = 0;
    let peakTurnId = '';

    let statusTickTimer = 0;
    let findTimer = 0;

    // Find bar state
    let findRanges = [];
    let findIdx = -1;
    let findHiddenTurnIds = [];

    function clearFindHighlights() {
      findRanges = [];
      findIdx = -1;
      findHiddenTurnIds = [];
      findCount.textContent = '0 / 0';
      findCount.title = '';
      if (typeof CSS !== 'undefined' && CSS.highlights) {
        try {
          CSS.highlights.delete('cc-find-all');
          CSS.highlights.delete('cc-find-current');
        } catch {}
      }
    }

    function updateFindCount() {
      const more = findHiddenTurnIds.length;
      findCount.textContent = `${findRanges.length ? findIdx + 1 : 0} / ${findRanges.length}${more ? ` +${more}` : ''}`;
      findCount.title = more ? `更早的 ${more} 轮对话里也有匹配：在第一处按 ⇧Enter 或 ↑ 继续往前找` : '';
    }

    // Text a hidden (windowed-out) turn would show, searched in memory instead of rendering it
    function turnSearchText(turn) {
      const out = [];
      if (turn.user) out.push(turn.user.text || '');
      for (const s of turn.segments) {
        if (s.kind === 'process') {
          for (const p of s.parts) if (p.kind === 'text') out.push(p.text || '');
        } else if (s.kind === 'prose' || s.kind === 'notice') {
          out.push(s.text || '');
        }
      }
      if (turn.closing) out.push(turn.closing.text || '');
      return out.join('\n').toLowerCase();
    }

    function rangeTurnEl(r) {
      const p = r && r.startContainer && r.startContainer.parentElement;
      return p ? p.closest('.cc-turn') : null;
    }

    // Folded rows render their bodies on first open; find has to see that text too
    function hydrateLazyBodies() {
      for (let pass = 0; pass < 3; pass++) {
        const lazy = turnsEl.querySelectorAll('details[data-lazy="1"]');
        if (!lazy.length) return;
        for (const det of lazy) {
          const fill = lazyBodies.get(det.dataset.key);
          const bodyEl = det.querySelector(':scope > .cc-process-body, :scope > .cc-tool-body, :scope > .cc-thinking-body');
          delete det.dataset.lazy;
          if (fill && bodyEl) {
            fill(bodyEl);
            lazyBodies.delete(det.dataset.key);
          }
        }
      }
    }

    const FIND_MAX_RANGES = 3000;
    function runFind({ keep = false, scroll = true } = {}) {
      const q = findInput.value.trim().toLowerCase();
      // keep the selected match across re-runs: same turn, same occurrence within it
      let keepTurnId = '';
      let keepNth = 0;
      if (keep && findIdx >= 0 && findRanges[findIdx]) {
        const tEl = rangeTurnEl(findRanges[findIdx]);
        keepTurnId = tEl ? tEl.dataset.turnId : '';
        for (let i = 0; i < findIdx; i++) if (rangeTurnEl(findRanges[i]) === tEl) keepNth++;
      }
      clearFindHighlights();
      if (!q) return;
      hydrateLazyBodies();

      if (lastConversation) {
        for (let i = 0; i < lastHiddenTurns && i < lastConversation.turns.length; i++) {
          const t = lastConversation.turns[i];
          if (turnSearchText(t).includes(q)) findHiddenTurnIds.push(t.id);
        }
      }

      const walker = document.createTreeWalker(turnsEl, NodeFilter.SHOW_TEXT);
      let node;
      while ((node = walker.nextNode()) && findRanges.length < FIND_MAX_RANGES) {
        const lower = (node.nodeValue || '').toLowerCase();
        let pos = 0;
        while (pos < lower.length) {
          const hit = lower.indexOf(q, pos);
          if (hit < 0) break;
          try {
            const range = document.createRange();
            range.setStart(node, hit);
            range.setEnd(node, hit + q.length);
            findRanges.push(range);
          } catch {}
          pos = hit + q.length;
        }
      }
      if (!findRanges.length) {
        updateFindCount();
        return;
      }
      findIdx = 0;
      if (keepTurnId) {
        let n = 0;
        for (let i = 0; i < findRanges.length; i++) {
          const tEl = rangeTurnEl(findRanges[i]);
          if (tEl && tEl.dataset.turnId === keepTurnId) {
            findIdx = i;
            if (n++ >= keepNth) break;
          }
        }
      }
      applyFindHighlight(scroll);
    }

    /** Opened from a search over all conversations: shows the newest place with these words, reading older pages for it */
    function findText(tabView, text) {
      tabView.wantFind = { text: String(text || ''), pages: 0, version: -1 };
      if (currentTab === tabView) continueFind();
    }
    function continueFind() {
      const want = currentTab && currentTab.wantFind;
      const st = (currentTab && currentTab.state) || {};
      const version = Number((currentTab && currentTab.eventsVersion) || 0);
      if (!want || !lastConversation || st.loading || st.loadingOlder || version === want.version) return;
      findBar.hidden = false;
      findInput.value = want.text;
      const q = want.text.trim().toLowerCase();
      const turn = lastConversation.turns.filter((t) => turnSearchText(t).includes(q)).pop();
      if (!turn && st.hasOlder && want.pages < 80) {
        want.pages += 1;
        want.version = version; // go on when that page is there
        findCount.textContent = '往前找…';
        actions.onLoadOlder();
        return;
      }
      currentTab.wantFind = null;
      if (!turn) {
        runFind();
        return;
      }
      noteHeld();
      pinnedToBottom = false;
      expandFindToTurn(turn.id);
      // the words stand there, but not in one piece (formatting between them): the turn itself then
      const el = turnsEl.querySelector(`[data-turn-id="${CSS.escape(turn.id)}"]`);
      if (el && !(findRanges[findIdx] && rangeTurnEl(findRanges[findIdx]) === el)) el.scrollIntoView({ block: 'start' });
    }

    // Re-run after the conversation changed, without moving the view or the selected match
    let findRefreshTimer = 0;
    function scheduleFindRefresh() {
      if (findRefreshTimer) return;
      findRefreshTimer = setTimeout(() => {
        findRefreshTimer = 0;
        if (!findBar.hidden && findInput.value.trim()) runFind({ keep: true, scroll: false });
      }, 300);
    }

    function applyFindHighlight(scroll) {
      updateFindCount();
      if (!findRanges.length) return;
      const cur = findRanges[findIdx];

      if (scroll) {
        let el = cur.startContainer && cur.startContainer.parentElement;
        while (el && el !== turnsEl) {
          if (el.tagName === 'DETAILS' && !el.open) el.open = true;
          el = el.parentElement;
        }
      }

      if (typeof Highlight !== 'undefined' && typeof CSS !== 'undefined' && CSS.highlights) {
        try {
          const all = new Highlight();
          for (const r of findRanges) all.add(r);
          CSS.highlights.set('cc-find-all', all);
          CSS.highlights.set('cc-find-current', new Highlight(cur));
        } catch {}
      } else if (scroll) {
        try {
          const sel = window.getSelection();
          sel.removeAllRanges();
          sel.addRange(cur);
        } catch {}
      }

      if (!scroll) return;
      try {
        const rect = cur.getBoundingClientRect();
        const sRect = scrollEl.getBoundingClientRect();
        if (rect.top < sRect.top + 40 || rect.bottom > sRect.bottom - 40) {
          pinnedToBottom = false;
          scrollEl.scrollTop += (rect.top - sRect.top) - (sRect.height * 0.35);
        }
      } catch {}
    }

    // Show turns down to the newest hidden one with a match, and select its last match
    function expandFindToTurn(turnId) {
      if (!currentTab || !lastConversation) return;
      const idx = lastConversation.turns.findIndex((t) => t.id === turnId);
      if (idx < 0) return;
      currentTab.visibleTurnLimit = Math.max(24, lastConversation.turns.length - idx);
      render(currentTab);
      runFind({ scroll: false });
      let pick = -1;
      for (let i = 0; i < findRanges.length; i++) {
        const tEl = rangeTurnEl(findRanges[i]);
        if (tEl && tEl.dataset.turnId === turnId) pick = i;
      }
      if (pick >= 0) {
        findIdx = pick;
        applyFindHighlight(true);
      }
    }

    function stepFind(delta) {
      if (delta < 0 && findIdx <= 0 && findHiddenTurnIds.length) {
        expandFindToTurn(findHiddenTurnIds[findHiddenTurnIds.length - 1]);
        return;
      }
      if (!findRanges.length) {
        runFind();
        return;
      }
      findIdx = (findIdx + delta + findRanges.length) % findRanges.length;
      applyFindHighlight(true);
    }

    function toggleFind(forceOpen) {
      const open = typeof forceOpen === 'boolean' ? forceOpen : findBar.hidden;
      findBar.hidden = !open;
      if (open) {
        findInput.focus();
        findInput.select();
        runFind();
      } else {
        if (findRefreshTimer) {
          clearTimeout(findRefreshTimer);
          findRefreshTimer = 0;
        }
        clearFindHighlights();
      }
    }

    findInput.addEventListener('input', () => {
      if (findTimer) clearTimeout(findTimer);
      findTimer = setTimeout(() => {
        findTimer = 0;
        runFind();
      }, 120);
    });
    findInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        stepFind(e.shiftKey ? -1 : 1);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        toggleFind(false);
      }
    });
    findBar.addEventListener('click', (e) => {
      const act = e.target.closest('[data-find]')?.dataset.find;
      if (act === 'prev') stepFind(-1);
      else if (act === 'next') stepFind(1);
      else if (act === 'close') toggleFind(false);
    });

    launchBanner.addEventListener('click', (e) => {
      const act = e.target.closest('[data-act]')?.dataset.act;
      if (act === 'switch-term') actions.onSwitchTerminal();
      else if (act === 'launch-claude') actions.onLaunchClaude();
    });

    olderBtn.addEventListener('click', () => actions.onLoadOlder());
    windowBtn.addEventListener('click', () => {
      if (!currentTab) return;
      noteHeld();
      pinnedToBottom = false;
      currentTab.pinned = false;
      currentTab.visibleTurnLimit = Math.max(24, Number(currentTab.visibleTurnLimit || 24)) + 24;
      render(currentTab, { prepended: true });
    });
    jumpBtn.addEventListener('click', () => scrollToBottom(true));

    // Reading upward pulls in the earlier turns by itself, the way a desktop chat does: first the turns kept
    // out of the DOM, then the next page of turns from the transcript
    let autoOlderAt = 0;
    let autoOlderTimer = 0;
    function maybeLoadOlder() {
      if (!currentTab || scrollEl.scrollTop > 1200 || pinnedToBottom || autoOlderTimer) return;
      const now = Date.now();
      const st = currentTab.state || {};
      if (now - autoOlderAt < 600 || st.loadingOlder) {
        // look again later: once at the very top there are no more scroll events to ask with
        autoOlderTimer = setTimeout(() => { autoOlderTimer = 0; maybeLoadOlder(); }, 600);
        return;
      }
      if (!windowBtn.hidden) {
        autoOlderAt = now;
        windowBtn.click();
      } else if (!olderBtn.hidden && !olderBtn.disabled && st.hasOlder && !st.loadingOlder) {
        autoOlderAt = now;
        actions.onLoadOlder();
      }
    }
    scrollEl.addEventListener('scroll', maybeLoadOlder, { passive: true });
    scrollEl.addEventListener('wheel', (e) => { if (e.deltaY < 0) maybeLoadOlder(); }, { passive: true });

    // A thumbnail whose file is gone shows a placeholder instead of a broken image
    mountEl.addEventListener('error', (e) => {
      const img = e.target;
      if (!img || img.tagName !== 'IMG') return;
      const thumb = img.closest('.cc-thumb');
      if (thumb && thumb.classList.contains('is-auto')) {
        deadImages.add(img.getAttribute('src'));
        const strip = thumb.parentElement;
        thumb.remove();
        if (strip && !strip.childElementCount) strip.hidden = true;
        return;
      }
      if (thumb) thumb.classList.add('cc-thumb-missing');
    }, true);

    // A <dialog> shown modally sits in the top layer, above the app's own fixed panels; Esc closes it natively
    function closePlanModal() {
      if (planModal.open) planModal.close();
    }
    planModal.addEventListener('click', (e) => {
      if (e.target === planModal || e.target.closest('[data-plan-modal-close]')) closePlanModal();
    });

    scrollEl.addEventListener('scroll', () => {
      const dist = scrollEl.scrollHeight - scrollEl.scrollTop - scrollEl.clientHeight;
      pinnedToBottom = dist < 44;
      jumpBtn.hidden = pinnedToBottom;
      // a scroll made by keepHeld keeps its fixed point: new turns still get their real heights after it
      if (!(Math.abs(scrollEl.scrollTop - ownScrollTop) <= 1)) {
        ownScrollTop = NaN;
        noteHeld();
      }
      if (!currentTab) return;
      currentTab.pinned = pinnedToBottom;
      currentTab.scrollTop = scrollEl.scrollTop;
    }, { passive: true });

    // Scroll anchoring. WebKit (the macOS app) has none: when something above the reading position changes height
    // (earlier turns arrive, a turn is drawn for the first time, a picture loads, a row folds) the text slides
    // away. The block at the top edge is remembered on every scroll and put back where it was after a change.
    // The first and last choice differ because a page can start in the middle of a turn: that turn is rebuilt whole
    // when its beginning arrives, and the turn after it takes over as the fixed point.
    let held = null; // [{ el, top }], best first
    let ownScrollTop = NaN; // where keepHeld last put the page
    let glideUntil = 0; // a smooth scroll to the newest message is running
    function blockAt(parent, edge) {
      const kids = parent.children;
      let lo = 0;
      let hi = kids.length - 1;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (kids[mid].getBoundingClientRect().bottom > edge) hi = mid;
        else lo = mid + 1;
      }
      const el = kids[lo];
      return el && el.getBoundingClientRect().bottom > edge ? el : null;
    }
    function noteHeld() {
      held = null;
      if (pinnedToBottom) return;
      const edge = scrollEl.getBoundingClientRect().top + 1;
      let el = blockAt(turnsEl, edge);
      const outer = [el, el && el.nextElementSibling].filter(Boolean);
      // inside a long turn, the paragraph or step at the edge
      for (let d = 0; el && d < 4; d++) {
        const r = el.getBoundingClientRect();
        if (r.top >= edge || r.height < 60 || !el.matches('.cc-turn, .cc-closing, .cc-segments, .cc-work, .cc-chg, .cc-process, .cc-work-body, .cc-process-body')) break;
        const inner = blockAt(el, edge);
        if (!inner || !inner.getBoundingClientRect().height) break;
        el = inner;
      }
      if (el) held = [...new Set([el, ...outer])].map((x) => ({ el: x, top: x.getBoundingClientRect().top - edge }));
    }
    function keepHeld() {
      if (pinnedToBottom || !held || Date.now() < glideUntil) return;
      const h = held.find((x) => x.el.isConnected);
      if (!h) {
        noteHeld();
        return;
      }
      const moved = h.el.getBoundingClientRect().top - scrollEl.getBoundingClientRect().top - 1 - h.top;
      if (Math.abs(moved) < 1) return;
      scrollEl.scrollTop += moved;
      ownScrollTop = scrollEl.scrollTop;
    }
    if (typeof ResizeObserver === 'function') {
      new ResizeObserver(() => {
        if (pinnedToBottom && Date.now() >= glideUntil) scrollEl.scrollTop = scrollEl.scrollHeight;
        else keepHeld();
      }).observe(scrollInner);
    }
    scrollEl.addEventListener('wheel', () => { glideUntil = 0; }, { passive: true });

    // Back at the newest message after paging through history: drop the extra turns from the DOM again
    function maybeShrinkWindow() {
      if (!currentTab || !pinnedToBottom || !findBar.hidden) return;
      if (Number(currentTab.visibleTurnLimit || 24) <= 24) return;
      currentTab.visibleTurnLimit = 24;
      render(currentTab);
    }

    function scrollToBottom(smooth = false) {
      // from far away the turns in between are not drawn yet and their heights change on the way: go there at once
      const glide = smooth && motionOK() && scrollEl.scrollHeight - scrollEl.scrollTop - scrollEl.clientHeight < scrollEl.clientHeight * 3;
      pinnedToBottom = true;
      held = null;
      jumpBtn.hidden = true;
      scrollEl.scrollTo({
        top: scrollEl.scrollHeight,
        behavior: glide ? 'smooth' : 'auto',
      });
      if (!glide) return;
      const until = Date.now() + 700;
      glideUntil = until;
      setTimeout(() => {
        if (glideUntil !== until) return; // the user took over
        glideUntil = 0;
        pinnedToBottom = true;
        scrollEl.scrollTop = scrollEl.scrollHeight;
      }, 700);
    }

    function isDetailsOpen(key, defaultOpen) {
      if (!currentTab) return defaultOpen;
      if (currentTab.openKeys.has(key)) return true;
      if (currentTab.closedKeys.has(key)) return false;
      return defaultOpen;
    }

    function setDetailsOpen(key, open) {
      if (!currentTab) return;
      if (open) {
        currentTab.openKeys.add(key);
        currentTab.closedKeys.delete(key);
      } else {
        currentTab.openKeys.delete(key);
        currentTab.closedKeys.add(key);
      }
    }

    function renderImagesStrip(images) {
      if (!Array.isArray(images) || !images.length) return '';
      const thumbs = images.map((img) => {
        const src = Md.buildImageThumbUrl(img, currentTab);
        if (!src) return '';
        if (typeof img.off === 'number' && typeof img.idx === 'number') {
          const refJson = Md.escapeHtml(JSON.stringify({ off: img.off, idx: img.idx, u: img.u || '' }));
          return `<button type="button" class="reading__thumb cc-thumb" data-thumb-ref="${refJson}" title="点击放大"><img src="${Md.escapeHtml(src)}" alt="图片" loading="lazy" /></button>`;
        }
        return `<button type="button" class="reading__thumb cc-thumb" title="点击放大"><img src="${Md.escapeHtml(src)}" alt="图片" /></button>`;
      }).filter(Boolean).join('');
      return thumbs ? `<div class="cc-thumbs">${thumbs}</div>` : '';
    }

    // Pictures a message points at by path: read from the machine the conversation runs on. One that can't be
    // read disappears (the path may only have been mentioned) and is not asked for again.
    const deadImages = new Set();
    function pathImageSrc(p) {
      const st = (currentTab && currentTab.state) || {};
      const tabObj = (currentTab && currentTab.tabObj) || {};
      const q = new URLSearchParams({ path: p, cwd: tabObj.cwd || st.cwd || '', nodeId: (currentTab && currentTab.nodeId) || st.nodeId || '' });
      return `/api/raw-file?${q.toString()}`;
    }
    function pathImagesHtml(paths, { keepMissing = false } = {}) {
      const items = paths.map((p) => [p, pathImageSrc(p)]).filter(([, src]) => keepMissing || !deadImages.has(src));
      if (!items.length) return '';
      return `<div class="cc-thumbs cc-pics${items.length === 1 ? ' is-single' : ''}">${items.map(([p, src]) => `<button type="button" class="reading__thumb cc-thumb cc-pic${keepMissing ? '' : ' is-auto'}" data-thumb-path="${Md.escapeHtml(p)}" title="${Md.escapeHtml(p)}"><img src="${Md.escapeHtml(src)}" alt="${Md.escapeHtml(p.split('/').pop())}" loading="lazy" decoding="async" /></button>`).join('')}</div>`;
    }
    function answerImagesPart(text) {
      const paths = Md.imagePaths(text);
      if (!paths.length) return null;
      return { key: 'pics', sig: paths.join('|'), html: () => pathImagesHtml(paths) || '<span class="cc-pics" hidden></span>' };
    }

    // What the user sent: "[附件] /path" lines become the picture or a file link, the rest keeps its line breaks
    function splitUserText(text) {
      const pics = [];
      const files = [];
      const rest = String(text || '').split('\n').filter((l) => {
        const m = /^\[附件\]\s+(\/\S.*)$/.exec(l.trim());
        if (!m) return true;
        (/\.(?:png|jpe?g|gif|webp|svg|bmp)$/i.test(m[1]) ? pics : files).push(m[1]);
        return false;
      }).join('\n').trim();
      return { rest, pics, files };
    }

    function renderFileChip(filePath) {
      const clean = String(filePath || '').trim();
      if (!clean) return '';
      return `<a href="#" class="md-file-link cc-file-chip" data-file-path="${Md.escapeHtml(clean)}" title="点击预览 · ⌘点击在 Mac 打开 · ⌥点击在 Finder 中显示">${Md.escapeHtml(clean)}</a>`;
    }

    function safeHttpUrl(raw) {
      const s = String(raw || '').trim();
      if (!s) return '';
      try {
        const u = new URL(s);
        if (u.protocol === 'http:' || u.protocol === 'https:') return u.href;
      } catch {}
      return '';
    }

    function parseWebSearchOutput(outputText) {
      let text = String(outputText || '').trim();
      if (!text) return { links: [], summaryMd: '' };

      text = text.replace(/^\s*Web search results for query:\s*"[^\n]*"\s*\n*/i, '');

      const links = [];
      const seenUrls = new Set();
      text = text.replace(/^\s*Links:\s*(\[[^\n]*\])\s*\n*/gm, (m, jsonStr) => {
        try {
          const arr = JSON.parse(jsonStr);
          if (Array.isArray(arr)) {
            for (const item of arr) {
              if (!item || typeof item !== 'object') continue;
              const url = safeHttpUrl(item.url);
              if (!url || seenUrls.has(url)) continue;
              seenUrls.add(url);
              let host = '';
              try { host = new URL(url).hostname.replace(/^www\./, ''); } catch {}
              const title = String(item.title || host || url).trim();
              links.push({ title, url, host: host || title });
            }
            return '';
          }
        } catch {}
        return m;
      });

      text = text.replace(/\n*REMINDER:\s*You MUST include the sources above[\s\S]*$/i, '').trim();
      return { links, summaryMd: text };
    }

    // An edit's result shows the edited lines numbered ("  42→text"): where the new text sits gives the line
    // numbers of the diff; 0 when it can't be told
    function editStartLine(oldStr, newStr, output) {
      const b = String(newStr || '').split('\n');
      if (!output || !String(oldStr || '').length) return 0;
      const numbered = [];
      for (const ln of String(output).split('\n')) {
        const m = /^\s*(\d+)(?:→|\t)(.*)$/.exec(ln);
        if (m) numbered.push([Number(m[1]), m[2]]);
      }
      if (!numbered.length) return 0;
      // the first line of the new text that is not blank and appears once in the snippet
      for (let k = 0; k < b.length; k++) {
        if (!b[k].trim()) continue;
        const hits = numbered.filter(([, t]) => t === b[k]);
        if (hits.length !== 1) continue;
        // the lines before the change are the same in old and new, so the start holds for both
        const start = hits[0][0] - k;
        return start > 0 ? start : 0;
      }
      return 0;
    }

    function isRedundantMutationOutput(text) {
      const s = String(text || '').trim();
      if (!s) return true;
      // also "The file … has been updated. Here's the result of running `cat -n` on a snippet…": the diff shows it
      return /^(?:The file .+ has been (?:updated|created|written)(?:\s+successfully)?\.?|File (?:created|updated|written) successfully(?:\s+at:?.+)?)$/i.test(s)
        || /^The file \S.* has been (?:updated|created|written)(?: successfully)?\. Here's the result of running `cat -n`/i.test(s);
    }

    function formatToolOutputPre(outputText, isError) {
      if (!outputText) return '';
      return `<pre class="cc-io-pre${isError ? ' is-error' : ''}">${Md.linkText(outputText.slice(0, 12000), { paths: false })}${outputText.length > 12000 ? '\n… [输出已截断]' : ''}</pre>`;
    }

    function renderTodoInlineHtml(list) {
      const items = Array.isArray(list) ? list : [];
      if (!items.length) return '';
      return `<div class="cc-todo-inline">${items.map((it) => {
        const st = String(it.status || 'pending').toLowerCase();
        const cls = st === 'completed' || st === 'done'
          ? 'is-done'
          : (st === 'in_progress' || st === 'in-progress' || st === 'running')
            ? 'is-active'
            : 'is-pending';
        const mark = cls === 'is-done' ? '✓' : '';
        const label = it.content || it.step || it.title || '';
        return `<div class="cc-todo-item ${cls}"><span class="cc-todo-dot">${mark}</span><span class="cc-todo-txt">${Md.escapeHtml(label)}</span></div>`;
      }).join('')}</div>`;
    }

    const TOOL_CAT_SVGS = {
      read: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"><path d="M4 2.5h5.5L12.5 5.5v8a1 1 0 0 1-1 1h-7.5a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1z"/><path d="M9.5 2.5v3h3"/><path d="M5.5 8.5h5M5.5 11h3.5"/></svg>',
      edit: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"><path d="M11.2 2.5a1.6 1.6 0 0 1 2.3 2.3L6.2 12.1 3 13l.9-3.2 7.3-7.3z"/></svg>',
      write: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"><path d="M11.2 2.5a1.6 1.6 0 0 1 2.3 2.3L6.2 12.1 3 13l.9-3.2 7.3-7.3z"/></svg>',
      bash: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 5l3 3-3 3"/><path d="M8 11.5h4.5"/></svg>',
      search: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"><circle cx="7" cy="7" r="4"/><path d="M10.2 10.2l3.3 3.3"/></svg>',
      web: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="8" r="5.5"/><path d="M2.8 8h10.4"/><path d="M8 2.5c1.8 1.7 1.8 9.3 0 11M8 2.5c-1.8 1.7-1.8 9.3 0 11"/></svg>',
      agent: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"><path d="M8 2l1.2 3.3L12.5 6.5l-3.3 1.2L8 11l-1.2-3.3L3.5 6.5l3.3-1.2L8 2z"/><path d="M12.5 10.5l.6 1.4 1.4.6-1.4.6-.6 1.4-.6-1.4-1.4-.6 1.4-.6.6-1.4z"/></svg>',
      plan: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"><path d="M3 4.5l1.3 1.3L6.5 3.5"/><path d="M8.5 4.8h4.5"/><path d="M3 8.5l1.3 1.3L6.5 7.5"/><path d="M8.5 8.8h4.5"/><circle cx="4.3" cy="12" r="1"/><path d="M8.5 12h4.5"/></svg>',
      skill: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"><path d="M3 3.5h4a1.5 1.5 0 0 1 1.5 1.5v8.5a1.2 1.2 0 0 0-1.2-1.2H3V3.5z"/><path d="M13 3.5H9A1.5 1.5 0 0 0 7.5 5v8.5a1.2 1.2 0 0 1 1.2-1.2H13V3.5z"/></svg>',
      other: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="8" r="2.2"/><path d="M8 2.5v1.3M8 12.2v1.3M2.5 8h1.3M12.2 8h1.3M4.1 4.1l.9.9M11 11l.9.9M11.9 4.1l-.9.9M5 11l-.9.9"/></svg>',
    };

    function renderToolIcon(tool, category, quiet = false) {
      if (isToolLive(tool)) {
        return '<span class="cc-ti cc-ti-spin"></span>';
      }
      if (tool.isError && quiet) {
        const qc = Object.prototype.hasOwnProperty.call(TOOL_CAT_SVGS, category) ? category : 'other';
        return `<span class="cc-ti cc-ti-cat is-${qc} has-err" title="这一步出错">${TOOL_CAT_SVGS[qc]}</span>`;
      }
      if (tool.isError) {
        return '<span class="cc-ti cc-ti-err"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7"/></svg></span>';
      }
      const cat = Object.prototype.hasOwnProperty.call(TOOL_CAT_SVGS, category) ? category : 'other';
      return `<span class="cc-ti cc-ti-cat is-${cat}">${TOOL_CAT_SVGS[cat]}</span>`;
    }

    // A page of history carries tool output clipped; the whole output is fetched when asked for
    function fullOutputOf(tool) {
      const m = currentTab && currentTab.fullOutputs;
      return m && m.has(tool.id) ? m.get(tool.id) : null;
    }

    function fullOutputBtnHtml(tool) {
      if (!Number.isInteger(tool.fullOff) || fullOutputOf(tool) !== null) return '';
      const busy = Boolean(currentTab && currentTab.fullPending && currentTab.fullPending.has(tool.id));
      return `<button type="button" class="cc-mini-btn cc-full-btn" data-tool-full="${Md.escapeHtml(tool.id)}" data-off="${tool.fullOff}"${busy ? ' disabled' : ''}>${busy ? '加载中…' : '加载完整输出'}</button>`;
    }

    function renderToolBodyHtml(tool) {
      const inp = tool.input && typeof tool.input === 'object' ? tool.input : {};
      const fullOut = fullOutputOf(tool);
      const rawOut = fullOut !== null ? fullOut : tool.output;
      const outputText = rawOut ? Md.stripAnsi(rawOut).trim() : '';
      const imgsHtml = renderImagesStrip(tool.images);
      const name = String(tool.toolName || '');
      const chunks = [];

      if (name === 'WebSearch') {
        const ws = parseWebSearchOutput(outputText);
        if (ws.links.length) {
          chunks.push(
            `<div class="cc-web-sources">${ws.links.map((lk) => {
              const showTitle = lk.title && lk.title.toLowerCase() !== lk.host.toLowerCase();
              return `<a href="${Md.escapeHtml(lk.url)}" target="_blank" rel="noopener noreferrer" class="cc-web-pill" title="${Md.escapeHtml(lk.url)}"><span class="cc-web-host">${Md.escapeHtml(lk.host)}</span>${showTitle ? `<span class="cc-web-title">${Md.escapeHtml(lk.title)}</span>` : ''}</a>`;
            }).join('')}</div>`
          );
        }
        if (ws.summaryMd) {
          chunks.push(`<div class="cc-web-summary cc-md">${Md.renderMarkdown(ws.summaryMd)}</div>`);
        } else if (outputText && !ws.links.length) {
          chunks.push(formatToolOutputPre(outputText, tool.isError));
        }
      } else if (name === 'WebFetch') {
        const href = safeHttpUrl(inp.url);
        if (href) {
          chunks.push(`<div class="cc-io-path"><a href="${Md.escapeHtml(href)}" target="_blank" rel="noopener noreferrer" class="cc-ext-link">${Md.escapeHtml(href)}</a></div>`);
        }
        if (outputText) chunks.push(formatToolOutputPre(outputText, tool.isError));
      } else if (
        name === 'Bash'
        || name === 'bash'
        || name === 'mcp__magpie__Bash'
        || name === 'mcp__mac-industrial__mac_host_exec'
      ) {
        const cmd = String(inp.command || '').trim();
        const cmdHtml = cmd ? `<div class="cc-term-cmd"><span class="cc-term-prompt">$</span><code>${Md.escapeHtml(cmd)}</code></div>` : '';
        const outHtml = outputText ? formatToolOutputPre(outputText, tool.isError) : '';
        if (cmdHtml || outHtml) {
          const copyBtn = `<button type="button" class="cc-code-btn cc-block-copy" data-copy-block title="复制命令和输出" aria-label="复制命令和输出">${COPY_SVG}</button>`;
          chunks.push(`<div class="cc-term-block">${copyBtn}${cmdHtml}${outHtml}</div>`);
        }
      } else if (name === 'Edit') {
        if (inp.file_path) chunks.push(`<div class="cc-io-path">${renderFileChip(inp.file_path)}</div>`);
        chunks.push(Md.renderDiffHtml(inp.old_string || '', inp.new_string || '', 180, editStartLine(inp.old_string, inp.new_string, outputText)));
        if (outputText && (tool.isError || !isRedundantMutationOutput(outputText))) {
          chunks.push(formatToolOutputPre(outputText, tool.isError));
        }
      } else if (name === 'MultiEdit' && Array.isArray(inp.edits)) {
        if (inp.file_path) chunks.push(`<div class="cc-io-path">${renderFileChip(inp.file_path)}</div>`);
        chunks.push(inp.edits.slice(0, 8).map((ed) => Md.renderDiffHtml(ed.old_string || '', ed.new_string || '')).join(''));
        if (outputText && (tool.isError || !isRedundantMutationOutput(outputText))) {
          chunks.push(formatToolOutputPre(outputText, tool.isError));
        }
      } else if (name === 'Write') {
        if (inp.file_path) chunks.push(`<div class="cc-io-path">${renderFileChip(inp.file_path)}</div>`);
        const content = String(inp.content || '');
        if (content) {
          chunks.push(`<pre class="cc-io-pre">${Md.escapeHtml(content.slice(0, 6000))}${content.length > 6000 ? '\n… [内容已截断]' : ''}</pre>`);
        }
        if (outputText && (tool.isError || !isRedundantMutationOutput(outputText))) {
          chunks.push(formatToolOutputPre(outputText, tool.isError));
        }
      } else if (name === 'TodoWrite' && Array.isArray(inp.todos)) {
        const listHtml = renderTodoInlineHtml(inp.todos);
        if (listHtml) chunks.push(listHtml);
      } else if (/(?:^|_)update_plan$/i.test(name) && Array.isArray(inp.items)) {
        const listHtml = renderTodoInlineHtml(inp.items);
        if (listHtml) chunks.push(listHtml);
        if (outputText) chunks.push(formatToolOutputPre(outputText, tool.isError));
      } else if (name === 'REPL') {
        const code = String(inp.code || '').trim();
        if (code) chunks.push(`<pre class="cc-io-pre">${Md.escapeHtml(code)}</pre>`);
        if (outputText) {
          chunks.push(`<div class="cc-io-section"><div class="cc-io-label">${tool.isError ? '错误输出' : '输出'}</div>${formatToolOutputPre(outputText, tool.isError)}</div>`);
        }
      } else if (name === 'Skill') {
        if (outputText) chunks.push(`<div class="cc-muted">${Md.escapeHtml(outputText)}</div>`);
      } else if (name === 'Read' || name === 'Grep' || name === 'Glob') {
        if (outputText) chunks.push(formatToolOutputPre(outputText, tool.isError));
      } else {
        if (Object.keys(inp).length > 0) {
          try {
            chunks.push(`<div class="cc-io-section"><div class="cc-io-label">参数</div><pre class="cc-io-pre">${Md.escapeHtml(JSON.stringify(inp, null, 2).slice(0, 4000))}</pre></div>`);
          } catch {}
        }
        if (outputText) {
          chunks.push(`<div class="cc-io-section"><div class="cc-io-label">${tool.isError ? '错误输出' : '输出'}</div>${formatToolOutputPre(outputText, tool.isError)}</div>`);
        }
      }

      if (imgsHtml) chunks.push(imgsHtml);
      const fullBtn = fullOutputBtnHtml(tool);
      if (fullBtn) chunks.push(`<div class="cc-full-row">${fullBtn}</div>`);
      return chunks.join('');
    }

    function hasToolBody(tool) {
      if (!tool) return false;
      const inp = tool.input && typeof tool.input === 'object' ? tool.input : {};
      const name = String(tool.toolName || '');
      if (tool.output && tool.output.trim()) return true;
      if (Array.isArray(tool.images) && tool.images.length > 0) return true;
      if (
        ['Bash', 'bash', 'mcp__magpie__Bash', 'mcp__mac-industrial__mac_host_exec'].includes(name)
        && inp.command
      ) {
        return true;
      }
      if (
        ['Edit', 'MultiEdit', 'Write'].includes(name)
        && (inp.file_path || inp.old_string || inp.new_string || inp.content || (Array.isArray(inp.edits) && inp.edits.length))
      ) {
        return true;
      }
      if (name === 'WebFetch' && inp.url) return true;
      if (name === 'TodoWrite' && Array.isArray(inp.todos) && inp.todos.length) return true;
      if (/(?:^|_)update_plan$/i.test(name) && Array.isArray(inp.items) && inp.items.length) return true;
      if (!['Read', 'Grep', 'Glob', 'Skill', 'WebSearch'].includes(name) && Object.keys(inp).length > 0) return true;
      return false;
    }

    function renderToolRowHtml(tool, quiet = false) {
      const active = isToolLive(tool);
      const stopped = tool.status === 'running' && !active && !tool.sentOff;
      const d = Act.describe(tool, active);
      const detailKey = `tool:${tool.id}`;
      const hasBody = hasToolBody(tool);
      const open = hasBody && isDetailsOpen(detailKey, false);
      let bodyInner = '';
      if (hasBody) {
        if (open) {
          lazyBodies.delete(detailKey);
          bodyInner = renderToolBodyHtml(tool);
        } else {
          lazyBodies.set(detailKey, (bodyEl) => { bodyEl.innerHTML = renderToolBodyHtml(tool); });
        }
      }

      const statusCls = active
        ? 'is-running'
        : stopped
          ? 'is-stopped'
          : tool.isError
            ? 'is-error'
            : 'is-done';

      const iconHtml = renderToolIcon(tool, d.category, quiet);

      const targetHtml = d.target
        ? (d.filePath
          ? `<a href="#" class="md-file-link cc-tool-target" data-file-path="${Md.escapeHtml(d.filePath)}" title="${Md.escapeHtml(d.filePath)}">${Md.escapeHtml(d.target)}</a>`
          : `<span class="cc-tool-target" title="${Md.escapeHtml(d.target)}">${Md.escapeHtml(d.target)}</span>`)
        : '';

      const diffBadge = (d.added > 0 || d.removed > 0)
        ? `<span class="cc-diff-badge">${d.added ? `<span class="add">+${d.added}</span>` : ''}${d.removed ? `<span class="del">-${d.removed}</span>` : ''}</span>`
        : '';

      const elapsedMs = tool.finishedAt && tool.startedAt
        ? Math.max(0, tool.finishedAt - tool.startedAt)
        : 0;
      const elapsedStr = elapsedMs >= 500 ? Act.duration(elapsedMs) : '';

      return `
        <details class="cc-tool ${statusCls}${hasBody ? ' is-expandable' : ' is-static'}${quiet ? ' is-quiet' : ''}" data-key="${Md.escapeHtml(detailKey)}"${hasBody && !open ? ' data-lazy="1"' : ''}${open ? ' open' : ''}>
          <summary class="cc-tool-head">
            ${iconHtml}
            <span class="cc-tool-verb">${Md.escapeHtml(d.verb)}</span>
            ${targetHtml ? `<span class="cc-tool-sep" aria-hidden="true"></span>${targetHtml}` : ''}
            ${d.detail ? `<span class="cc-tool-detail">${Md.escapeHtml(d.detail)}</span>` : ''}
            ${stopped ? '<span class="cc-tool-detail cc-tool-stopped">未完成</span>' : ''}
            ${diffBadge}
            <span class="cc-tool-elapsed"${active && tool.startedAt ? ` data-since="${tool.startedAt}"` : ''}>${Md.escapeHtml(active ? stepTimer(tool.startedAt) : elapsedStr)}</span>
            ${hasBody ? '<span class="cc-tool-chev" aria-hidden="true">▸</span>' : ''}
          </summary>
          ${hasBody ? `<div class="cc-tool-body">${bodyInner}</div>` : ''}
        </details>
      `;
    }

    function renderQuestionCardHtml(tool) {
      const inp = tool.input && typeof tool.input === 'object' ? tool.input : {};
      const questions = Array.isArray(inp.questions) ? inp.questions : [];
      const approval = tool.approval;
      const answers = (approval && approval.answers) || inp.answers || null;
      const summaryRows = questions.map((q) => {
        const ans = answers && answers[q.question] ? answers[q.question] : (tool.output ? '已回答' : '等待回答');
        return `<div class="cc-q-done-row"><span class="cc-q-header">${Md.escapeHtml(q.header || q.question)}</span><span class="cc-q-done-val">${Md.escapeHtml(ans)}</span></div>`;
      }).join('');
      return `
        <div class="cc-card cc-q-card is-resolved">
          <div class="cc-card-head">
            <span class="cc-card-badge">问答</span>
            <span class="cc-card-status">${approval && approval.decision === 'deny' ? '已跳过' : tool.status === 'running' ? '等待回答' : '已回答'}</span>
          </div>
          ${summaryRows || `<div class="cc-q-done-val">${Md.escapeHtml(tool.output || '已处理')}</div>`}
        </div>
      `;
    }

    function renderPlanCardHtml(tool) {
      const inp = tool.input && typeof tool.input === 'object' ? tool.input : {};
      const planText = String(inp.plan || inp.content || (tool.approval && tool.approval.plan) || '');
      const planFileName = inp.file_path ? Act.basename(inp.file_path) : '';
      const approval = tool.approval;
      if (!currentTab.planExpanded) currentTab.planExpanded = new Set();
      const expanded = currentTab.planExpanded.has(tool.id);

      let statusText = planFileName || '计划方案';
      if (approval && approval.decision === 'approve') statusText = '已批准执行';
      else if (approval && approval.decision === 'reject') statusText = '已退回修改';
      else if (tool.status === 'running') statusText = '等待确认';

      return `
        <div class="cc-card cc-plan-card is-resolved">
          <div class="cc-card-head">
            <div class="cc-card-head-l">
              <span class="cc-card-badge cc-card-badge--plan">实现计划</span>
              <span class="cc-card-status">${Md.escapeHtml(statusText)}</span>
            </div>
            <div class="cc-card-head-r">
              ${planText ? `<button type="button" class="cc-mini-btn" data-plan-toggle-expand="${Md.escapeHtml(tool.id)}">${expanded ? '收起' : '展开全文'}</button>` : ''}
              ${planText ? `<button type="button" class="cc-mini-btn" data-plan-fullscreen="${Md.escapeHtml(tool.id)}">全屏查看</button>` : ''}
            </div>
          </div>
          <div class="cc-plan-body cc-md${expanded ? ' is-expanded' : ''}">${planText ? Md.renderMarkdown(planText) : '<p class="cc-muted">暂无计划正文</p>'}</div>
        </div>
      `;
    }

    function renderThinkingHtml(part) {
      const thinkKey = `think:${part.id}`;
      // Thinking stays one line (it used to open while streaming and snap shut when the next step came,
      // which made the whole conversation jump); while active the line shows the newest thought
      const thinkLines = part.text.split('\n').map((l) => l.trim()).filter(Boolean);
      const firstLine = ((part.active ? thinkLines[thinkLines.length - 1] : thinkLines[0]) || '思考过程').slice(0, 96);
      const thinkOpen = isDetailsOpen(thinkKey, false);
      let thinkBody = '';
      if (thinkOpen) {
        lazyBodies.delete(thinkKey);
        thinkBody = Md.renderMarkdown(part.text);
      } else {
        lazyBodies.set(thinkKey, (bodyEl) => { bodyEl.innerHTML = Md.renderMarkdown(part.text); });
      }
      return `
        <details class="cc-thinking${part.active ? ' is-active' : ''}" data-key="${Md.escapeHtml(thinkKey)}"${thinkOpen ? ' open' : ' data-lazy="1"'}>
          <summary class="cc-thinking-sum">
            <span class="cc-think-tag">${part.active ? '思考中' : '思考'}</span>
            <span class="cc-think-preview">${Md.escapeHtml(firstLine)}</span>
          </summary>
          <div class="cc-thinking-body">${thinkBody}</div>
        </details>
      `;
    }

    function processInnerParts(seg) {
      const parts = [];
      seg.parts.forEach((part, i) => {
        if (part.kind === 'thinking') {
          parts.push({ key: `think:${part.id}`, sig: `${part.active ? 1 : 0}:${(part.text || '').length}`, html: () => renderThinkingHtml(part) });
        } else if (part.kind === 'text') {
          parts.push({ key: `text:${part.id || i}`, sig: String((part.text || '').length), html: () => `<div class="cc-mid-text cc-md">${Md.renderMarkdown(part.text)}</div>` });
        } else if (part.kind === 'work') {
          for (const t of part.tools) parts.push(toolPart(t));
        }
      });
      return parts;
    }

    const PROC_CHEV_SVG = '<svg class="cc-process-chev" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="4 6 8 10 12 6"/></svg>';

    // The 执行过程 fold is a container updated in place: its label and rows change, the element (and
    // whether the user opened or closed it) stays
    function processPart(seg, turn) {
      const defaultOpen = turn.active || Boolean(currentTab && currentTab.globalExpand);
      const open = isDetailsOpen(seg.id, defaultOpen);
      const allTools = [];
      for (const part of seg.parts) {
        if (part.kind === 'work' && Array.isArray(part.tools)) allTools.push(...part.tools);
      }
      const running = Boolean(seg.hasPendingTool && turn.active);
      const toolSum = allTools.length ? Act.summarize(allTools, running) : '';
      const took = allTools.length ? groupTime(allTools) : '';
      const durPart = running ? '进行中' : (took ? `用时 ${took}` : '');
      const procLabel = toolSum
        ? (durPart ? `${toolSum} · ${durPart}` : toolSum)
        : `${durPart || '执行过程'}${seg.notes ? ` · ${seg.notes} 条思考与说明` : ''}`;
      const inner = processInnerParts(seg);
      return {
        key: seg.id,
        shell: 'proc',
        sig: `${open ? 1 : 0}|${running ? 1 : 0}|${procLabel}|${partsSig(inner)}`,
        html: () => `<details class="cc-process" data-key="${Md.escapeHtml(seg.id)}"><summary class="cc-process-sum"><span class="cc-process-label"></span>${PROC_CHEV_SVG}</summary><div class="cc-process-body"></div></details>`,
        fill: (el) => {
          el.classList.toggle('is-running', running);
          const lbl = el.querySelector('.cc-process-label');
          if (lbl && lbl.textContent !== procLabel) lbl.textContent = procLabel;
          const body = el.querySelector(':scope > .cc-process-body');
          if (open) {
            lazyBodies.delete(seg.id);
            delete el.dataset.lazy;
            if (body) patchChildren(body, inner);
          } else {
            el.dataset.lazy = '1';
            lazyBodies.set(seg.id, (bodyEl) => patchChildren(bodyEl, inner));
          }
          if (el.open !== open) el.open = open;
        },
      };
    }

    function renderSegmentHtml(seg, turn) {
      if (seg.kind === 'compact') {
        const lbl = seg.status === 'compacting'
          ? '正在压缩对话上下文…'
          : `上下文已压缩${seg.preTokens ? ` · 压缩前 ${Act.formatTokens(seg.preTokens)} tokens` : ''}${seg.trigger === 'manual' ? '（手动）' : ''}`;
        return `<div class="cc-compact ${seg.status === 'compacting' ? 'is-running' : ''}"><span class="cc-compact-line"></span><span>${Md.escapeHtml(lbl)}</span><span class="cc-compact-line"></span></div>`;
      }

      if (seg.kind === 'notice') {
        const kindCls = `cc-notice cc-notice--${Md.escapeHtml(seg.noticeKind || 'info')}`;
        const text = String(seg.text || '').trim();
        const firstLine = text.split('\n')[0];
        if (text.length <= 110 && !text.includes('\n')) {
          return `<div class="${kindCls}"><span class="cc-notice-txt">${Md.escapeHtml(text)}</span></div>`;
        }
        // Long CLI notices (mode explanations, task output) stay one line until opened
        return `<details class="${kindCls} cc-notice--long"><summary><span class="cc-notice-txt">${Md.escapeHtml(firstLine)}</span></summary><div class="cc-notice-full">${Md.escapeHtml(text)}</div></details>`;
      }

      if (seg.kind === 'question') return renderQuestionCardHtml(seg.tool);
      if (seg.kind === 'plan') return renderPlanCardHtml(seg.tool);

      return '';
    }

    // A turn that waited on a background task or sat at a prompt overnight reports its wall time (e.g. 73h):
    // past a few hours that number says nothing about the work, so it is shown as "> 6h"
    // how long the running step has been at it, once that is worth knowing
    function stepTimer(startedAt) {
      return startedAt && Date.now() - startedAt >= 2000 ? runTimer(startedAt) : '';
    }

    function runTimer(startedAt) {
      const ms = Math.max(0, Date.now() - startedAt);
      return ms > 6 * 3600 * 1000 ? '' : Act.duration(ms);
    }

    function turnDuration(ms) {
      return Number(ms) > 6 * 3600 * 1000 ? '超过 6 小时' : Act.duration(ms);
    }

    function renderTurnFooterHtml(turn, answerText) {
      const hasClosing = Boolean(answerText !== undefined ? answerText : (turn.closing && turn.closing.text));
      const s = turn.stats;
      if (!hasClosing && !s) return '';

      let statsInlineHtml = '';
      let statsPopoverHtml = '';
      if (s) {
        const durStr = s.durationMs ? turnDuration(s.durationMs) : '';
        const outTok = Number(s.outputTokens || 0);
        const inTok = Number(s.inputTokens || 0);
        const cacheRead = Number(s.cacheReadTokens || 0);
        const cacheCreate = Number(s.cacheCreationTokens || 0);
        const totalIn = inTok + cacheRead + cacheCreate;
        const cacheHit = totalIn > 0 ? Math.round((cacheRead / totalIn) * 100) : 0;
        const modelShort = s.model ? Act.formatModelName(s.model) : '';

        const isOpen = openStatsTurnId === turn.id;
        const summaryParts = [
          durStr && `用时 ${durStr}`,
          outTok && `输出 ${Act.formatTokens(outTok)}`,
          modelShort,
        ].filter(Boolean);

        statsInlineHtml = `
          <div class="cc-stats-line">
            <span>${Md.escapeHtml(summaryParts.join(' · ') || '已完成')}</span>
            <button type="button" class="cc-stats-btn" data-stats-toggle="${Md.escapeHtml(turn.id)}">${isOpen ? '收起统计' : '详情'}</button>
          </div>
        `;
        if (isOpen) {
          statsPopoverHtml = `
            <div class="cc-stats-popover">
              <div class="cc-stat-cell"><label>总耗时</label><span>${Md.escapeHtml(durStr || '—')}</span></div>
              <div class="cc-stat-cell"><label>请求轮次</label><span>${Number(s.requests || 1)}</span></div>
              <div class="cc-stat-cell"><label>直传输入 / 输出</label><span>${Act.formatTokens(inTok)} / ${Act.formatTokens(outTok)}</span></div>
              <div class="cc-stat-cell"><label>缓存读取 / 写入</label><span>${Act.formatTokens(cacheRead)} / ${Act.formatTokens(cacheCreate)}</span></div>
              <div class="cc-stat-cell"><label>缓存命中率</label><span>${cacheHit}%</span></div>
              <div class="cc-stat-cell"><label>模型</label><span>${Md.escapeHtml(s.model ? Act.formatModelName(s.model) : '—')}</span></div>
            </div>
          `;
        }
      }

      const copyHtml = hasClosing
        ? `<button type="button" class="cc-copy-btn" data-copy-turn="${Md.escapeHtml(turn.id)}" title="复制回复 Markdown"><svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5" y="5" width="8.5" height="8.5" rx="1.5"/><path d="M3 11V3.5A1.5 1.5 0 0 1 4.5 2H11"/></svg><span>复制</span></button>`
        : '<span></span>';

      return `
        <div class="cc-stats-wrap">
          <div class="cc-turn-foot">
            <div class="cc-turn-foot-l">${copyHtml}</div>
            ${statsInlineHtml}
          </div>
          ${statsPopoverHtml}
        </div>
      `;
    }

    // a long message is clamped to about ten lines with a fade; pictures sit above the bubble
    function clockTime(ts) {
      const d = new Date(ts);
      if (!ts || Number.isNaN(d.getTime())) return { short: '', full: '' };
      const pad = (n) => String(n).padStart(2, '0');
      const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
      const now = new Date();
      const day = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
      const diffDays = Math.round((day(now) - day(d)) / 86400000);
      const md = `${d.getMonth() + 1}月${d.getDate()}日`;
      const short = diffDays === 0 ? hm
        : diffDays === 1 ? `昨天 ${hm}`
          : d.getFullYear() === now.getFullYear() ? `${md} ${hm}` : `${d.getFullYear()}年${md}`;
      return { short, full: `${d.getFullYear()}年${md} ${hm}` };
    }

    const COPY_SVG = '<svg class="cc-copy-ico" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5" y="5" width="8.5" height="8.5" rx="1.8"/><path d="M3 11V3.8A1.8 1.8 0 0 1 4.8 2H11"/></svg>'
      + '<svg class="cc-check-ico" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="3.5 8.5 6.5 11.5 12.5 4.5"/></svg>';

    // 简洁: the row under a finished turn: how long it took, what it changed, when it ended (as the terminal's
    // "Baked for 21m 31s · done 11:10 PM"). A short exchange shows it on hover only.
    function renderBriefFootHtml(turn, answerText) {
      const s = turn.stats || {};
      const when = clockTime(turn.finishedAt || turn.startedAt);
      const tip = [
        when.full,
        s.outputTokens ? `输出 ${Act.formatTokens(s.outputTokens)} tokens` : '',
        s.model ? Act.formatModelName(s.model) : '',
      ].filter(Boolean).join(' · ');
      const changes = Act.fileChanges(turn.brief.steps.filter((x) => x.kind === 'tool').map((x) => x.tool));
      const added = changes.reduce((n, c) => n + c.added, 0);
      const removed = changes.reduce((n, c) => n + c.removed, 0);
      const long = turn.durationMs >= 20000 || changes.length > 0;
      const bits = [
        long && turn.durationMs ? `<span>用时 ${Md.escapeHtml(turnDuration(turn.durationMs))}</span>` : '',
        changes.length ? `<span title="${Md.escapeHtml(changes.map((c) => c.path).join('\n'))}">改动 ${changes.length} 个文件 <span class="cc-diff-badge">${added ? `<span class="add">+${added}</span>` : ''}${removed ? `<span class="del">−${removed}</span>` : ''}</span></span>` : '',
        when.short ? `<span title="${Md.escapeHtml(tip)}">${Md.escapeHtml(when.short)}</span>` : '',
      ].filter(Boolean);
      return `
        <div class="cc-stats-wrap cc-b-foot${long ? ' is-long' : ''}">
          <div class="cc-turn-foot">
            <div class="cc-turn-foot-l">
              <span class="cc-b-when">${bits.join('')}</span>
              ${answerText ? `<button type="button" class="cc-copy-btn" data-copy-turn="${Md.escapeHtml(turn.id)}" title="复制回复" aria-label="复制回复">${COPY_SVG}<span>复制</span></button>` : ''}
            </div>
          </div>
        </div>
      `;
    }

    function renderUserHtml(u, expanded) {
      const { rest, pics, files } = splitUserText(u.text);
      const { quotes, text: txt } = Extras.splitQuotes(rest);
      const long = txt.split('\n').length > 10 || txt.length > 640;
      return `
        <div class="cc-user" data-user-id="${Md.escapeHtml(u.id)}">
          ${renderImagesStrip(u.images)}
          ${pics.length && !(u.images || []).length ? pathImagesHtml(pics, { keepMissing: true }) : ''}
          ${files.length ? `<div class="cc-user-files">${files.map(renderFileChip).join('')}</div>` : ''}
          ${txt ? `<div class="cc-user-bubble${long && !expanded ? ' is-clamped' : ''}">${quotesHtml(quotes)}${Md.linkText(txt)}</div>` : ''}
          ${long ? `<button type="button" class="cc-user-expand" data-user-expand="${Md.escapeHtml(u.id)}">${expanded ? '收起' : '展开'}</button>` : ''}
          ${embedded || !txt ? '' : `<div class="cc-user-acts"><button type="button" class="cc-copy-btn" data-user-copy="${Md.escapeHtml(u.id)}" title="复制这条消息" aria-label="复制这条消息">${COPY_SVG}</button><button type="button" data-user-rewind="${Md.escapeHtml(u.id)}" title="退回到这条消息之前（会先让你选恢复什么）"><svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5.5 3 2.5 6l3 3"/><path d="M2.5 6h6.75a3.75 3.75 0 0 1 0 7.5H6"/></svg>退回到这里</button></div>`}
        </div>
      `;
    }

    function quotesHtml(quotes) {
      return quotes.map((q) => `<blockquote class="cc-user-quote">${Md.escapeHtml(q)}</blockquote>`).join('');
    }

    // ---- Keyed DOM patching ----
    // A part is { key, sig, html() } (html renders exactly one element), optionally with shell + fill(el)
    // for containers that are updated in place. Only parts whose signature changed are touched, so open
    // details, text selection, hover and scroll positions in the rest of a running turn survive each event.
    const tplEl = document.createElement('template');
    function htmlToEl(html) {
      tplEl.innerHTML = String(html || '').trim();
      return tplEl.content.firstElementChild || document.createElement('span');
    }

    function selectionInside(el) {
      try {
        const sel = window.getSelection();
        if (!sel || sel.isCollapsed || !sel.rangeCount) return false;
        return el.contains(sel.getRangeAt(0).commonAncestorContainer);
      } catch {
        return false;
      }
    }

    function keepInnerScroll(from, to) {
      const a = from.querySelectorAll('pre, .cc-diff');
      if (!a.length) return;
      const b = to.querySelectorAll('pre, .cc-diff');
      for (let i = 0; i < a.length && i < b.length; i++) {
        if (a[i].scrollTop) b[i].scrollTop = a[i].scrollTop;
        if (a[i].scrollLeft) b[i].scrollLeft = a[i].scrollLeft;
      }
    }

    let enterBudget = 0;
    function patchChildren(container, parts) {
      const seen = new Set();
      for (const p of parts) {
        let k = p.key;
        for (let n = 1; seen.has(k); n++) k = `${p.key}#${n}`;
        p.key = k;
        seen.add(k);
      }
      const have = new Map();
      for (const ch of Array.from(container.children)) {
        const k = ch.dataset.pk;
        if (k && seen.has(k) && !have.has(k)) have.set(k, ch);
        else ch.remove();
      }
      let ref = container.firstElementChild;
      for (const p of parts) {
        let el = have.get(p.key);
        if (!el) {
          el = htmlToEl(p.html());
          el.dataset.pk = p.key;
          el._shell = p.shell || '';
          if (p.fill) p.fill(el);
          el._sig = p.sig;
          // something new in a conversation already on screen rises in; a whole page drawn at once does not
          if (enterBudget > 0) {
            enterBudget -= 1;
            el.classList.add('cc-enter');
            el.addEventListener('animationend', () => el.classList.remove('cc-enter'), { once: true });
          }
        } else if (el._sig !== p.sig && !selectionInside(el)) {
          if (p.fill && el._shell === (p.shell || '')) {
            p.fill(el);
          } else {
            const next = htmlToEl(p.html());
            next.dataset.pk = p.key;
            next._shell = p.shell || '';
            if (ref === el) ref = next;
            el.replaceWith(next);
            keepInnerScroll(el, next);
            if (p.fill) p.fill(next);
            el = next;
          }
          el._sig = p.sig;
        }
        if (el === ref) ref = el.nextElementSibling;
        else container.insertBefore(el, ref);
      }
    }

    function inputSig(inp) {
      if (!inp || typeof inp !== 'object') return '';
      let s = '';
      for (const k of Object.keys(inp)) {
        const v = inp[k];
        const n = typeof v === 'string' || Array.isArray(v)
          ? v.length
          : (v && typeof v === 'object' ? JSON.stringify(v).length : String(v));
        s += `${k}:${n},`;
      }
      return s;
    }

    function toolSig(t) {
      const ap = t.approval || {};
      return [
        t.status, isToolLive(t) ? 1 : 0, t.isError ? 1 : 0, (t.output || '').length,
        (t.images || []).length, ap.status || '', ap.decision || '', t.finishedAt || 0,
        (t.subtools || []).length, inputSig(t.input), fullOutputOf(t) === null ? 0 : 1,
      ].join(':');
    }

    function toolPart(t, quiet = false) {
      return { key: `tool:${t.id}`, sig: `${quiet ? 'q' : ''}${toolSig(t)}`, html: () => renderToolRowHtml(t, quiet) };
    }

    function partsSig(parts) {
      return parts.map((p) => `${p.key}=${p.sig}`).join('\n');
    }

    function segPart(seg, turn, i) {
      if (seg.kind === 'prose') {
        return {
          key: `prose:${seg.id || i}`,
          sig: `${seg.narration ? 1 : 0}:${String(seg.text || '').length}`,
          html: () => `<div class="cc-mid-text cc-md${seg.narration ? ' is-narration' : ''}">${Md.renderMarkdown(seg.text || '')}</div>`,
        };
      }
      if (seg.kind === 'process') {
        if (seg.parts.length === 1 && seg.parts[0].kind === 'work' && seg.parts[0].tools.length === 1) {
          return toolPart(seg.parts[0].tools[0]);
        }
        return processPart(seg, turn);
      }
      if (seg.kind === 'plan' || seg.kind === 'question') {
        const tool = seg.tool;
        const exp = currentTab && currentTab.planExpanded && currentTab.planExpanded.has(tool.id) ? 1 : 0;
        const ap = tool.approval || {};
        return {
          key: `${seg.kind}:${tool.id}`,
          sig: [tool.status, exp, ap.status || '', ap.decision || '', (ap.plan || '').length, inputSig(tool.input), (tool.output || '').length].join(':'),
          html: () => renderSegmentHtml(seg, turn),
        };
      }
      return {
        key: `${seg.kind}:${seg.id || i}`,
        sig: [seg.status || '', seg.preTokens || '', seg.trigger || '', seg.noticeKind || '', String(seg.text || '').length].join(':'),
        html: () => renderSegmentHtml(seg, turn),
      };
    }

    const ORIGIN_LABELS = { cron: '定时任务', task: '后台任务', auto: '自动继续' };
    // set by render(): the conversation file has newer turns written by another Claude window
    let forkNoteText = '';

    // ---- 简洁 view (Claude Desktop-like; 详细 is the full rendering below) ----
    const VIEW_KEY = 'takt.chat.view';
    function viewMode() {
      try {
        return localStorage.getItem(VIEW_KEY) === 'full' ? 'full' : 'brief';
      } catch {
        return 'brief';
      }
    }
    // the group Claude is working on shows its newest steps only
    const LIVE_STEPS = 4;
    // a very long turn starts with its newest part; the rest is one click away
    const FLOW_BLOCKS = 60;
    const BRIEF_ORIGINS = { cron: '定时任务', task: '后台任务结束' };

    function motionOK() {
      if (document.documentElement.classList.contains('reduce-motion')) return false;
      try {
        return !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      } catch {
        return true;
      }
    }

    function briefStepPart(step) {
      if (step.kind === 'tool') return toolPart(step.tool, true);
      if (step.kind === 'thinking') {
        return { key: `think:${step.id}`, sig: `${step.active ? 1 : 0}:${(step.text || '').length}`, html: () => renderThinkingHtml(step) };
      }
      return {
        key: `note:${step.id}`,
        sig: `${step.output ? 1 : 0}:${String(step.text || '').length}`,
        html: () => (step.output
          ? `<pre class="cc-b-note cc-b-note--out">${Md.escapeHtml(String(step.text || '').slice(0, 4000))}</pre>`
          : `<div class="cc-b-note cc-md">${Md.renderMarkdown(step.text || '')}</div>`),
      };
    }

    // which step runs stands in its row just above; the status line only says that one does
    function runningLabel(turn) {
      const t = turn && !turn.stats && turn.brief && turn.brief.running;
      if (!t) return '';
      return t.approval && t.approval.status === 'pending' ? `等待确认 · ${Act.describe(t, true).verb}` : '正在工作';
    }

    // the turn is over, but Claude waits for subagents it left running
    function waitingLabel(st) {
      return st.waitingAgents ? `等待 ${st.waitingAgents} 个后台子代理完成` : '';
    }

    // One group of steps (the calls between two things Claude said): what it was for, what it consisted of,
    // how many failed and how long it took. Open, it lists every step. The group Claude is working on is open
    // and shows its newest steps, the running one with its time.
    function workPart(turn, group, { live = false } = {}) {
      const key = `${turn.id}:work:${group.id}`;
      const tools = group.steps.filter((s) => s.kind === 'tool').map((s) => s.tool);
      const open = isDetailsOpen(key, live || Boolean(currentTab && currentTab.globalExpand));
      const showAll = !live || Boolean(currentTab && currentTab.workShowAll && currentTab.workShowAll.has(key));
      // the script the calls come from is what the row itself names
      const all = live ? group.steps.filter((s) => !(s.kind === 'tool' && s.tool.toolName === 'REPL')) : group.steps;
      const steps = !showAll && all.length > LIVE_STEPS ? all.slice(-LIVE_STEPS) : all;
      const inner = steps.map(briefStepPart);
      if (steps.length < all.length) {
        const more = `前面还有 ${all.length - steps.length} 步`;
        inner.unshift({ key: 'more', sig: more, html: () => `<button type="button" class="cc-b-more" data-work-all="${Md.escapeHtml(key)}">${more}</button>` });
      }
      const label = Act.groupLabel(tools);
      const failed = tools.filter((t) => t.isError).length;
      // while one of its steps runs the row's time runs too
      const since = live && tools.some(isToolLive) ? Math.min(...tools.map((t) => t.startedAt || Infinity)) : 0;
      const time = Number.isFinite(since) && since ? stepTimer(since) : groupTime(tools);
      return {
        key,
        shell: 'work',
        sig: `${open ? 1 : 0}|${live ? 1 : 0}|${label.main}|${label.sub}|${failed}|${since || time}|${partsSig(inner)}`,
        html: () => `<details class="cc-work" data-key="${Md.escapeHtml(key)}"><summary class="cc-work-sum"><span class="cc-work-label"></span><span class="cc-work-sub"></span><span class="cc-work-failed"></span><span class="cc-work-time"></span>${PROC_CHEV_SVG}</summary><div class="cc-process-body cc-work-body"></div></details>`,
        fill: (el) => {
          el.classList.toggle('is-live', live);
          const put = (sel, text) => {
            const node = el.querySelector(`:scope > summary > ${sel}`);
            if (node && node.textContent !== text) node.textContent = text;
          };
          put('.cc-work-label', label.main || '思考过程');
          put('.cc-work-sub', label.sub);
          put('.cc-work-failed', failed ? `${failed} 项失败` : '');
          put('.cc-work-time', time);
          const timeEl = el.querySelector(':scope > summary > .cc-work-time');
          if (Number.isFinite(since) && since) timeEl.dataset.since = String(since);
          else delete timeEl.dataset.since;
          el.querySelector(':scope > summary').title = [label.main, label.sub].filter(Boolean).join('\n');
          const body = el.querySelector(':scope > .cc-work-body');
          if (open) {
            lazyBodies.delete(key);
            delete el.dataset.lazy;
            if (body) patchChildren(body, inner);
          } else {
            el.dataset.lazy = '1';
            lazyBodies.set(key, (bodyEl) => patchChildren(bodyEl, inner));
          }
          if (el.open !== open) el.open = open;
        },
      };
    }

    // From the first call to the last result; calls that ran side by side count once
    function groupTime(tools) {
      const from = Math.min(...tools.map((t) => t.startedAt || Infinity));
      const to = Math.max(...tools.map((t) => t.finishedAt || 0));
      const ms = to - from;
      return Number.isFinite(ms) && ms >= 1000 ? turnDuration(ms) : '';
    }

    // The files a group changed, as the terminal shows them: name, lines added and removed, the first changed
    // lines. Open, every edit in full.
    const PREVIEW_FILES = 2;
    const PREVIEW_LINES = 6;
    const CHANGE_ROWS = 8;
    function changeParts(group, changes) {
      const shown = changes.slice(0, CHANGE_ROWS);
      const parts = shown.map((c) => {
        const key = `chg:${group.id}:${c.path}`;
        const preview = changes.length <= PREVIEW_FILES;
        const open = isDetailsOpen(key, false);
        const n = c.tools.length;
        const created = n === 1 && c.tools[0].toolName === 'Write';
        return {
          key,
          sig: `${open ? 1 : 0}|${preview ? 1 : 0}|${c.added}|${c.removed}|${c.tools.map(toolSig).join(',')}`,
          html: () => {
            const body = () => c.tools.map((t) => changeDiffHtml(t, 180)).join('');
            if (open) lazyBodies.delete(key);
            else lazyBodies.set(key, (bodyEl) => { bodyEl.innerHTML = body(); });
            return `<details class="cc-chg" data-key="${Md.escapeHtml(key)}"${open ? ' open' : ' data-lazy="1"'}><summary class="cc-chg-sum"><span class="cc-chg-head"><span class="cc-ti cc-ti-cat is-edit">${TOOL_CAT_SVGS.edit}</span><span class="cc-chg-verb">${created ? '写入' : '编辑'}</span><a href="#" class="md-file-link cc-chg-name" data-file-path="${Md.escapeHtml(c.path)}" title="${Md.escapeHtml(c.path)}">${Md.escapeHtml(c.name)}</a><span class="cc-diff-badge">${c.added ? `<span class="add">+${c.added}</span>` : ''}${c.removed ? `<span class="del">−${c.removed}</span>` : ''}</span>${n > 1 ? `<span class="cc-chg-n">${n} 处</span>` : ''}</span>${preview ? `<span class="cc-chg-peek">${changeDiffHtml(c.tools[0], PREVIEW_LINES)}</span>` : ''}</summary><div class="cc-tool-body cc-chg-body">${open ? body() : ''}</div></details>`;
          },
        };
      });
      if (changes.length > shown.length) {
        const rest = `还有 ${changes.length - shown.length} 个文件：${changes.slice(CHANGE_ROWS).map((c) => c.name).join('、')}`;
        parts.push({ key: `chg:${group.id}:rest`, sig: rest, html: () => `<div class="cc-chg-rest">${Md.escapeHtml(rest)}</div>` });
      }
      return parts;
    }

    function changeDiffHtml(t, maxLines) {
      const inp = t.input || {};
      if (t.toolName === 'Write') {
        const text = String(inp.content || '').replace(/\n$/, '');
        const html = Md.renderDiffHtml('', text, maxLines, 1);
        // the count of what is left covers the part of a long file that was not sent
        const total = Act.describe(t).added;
        return total > maxLines ? html.replace(/… 还有 \d+ 行/, `… 还有 ${total - maxLines} 行`) : html;
      }
      if (t.toolName === 'NotebookEdit') return Md.renderDiffHtml('', inp.new_source || '', maxLines);
      if (t.toolName === 'MultiEdit') return (inp.edits || []).slice(0, maxLines < 20 ? 1 : 20).map((e) => Md.renderDiffHtml(e.old_string || '', e.new_string || '', maxLines)).join('');
      return Md.renderDiffHtml(inp.old_string || '', inp.new_string || '', maxLines, editStartLine(inp.old_string, inp.new_string, t.output));
    }

    // What a group of steps looks like: one step is its own row, edits show what they changed, anything else
    // is a group row; the reason of the last failure stands under it
    function groupParts(turn, group, live) {
      const tools = group.steps.filter((s) => s.kind === 'tool').map((s) => s.tool);
      if (!tools.length) return group.steps.map(briefStepPart);
      const changes = Act.fileChanges(tools);
      const others = group.steps.filter((s) => !(s.kind === 'tool' && Act.isChange(s.tool)));
      const parts = [];
      if (others.length === 1) parts.push(briefStepPart(others[0]));
      else if (others.length) parts.push(workPart(turn, group, { live }));
      parts.push(...changeParts(group, changes));
      const agents = agentsPart(tools);
      if (agents) parts.push({ ...agents, key: `${agents.key}:${group.id}` });
      const last = tools.filter((t) => t.isError).pop();
      const why = last && !isToolLive(last) ? Act.failReason(last) : '';
      if (why) {
        parts.push({
          key: `why:${group.id}`,
          sig: `${last.id}:${why}`,
          html: () => `<div class="cc-why" title="${Md.escapeHtml(why)}"><span class="cc-why-txt">${Md.escapeHtml(why)}</span></div>`,
        });
      }
      return parts;
    }

    function taskPart(block) {
      return {
        key: `task:${block.id}`,
        sig: `${block.failed ? 1 : 0}:${block.text.length}`,
        html: () => `<div class="cc-b-mark is-task${block.failed ? ' is-failed' : ''}" title="${Md.escapeHtml(block.text.slice(0, 2000))}"><span class="cc-b-mark-dot" aria-hidden="true"></span><span class="cc-b-mark-txt">${Md.escapeHtml(block.text.split('\n')[0].slice(0, 300))}</span></div>`,
      };
    }

    // The turn in the order it happened, as in the terminal
    function flowParts(turn, skip) {
      const b = turn.brief;
      const key = `${turn.id}:flow`;
      let blocks = b.flow.filter((x) => !skip.has(x));
      const parts = [];
      const answerAt = blocks.findIndex((x) => x.kind === 'answer');
      // thoughts after the answer, with no step following, add nothing once the turn is over
      if (!turn.active && answerAt >= 0) blocks = blocks.filter((x, i) => !(i > answerAt && x.kind === 'work' && x.steps.every((s) => s.kind === 'thinking')));
      const all = Boolean(currentTab && currentTab.workShowAll && currentTab.workShowAll.has(key));
      if (!all && blocks.length > FLOW_BLOCKS + 10) {
        const hidden = blocks.slice(0, -FLOW_BLOCKS);
        blocks = blocks.slice(-FLOW_BLOCKS);
        const steps = hidden.reduce((n, x) => n + (x.kind === 'work' ? x.steps.length : 0), 0);
        const more = `显示这一轮前面的过程（${steps} 步）`;
        parts.push({ key: 'flow-more', sig: more, html: () => `<button type="button" class="cc-b-more cc-flow-more" data-work-all="${Md.escapeHtml(key)}">${more}</button>` });
      }
      const seenMarks = new Set();
      blocks.forEach((x, i) => {
        if (x.kind === 'work') parts.push(...groupParts(turn, x, turn.active && i === blocks.length - 1));
        else if (x.kind === 'card') parts.push(segPart(x.card, turn, i));
        else if (x.kind === 'task') parts.push(taskPart(x));
        else if (x.kind === 'note') {
          if (x.output) parts.push(briefStepPart(x));
          else parts.push({ key: `txt:${x.id}`, sig: `n:${x.text.length}`, html: () => `<div class="cc-mid-text cc-md is-step">${Md.renderMarkdown(x.text || '')}</div>` });
        } else if (x.kind === 'mark') {
          // the same error reported twice (the screen and the transcript) is one line
          const m = x.mark;
          const k = m.kind === 'compact' ? `c:${m.id || i}` : `${m.noticeKind || ''}:${String(m.text || '').trim()}`;
          if (seenMarks.has(k)) return;
          seenMarks.add(k);
          parts.push(briefMarkPart(m, i));
        } else if (x.kind === 'answer' && b.answer) {
          const answer = b.answer.text;
          parts.push({ key: `txt:${x.id}`, sig: `a:${answer.length}`, html: () => `<div class="cc-closing cc-md">${Md.renderMarkdown(answer)}</div>` });
          const pics = answerImagesPart(answer);
          if (pics) parts.push(pics);
        }
      });
      return parts;
    }

    function briefMarkPart(m, i) {
      if (m.kind === 'compact') {
        return { key: `mk:${m.id || i}`, sig: [m.status || '', m.preTokens || '', m.trigger || ''].join(':'), html: () => renderSegmentHtml(m) };
      }
      const k = m.noticeKind || 'info';
      const text = String(m.text || '').trim();
      if (k === 'interrupt') {
        return { key: `mk:${m.id || i}`, sig: 'int', html: () => '<div class="cc-b-mark is-interrupt"><span class="cc-b-mark-txt">已中断</span></div>' };
      }
      const cls = (k === 'error' || k === 'hook-error' || k === 'command-error') ? 'is-error' : 'is-info';
      const first = text.split('\n')[0].slice(0, 200);
      return {
        key: `mk:${m.id || i}`,
        sig: `${k}:${text.length}`,
        html: () => `<div class="cc-b-mark ${cls}" title="${Md.escapeHtml(text.slice(0, 2000))}"><span class="cc-b-mark-dot" aria-hidden="true"></span><span class="cc-b-mark-txt">${Md.escapeHtml(first)}</span></div>`,
      };
    }

    function userPart(u) {
      const expanded = Boolean(currentTab && currentTab.expandedUsers.has(u.id));
      return {
        key: 'user',
        sig: `${u.id}:${(u.text || '').length}:${expanded ? 1 : 0}:${(u.images || []).length}`,
        html: () => renderUserHtml(u, expanded),
      };
    }

    function briefTurnParts(turn, isLast) {
      const b = turn.brief;
      const parts = [];
      const o = !turn.user && turn.origin;
      // a notice that led to nothing (tasks cut off when the last session ended) leaves no mark
      const silent = o && o.origin === 'task' && !turn.active && !b.steps.length && !b.answer && !b.cards.length && !b.marks.length && !b.command;
      const skip = new Set();
      if (silent) b.flow.forEach((x) => skip.add(x));
      if (o && BRIEF_ORIGINS[o.origin] && !silent) {
        // the task that woke Claude names the divider
        const first = o.origin === 'task' ? b.flow.find((x) => x.kind === 'task') : null;
        if (first) skip.add(first);
        const tag = first ? first.text.split('\n')[0].slice(0, 160) : BRIEF_ORIGINS[o.origin];
        parts.push({
          key: 'origin',
          sig: `${tag}:${o.label}:${first && first.failed ? 1 : 0}`,
          html: () => `<div class="cc-b-divider${first && first.failed ? ' is-failed' : ''}" title="${Md.escapeHtml(first ? first.text : o.label || '')}"><span>${Md.escapeHtml(tag)}</span></div>`,
        });
      }
      if (b.command) {
        const c = b.command;
        const lines = c.output.split('\n').filter((l) => l.trim());
        const out = (lines[0] || '').trim();
        const long = lines.length > 1;
        parts.push({
          key: 'cmd',
          sig: `${c.text}:${c.output.length}:${c.isError ? 1 : 0}:${long && isLast ? 1 : 0}`,
          // several lines (/context, /cost …): open while it is the newest thing in the conversation
          html: () => (long ? `<details class="cc-b-cmdout${c.isError ? ' is-error' : ''}"${isLast ? ' open' : ''}><summary><code class="cc-b-cmd-name">${Md.escapeHtml(c.text)}</code><span class="cc-b-cmd-out">${Md.escapeHtml(out.slice(0, 200))}</span></summary><pre>${Md.linkText(c.output, { paths: false })}</pre></details>` : `<div class="cc-b-cmd${c.isError ? ' is-error' : ''}" title="${Md.escapeHtml(c.output.slice(0, 2000))}"><code class="cc-b-cmd-name">${Md.escapeHtml(c.text)}</code>${out ? `<span class="cc-b-cmd-arrow" aria-hidden="true">→</span><span class="cc-b-cmd-out">${Md.escapeHtml(out.slice(0, 200))}</span>` : ''}</div>`),
        });
      } else if (turn.user) {
        parts.push(userPart(turn.user));
      }
      parts.push(...flowParts(turn, skip));
      const answer = b.answer ? b.answer.text : '';
      if ((answer || turn.stats) && !b.command && !turn.active && !silent) {
        parts.push({
          key: 'foot',
          sig: `${turn.finishedAt || 0}|${turn.durationMs || 0}|${b.steps.length}|${turn.stats ? JSON.stringify(turn.stats) : ''}`,
          html: () => renderBriefFootHtml(turn, answer),
        });
      }
      if (isLast && forkNoteText) {
        parts.push({ key: 'fork', sig: forkNoteText, html: () => `<div class="cc-notice cc-notice--fork"><span class="cc-notice-txt">${Md.escapeHtml(forkNoteText)}</span></div>` });
      }
      return parts;
    }

    // The subagents of a turn: a card with what each is doing, which opens its own conversation
    function agentsPart(tools) {
      const calls = embedded ? [] : tools.filter((t) => t.toolName === 'Agent' || t.toolName === 'Task');
      return calls.length ? window.TaktChatTasks.agentsCard(calls, currentTab) : null;
    }

    function turnParts(turn, isLast = false) {
      if (viewMode() === 'brief' && turn.brief) return briefTurnParts(turn, isLast);
      const parts = [];
      if (!turn.user && turn.origin) {
        const o = turn.origin;
        const tag = ORIGIN_LABELS[o.origin] || '自动继续';
        parts.push({
          key: 'origin',
          sig: `${o.origin}:${o.label}:${(o.detail || '').length}`,
          html: () => `<div class="cc-turn-origin cc-turn-origin--${Md.escapeHtml(o.origin || 'auto')}" title="${Md.escapeHtml(o.detail || '')}"><span class="cc-turn-origin-tag">${Md.escapeHtml(tag)}</span><span class="cc-turn-origin-txt">${Md.escapeHtml(o.label && o.label !== tag ? o.label : '')}</span></div>`,
        });
      }
      if (turn.user) {
        const u = turn.user;
        const expanded = Boolean(currentTab && currentTab.expandedUsers.has(u.id));
        parts.push({
          key: 'user',
          sig: `${u.id}:${(u.text || '').length}:${expanded ? 1 : 0}:${(u.images || []).length}`,
          html: () => renderUserHtml(u, expanded),
        });
      }
      if (turn.segments.length) {
        const segs = turn.segments.map((s, i) => segPart(s, turn, i));
        parts.push({
          key: 'segs',
          shell: 'segs',
          sig: partsSig(segs),
          html: () => '<div class="cc-segments"></div>',
          fill: (el) => patchChildren(el, segs),
        });
        const agents = agentsPart(turn.segments.flatMap((s) => (s.kind === 'process' ? s.parts : [])).flatMap((p) => (p.kind === 'work' ? p.tools : [])));
        if (agents) parts.push(agents);
      }
      const closingText = turn.closing && turn.closing.text ? turn.closing.text : '';
      if (closingText) {
        parts.push({
          key: 'closing',
          sig: String(closingText.length),
          html: () => `<div class="cc-closing cc-md">${Md.renderMarkdown(closingText)}</div>`,
        });
        const pics = answerImagesPart(closingText);
        if (pics) parts.push(pics);
      }
      (turn.errors || []).forEach((er, i) => parts.push({
        key: `err:${er.id || i}`,
        sig: String((er.message || '').length),
        html: () => `<div class="cc-notice cc-notice--error cc-run-error"><span class="cc-notice-txt">${Md.escapeHtml(er.message || '执行失败')}</span></div>`,
      }));
      if (Array.isArray(turn.trailingNotices)) {
        turn.trailingNotices.forEach((n, i) => parts.push({
          key: `tn:${n.id || i}`,
          sig: `${n.noticeKind || ''}:${String(n.text || '').length}`,
          html: () => renderSegmentHtml(n, turn),
        }));
      }
      if (closingText || turn.stats) {
        parts.push({
          key: 'foot',
          sig: `${closingText ? 1 : 0}|${turn.stats ? JSON.stringify(turn.stats) : ''}|${openStatsTurnId === turn.id ? 1 : 0}`,
          html: () => renderTurnFooterHtml(turn),
        });
      }
      if (isLast && forkNoteText) {
        parts.push({ key: 'fork', sig: forkNoteText, html: () => `<div class="cc-notice cc-notice--fork"><span class="cc-notice-txt">${Md.escapeHtml(forkNoteText)}</span></div>` });
      }
      return parts;
    }

    // The turn Claude is working on (or asking in); a tool still "running" anywhere else was cut off
    let liveTurnId = '';
    function isToolLive(tool) {
      return tool.status === 'running' && (!tool._turnId || tool._turnId === liveTurnId);
    }

    // A scheduled run that only said a line ("没有新的。"): several in a row fold into one quiet row
    const NOTHING_NEW_RE = /没有(?:新|变化|更新|需要)|无(?:新|变化)|一切正常|nothing new|no (?:new|change)/i;
    function quietCronTurn(turn) {
      const b = turn.brief;
      if (!b || turn.user || turn.active || !turn.origin || turn.origin.origin !== 'cron') return false;
      if (b.cards.length || b.marks.length || b.command) return false;
      const a = b.answer ? String(b.answer.text || '').trim() : '';
      return a.length <= 80 && !a.includes('\n');
    }

    function cronGroupPart(group) {
      const first = group[0];
      const answers = group.map((t) => String((t.brief.answer && t.brief.answer.text) || '').trim());
      const allQuiet = answers.every((a) => !a || NOTHING_NEW_RE.test(a));
      const last = answers.filter(Boolean).pop() || '';
      const label = allQuiet ? `${group.length} 次定时任务，没有新内容` : `${group.length} 次定时任务 · 最近一次：${last}`;
      const from = clockTime(first.startedAt).short;
      const to = clockTime(group[group.length - 1].finishedAt || group[group.length - 1].startedAt).short;
      const span = from && to && from !== to ? `${from} – ${to}` : (to || from);
      return {
        key: `${viewMode()}:cron:${first.id}`,
        sig: `${group.length}|${label}|${span}`,
        html: () => `<section class="cc-turn is-brief cc-cron-group" data-turn-id="${Md.escapeHtml(first.id)}"><button type="button" class="cc-b-divider cc-cron-btn" data-cron-group="${Md.escapeHtml(first.id)}" aria-expanded="false"><span class="cc-cron-txt">${Md.escapeHtml(label)}</span>${span ? `<span class="cc-cron-when">${Md.escapeHtml(span)}</span>` : ''}${PROC_CHEV_SVG}</button></section>`,
      };
    }

    function turnItem(turn, isLast) {
      const parts = turnParts(turn, isLast);
      return {
        key: `${viewMode()}:${turn.id}`,
        shell: 'turn',
        sig: `${turn.active ? 1 : 0}|${partsSig(parts)}`,
        html: () => `<section class="cc-turn${viewMode() === 'brief' ? ' is-brief' : ''}" data-turn-id="${Md.escapeHtml(turn.id)}"></section>`,
        fill: (el) => patchChildren(el, parts),
      };
    }

    function renderTurns(turns, isWorking, liveId) {
      liveTurnId = liveId || '';
      // a finished turn (it has its stats) is not the one running: the new prompt just hasn't arrived yet
      turns.forEach((turn, i) => { turn.active = Boolean(isWorking && i === turns.length - 1 && !turn.stats); });
      const grouping = viewMode() === 'brief' && !(findBar && !findBar.hidden && findInput.value.trim());
      const items = [];
      for (let i = 0; i < turns.length; i++) {
        if (grouping && quietCronTurn(turns[i])) {
          let j = i;
          while (j + 1 < turns.length && quietCronTurn(turns[j + 1])) j++;
          if (j > i) {
            const group = turns.slice(i, j + 1);
            const gid = group[0].id;
            if (currentTab && currentTab.cronOpen && currentTab.cronOpen.has(gid)) {
              items.push({
                key: `${viewMode()}:cron-open:${gid}`,
                sig: String(group.length),
                html: () => `<div class="cc-b-divider cc-cron-btn is-open" role="button" tabindex="0" data-cron-group="${Md.escapeHtml(gid)}" aria-expanded="true"><span class="cc-cron-txt">收起 ${group.length} 次定时任务</span>${PROC_CHEV_SVG}</div>`,
              });
              group.forEach((t, k) => items.push(turnItem(t, i + k === turns.length - 1)));
            } else {
              items.push(cronGroupPart(group));
            }
            i = j;
            continue;
          }
        }
        items.push(turnItem(turns[i], i === turns.length - 1));
      }
      patchChildren(turnsEl, items);
    }

    function renderPendingUsers(pendingList, outbox, afterLive) {
      const list = (Array.isArray(pendingList) ? pendingList : []).concat(
        (Array.isArray(outbox) ? outbox : []).map((o) => ({ text: o.text || '', queued: true })),
      );
      const working = Boolean(currentTab && currentTab.state && currentTab.state.status === 'working');
      const sig = JSON.stringify(list) + (afterLive ? '|after' : '') + (working ? '|busy' : '');
      if (sig === lastPendingSig) return;
      lastPendingSig = sig;

      const before = afterLive ? liveAskEl : liveStreamEl;
      if (pendingEl.nextElementSibling !== before) scrollInner.insertBefore(pendingEl, before);

      if (!list.length) {
        pendingEl.hidden = true;
        pendingEl.innerHTML = '';
        return;
      }
      pendingEl.hidden = false;
      pendingEl.innerHTML = list.map((p) => {
        const statText = p.queued
          ? '等待连接…'
          : p.failed === 'pasting'
            ? 'Claude 卡在 Pasting…，请切到终端确认'
            : p.failed
              ? '发送失败'
              : p.waiting === 'ask'
                ? '请先回答 Claude 的问题，之后自动发出'
                : p.waiting === 'start'
                  ? '正在启动 Claude，就绪后自动发出…'
                  : p.waiting === 'net'
                    ? '机器暂时连不上，连上后自动发出…'
                  : p.inflight
                ? '发送中…'
                : working
                  ? '等 Claude 做完手上这一步再读'
                  : '';
        const { quotes, text } = Extras.splitQuotes(p.text);
        const sentPics = (p.attachments || []).map((a) => String(a.remotePath || '')).filter((x) => /\.(?:png|jpe?g|gif|webp|svg|bmp)$/i.test(x));
        return `
          <div class="cc-user is-pending${p.failed ? ' is-failed' : ''}">
            ${sentPics.length ? pathImagesHtml(sentPics, { keepMissing: true }) : ''}
            <div class="cc-user-bubble">${quotesHtml(quotes)}${Md.linkText(text)}</div>
            ${statText ? `<span class="cc-delivery${p.failed ? ' is-failed' : ''}">${Md.escapeHtml(statText)}${p.failed && p.id ? ` <button type="button" class="cc-resend" data-resend="${Md.escapeHtml(p.id)}">重发</button>` : ''}</span>` : ''}
          </div>
        `;
      }).join('');
    }

    // A todo list shows while it still has open items. A finished list, and a plan made with update_plan
    // (it only describes the current turn), only show while that turn is running.
    function renderTodoDock(conv, live, lastTurn) {
      let list = Array.isArray(conv && conv.todos) ? conv.todos : [];
      const inLastTurn = Boolean(lastTurn && conv.todoTurnId && conv.todoTurnId === lastTurn.id);
      const allDone = list.length > 0 && list.every((x) => x.status === 'completed');
      if (list.length && (conv.todoSource === 'plan' || allDone) && !(live && inLastTurn)) list = [];
      // the column beside the conversation shows the plan when there is room for it
      if (embedded || (actions.onTodos && actions.onTodos(list))) list = [];
      const open = Boolean(currentTab && currentTab.todoDockOpen);
      lastTodoArgs = [conv, live, lastTurn];
      const sig = JSON.stringify({ list, open });
      if (sig === lastTodoSig) return;
      lastTodoSig = sig;

      if (!list.length) {
        todoDockEl.hidden = true;
        todoDockEl.innerHTML = '';
        return;
      }

      const done = list.filter((x) => x.status === 'completed').length;
      const total = list.length;
      const activeItem = list.find((x) => x.status === 'in_progress') || list.find((x) => x.status !== 'completed');
      const pct = total > 0 ? Math.round((done / total) * 100) : 0;
      const headTitle = activeItem
        ? (activeItem.activeForm || activeItem.content)
        : `计划已完成（${done}/${total}）`;

      todoDockEl.hidden = false;
      todoDockEl.innerHTML = `
        <div class="cc-todo-dock-inner">
          <button type="button" class="cc-todo-dock-bar" data-todo-dock-toggle aria-expanded="${open ? 'true' : 'false'}">
            <span class="cc-todo-dock-icon" aria-hidden="true">${TOOL_CAT_SVGS.plan}</span>
            <span class="cc-todo-dock-title">${Md.escapeHtml(headTitle)}</span>
            ${total <= 12 ? `<span class="cc-todo-takt" aria-hidden="true">${list.map((x) => `<i class="${x.status === 'completed' ? 'is-done' : x === activeItem ? 'is-active' : ''}"></i>`).join('')}</span>` : ''}
            <span class="cc-todo-dock-count">${done} / ${total}</span>
            <svg class="cc-todo-dock-chev${open ? ' is-open' : ''}" viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="4 6 8 10 12 6"/></svg>
          </button>
          <div class="cc-todo-progress"><div class="cc-todo-progress-fill" style="width:${pct}%"></div></div>
          ${open ? `<div class="cc-todo-dock-list">${renderTodoInlineHtml(list)}</div>` : ''}
        </div>
      `;
    }

    function renderLiveAsk(ask, asking) {
      if (!asking || !ask) {
        if (!liveAskEl.hidden) {
          liveAskEl.hidden = true;
          liveAskEl.innerHTML = '';
          lastAskSig = '';
          lastAskCoreSig = '';
        }
        if (currentTab) currentTab.renderedAskSig = '';
        return;
      }

      const coreSig = JSON.stringify([ask.title, ask.options, ask.steps, ask.multiSelect]);
      const fullSig = JSON.stringify(ask);
      if (fullSig === lastAskSig) return;

      if (!currentTab.askDraft || coreSig !== lastAskCoreSig) {
        lastAskCoreSig = coreSig;
        currentTab.askDraft = {
          checked: Array.isArray(ask.checked) ? [...ask.checked] : [],
          freeText: '',
        };
      }

      // Typing in the free-text answer: redraw once the input loses focus (the focusout handler)
      const activeInFree = document.activeElement && document.activeElement.classList.contains('cc-live-ask-input');
      if (activeInFree) return;
      lastAskSig = fullSig;
      // What the answer refers to: the server rejects an answer meant for a card that has changed since
      const shownSig = JSON.stringify([String(ask.title || ''), Array.isArray(ask.options) ? ask.options.map(String) : []]);
      if (currentTab.renderedAskSig !== shownSig) {
        currentTab.renderedAskSig = shownSig;
        currentTab.askShownAt = Date.now();
      }

      const stepsHtml = Array.isArray(ask.steps) && ask.steps.length
        ? `<div class="cc-live-ask-steps">${ask.steps.map((s) => `<span class="cc-live-step${s.done ? ' is-done' : ''}">${s.done ? '✓' : '·'} ${Md.escapeHtml(s.label)}</span>`).join('')}</div>`
        : '';

      const optionsHtml = (ask.options || []).map((label, i) => {
        const desc = (ask.descriptions && ask.descriptions[i]) || '';
        const isLast = i === ask.options.length - 1;
        if (ask.multiSelect) {
          if (ask.checkable && ask.checkable[i]) {
            const on = Boolean(currentTab.askDraft.checked[i]);
            return `
              <button type="button" class="cc-live-opt${on ? ' is-selected' : ''}" data-ask-toggle="${i}">
                <input type="checkbox" ${on ? 'checked' : ''} tabindex="-1" />
                <div class="cc-live-opt-body">
                  <div class="cc-live-opt-lbl">${Md.escapeHtml(label)}</div>
                  ${desc ? `<div class="cc-live-opt-desc">${Md.escapeHtml(desc)}</div>` : ''}
                </div>
              </button>
            `;
          }
          if (i === ask.submitIndex) {
            return `<button type="button" class="cc-btn cc-btn--primary cc-btn--sm" data-ask-submit-multi>${Md.escapeHtml(label)}</button>`;
          }
          return '';
        }
        if (i === ask.freeTextIndex) return '';

        const cls = ask.binary
          ? (isLast ? 'cc-btn--danger' : 'cc-btn--primary')
          : (i === ask.cursorRow ? 'is-selected' : '');
        const keyHint = ask.numbered !== false ? `<span class="cc-live-key">${i + 1}</span>` : '';
        return `
          <button type="button" class="cc-live-opt ${cls}" data-ask-pick="${i}">
            ${keyHint}
            <div class="cc-live-opt-body">
              <div class="cc-live-opt-lbl">${Md.escapeHtml(label)}</div>
              ${desc ? `<div class="cc-live-opt-desc">${Md.escapeHtml(desc)}</div>` : ''}
            </div>
          </button>
        `;
      }).join('');

      const needSubmitFallback = ask.multiSelect && (ask.submitIndex === null || ask.submitIndex === undefined);
      const freeHtml = ask.freeTextIndex >= 0
        ? `
          <div class="cc-live-ask-free">
            <input type="text" class="cc-live-ask-input" placeholder="${Md.escapeHtml((ask.options && ask.options[ask.freeTextIndex]) || '输入其他回答…')}" value="${Md.escapeHtml(currentTab.askDraft.freeText || '')}" />
            <button type="button" class="cc-btn cc-btn--sm cc-btn--primary" data-ask-send-free="${ask.freeTextIndex}">发送</button>
          </div>
        `
        : '';

      liveAskEl.innerHTML = `
        <div class="cc-card-head">
          <div class="cc-card-head-l">
            <span class="cc-card-badge cc-card-badge--ask">需要你的确认</span>
          </div>
          <div class="cc-card-head-r">
            <button type="button" class="cc-mini-btn" data-ask-switch-term>去终端</button>
            <button type="button" class="cc-mini-btn" data-ask-cancel>Esc 取消</button>
          </div>
        </div>
        ${stepsHtml}
        <div class="cc-live-ask-title">${Md.escapeHtml(ask.title || 'Claude 需要你确认')}</div>
        <div class="cc-live-ask-opts">${optionsHtml}</div>
        ${needSubmitFallback ? '<button type="button" class="cc-btn cc-btn--primary cc-btn--sm" data-ask-submit-multi>提交选择</button>' : ''}
        ${freeHtml}
      `;
      liveAskEl.hidden = false;
    }

    // The live text is scraped from the terminal screen (no markdown markers, tables drawn with box characters),
    // so it is shown as plain text until the transcript delivers the real reply
    let streamRendered = '';
    // newly shown words fade in (spans), and settle into the plain text node once their fade is over
    let freshSpans = [];
    function settleFresh(force) {
      const now = performance.now();
      let merged = false;
      while (freshSpans.length && (force || now - freshSpans[0]._t > 420)) {
        const sp = freshSpans.shift();
        if (sp.parentNode === liveTextEl) {
          sp.replaceWith(document.createTextNode(sp.textContent));
          merged = true;
        }
      }
      if (merged) liveTextEl.normalize();
    }
    function renderLiveStreamFrame() {
      const slice = streamTarget.slice(0, streamShown);
      if (streamRendered && slice.startsWith(streamRendered) && liveTextEl.firstChild) {
        const add = slice.slice(streamRendered.length);
        if (add) {
          if (motionOK()) {
            const sp = document.createElement('span');
            sp.className = 'cc-fresh';
            sp.textContent = add;
            sp._t = performance.now();
            liveTextEl.appendChild(sp);
            freshSpans.push(sp);
          } else {
            liveTextEl.appendChild(document.createTextNode(add));
          }
        }
        settleFresh(false);
      } else {
        freshSpans = [];
        liveTextEl.textContent = slice;
      }
      streamRendered = slice;
      liveStreamEl.hidden = false;
      if (pinnedToBottom) scrollEl.scrollTop = scrollEl.scrollHeight;
    }

    function stopLiveStream({ resetPeak = false } = {}) {
      if (streamRaf) {
        cancelAnimationFrame(streamRaf);
        streamRaf = 0;
      }
      streamTarget = '';
      streamShown = 0;
      streamRendered = '';
      freshSpans = [];
      streamLastRenderTs = 0;
      streamLastTs = 0;
      if (resetPeak) streamPeakChars = 0;
      liveStreamEl.hidden = true;
      liveTextEl.textContent = '';
    }

    let liveStopAt = 0;
    let liveStopVer = -1;
    let liveStopTimer = 0;
    function updateLiveStream(tabView, isWorking, liveText) {
      // While "working" is only being held through a screen redraw, keep what is already shown
      const held = isWorking && (tabView.state || {}).status !== 'working';
      if (held && !liveText) return;
      // The text left the screen (the next step started) slightly before the transcript delivers it:
      // keep it until new transcript events arrive (they render in the same frame) or a moment passed
      if (isWorking && !liveText && streamTarget) {
        const ver = Number(tabView.eventsVersion || 0);
        if (!liveStopAt) {
          liveStopAt = Date.now();
          liveStopVer = ver;
        }
        const waited = Date.now() - liveStopAt;
        if (ver === liveStopVer && waited < 1500) {
          clearTimeout(liveStopTimer);
          liveStopTimer = setTimeout(() => { if (currentTab === tabView) render(tabView); }, 1530 - waited);
          return;
        }
      }
      liveStopAt = 0;
      if (!isWorking || !liveText) {
        stopLiveStream({ resetPeak: false });
        return;
      }
      // Same reply when what is already shown is still its beginning; a re-wrapped screen with the same
      // start keeps the position but is redrawn as a whole, anything else starts over
      const shownPart = streamTarget.slice(0, streamShown);
      const prefixLen = Math.min(16, streamTarget.length, liveText.length);
      const sameStart = Boolean(streamTarget && prefixLen > 0 && liveText.slice(0, prefixLen) === streamTarget.slice(0, prefixLen));
      if (!sameStart) {
        streamShown = 0;
        streamLastRenderTs = 0;
        streamRendered = '';
        liveTextEl.textContent = '';
      } else if (!liveText.startsWith(shownPart)) {
        streamShown = Math.min(streamShown, liveText.length);
        streamRendered = '';
      }
      streamTarget = liveText;
      streamPeakChars = Math.max(streamPeakChars, liveText.length);
      if (!streamRendered) {
        streamShown = Math.max(streamShown, Math.min(streamTarget.length, 4));
        renderLiveStreamFrame();
      }

      if (!streamRaf) {
        const tickStream = (now) => {
          streamRaf = 0;
          if (!currentTab || currentTab !== tabView || !streamTarget) return;
          const backlog = streamTarget.length - streamShown;
          // about 10 frames a second when only a little is left to show, smoother when far behind
          const minGap = backlog > 200 ? 32 : 100;
          if (streamLastRenderTs && (now - streamLastRenderTs) < minGap && backlog > 0) {
            streamRaf = requestAnimationFrame(tickStream);
            return;
          }
          const dt = streamLastTs ? Math.min(120, Math.max(8, now - streamLastTs)) : 16;
          streamLastTs = now;
          if (backlog > 0) {
            const step = Math.max(2, Math.ceil((backlog * dt) / 260));
            streamShown = Math.min(streamTarget.length, streamShown + step);
            streamLastRenderTs = now;
            renderLiveStreamFrame();
          }
          if (streamShown < streamTarget.length) {
            streamRaf = requestAnimationFrame(tickStream);
          } else {
            streamLastTs = 0;
          }
        };
        streamRaf = requestAnimationFrame(tickStream);
      }
    }

    // A reply that arrives in one piece fades in from the top instead of being re-rendered frame by frame
    let revealAnim = null;
    function stopReveal() {
      if (revealAnim) {
        try { revealAnim.finish(); } catch {}
        revealAnim = null;
      }
    }

    function startReveal(turn) {
      stopReveal();
      if (!turn) return;
      const el = turnsEl.querySelector(`.cc-turn[data-turn-id="${CSS.escape(turn.id)}"] .cc-closing`);
      if (!el || typeof el.animate !== 'function') return;
      const durationMs = Math.min(450, Math.max(180, (turn.closing.text || '').length * 1.2));
      try {
        revealAnim = el.animate(
          [
            { clipPath: 'inset(0 0 100% 0)', opacity: 0.4 },
            { clipPath: 'inset(0 0 0 0)', opacity: 1 },
          ],
          { duration: durationMs, easing: 'ease-out' },
        );
        revealAnim.onfinish = () => { revealAnim = null; };
      } catch {
        revealAnim = null;
      }
      if (pinnedToBottom) scrollEl.scrollTop = scrollEl.scrollHeight;
    }

    function syncStatusTicker(tabView, isWorking) {
      if (isWorking) {
        if (!statusTickTimer) {
          statusTickTimer = setInterval(() => {
            if (!currentTab || currentTab !== tabView || !lastConversation) return;
            const st = currentTab.state || {};
            if (st.status !== 'working') return;
            const turns = lastConversation.turns || [];
            const lastTurn = turns[turns.length - 1];
            const t = lastTurn && lastTurn.startedAt ? runTimer(lastTurn.startedAt) : '';
            runStatusTimer.textContent = t;
            for (const el of turnsEl.querySelectorAll('[data-since]')) {
              const s = stepTimer(Number(el.dataset.since));
              if (el.textContent !== s) el.textContent = s;
            }
          }, 1000);
        }
      } else if (statusTickTimer) {
        clearInterval(statusTickTimer);
        statusTickTimer = 0;
      }
    }

    function greeting() {
      const h = new Date().getHours();
      if (h < 5) return '夜深了，还在忙什么？';
      if (h < 11) return '早上好，今天做点什么？';
      if (h < 14) return '中午好，接着做什么？';
      if (h < 18) return '下午好，准备做什么？';
      return '晚上好，准备做什么？';
    }

    // Empty conversation: a centered greeting with where this tab lives, the start button when Claude is not
    // running, the project's other conversations and the usage left — the composer sits right under it.
    function renderEmptyHero(tabView, show) {
      const chatRoot = embedded ? null : mountEl.closest('.cc-chat');
      // Not read yet: a conversation that exists shows lines on their way, not the greeting with "启动 Claude"
      const loading = show && Boolean(tabView.state && tabView.state.loading) && (embedded || Boolean(tabView.tabObj && tabView.tabObj.resume));
      if (chatRoot) chatRoot.classList.toggle('is-empty', show && !loading);
      if (show && (loading || embedded)) {
        const sig = loading ? 'loading' : `none:${(tabView.state && tabView.state.error) || ''}`;
        if (sig === lastEmptySig) return;
        lastEmptySig = sig;
        emptyEl.innerHTML = loading
          ? '<div class="cc-skel" role="status" aria-label="正在读取对话"><i style="width:38%;margin-left:auto"></i><i style="width:92%"></i><i style="width:84%"></i><i style="width:61%"></i><i style="width:30%;margin-left:auto"></i><i style="width:88%"></i><i style="width:70%"></i></div>'
          : `<div class="cc-out-none">${Md.escapeHtml((tabView.state && tabView.state.error) || '还没有内容')}</div>`;
        return;
      }
      if (!show) {
        if (lastEmptySig) {
          lastEmptySig = '';
          emptyEl.innerHTML = '';
        }
        return;
      }
      const st = tabView.state || {};
      const t = tabView.tabObj || {};
      const sessions = (actions.getProjectSessions && actions.getProjectSessions(t)) || [];
      const usage = window.TaktUsage ? window.TaktUsage.forNode(t.nodeId) : null;
      const where = `${t.nodeBadge || ''} · ${(t.cwd || '').split('/').filter(Boolean).pop() || t.cwd || ''}`;
      const sig = JSON.stringify([t.tabId, Boolean(st.claudeRunning), sessions.map((x) => [x.id, x.title, x.when]), usage ? [usage.fiveHour, usage.week] : 0, new Date().getHours()]);
      if (sig === lastEmptySig) return;
      lastEmptySig = sig;
      const quota = (label, item) => {
        if (!item || typeof item.pct !== 'number') return '';
        const rem = Math.max(0, Math.min(100, Math.round(100 - item.pct)));
        const tone = rem <= 10 ? ' is-crit' : rem <= 25 ? ' is-warn' : '';
        return `<div class="cc-quota${tone}"><div class="cc-quota-top"><span>${label}</span><span><b>${rem}%</b></span></div><div class="cc-meter"><i style="width:${rem}%"></i></div></div>`;
      };
      const quotaHtml = usage ? [quota('5 小时余量', usage.fiveHour), quota('1 周余量', usage.week)].join('') : '';
      emptyEl.innerHTML = `
        <div class="cc-hero">
          <div class="cc-hero-title">${Md.escapeHtml(greeting())}</div>
          <div class="cc-hero-sub" title="${Md.escapeHtml(t.cwd || '')}">${Md.escapeHtml(where)}${st.claudeRunning ? ' · Claude 已就绪' : ''}</div>
          ${st.claudeRunning ? '' : `
            <div class="cc-hero-actions">
              <button type="button" class="cc-btn cc-btn--primary" data-act="launch-claude">启动 Claude</button>
              <button type="button" class="cc-btn" data-act="switch-term">切到终端</button>
            </div>`}
        </div>
        ${sessions.length || quotaHtml ? `
        <div class="cc-hero-cards">
          ${sessions.length ? `
            <div class="cc-hero-card">
              <div class="cc-hero-card-h">这个项目的其他对话</div>
              ${sessions.map((x, i) => `<button type="button" class="cc-hero-row" data-open-session="${i}"><span>${Md.escapeHtml(x.title)}</span><span class="cc-hero-when">${Md.escapeHtml(x.when || '')}</span></button>`).join('')}
            </div>` : ''}
          ${quotaHtml ? `<div class="cc-hero-card cc-hero-card--quota"><div class="cc-hero-card-h">用量${usage.plan ? ` · ${Md.escapeHtml(usage.plan)}` : ''}</div>${quotaHtml}</div>` : ''}
        </div>` : ''}
      `;
      emptyEl._sessions = sessions;
    }

    pendingEl.addEventListener('click', (e) => {
      const again = e.target.closest('[data-resend]');
      if (again) actions.onResend(again.dataset.resend);
    });

    emptyEl.addEventListener('click', (e) => {
      const row = e.target.closest('[data-open-session]');
      if (row && emptyEl._sessions) {
        const sess = emptyEl._sessions[Number(row.dataset.openSession)];
        if (sess && actions.onOpenSession) actions.onOpenSession(sess);
        return;
      }
      const act = e.target.closest('[data-act]');
      if (act && act.dataset.act === 'launch-claude') actions.onLaunchClaude();
      else if (act && act.dataset.act === 'switch-term') actions.onSwitchTerminal();
    });

    // Prompt outline: one tick per question on the right edge; hover lists them, click jumps there.
    // Alt+↑ / Alt+↓ move between questions.
    let promptsShown = [];
    function renderOutline(turns) {
      const users = turns.filter((t) => t.user && String(t.user.text || '').trim());
      promptsShown = users;
      const sig = users.map((t) => t.id).join(',');
      if (sig === lastOutlineSig) return;
      lastOutlineSig = sig;
      outlineEl.hidden = users.length < 3;
      if (outlineEl.hidden) return;
      outlineTicks.innerHTML = users.map((t) => `<i data-goto-turn="${Md.escapeHtml(t.id)}"></i>`).join('');
      outlinePanel.innerHTML = `<div class="cc-outline-h">本段对话的 ${users.length} 个提问 · Alt ↑↓ 跳转</div>${users.map((t, i) => {
        const line = String(t.user.text).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || '（附件）';
        return `<button type="button" class="cc-outline-item" data-goto-turn="${Md.escapeHtml(t.id)}"><span class="cc-outline-n">${i + 1}</span><span>${Md.escapeHtml(line)}</span></button>`;
      }).join('')}`;
      syncOutlineActive();
    }

    function turnEls() {
      return Array.from(turnsEl.querySelectorAll(':scope > .cc-turn')).filter((el) => el.querySelector(':scope > .cc-user'));
    }

    function currentTurnIndex(els) {
      const top = scrollEl.getBoundingClientRect().top + 72;
      let idx = 0;
      for (let i = 0; i < els.length; i++) {
        if (els[i].getBoundingClientRect().top > top) break;
        idx = i;
      }
      return idx;
    }

    function syncOutlineActive() {
      if (outlineEl.hidden || mountEl.offsetParent === null) return;
      const els = turnEls();
      const idx = currentTurnIndex(els);
      const id = els[idx] && els[idx].dataset.turnId;
      outlineEl.querySelectorAll('[data-goto-turn]').forEach((n) => n.classList.toggle('is-active', n.dataset.gotoTurn === id));
      const tick = outlineTicks.querySelector('.is-active'); // a long conversation has more ticks than fit
      if (tick) outlineTicks.scrollTop = tick.offsetTop - outlineTicks.clientHeight / 2;
    }

    function gotoTurn(id) {
      const el = turnsEl.querySelector(`.cc-turn[data-turn-id="${CSS.escape(id)}"]`);
      if (!el) return;
      pinnedToBottom = false;
      scrollEl.scrollTop += el.getBoundingClientRect().top - scrollEl.getBoundingClientRect().top - 12;
      syncOutlineActive();
    }

    function stepTurn(delta) {
      const els = turnEls();
      if (!els.length) return;
      const cur = currentTurnIndex(els);
      const atTop = els[cur] && Math.abs(els[cur].getBoundingClientRect().top - scrollEl.getBoundingClientRect().top - 12) < 6;
      const next = delta < 0 ? (atTop ? cur - 1 : cur) : cur + 1;
      if (next < 0) return;
      if (next >= els.length) {
        scrollToBottom(true);
        return;
      }
      gotoTurn(els[next].dataset.turnId);
    }

    outlineEl.addEventListener('click', (e) => {
      const b = e.target.closest('[data-goto-turn]');
      if (b) gotoTurn(b.dataset.gotoTurn);
    });
    let outlineRaf = 0;
    scrollEl.addEventListener('scroll', () => {
      if (outlineRaf) return;
      outlineRaf = requestAnimationFrame(() => {
        outlineRaf = 0;
        if (!currentTab) return;
        currentTab.anchor = pinnedToBottom ? null : captureAnchor();
        syncOutlineActive();
        maybeShrinkWindow();
      });
    }, { passive: true });
    document.addEventListener('keydown', (e) => {
      if (!e.altKey || e.metaKey || e.ctrlKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
      if (!currentTab || mountEl.offsetParent === null) return;
      e.preventDefault();
      stepTurn(e.key === 'ArrowUp' ? -1 : 1);
    });

    // "working" read from the terminal can flicker for a moment (screen redraws, a prompt in between).
    // Every flicker used to remove the "正在思考" line and fold the running steps, then bring them back.
    // Going idle therefore only counts after it held for a moment — or right away once the turn has its stats.
    const WORKING_HOLD_MS = 1800;
    let holdTimer = 0;
    function stableWorking(tabView, st, lastTurn) {
      const now = Date.now();
      if (st.status === 'working') {
        tabView._workingSeenAt = now;
        return true;
      }
      if (st.status !== 'idle' || !tabView._workingSeenAt) return false;
      if (lastTurn && lastTurn.stats) return false; // the transcript says this turn is finished
      const left = WORKING_HOLD_MS - (now - tabView._workingSeenAt);
      if (left <= 0) return false;
      clearTimeout(holdTimer);
      holdTimer = setTimeout(() => { if (currentTab === tabView) render(tabView); }, left + 30);
      return true;
    }

    function captureAnchor() {
      const top = scrollEl.getBoundingClientRect().top;
      for (const el of turnsEl.children) {
        const r = el.getBoundingClientRect();
        if (r.bottom > top + 1) return { turnId: el.dataset.turnId || '', offset: top - r.top };
      }
      return null;
    }

    // Restores the reading position by the turn that was at the top, not by a raw scrollTop:
    // rebuilt turns start at placeholder heights, so a stored scrollTop lands somewhere else
    function restoreAnchor(anchor, fallbackTop) {
      const el = anchor && anchor.turnId
        ? turnsEl.querySelector(`.cc-turn[data-turn-id="${CSS.escape(anchor.turnId)}"]`)
        : null;
      if (!el) {
        if (Number.isFinite(fallbackTop)) scrollEl.scrollTop = fallbackTop;
        return;
      }
      // a turn that was just built has a placeholder height until it is drawn: draw it now, the offset is inside it
      el.style.contentVisibility = 'visible';
      requestAnimationFrame(() => requestAnimationFrame(() => { el.style.contentVisibility = ''; }));
      scrollEl.scrollTop += (el.getBoundingClientRect().top - scrollEl.getBoundingClientRect().top) + anchor.offset;
    }

    function render(tabView, { full = false, prepended = false } = {}) {
      if (!tabView) return;
      const prevTab = currentTab;
      currentTab = tabView;
      const switched = prevTab !== tabView;
      if (switched || full) {
        stopReveal();
        stopLiveStream({ resetPeak: true });
        peakTurnId = '';
        tabView._revealedTextSeq = Number(tabView.liveTextEventSeq || 0);
        turnsEl.textContent = '';
        lazyBodies.clear();
        lastTurnsUiSig = '';
        lastPendingSig = '';
        lastTodoSig = '';
        lastAskSig = '';
        lastAskCoreSig = '';
        openStatsTurnId = '';
        lastEmptySig = '';
        lastOutlineSig = null;
        if (switched) {
          pinnedToBottom = tabView.pinned !== false;
          jumpBtn.hidden = pinnedToBottom;
          clearFindHighlights();
        }
      }

      if (!tabView._trCache) tabView._trCache = Tr.createConversationCache();
      const conv = Tr.conversationIncremental(tabView._trCache, tabView.events || []);
      const evVer = Number(tabView.eventsVersion || 0);
      lastConversation = conv;
      const st = tabView.state || {};
      const offline = st.status === 'offline';
      const isAsking = st.status === 'asking';
      const lastTurn = conv.turns[conv.turns.length - 1];
      const isWorking = stableWorking(tabView, st, lastTurn);
      const liveId = (isWorking || isAsking) && lastTurn ? lastTurn.id : '';
      const curTurnId = (lastTurn && lastTurn.id) || '';
      if (curTurnId !== peakTurnId) {
        peakTurnId = curTurnId;
        streamPeakChars = 0;
      }
      connBanner.hidden = !offline;
      mountEl.classList.toggle('is-syncing', Boolean(st.loading) && conv.turns.length > 0);

      const limit = Math.max(24, Number(tabView.visibleTurnLimit || 24));
      const hiddenTurns = Math.max(0, conv.turns.length - limit);
      lastHiddenTurns = hiddenTurns;
      const visibleTurns = hiddenTurns > 0 ? conv.turns.slice(hiddenTurns) : conv.turns;
      const expUsersCount = tabView.expandedUsers ? tabView.expandedUsers.size : 0;
      const expPlansCount = tabView.planExpanded ? tabView.planExpanded.size : 0;
      forkNoteText = st.forkAhead ? '这段对话之后在另一个 Claude 窗口里继续过；这里显示的是本终端里的这一支' : '';
      const turnsUiSig = `${viewMode()}|${st.liveStreamText ? 1 : 0}|${tabView.cronOpen ? tabView.cronOpen.size : 0}|${Number(tabView.fullOutputsVer || 0)}|${tabView.workShowAll ? tabView.workShowAll.size : 0}|${forkNoteText ? 1 : 0}|${evVer}|${isWorking ? 1 : 0}|${liveId}|${tabView.globalExpand ? 1 : 0}|${openStatsTurnId}|${expUsersCount}|${expPlansCount}|${limit}|${tabView.tabId}|${st.hasOlder ? 1 : 0}|${st.loadingOlder ? 1 : 0}|${st.claudeRunning ? 1 : 0}|${offline ? 1 : 0}|${tabView.tasksVersion || 0}|${st.loading ? 1 : 0}`;

      if (switched || full || turnsUiSig !== lastTurnsUiSig) {
        lastTurnsUiSig = turnsUiSig;
        // an empty conversation shows the start button in its hero instead of the banner
        launchBanner.hidden = embedded || Boolean(st.claudeRunning) || Boolean(st.loading) || offline || conv.turns.length === 0;
        if (hiddenTurns > 0) {
          windowBtn.hidden = false;
          windowBtn.textContent = `显示更早的 ${hiddenTurns} 轮对话（每次展开 ${Math.min(24, hiddenTurns)} 轮）`;
          olderBtn.hidden = true;
        } else {
          windowBtn.hidden = true;
          olderBtn.hidden = !st.hasOlder;
          olderBtn.disabled = Boolean(st.loadingOlder);
          olderBtn.textContent = st.loadingOlder ? '加载中…' : '加载更早的对话';
        }
        beginEl.hidden = Boolean(hiddenTurns > 0 || st.hasOlder || conv.turns.length === 0);
        emptyEl.hidden = conv.turns.length > 0 || (st.pendingUsers && st.pendingUsers.length > 0);

        enterBudget = (!switched && !full && !prepended && motionOK()) ? 8 : 0;
        renderTurns(visibleTurns, isWorking, liveId);
        enterBudget = 0;
        renderOutline(visibleTurns);
        renderTodoDock(conv, Boolean(isWorking || isAsking), lastTurn);

        if (!findBar.hidden && findInput.value.trim()) scheduleFindRefresh();
      } else {
        emptyEl.hidden = conv.turns.length > 0 || (st.pendingUsers && st.pendingUsers.length > 0);
      }

      // While Claude is still answering, a message queued for the next turn belongs below that answer
      renderPendingUsers(st.pendingUsers, tabView.outbox, Boolean(isWorking && lastTurn && !lastTurn.stats));
      if (conv.turns.length === 0) renderOutline([]);
      renderEmptyHero(tabView, conv.turns.length === 0 && !(st.pendingUsers && st.pendingUsers.length) && !isWorking && !isAsking);

      const curTextSeq = Number(tabView.liveTextEventSeq || 0);
      const prevTextSeq = Number(tabView._revealedTextSeq || 0);
      if (curTextSeq > prevTextSeq) {
        tabView._revealedTextSeq = curTextSeq;
        if (!full && !switched && lastTurn && lastTurn.closing && lastTurn.closing.text) {
          const fullText = lastTurn.closing.text;
          const alreadyStreamed = streamPeakChars >= Math.min(40, fullText.length * 0.3);
          if (!alreadyStreamed) startReveal(lastTurn);
        }
      }

      const liveStreamText = String(st.liveStreamText || '');
      updateLiveStream(tabView, isWorking, liveStreamText);
      if (!isWorking && !liveStreamText) {
        streamPeakChars = 0;
      }

      // The line at the end while Claude works, as in the terminal: the task it is on (or what it is doing),
      // how long the turn has taken and the tokens so far
      mountEl.classList.toggle('cc-brief', viewMode() === 'brief');
      runStatusEl.hidden = !isWorking;
      syncStatusTicker(tabView, isWorking);
      if (isWorking) {
        const spin = Act.readSpinner(st.activity);
        const doing = liveStreamText ? '正在回复' : waitingLabel(st) || runningLabel(lastTurn) || '正在思考';
        runStatusText.textContent = spin.task || doing;
        runStatusNote.textContent = [spin.task ? doing : '', spin.tokens ? `↓ ${spin.tokens} tokens` : ''].filter(Boolean).join(' · ');
        runStatusTimer.textContent = lastTurn && lastTurn.startedAt
          ? runTimer(lastTurn.startedAt)
          : '';
      }

      renderLiveAsk(st.ask, isAsking);

      if (pinnedToBottom) {
        scrollEl.scrollTop = scrollEl.scrollHeight;
      } else if (switched || full) {
        restoreAnchor(tabView.anchor, tabView.scrollTop);
        noteHeld();
      } else {
        keepHeld();
      }
      if (tabView.wantFind) setTimeout(continueFind, 0);

      return conv;
    }

    // Older history was put in front of the events: keep the turn the user is reading where it is
    function prependEventsPreserveScroll(tabView) {
      if (currentTab !== tabView) return;
      // the turns on screen stay the same elements (open rows, selection, drawn heights); only new ones are added
      noteHeld();
      render(tabView, { prepended: true });
      if (!pinnedToBottom) tabView.anchor = captureAnchor();
    }

    // The ticker and stream animations stop while the conversation is not on screen
    function pause() {
      stopLiveStream({ resetPeak: false });
      stopReveal();
      if (statusTickTimer) {
        clearInterval(statusTickTimer);
        statusTickTimer = 0;
      }
      if (findRefreshTimer) {
        clearTimeout(findRefreshTimer);
        findRefreshTimer = 0;
      }
    }

    // Only a click on a <summary> is remembered as the user's choice; toggles from rendering
    // (a fold that starts open while the turn runs) or from find must not stick
    mountEl.addEventListener('click', (e) => {
      const sum = e.target.closest && e.target.closest('summary');
      if (sum && sum.parentElement && sum.parentElement.tagName === 'DETAILS') {
        sum.parentElement._userToggleAt = Date.now();
      }
    }, true);

    // Opening and closing a work row or a step by hand: the body slides open / shut (its height) and fades,
    // instead of appearing at once
    const ANIM_DETAILS = '.cc-work, .cc-tool.is-quiet, .cc-chg, .cc-thinking';
    function detailsBody(det) {
      return det.querySelector(':scope > .cc-process-body, :scope > .cc-tool-body, :scope > .cc-thinking-body');
    }
    function slideBody(det, opening) {
      const body = detailsBody(det);
      if (!body || typeof body.animate !== 'function') return null;
      const h = body.getBoundingClientRect().height;
      if (!h) return null;
      body.style.overflow = 'hidden';
      const frames = opening
        ? [{ height: '0px', opacity: 0 }, { height: `${h}px`, opacity: 1 }]
        : [{ height: `${h}px`, opacity: 1 }, { height: '0px', opacity: 0 }];
      try {
        const anim = body.animate(frames, { duration: opening ? Math.min(220, 140 + h / 12) : 150, easing: opening ? 'cubic-bezier(0.16, 1, 0.3, 1)' : 'ease-in' });
        anim.onfinish = () => { body.style.overflow = ''; };
        anim.oncancel = () => { body.style.overflow = ''; };
        return anim;
      } catch {
        body.style.overflow = '';
        return null;
      }
    }
    mountEl.addEventListener('click', (e) => {
      const sum = e.target.closest && e.target.closest('summary');
      if (!sum || e.defaultPrevented || e.target.closest('a, button')) return;
      const det = sum.parentElement;
      if (!det || det.tagName !== 'DETAILS' || !det.open || !det.matches(ANIM_DETAILS) || !motionOK()) return;
      e.preventDefault();
      const anim = slideBody(det, false);
      if (!anim) {
        det.open = false;
        return;
      }
      det._userToggleAt = Date.now();
      anim.onfinish = () => {
        const body = detailsBody(det);
        if (body) body.style.overflow = '';
        det.open = false;
      };
    });

    // Delegated <details> lazy hydration + open/closed preservation
    mountEl.addEventListener('toggle', (e) => {
      const det = e.target;
      if (!det || det.tagName !== 'DETAILS' || !det.dataset.key) return;
      if (det.open && det.dataset.lazy === '1') {
        const fill = lazyBodies.get(det.dataset.key);
        const bodyEl = detailsBody(det);
        if (fill && bodyEl) {
          fill(bodyEl);
          delete det.dataset.lazy;
          lazyBodies.delete(det.dataset.key);
        }
      }
      if (det._userToggleAt && Date.now() - det._userToggleAt < 1500) {
        det._userToggleAt = 0;
        setDetailsOpen(det.dataset.key, det.open);
        if (det.open && det.matches(ANIM_DETAILS) && motionOK()) slideBody(det, true);
      }
    }, true);

    // A card that changed while its text field had focus is redrawn once the field is left
    liveAskEl.addEventListener('focusout', () => {
      setTimeout(() => {
        if (!currentTab || liveAskEl.contains(document.activeElement)) return;
        const st = currentTab.state || {};
        renderLiveAsk(st.ask, st.status === 'asking');
      }, 0);
    });

    liveAskEl.addEventListener('input', (e) => {
      if (currentTab && currentTab.askDraft && e.target.classList.contains('cc-live-ask-input')) {
        currentTab.askDraft.freeText = e.target.value;
      }
    });

    liveAskEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && e.target.classList.contains('cc-live-ask-input')) {
        e.preventDefault();
        const btn = liveAskEl.querySelector('[data-ask-send-free]');
        if (btn) btn.click();
      }
    });

    liveAskEl.addEventListener('click', (e) => {
      if (!currentTab || !currentTab.state) return;

      if (e.target.closest('[data-ask-switch-term]')) {
        actions.onSwitchTerminal();
        return;
      }
      if (e.target.closest('[data-ask-cancel]')) {
        actions.onAnswerAsk({ kind: 'cancel' });
        return;
      }
      const toggleBtn = e.target.closest('[data-ask-toggle]');
      if (toggleBtn && currentTab.askDraft) {
        const i = Number(toggleBtn.dataset.askToggle);
        const on = !currentTab.askDraft.checked[i];
        currentTab.askDraft.checked[i] = on;
        toggleBtn.classList.toggle('is-selected', on);
        const cb = toggleBtn.querySelector('input[type="checkbox"]');
        if (cb) cb.checked = on;
        return;
      }
      if (e.target.closest('[data-ask-submit-multi]')) {
        actions.onAnswerAsk({ kind: 'multi', checked: (currentTab.askDraft && currentTab.askDraft.checked) || [] });
        return;
      }
      const pickBtn = e.target.closest('[data-ask-pick]');
      if (pickBtn) {
        actions.onAnswerAsk({ kind: 'pick', index: Number(pickBtn.dataset.askPick) });
        return;
      }
      const sendFree = e.target.closest('[data-ask-send-free]');
      if (sendFree) {
        const inp = liveAskEl.querySelector('.cc-live-ask-input');
        const txt = inp ? inp.value.trim() : '';
        if (!txt) {
          if (inp) inp.focus();
          return;
        }
        actions.onAnswerAsk({ kind: 'text', index: Number(sendFree.dataset.askSendFree), text: txt });
      }
    });

    mountEl.addEventListener('click', (e) => {
      if (!currentTab) return;

      const codeCopy = e.target.closest('.cc-code-copy, [data-copy-block]');
      if (codeCopy) {
        const block = codeCopy.closest('.md-code, .cc-svg-card, .cc-term-block');
        let text = '';
        if (block && block.classList.contains('cc-term-block')) {
          const cmd = block.querySelector('.cc-term-cmd code');
          const out = block.querySelector('.cc-io-pre');
          text = [cmd ? `$ ${cmd.textContent}` : '', out ? out.textContent : ''].filter(Boolean).join('\n');
        } else {
          const pre = block && block.querySelector('pre');
          text = pre ? pre.textContent : '';
        }
        if (text && navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(text).then(() => {
            codeCopy.classList.add('is-copied');
            const sp = codeCopy.querySelector('span');
            if (sp) sp.textContent = '已复制';
            setTimeout(() => {
              codeCopy.classList.remove('is-copied');
              if (sp) sp.textContent = '复制';
            }, 1400);
          }).catch(() => {});
        }
        return;
      }
      const cronBtn = e.target.closest('[data-cron-group]');
      if (cronBtn) {
        if (!currentTab.cronOpen) currentTab.cronOpen = new Set();
        const gid = cronBtn.dataset.cronGroup;
        if (currentTab.cronOpen.has(gid)) currentTab.cronOpen.delete(gid);
        else currentTab.cronOpen.add(gid);
        render(currentTab);
        return;
      }
      const workAll = e.target.closest('[data-work-all]');
      if (workAll) {
        if (!currentTab.workShowAll) currentTab.workShowAll = new Set();
        currentTab.workShowAll.add(workAll.dataset.workAll);
        render(currentTab);
        return;
      }
      const fullBtn = e.target.closest('[data-tool-full]');
      if (fullBtn) {
        const id = fullBtn.dataset.toolFull;
        if (!currentTab.fullPending) currentTab.fullPending = new Set();
        if (!currentTab.fullPending.has(id)) {
          currentTab.fullPending.add(id);
          fullBtn.disabled = true;
          fullBtn.textContent = '加载中…';
          actions.onLoadFullOutput({ toolUseId: id, off: Number(fullBtn.dataset.off) });
        }
        return;
      }

      const svgToggle = e.target.closest('.cc-svg-toggle');
      if (svgToggle) {
        const card = svgToggle.closest('.cc-svg-card');
        const pv = card.querySelector('.cc-svg-preview');
        const src = card.querySelector('.cc-svg-src');
        const showingSrc = !src.hidden;
        src.hidden = showingSrc;
        pv.hidden = !showingSrc;
        svgToggle.textContent = showingSrc ? '查看源码' : '查看预览';
        return;
      }

      const planToggleExp = e.target.closest('[data-plan-toggle-expand]');
      if (planToggleExp) {
        if (!currentTab.planExpanded) currentTab.planExpanded = new Set();
        const tid = planToggleExp.dataset.planToggleExpand;
        if (currentTab.planExpanded.has(tid)) currentTab.planExpanded.delete(tid);
        else currentTab.planExpanded.add(tid);
        render(currentTab);
        return;
      }

      const todoToggle = e.target.closest('[data-todo-dock-toggle]');
      if (todoToggle) {
        currentTab.todoDockOpen = !currentTab.todoDockOpen;
        renderTodoDock(...lastTodoArgs);
        return;
      }

      const copyTurnBtn = e.target.closest('[data-copy-turn]');
      if (copyTurnBtn) {
        stopReveal();
        const tid = copyTurnBtn.dataset.copyTurn;
        const conv = lastConversation || Tr.conversation(currentTab.events);
        const turn = conv.turns.find((t) => t.id === tid);
        const mdText = (turn && viewMode() === 'brief' && turn.brief && turn.brief.answer && turn.brief.answer.text)
          || (turn && turn.closing && turn.closing.text) || '';
        if (mdText && navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(mdText).then(() => {
            const sp = copyTurnBtn.querySelector('span');
            if (sp) sp.textContent = '已复制';
            copyTurnBtn.classList.add('is-copied');
            setTimeout(() => {
              if (sp) sp.textContent = '复制';
              copyTurnBtn.classList.remove('is-copied');
            }, 1500);
          }).catch(() => {});
        }
        return;
      }

      const planFs = e.target.closest('[data-plan-fullscreen]');
      if (planFs) {
        const tid = planFs.dataset.planFullscreen;
        const conv = lastConversation || Tr.conversation(currentTab.events);
        let planMd = '';
        for (const t of conv.turns) {
          for (const s of t.segments) {
            if (s.kind === 'plan' && s.tool.id === tid) {
              const inp = s.tool.input || {};
              planMd = inp.plan || inp.content || (s.tool.approval && s.tool.approval.plan) || '';
            }
          }
        }
        planModalBody.innerHTML = `<div class="cc-md">${Md.renderMarkdown(planMd)}</div>`;
        if (!planModal.open) {
          try { planModal.showModal(); } catch { planModal.setAttribute('open', ''); }
        }
        return;
      }

      const statsToggle = e.target.closest('[data-stats-toggle]');
      if (statsToggle) {
        const tid = statsToggle.dataset.statsToggle;
        openStatsTurnId = openStatsTurnId === tid ? '' : tid;
        lastTurnsUiSig = '';
        render(currentTab);
        return;
      }

      const mine = e.target.closest('[data-user-copy], [data-user-rewind]');
      if (mine) {
        const at = promptsShown.findIndex((t) => t.user.id === (mine.dataset.userCopy || mine.dataset.userRewind));
        if (at < 0) return;
        const text = promptsShown[at].user.text || '';
        if (mine.dataset.userCopy) {
          navigator.clipboard.writeText(text).then(() => { mine.classList.add('is-copied'); setTimeout(() => mine.classList.remove('is-copied'), 1200); }, () => {});
          return;
        }
        // the same words may have been sent again later: that many hits are passed over
        actions.onRewind({ text, skip: promptsShown.slice(at + 1).filter((t) => t.user.text === text).length });
        return;
      }

      const userExp = e.target.closest('[data-user-expand]');
      if (userExp) {
        const uid = userExp.dataset.userExpand;
        if (currentTab.expandedUsers.has(uid)) currentTab.expandedUsers.delete(uid);
        else currentTab.expandedUsers.add(uid);
        render(currentTab);
      }
    });

    return {
      render,
      viewMode,
      prependEventsPreserveScroll,
      scrollToBottom,
      toggleFind,
      findText,
      pause,
      todoHtml: renderTodoInlineHtml,
      refreshTodos: () => { if (lastTodoArgs) renderTodoDock(...lastTodoArgs); },
      destroy: () => {
        stopLiveStream({ resetPeak: true });
        stopReveal();
        closePlanModal();
        lazyBodies.clear();
        if (statusTickTimer) {
          clearInterval(statusTickTimer);
          statusTickTimer = 0;
        }
        if (findTimer) {
          clearTimeout(findTimer);
          findTimer = 0;
        }
      },
    };
  }

  window.TaktChatConversation = {
    createConversationView,
  };
})();
