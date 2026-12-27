/**
 * Small things around a conversation, shared by the desktop page and the phone page:
 *  - TaktPrefs: saved prompts and pinned conversations (GET/POST /api/prefs, the same everywhere)
 *  - quoting: select text in the conversation, 「引用」, and it goes along with the next message as "> " lines
 */
(function () {
  'use strict';

  // ---- saved prompts, pins ----
  const prefs = { prompts: [], pins: new Set(), loaded: false };
  const listeners = new Set();
  let loading = null;

  function take(r) {
    if (!r || !r.ok) throw new Error((r && r.error) || '没有保存成功');
    prefs.prompts = r.prompts || [];
    prefs.pins = new Set(r.pins || []);
    prefs.loaded = true;
    listeners.forEach((fn) => fn(prefs));
    return prefs;
  }
  const load = () => {
    if (!loading) loading = fetch('/api/prefs').then((r) => r.json()).then(take).finally(() => { loading = null; });
    return loading;
  };
  const save = (body) => fetch('/api/prefs', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json()).then(take);

  window.TaktPrefs = {
    get: () => prefs,
    load,
    setPrompts: (prompts) => save({ prompts }),
    isPinned: (nodeId, id) => prefs.pins.has(`${nodeId}|${id}`),
    pin: (nodeId, id, on) => save({ pin: `${nodeId}|${id}`, on }),
    onChange: (fn) => { listeners.add(fn); },
  };

  // ---- quotes ----
  const MAX_QUOTE = 4000;

  function joinQuotes(quotes, text) {
    const q = (quotes || []).map((x) => String(x).split('\n').map((l) => `> ${l}`.trimEnd()).join('\n'));
    return [...q, text].filter(Boolean).join('\n\n');
  }

  /** "> a\n> b\n\ntext" -> { quotes: ['a\nb'], text } ; a message that is nothing but ">" lines stays as it is */
  function splitQuotes(raw) {
    const lines = String(raw || '').split('\n');
    const quotes = [];
    let i = 0;
    while (i < lines.length && /^>/.test(lines[i])) {
      const q = [];
      for (; i < lines.length && /^>/.test(lines[i]); i++) q.push(lines[i].replace(/^> ?/, ''));
      quotes.push(q.join('\n'));
      while (i < lines.length && !lines[i].trim()) i++;
    }
    const text = lines.slice(i).join('\n');
    return quotes.length && text.trim() ? { quotes, text } : { quotes: [], text: String(raw || '') };
  }

  /** Shows 「引用」 next to text selected inside a .cc-scroll of rootEl */
  function quoteButton({ rootEl, onQuote }) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'cc-quote-btn';
    btn.hidden = true;
    btn.innerHTML = '<svg viewBox="0 0 16 16" width="13" height="13" fill="currentColor" aria-hidden="true"><path d="M3 4h4v4.2C7 10.6 5.6 12 3.4 12.4L3 11.3c1.2-.4 1.9-1.1 2-2.3H3V4zm6 0h4v4.2c0 2.4-1.4 3.8-3.6 4.2L9 11.3c1.2-.4 1.9-1.1 2-2.3H9V4z"/></svg>引用';
    rootEl.appendChild(btn);
    let timer = 0;
    let down = false;

    function picked() {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
      const range = sel.getRangeAt(0);
      const at = range.commonAncestorContainer;
      const el = at.nodeType === 1 ? at : at.parentElement;
      if (!el || !rootEl.contains(el) || !el.closest('.cc-scroll') || el.closest('textarea, input')) return null;
      const text = sel.toString().replace(/\n{3,}/g, '\n\n').trim();
      return text ? { text: text.slice(0, MAX_QUOTE), range } : null;
    }

    function place() {
      const p = down ? null : picked();
      btn.hidden = !p;
      if (!p) return;
      const rects = p.range.getClientRects();
      const last = rects[rects.length - 1] || p.range.getBoundingClientRect();
      const box = rootEl.getBoundingClientRect();
      const x = Math.max(8, Math.min(last.right - box.left - btn.offsetWidth / 2, box.width - btn.offsetWidth - 8));
      const y = Math.max(8, Math.min(last.bottom - box.top + 8, box.height - btn.offsetHeight - 8));
      btn.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
    }
    const later = (ms) => { clearTimeout(timer); timer = setTimeout(place, ms); };

    document.addEventListener('selectionchange', () => later(btn.hidden ? 180 : 60));
    rootEl.addEventListener('pointerdown', (e) => { down = !btn.contains(e.target); if (down) btn.hidden = true; });
    window.addEventListener('pointerup', () => { down = false; later(20); });
    window.addEventListener('pointercancel', () => { down = false; later(200); });
    rootEl.addEventListener('scroll', () => { if (!btn.hidden) later(80); }, true);
    btn.addEventListener('mousedown', (e) => e.preventDefault()); // keep the selection
    btn.addEventListener('click', () => {
      const p = picked();
      btn.hidden = true;
      if (!p) return;
      window.getSelection().removeAllRanges();
      onQuote(p.text);
    });
  }

  window.TaktChatExtras = { joinQuotes, splitQuotes, quoteButton };
})();
