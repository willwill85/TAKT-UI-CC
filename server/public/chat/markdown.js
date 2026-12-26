(function () {
  'use strict';

  function escapeHtml(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function stripAnsi(str) {
    return String(str || '').replace(/\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][A-Z0-9]|\r/g, '');
  }

  const FILE_EXT_RE = /\.(?:js|mjs|cjs|ts|tsx|jsx|py|sh|go|rs|java|c|cpp|h|hpp|swift|json|jsonl|yaml|yml|toml|md|mdx|txt|css|scss|html|sql|csv|pdf|png|jpg|jpeg|gif|webp|svg|step|stp|stl|kicad_pcb|kicad_sch|fcstd|vue|svelte|kt|rb|php|lua|xml|ini|conf|plist|ipynb|ino|glb|gltf|blend|epro)$/i;
  // "Node.js" and friends are product names, not files.
  const FRAMEWORK_NAME_RE = /^(?:node|next|nuxt|vue|three|express|d3|chart|ember|backbone|alpine|solid)\.js$/i;
  // Two-segment relative paths are ambiguous ("and/or", "TCP/IP", "http/2"), so only
  // well-known top-level dirs or dot-dirs count.
  const KNOWN_DIR_RE = /^(?:src|lib|libs|test|tests|spec|docs?|scripts?|server|client|app|apps|packages|public|static|configs?|bin|dist|build|assets|components|pages|utils|node_modules|vendor|examples|internal|cmd|pkg|include|tools|web|api|routes|views|models|styles|fixtures|hooks|skills|plugins)$/;
  // A bare "/word" is usually a slash command (/compact, /model), not a path.
  const ROOT_DIR_RE = /^\/(?:tmp|etc|usr|var|opt|home|root|srv|mnt|dev|proc|bin|sbin|lib|Users|Applications|Library|Volumes|private|System)$/;

  const IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|svg|bmp)$/i;
  const EXT_ALT = `${FILE_EXT_RE.source.slice(5, -2)}|bmp|mp4|mov|webm|mp3|wav|zip|log|docx?|xlsx?|pptx?`;
  // A path written in running text: absolute, ~/ or ./, no spaces, ending in a known extension
  const PATH_SEG = '[\\w.@%+~\\-一-鿿]';
  const barePathRe = () => new RegExp(`(^|[^\\w/.~:&;\\-]|&(?:quot|#39|lt|gt);)((?:~|\\.{1,2})?/(?:${PATH_SEG}+/)*?${PATH_SEG}+?\\.(?:${EXT_ALT})(?::\\d+){0,2})(?![\\w/\\-]|\\.\\w)`, 'gi');
  const fileLinkHtml = (escapedPath, label) => `<a href="#" class="md-file-link cc-file-chip" data-file-path="${escapedPath}" title="点击预览 · ⌘点击在 Mac 打开 · ⌥点击在 Finder 中显示">${label || escapedPath}</a>`;

  // Images a text points at by path, in order (code blocks don't count): shown as pictures under it
  function imagePaths(text, max = 8) {
    const src = String(text || '').replace(/^[ \t]*(`{3,}|~{3,})[\s\S]*?(?:^[ \t]*\1[ \t]*$|$(?![\s\S]))/gm, '');
    if (!/\.(?:png|jpe?g|gif|webp|svg|bmp)/i.test(src)) return [];
    const found = [];
    const add = (at, p) => {
      const clean = p.trim().replace(/(?::\d+){1,2}$/, '');
      if (IMAGE_EXT_RE.test(clean) && clean.includes('/') && !/[*{}<>$?|]/.test(clean) && looksLikeFilePath(clean)) found.push([at, clean]);
    };
    let m;
    const code = /`([^`\n]+)`/g;
    while ((m = code.exec(src)) !== null) add(m.index, m[1]);
    const link = /\]\(([^\s()]+)\)/g;
    while ((m = link.exec(src)) !== null) add(m.index, m[1]);
    const bare = barePathRe();
    while ((m = bare.exec(src)) !== null) add(m.index, m[2]);
    return [...new Set(found.sort((a, b) => a[0] - b[0]).map((x) => x[1]))].slice(0, max);
  }

  function looksLikeFilePath(str) {
    const s = String(str || '').trim();
    if (!s || s.length > 260 || /\s/.test(s) || /^[a-z][a-z0-9+.-]*:\/\//i.test(s)) return false;
    const bare = s.replace(/(?::\d+){1,2}$/, '');
    if (/^\d+(?:[\/.-]\d+)+$/.test(bare)) return false;
    if (/^\/[\w.@-]+$/.test(bare) && !bare.includes('.')) return ROOT_DIR_RE.test(bare);
    if (/^(?:\/|~\/|\.\.?\/)[\w.@~-]/.test(bare)) return true;
    if (FILE_EXT_RE.test(bare)) return !/^\d+\.\d+$/.test(bare) && !FRAMEWORK_NAME_RE.test(bare);
    const trailingSlash = bare.endsWith('/');
    const segs = bare.replace(/\/+$/, '').split('/');
    if (!segs.every((seg) => /^[\w.@+-]+$/.test(seg))) return false;
    if (segs.length >= 3 || trailingSlash) return segs.some((seg) => seg.length > 1 && /[a-z]/.test(seg));
    if (segs.length === 2) return segs[0].startsWith('.') || KNOWN_DIR_RE.test(segs[0]);
    return false;
  }

  const FENCE_OPEN_RE = /^([ \t]*)(`{3,}|~{3,})(.*)$/;
  const FENCE_CLOSE_RE = /^[ \t]*(`{3,}|~{3,})[ \t]*$/;

  // Splits up to max leading blockquote markers ("> ") off a line.
  function peelQuote(line, max) {
    let pos = 0;
    let depth = 0;
    while (depth < max) {
      let p = pos;
      while (p < line.length && (line[p] === ' ' || line[p] === '\t')) p += 1;
      if (line[p] !== '>') break;
      p += 1;
      if (line[p] === ' ' || line[p] === '\t') p += 1;
      pos = p;
      depth += 1;
    }
    return { depth, prefix: line.slice(0, pos), rest: line.slice(pos) };
  }

  function dedentCols(line, cols) {
    let k = 0;
    let col = 0;
    while (k < line.length && col < cols && (line[k] === ' ' || line[k] === '\t')) {
      col += line[k] === '\t' ? 2 : 1;
      k += 1;
    }
    return line.slice(k);
  }

  function leadingCols(line) {
    return measureIndent(/^[ \t]*/.exec(line)[0]);
  }

  const COPY_ICON = '<svg class="cc-copy-ico" viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5" y="5" width="8.5" height="8.5" rx="1.8"/><path d="M3 11V3.8A1.8 1.8 0 0 1 4.8 2H11"/></svg>'
    + '<svg class="cc-check-ico" viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="3.5 8.5 6.5 11.5 12.5 4.5"/></svg>';

  function codeBlockHtml(lang, body, closed) {
    if (closed && lang === 'svg' && /<svg[\s>]/i.test(body)) {
      const encoded = encodeURIComponent(body);
      return `<div class="md-code cc-svg-card">`
        + `<div class="cc-code-head"><span>svg</span><div class="cc-code-acts">`
        + `<button type="button" class="cc-code-btn cc-svg-toggle">查看源码</button>`
        + `<button type="button" class="cc-code-btn cc-code-copy" title="复制代码" aria-label="复制代码">${COPY_ICON}<span>复制</span></button>`
        + `</div></div>`
        + `<div class="cc-svg-preview"><img src="data:image/svg+xml;charset=utf-8,${encoded}" alt="SVG 预览" /></div>`
        + `<pre class="cc-code-pre cc-svg-src" hidden><code>${escapeHtml(body)}</code></pre>`
        + `</div>`;
    }
    return `<div class="md-code cc-code">`
      + `<div class="cc-code-head"><span>${escapeHtml(lang || 'text')}</span>`
      + `<button type="button" class="cc-code-btn cc-code-copy" title="复制代码" aria-label="复制代码">${COPY_ICON}<span>复制</span></button></div>`
      + `<pre class="cc-code-pre"><code>${escapeHtml(body)}</code></pre>`
      + `</div>`;
  }

  // Line scanner instead of one regex: the closing fence must match the opener's
  // char and length (so a ````markdown block can hold ``` lines), and a fence still
  // open at the end (mid-stream) runs to the end as code instead of leaking its
  // tail through the heading/list/emphasis rules. The fence line becomes one token
  // line that keeps its indent / "> " prefix, so lists and quotes can own it.
  function protectFences(text, pushToken) {
    const lines = text.split('\n');
    const out = [];
    for (let i = 0; i < lines.length; i += 1) {
      const q = peelQuote(lines[i], Infinity);
      const open = FENCE_OPEN_RE.exec(q.rest);
      if (!open || (open[2][0] === '`' && open[3].includes('`'))) {
        out.push(lines[i]);
        continue;
      }
      const fence = open[2];
      const indentCols = measureIndent(open[1]);
      const lang = (open[3].trim().split(/\s+/)[0] || '').toLowerCase();
      const body = [];
      let closed = false;
      let j = i + 1;
      for (; j < lines.length; j += 1) {
        let raw = lines[j];
        if (q.depth) {
          const bq = peelQuote(raw, q.depth);
          if (bq.depth < q.depth) break;
          raw = bq.rest;
        }
        const close = FENCE_CLOSE_RE.exec(raw);
        if (close && close[1][0] === fence[0] && close[1].length >= fence.length) {
          closed = true;
          break;
        }
        body.push(dedentCols(raw, indentCols));
      }
      out.push(q.prefix + open[1] + pushToken(codeBlockHtml(lang, body.join('\n'), closed)));
      i = closed ? j : j - 1;
    }
    return out.join('\n');
  }

  // Protect dollar amounts ($100, $5-$10) while recognizing $...$ and $$...$$ math
  function protectMathAndCode(src) {
    const tokens = [];
    const pushToken = (html) => {
      const idx = tokens.length;
      tokens.push(html);
      return `TOK${idx}`;
    };

    // Placeholder chars in the input could be mistaken for tokens.
    let text = String(src || '').replace(/\r\n/g, '\n').replace(/[-]/g, '');

    // 1. Fenced code blocks
    text = protectFences(text, pushToken);

    // 2. Inline code (`...`), before math so "`kill $$`" stays code
    text = text.replace(/`([^`\n]+)`/g, (_, code) => {
      if (/^https?:\/\/[^\s<>"]+$/i.test(code)) {
        return pushToken(`<a href="${escapeHtml(code)}" target="_blank" rel="noopener noreferrer" class="cc-ext-link">${escapeHtml(code)}</a>`);
      }
      if (looksLikeFilePath(code)) {
        return pushToken(`<a href="#" class="md-file-link cc-file-chip" data-file-path="${escapeHtml(code)}" title="点击预览 · ⌘点击在 Mac 打开 · ⌥点击在 Finder 中显示">${escapeHtml(code)}</a>`);
      }
      return pushToken(`<code class="cc-inline-code">${escapeHtml(code)}</code>`);
    });

    // 3. Display math ($$...$$), confined to one paragraph and a bounded length
    text = text.replace(/\$\$(?!\$)((?:[^$\n]|\n(?![ \t]*\n)){1,4000}?)\$\$/g, (m, math) => {
      if (!math.trim()) return m;
      return pushToken(`<div class="cc-math-block"><code>${escapeHtml(math.trim())}</code></div>`);
    });

    // 4. Inline math ($...$): no space inside the delimiters, no digit right after the
    // closing $ ($5-$10), not a currency amount, not env-var prose ($HOME and, $PATH:).
    text = text.replace(/(^|[^\\$\w])\$(?![\s$])(?![A-Z_][A-Z0-9_]+[\s\/:,;.])(?!\d+(?:[.,]\d+)?(?:\s|$|[.,;:!?)]))([^$\n]*?[^\s$\\])\$(?!\d)/g, (m, pre, math) => {
      if (/^\d/.test(math) && !/[a-zA-Z\\^_{}=+\-*/]/.test(math)) return m;
      return `${pre}${pushToken(`<span class="cc-math">${escapeHtml(math)}</span>`)}`;
    });

    return { text, tokens };
  }

  function restoreTokens(html, tokens) {
    return html.replace(/TOK(\d+)/g, (_, idx) => tokens[Number(idx)] || '');
  }

  // Delimiters need non-space right inside them ("2 * 3 * 4" stays literal); "_"
  // only works at word boundaries so snake_case_names stay literal.
  function formatInlineEmphasis(text) {
    return text
      .replace(/\*\*(?![\s*])([^*\n]*?[^\s*])\*\*/g, '<strong>$1</strong>')
      .replace(/~~(?![\s~])([^~\n]*?[^\s~])~~/g, '<del>$1</del>')
      .replace(/(^|[^*\\])\*(?![\s*])([^*\n]*?[^\s*\\])\*(?!\*)/g, '$1<em>$2</em>')
      .replace(/(^|[^\p{L}\p{N}_\\])_(?![\s_])([^_\n]*?[^\s_\\])_(?![\p{L}\p{N}_])/gu, '$1<em>$2</em>');
  }

  // [label](url): balanced parentheses allowed inside the URL (Foo_(bar)).
  const MD_LINK_RE = /\[([^\]\n]{1,500})\]\((https?:\/\/(?:[^\s()-]|\([^\s()-]*\))+)\)/g;
  // Bare URLs: any non-word prefix (CJK included); stop at whitespace, CJK /
  // fullwidth chars, placeholders and escaped quotes / angle brackets.
  const BARE_URL_RE = /(^|[^\w\/])(https?:\/\/(?:[^\s&<>()[\]{}　-鿿가-힯＀-￯-]|\([^\s&<>()　-鿿가-힯＀-￯-]*\)|&(?!quot;|#39;|lt;|gt;))+)/g;
  const URL_TRAIL_CHARS = '.,;:!?*_~`';

  function renderInline(raw, tokens) {
    let s = escapeHtml(raw);
    const linkTokens = [];
    const holdLink = (html) => {
      const idx = linkTokens.length;
      linkTokens.push(html);
      return `LNK${idx}`;
    };

    // ![alt](src): a local picture is shown under the text (imagePaths), one on the web stays a link: loading it
    // unasked would call a server the answer picked
    s = s.replace(/!\[([^\]\n]*)\]\(/g, (_, alt) => `[${alt.trim() || '图片'}](`);
    s = s.replace(/\[([^\]\n]{1,500})\]\(([^\s()]+)\)/g, (m, label, target) => {
      if (/^[a-z][a-z0-9+.-]*:/i.test(target) || !looksLikeFilePath(target)) return m;
      return holdLink(fileLinkHtml(target, formatInlineEmphasis(label)));
    });

    // Safe external links — `s` is already HTML-escaped, so preserve &amp; as-is
    s = s.replace(MD_LINK_RE, (_, label, url) => {
      return holdLink(`<a href="${url}" target="_blank" rel="noopener noreferrer" class="cc-ext-link">${formatInlineEmphasis(label)}</a>`);
    });
    s = s.replace(BARE_URL_RE, (m, pre, url) => {
      let end = url.length;
      while (end > 0 && URL_TRAIL_CHARS.includes(url[end - 1])) end -= 1;
      if (url[end] === ';' && url.slice(0, end).endsWith('&amp')) end -= 4;
      const clean = url.slice(0, end);
      if (/^https?:\/\/$/i.test(clean)) return m;
      return `${pre}${holdLink(`<a href="${clean}" target="_blank" rel="noopener noreferrer" class="cc-ext-link">${clean}</a>`)}${url.slice(end)}`;
    });
    s = s.replace(barePathRe(), (_, pre, p) => `${pre}${holdLink(fileLinkHtml(p))}`);
    s = formatInlineEmphasis(s);
    s = s.replace(/LNK(\d+)/g, (_, idx) => linkTokens[Number(idx)] || '');
    return restoreTokens(s, tokens);
  }

  // Plain text (what the user typed, a command's output) with its links clickable and nothing else changed
  function linkText(raw, { paths = true } = {}) {
    const held = [];
    const hold = (html) => `\x02${held.push(html) - 1}\x03`;
    let s = escapeHtml(String(raw == null ? '' : raw).replace(/[\x02\x03]/g, ''));
    if (s.includes('://')) {
      s = s.replace(BARE_URL_RE, (m, pre, url) => {
        let end = url.length;
        while (end > 0 && URL_TRAIL_CHARS.includes(url[end - 1])) end -= 1;
        if (url[end] === ';' && url.slice(0, end).endsWith('&amp')) end -= 4;
        const clean = url.slice(0, end);
        if (/^https?:\/\/$/i.test(clean)) return m;
        return `${pre}${hold(`<a href="${clean}" target="_blank" rel="noopener noreferrer" class="cc-ext-link">${clean}</a>`)}${url.slice(end)}`;
      });
    }
    if (paths && s.includes('/')) s = s.replace(barePathRe(), (_, pre, p) => `${pre}${hold(fileLinkHtml(p))}`);
    return s.replace(/\x02(\d+)\x03/g, (_, i) => held[Number(i)] || '');
  }

  const LIST_LINE_RE = /^([ \t]*)([-*+]|\d+[.)])\s+(.*)$/;
  const TABLE_SEP_RE = /^\s*\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)+\|?\s*$/;
  const PARA_BREAK_RE = /^[ \t]*(?:#{1,6}\s|>|[-*+]\s+|\d+[.)]\s+|(?:---|\*\*\*|___)\s*$)/;
  const ITEM_BLOCK_START_RE = /^[ \t]*(?:#{1,6}\s|>|\||(?:---|\*\*\*|___)\s*$)/;
  const BLOCK_TOKEN_RE = /^\s*TOK(\d+)\s*$/;
  const P_OPEN = '<p class="cc-p">';
  const MAX_NEST = 12;

  function measureIndent(ws) {
    let n = 0;
    for (let k = 0; k < ws.length; k++) n += ws[k] === '\t' ? 2 : 1;
    return n;
  }

  function blockTokenHtml(line, tokens) {
    const m = BLOCK_TOKEN_RE.exec(line);
    if (!m) return '';
    const html = tokens[Number(m[1])] || '';
    return html.startsWith('<div') ? html : '';
  }

  function isTableStart(lines, i) {
    return i + 1 < lines.length && lines[i].includes('|') && TABLE_SEP_RE.test(lines[i + 1]);
  }

  // Splits a table row on unescaped pipes; "\|" is a literal pipe.
  function splitTableRow(row) {
    let s = row.trim();
    if (s.startsWith('|')) s = s.slice(1);
    if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
    const cells = [];
    let cell = '';
    let from = 0;
    for (let k = 0; k < s.length; k += 1) {
      if (s[k] === '\\' && s[k + 1] === '|') {
        cell += s.slice(from, k) + '|';
        k += 1;
        from = k + 1;
      } else if (s[k] === '|') {
        cells.push((cell + s.slice(from, k)).trim());
        cell = '';
        from = k + 1;
      }
    }
    cells.push((cell + s.slice(from)).trim());
    return cells;
  }

  function newList(m) {
    const ordered = /^\d/.test(m[2]);
    const start = ordered ? parseInt(m[2], 10) : 1;
    return {
      tag: ordered ? 'ol' : 'ul',
      indent: measureIndent(m[1]),
      start: Number.isSafeInteger(start) ? start : 1,
      items: [],
    };
  }

  function serializeList(list, tokens) {
    const cls = list.tag === 'ol' ? 'cc-ol' : 'cc-ul';
    const lis = list.items.map((it) => {
      const text = renderInline(it.lines.join('\n'), tokens).replace(/\n/g, '<br/>');
      const nested = it.children.map((c) => (c.items ? serializeList(c, tokens) : c.html)).join('');
      if (it.isTask) {
        return `<li class="cc-task-li"><div class="cc-task-row"><span class="cc-task-box${it.checked ? ' is-checked' : ''}">${it.checked ? '✓' : ''}</span><span>${text}</span></div>${nested}</li>`;
      }
      return `<li>${text}${nested}</li>`;
    }).join('');
    const start = list.tag === 'ol' && list.start !== 1 ? ` start="${list.start}"` : '';
    return `<${list.tag} class="${cls}"${start}>${lis}</${list.tag}>`;
  }

  // Nested unordered / ordered / task list starting at lines[i]. Blank lines are
  // absorbed when the next line is another item of this list (loose lists) or an
  // indented continuation; indented content (code tokens, paragraphs) is attached
  // to the deepest item it is indented under, so numbering does not restart.
  function renderList(lines, i, tokens, depth) {
    const root = newList(lines[i].match(LIST_LINE_RE));
    const stack = [root];
    const minContIndent = root.indent + 2;
    let afterBlank = false;

    const continuesAfterBlank = (line) => {
      const m = line.match(LIST_LINE_RE);
      if (!m) return leadingCols(line) >= minContIndent;
      const indent = measureIndent(m[1]);
      return indent > root.indent || (indent === root.indent && (/^\d/.test(m[2]) ? 'ol' : 'ul') === root.tag);
    };

    while (i < lines.length) {
      const line = lines[i];
      if (!line.trim()) {
        let j = i + 1;
        while (j < lines.length && !lines[j].trim()) j += 1;
        if (j >= lines.length || !continuesAfterBlank(lines[j])) break;
        afterBlank = true;
        i = j;
        continue;
      }

      const m = line.match(LIST_LINE_RE);
      if (!m) {
        const ind = leadingCols(line);
        if (ind < minContIndent) break;
        while (stack.length > 1 && ind <= stack[stack.length - 1].indent) stack.pop();
        const owner = stack[stack.length - 1];
        const item = owner.items[owner.items.length - 1];
        const tokHtml = blockTokenHtml(line, tokens);
        if (tokHtml) {
          item.children.push({ html: tokHtml });
          i += 1;
        } else if (!afterBlank && !item.children.length && !ITEM_BLOCK_START_RE.test(line) && !isTableStart(lines, i)) {
          item.lines.push(line.trim());
          i += 1;
        } else {
          const chunk = [];
          while (i < lines.length && lines[i].trim() && !LIST_LINE_RE.test(lines[i]) && leadingCols(lines[i]) >= minContIndent) {
            chunk.push(lines[i]);
            i += 1;
          }
          const cut = chunk.reduce((min, l) => Math.min(min, leadingCols(l)), Infinity);
          const html = depth < MAX_NEST
            ? renderBlocks(chunk.map((l) => dedentCols(l, cut)), tokens, depth + 1).join('')
            : P_OPEN + renderInline(chunk.map((l) => l.trim()).join('\n'), tokens).replace(/\n/g, '<br/>') + '</p>';
          item.children.push({ html });
        }
        afterBlank = false;
        continue;
      }

      const indent = measureIndent(m[1]);
      const tag = /^\d/.test(m[2]) ? 'ol' : 'ul';
      if (indent < stack[0].indent) break;

      while (stack.length > 1 && indent < stack[stack.length - 1].indent) {
        stack.pop();
      }

      let cur = stack[stack.length - 1];
      if (indent === cur.indent && cur.tag !== tag) {
        if (stack.length === 1) break;
        stack.pop();
        cur = stack[stack.length - 1];
      }

      if (indent > cur.indent || cur.tag !== tag) {
        const parentItems = cur.items;
        if (!parentItems.length) break;
        const child = newList(m);
        parentItems[parentItems.length - 1].children.push(child);
        stack.push(child);
        cur = child;
      }

      const rawItem = m[3];
      const cb = rawItem.match(/^\[( |x|X)\]\s+(.*)$/);
      cur.items.push({
        isTask: !!cb,
        checked: !!cb && cb[1].toLowerCase() === 'x',
        lines: [cb ? cb[2] : rawItem],
        children: [],
      });
      afterBlank = false;
      i += 1;
    }
    return { html: serializeList(root, tokens), next: i };
  }

  // Renders block-level markdown; returns one HTML string per block.
  function renderBlocks(lines, tokens, depth) {
    const out = [];
    let i = 0;

    while (i < lines.length) {
      const line = lines[i];

      if (!line.trim()) {
        i += 1;
        continue;
      }

      const tokHtml = blockTokenHtml(line, tokens);
      if (tokHtml) {
        out.push(tokHtml);
        i += 1;
        continue;
      }

      // Headings
      const hm = line.match(/^ {0,3}(#{1,6})\s+(.+)$/);
      if (hm) {
        const lvl = hm[1].length;
        out.push(`<h${lvl} class="cc-h cc-h${lvl}">${renderInline(hm[2].trim(), tokens)}</h${lvl}>`);
        i += 1;
        continue;
      }

      // Horizontal rule
      if (/^\s*(?:---|\*\*\*|___)\s*$/.test(line)) {
        out.push('<hr class="cc-hr" />');
        i += 1;
        continue;
      }

      // GFM Table
      if (isTableStart(lines, i)) {
        const headers = splitTableRow(line);
        const aligns = splitTableRow(lines[i + 1]).map((c) => {
          const left = c.startsWith(':');
          const right = c.endsWith(':');
          if (left && right) return ' style="text-align:center"';
          if (right) return ' style="text-align:right"';
          return left ? ' style="text-align:left"' : '';
        });
        const rows = [];
        i += 2;
        while (i < lines.length && lines[i].includes('|') && lines[i].trim()) {
          rows.push(splitTableRow(lines[i]));
          i += 1;
        }
        const ths = headers.map((h, ci) => `<th${aligns[ci] || ''}>${renderInline(h, tokens)}</th>`).join('');
        const trs = rows.map((row) => {
          const tds = headers.map((_, ci) => `<td${aligns[ci] || ''}>${renderInline(row[ci] || '', tokens)}</td>`).join('');
          return `<tr>${tds}</tr>`;
        }).join('');
        out.push(`<div class="cc-table-wrap"><table class="cc-table"><thead><tr>${ths}</tr></thead><tbody>${trs}</tbody></table></div>`);
        continue;
      }

      // Blockquote: the quoted text is rendered as blocks; a lone paragraph stays
      // unwrapped so plain quotes keep their compact look.
      if (/^\s*>/.test(line)) {
        const quoteLines = [];
        while (i < lines.length && /^\s*>/.test(lines[i])) {
          quoteLines.push(lines[i].replace(/^\s*>[ \t]?/, ''));
          i += 1;
        }
        let inner;
        if (depth < MAX_NEST) {
          const parts = renderBlocks(quoteLines, tokens, depth + 1);
          inner = parts.length === 1 && parts[0].startsWith(P_OPEN) ? parts[0].slice(P_OPEN.length, -4) : parts.join('');
        } else {
          inner = renderInline(quoteLines.join('\n'), tokens).replace(/\n/g, '<br/>');
        }
        out.push(`<blockquote class="cc-quote">${inner}</blockquote>`);
        continue;
      }

      if (LIST_LINE_RE.test(line)) {
        const list = renderList(lines, i, tokens, depth);
        out.push(list.html);
        i = list.next;
        continue;
      }

      // Paragraph (stops on blank line, heading, blockquote, list, hr, table or block
      // code token). The first line is always taken so a stray "# " cannot stall.
      const pLines = [line];
      i += 1;
      while (
        i < lines.length
        && lines[i].trim()
        && !PARA_BREAK_RE.test(lines[i])
        && !blockTokenHtml(lines[i], tokens)
        && !isTableStart(lines, i)
      ) {
        pLines.push(lines[i]);
        i += 1;
      }
      out.push(`${P_OPEN}${renderInline(pLines.join('\n'), tokens).replace(/\n/g, '<br/>')}</p>`);
    }

    return out;
  }

  function renderMarkdown(md) {
    if (!md) return '';
    const { text, tokens } = protectMathAndCode(md);
    return renderBlocks(text.split('\n'), tokens, 0).join('');
  }

  // startLine: the file line of the first line of oldStr when known (an edit's result shows a numbered snippet)
  function renderDiffHtml(oldStr, newStr, maxLines = 180, startLine = 0) {
    const a = typeof oldStr === 'string' && oldStr ? oldStr.split('\n') : [];
    const b = typeof newStr === 'string' && newStr ? newStr.split('\n') : [];
    let head = 0;
    while (head < a.length && head < b.length && a[head] === b[head]) head++;
    let tail = 0;
    while (
      tail < (a.length - head)
      && tail < (b.length - head)
      && a[a.length - 1 - tail] === b[b.length - 1 - tail]
    ) {
      tail++;
    }

    const lines = [];
    const n0 = Number.isInteger(startLine) && startLine > 0 ? startLine : 0;
    const num = (k) => (n0 ? String(n0 + k) : '');
    const row = (cls, sig, oldNo, newNo, text) => `<div class="cc-diff-line ${cls}"><span class="cc-diff-no">${oldNo}</span><span class="cc-diff-no">${newNo}</span><span class="cc-diff-sig">${sig}</span><code>${escapeHtml(text)}</code></div>`;
    const ctxStart = Math.max(0, head - 2);
    for (let k = ctxStart; k < head; k++) {
      lines.push(row('ctx', ' ', num(k), num(k), a[k]));
    }
    const remEnd = a.length - tail;
    const addEnd = b.length - tail;
    // clipped: removed and added lines share the room, so a short preview shows what replaced what
    const room = Math.max(1, maxLines - lines.length);
    const delShow = Math.min(remEnd - head, Math.max(room - (addEnd - head), Math.ceil(room / 2)));
    const addShow = Math.min(addEnd - head, room - delShow);
    for (let k = head; k < head + delShow; k++) {
      lines.push(row('del', '-', num(k), '', a[k]));
    }
    for (let k = head; k < head + addShow; k++) {
      lines.push(row('add', '+', '', num(k), b[k]));
    }
    const tailCtxEnd = Math.min(a.length, remEnd + 2);
    for (let k = remEnd; k < tailCtxEnd && lines.length < maxLines; k++) {
      lines.push(row('ctx', ' ', num(k), num(k - remEnd + addEnd), a[k]));
    }
    const omitted = (remEnd - head - delShow) + (addEnd - head - addShow);
    return `<div class="cc-diff${n0 ? ' has-nums' : ''}">${lines.join('')}${omitted ? `<div class="cc-diff-more">… 还有 ${omitted} 行</div>` : ''}</div>`;
  }

  function buildImageThumbUrl(img, tabState) {
    if (!img) return '';
    if (img.dataUrl) return img.dataUrl;
    if (typeof img.off === 'number' && typeof img.idx === 'number' && tabState && tabState.jsonlPath) {
      const q = new URLSearchParams({
        nodeId: tabState.nodeId || '',
        path: tabState.jsonlPath,
        off: String(img.off),
        idx: String(img.idx),
        u: String(img.u || ''),
      });
      return `/api/chat-image?${q.toString()}`;
    }
    return '';
  }

  window.TaktChatMarkdown = {
    escapeHtml,
    stripAnsi,
    renderMarkdown,
    linkText,
    imagePaths,
    renderDiffHtml,
    buildImageThumbUrl,
    looksLikeFilePath,
  };
})();
