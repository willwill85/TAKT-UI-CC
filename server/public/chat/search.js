// Search in what was said in all conversations (/api/chat-search), for the sidebar and the phone page.
// The first search on a machine still reads its conversations: it is asked again until none is left.
(function () {
  'use strict';

  function create({ fetchJson, onChange }) {
    let seq = 0;
    let timer = 0;
    const s = { q: '', hits: [], busy: false, note: '', set };

    function set(text) {
      const q = String(text || '').replace(/\s+/g, ' ').trim();
      if (q === s.q) return;
      seq += 1;
      clearTimeout(timer);
      Object.assign(s, { q, hits: [], note: '', busy: Array.from(q).length >= 2 });
      if (s.busy) timer = setTimeout(run, 350, seq, 0);
    }

    async function run(mine, round) {
      let d = null;
      let failed = '';
      try { d = await fetchJson(`/api/chat-search?q=${encodeURIComponent(s.q)}`); } catch (e) { failed = e.message || '搜索失败'; }
      if (mine !== seq) return;
      if (!d) {
        Object.assign(s, { busy: false, note: failed });
        onChange();
        return;
      }
      const left = d.nodes.reduce((n, x) => n + (x.pending || 0), 0);
      const off = d.nodes.filter((x) => x.error);
      s.hits = d.hits;
      s.busy = (left > 0 || d.nodes.some((x) => x.replaced)) && round < 60;
      s.note = s.busy ? (left ? `还有 ${left} 个对话没读完` : '') : off.map((x) => `${x.badge}：${x.error}`).join(' · ');
      if (s.busy) timer = setTimeout(run, left ? 200 : 1000, mine, round + 1);
      onChange();
    }
    return s;
  }

  /** The line of a hit, its words marked. markAttrs: attributes of the <mark> */
  function hitHtml(hit, markAttrs = '') {
    const esc = window.TaktChatMarkdown.escapeHtml;
    const text = String(hit.text || '');
    const i = text.toLowerCase().indexOf(hit.word);
    if (i < 0) return esc(text);
    return `${esc(text.slice(0, i))}<mark${markAttrs}>${esc(text.slice(i, i + hit.word.length))}</mark>${esc(text.slice(i + hit.word.length))}`;
  }

  window.TaktChatSearch = { create, hitHtml };
})();
