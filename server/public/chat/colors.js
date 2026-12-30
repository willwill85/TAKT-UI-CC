// The colours of machines and project tags, the same on the workbench and on the phone
(function () {
  'use strict';

  const NODES = ['#60a5fa', '#f472b6', '#34d399', '#c08457', '#a78bfa', '#f87171', '#22d3ee', '#a3e635'];
  const TAGS = {
    blue: '#60a5fa', pink: '#f472b6', orange: '#fb923c', purple: '#a78bfa',
    yellow: '#facc15', cyan: '#22d3ee', red: '#f87171', gray: '#a1a1aa',
  };

  window.TaktColors = {
    TAGS,
    tag: (tag) => TAGS[tag && tag.color] || TAGS.gray,
    /** Always the same for one machine; "color" in its settings wins */
    node(id, color) {
      if (color) return color;
      let h = 0;
      for (const ch of String(id || '')) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
      return NODES[h % NODES.length];
    },
  };
})();
