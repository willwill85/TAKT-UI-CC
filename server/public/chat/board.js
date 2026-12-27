/**
 * 总览: every running conversation of every machine in four lanes (等你确认 / 正在跑 / 做完没看 / 空闲).
 * Fed by the session state feed; answering, replying and stopping go through POST /api/session-state/act,
 * so nothing has to be opened for them.
 */
(function () {
  'use strict';

  const LANES = [
    { id: 'asking', name: '等你确认', empty: '没有需要你确认的' },
    { id: 'working', name: '正在跑', empty: '没有在跑的' },
    { id: 'done', name: '做完没看', empty: '都看过了' },
    { id: 'idle', name: '空闲', empty: '没有空闲的会话' },
  ];
  const IDLE_SHOWN = 12;

  const laneOf = (e) => (e.dot === 'asking' || e.dot === 'working' || e.dot === 'done' ? e.dot : 'idle');
  const projectOf = (e) => String(e.cwd || '').replace(/\/+$/, '').split('/').pop() || '';

  /** Lanes with their entries: who waits longest first, what was started or finished last first */
  function arrange(entries, nodeId = '') {
    const lanes = { asking: [], working: [], done: [], idle: [] };
    for (const e of entries) if (!nodeId || e.nodeId === nodeId) lanes[laneOf(e)].push(e);
    const by = (f) => (a, b) => f(a) - f(b) || a.key.localeCompare(b.key);
    lanes.asking.sort(by((e) => e.since || 0));
    lanes.working.sort(by((e) => -startOf(e)));
    lanes.done.sort(by((e) => -(e.doneAt || e.since || 0)));
    lanes.idle.sort(by((e) => (e.state === 'idle' ? 0 : 1e15) - (e.since || 0)));
    return lanes;
  }

  const startOf = (e) => (e.turn && e.turn.at) || e.since || 0;

  /** What it is doing, in a few words: "正在执行 跑测试" */
  function stepText(e) {
    if (e.dot !== 'working') return '';
    if (!e.step) return e.turn ? '正在思考' : '';
    const d = window.TaktChatActivity.describe({ toolName: e.step.name, input: e.step.input || {}, status: 'running' }, true);
    return [d.verb, d.target || d.detail].filter(Boolean).join(' ');
  }

  const ASK_KINDS = [[/^bash command/i, '要执行命令'], [/^(edit|update) file/i, '要改文件'], [/^(create|write) file/i, '要新建文件'], [/^read file/i, '要读文件'], [/^(fetch|web ?fetch)/i, '要访问网页'], [/^web ?search/i, '要搜索网页']];
  /** A question to show: Claude Code's own "Do you want to …?" says nothing by itself, so what it is about comes first */
  function askText(ask) {
    const question = (ask && ask.question) || '';
    if (!/^do you want to /i.test(question)) return { head: question || '等你确认', what: '' };
    const lines = String(ask.detail || '').split('\n').map((l) => l.trim()).filter((l) => l && l !== question);
    const kind = lines.length ? ASK_KINDS.find(([re]) => re.test(lines[0])) : null;
    if (kind) lines.shift();
    return { head: kind ? kind[1] : question, what: lines.join('\n') };
  }

  /** One line for a list row: the question, the step, or what Claude said last */
  function lineOf(e) {
    if (e.dot === 'asking') {
      const a = askText(e.ask);
      return a.what ? a.head + '：' + a.what.split('\n')[0] : a.head;
    }
    if (e.dot === 'working') return stepText(e);
    if (e.state === 'exited') return '';
    return e.said || (e.turn && e.turn.prompt) || '';
  }

  function changesHtml(e, cls = 'bd-diff') {
    const t = e.turn;
    if (!t || !(t.added || t.removed)) return '';
    return `<span class="${cls}" title="这一轮改了 ${t.files} 个文件">${t.added ? `<i class="add">+${t.added}</i>` : ''}${t.removed ? `<i class="del">−${t.removed}</i>` : ''}</span>`;
  }

  function clock(ms) {
    const s = Math.max(0, Math.round(ms / 1000));
    if (s < 60) return s + ' 秒';
    if (s < 3600) return Math.floor(s / 60) + ' 分 ' + String(s % 60).padStart(2, '0') + ' 秒';
    return Math.floor(s / 3600) + ' 小时 ' + Math.floor((s % 3600) / 60) + ' 分';
  }

  function ago(ms) {
    const s = Math.max(0, (Date.now() - ms) / 1000);
    if (s < 60) return '刚刚';
    if (s < 3600) return Math.round(s / 60) + ' 分钟前';
    if (s < 86400) return Math.round(s / 3600) + ' 小时前';
    return Math.round(s / 86400) + ' 天前';
  }

  function timeText(e) {
    if (e.dot === 'working') return startOf(e) ? clock(Date.now() - startOf(e)) : '';
    const at = e.dot === 'done' ? e.doneAt || e.since : e.since;
    if (!at) return '';
    return e.dot === 'asking' ? '等了 ' + clock(Date.now() - at) : ago(at);
  }

  function create({ mount, getEntries, getNodes, nodeColor, open, close, act, toast }) {
    const esc = window.TaktChatMarkdown.escapeHtml;
    const cards = new Map(); // key -> { el, sig, entry }
    let shown = false;
    let node = '';
    let allIdle = false;
    let timer = 0;
    const busy = new Set();

    mount.innerHTML = `<header class="bd-head"><h2>总览</h2><div class="bd-nodes" role="group" aria-label="按机器筛选"></div>
      <span class="bd-help"><kbd>↑↓←→</kbd> 选择 <kbd>↵</kbd> 打开 <kbd>1-9</kbd> 回答 <kbd>R</kbd> 回复</span>
      <button type="button" class="btn btn-icon btn-ghost bd-close" title="关闭总览 (Esc)" aria-label="关闭总览"><svg class="icon" viewBox="0 0 24 24"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg></button></header>
      <div class="bd-lanes">${LANES.map((l) => `<section class="bd-lane" data-lane="${l.id}" aria-label="${l.name}"><h3><span class="st-dot" data-state="${l.id}"></span>${l.name}<b>0</b></h3><div class="bd-cards scroller"></div></section>`).join('')}</div>`;
    const nodesEl = mount.querySelector('.bd-nodes');
    const laneEl = Object.fromEntries(LANES.map((l) => [l.id, mount.querySelector(`[data-lane="${l.id}"]`)]));

    function mainHtml(e) {
      const lane = laneOf(e);
      const isBusy = busy.has(e.key);
      let body = '';
      if (lane === 'asking') {
        const a = e.ask || {};
        const options = Array.isArray(a.options) ? a.options : [];
        const q = askText(a);
        body = `<p class="bd-ask">${esc(q.head)}</p>${q.what ? `<pre class="bd-what">${esc(q.what)}</pre>` : ''}`;
        if (options.length && a.sig && !a.multiSelect) {
          body += `<div class="bd-options">${options.map((o, i) => (i === a.freeTextIndex ? '' : `<button type="button" data-pick="${i}" title="${esc(o)}"${isBusy ? ' disabled' : ''}><kbd>${i + 1}</kbd><span>${esc(o)}</span></button>`)).join('')}</div>`;
        } else body += '<p class="bd-note">这个问题要打开对话回答</p>';
      } else if (lane === 'working') {
        body = `<p class="bd-step">${esc(stepText(e) || '执行中')}</p>${e.turn && e.turn.prompt ? `<p class="bd-prompt">${esc(e.turn.prompt)}</p>` : ''}`;
      } else {
        const text = e.state === 'exited' ? 'Claude 已退出，发消息会重新启动它' : e.state === 'offline' ? '这台机器连不上' : e.state === 'unknown' ? '状态未知' : e.said || (e.turn && e.turn.prompt);
        body = text ? `<p class="bd-said">${esc(text)}</p>` : '';
      }
      const project = projectOf(e);
      const canReply = lane !== 'asking' && e.state !== 'offline' && e.state !== 'unknown';
      return `<div class="bd-top"><b class="bd-title">${esc(e.title || e.session)}</b><time data-time></time></div>${body}
        <div class="bd-foot"><span class="bd-where"><i style="background:${esc(nodeColor(e.nodeId))}"></i>${esc(e.nodeBadge || e.nodeId || '')}${project ? ' · ' + esc(project) : ''}</span>${changesHtml(e)}
        <span class="bd-acts">${lane === 'done' ? '<button type="button" data-act="viewed" title="标记为已看">已看</button>' : ''}${lane === 'working' ? `<button type="button" data-act="stop" title="停止这一轮"${isBusy ? ' disabled' : ''}>停止</button>` : ''}${canReply ? '<button type="button" data-act="reply" title="回复 (R)">回复</button>' : ''}</span></div>`;
    }

    function makeCard(e) {
      const el = document.createElement('article');
      el.className = 'bd-card';
      el.tabIndex = 0;
      el.dataset.key = e.key;
      el.innerHTML = `<div class="bd-main"></div><form class="bd-reply" hidden><textarea rows="2" placeholder="回复 Claude，回车发送" aria-label="回复"></textarea><div><button type="button" data-act="cancel">取消</button><button type="submit" class="is-primary">发送</button></div></form>`;
      return { el, sig: '', entry: e };
    }

    function patch(e) {
      let c = cards.get(e.key);
      if (!c) cards.set(e.key, (c = makeCard(e)));
      c.entry = e;
      c.el.dataset.state = laneOf(e);
      c.el.classList.toggle('is-off', ['exited', 'offline', 'unknown'].includes(e.state));
      const html = mainHtml(e);
      if (c.sig !== html) {
        c.sig = html;
        const main = c.el.firstElementChild;
        // the button just pressed is drawn anew: the keys keep working on the card
        const had = main.contains(document.activeElement);
        main.innerHTML = html;
        if (had) c.el.focus({ preventScroll: true });
      }
      tick(c);
      return c;
    }

    function tick(c) {
      const t = c.el.querySelector('[data-time]');
      const text = timeText(c.entry);
      if (t && t.textContent !== text) t.textContent = text;
    }

    const still = () => document.documentElement.classList.contains('reduce-motion') || window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    function render() {
      if (!shown) return;
      const entries = getEntries();
      const nodes = getNodes().filter((n) => entries.some((e) => e.nodeId === n.id));
      if (node && !nodes.some((n) => n.id === node)) node = '';
      const chips = nodes.length > 1 ? [{ id: '', badge: '全部机器' }, ...nodes].map((n) => `<button type="button" data-node="${esc(n.id)}" aria-pressed="${n.id === node}">${n.id ? `<i style="background:${esc(nodeColor(n.id))}"></i>` : ''}${esc(n.badge || n.name || n.id)}</button>`).join('') : '';
      if (nodesEl.dataset.sig !== chips) {
        nodesEl.dataset.sig = chips;
        nodesEl.innerHTML = chips;
      }
      const lanes = arrange(entries, node);
      const before = new Map();
      if (!still()) for (const [k, c] of cards) if (c.el.isConnected) before.set(k, c.el.getBoundingClientRect());
      const focused = document.activeElement && mount.contains(document.activeElement) ? document.activeElement : null;
      const live = new Set();
      for (const l of LANES) {
        const list = lanes[l.id];
        const box = laneEl[l.id].querySelector('.bd-cards');
        const count = laneEl[l.id].querySelector('h3 b');
        count.textContent = String(list.length);
        laneEl[l.id].classList.toggle('is-empty', !list.length);
        const visible = l.id === 'idle' && !allIdle ? list.slice(0, IDLE_SHOWN) : list;
        const want = visible.map((e) => { live.add(e.key); return patch(e).el; });
        if (!list.length) want.push(note(box, 'bd-empty', l.empty));
        else if (list.length > IDLE_SHOWN && l.id === 'idle') want.push(note(box, 'bd-more', allIdle ? '收起' : `显示其余 ${list.length - IDLE_SHOWN} 个`));
        want.forEach((el, i) => { if (box.children[i] !== el) box.insertBefore(el, box.children[i] || null); });
        while (box.children.length > want.length) box.lastElementChild.remove();
      }
      for (const k of [...cards.keys()]) if (!live.has(k) && !entries.some((e) => e.key === k)) cards.delete(k);
      if (focused && document.activeElement !== focused && mount.contains(focused)) focused.focus({ preventScroll: true });
      if (before.size) glide(before);
    }

    function note(box, cls, text) {
      let el = box.querySelector('.' + cls);
      if (!el) {
        el = document.createElement(cls === 'bd-more' ? 'button' : 'p');
        el.className = cls;
      }
      if (el.textContent !== text) el.textContent = text;
      return el;
    }

    /** A card that changed its place glides there, so you see which one it was */
    function glide(before) {
      for (const [k, c] of cards) {
        const from = before.get(k);
        if (!from || !c.el.isConnected) continue;
        const to = c.el.getBoundingClientRect();
        const dx = from.left - to.left;
        const dy = from.top - to.top;
        if (Math.abs(dx) < 2 && Math.abs(dy) < 2) continue;
        c.el.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'none' }], { duration: 340, easing: 'cubic-bezier(0.16, 1, 0.3, 1)' });
      }
    }

    async function run(e, body) {
      if (busy.has(e.key)) return false;
      busy.add(e.key);
      render();
      const r = await act({ key: e.key, ...body }).catch(() => ({ ok: false, error: '没有连上 TAKT 服务' }));
      busy.delete(e.key);
      if (!r.ok) toast(r.error || '没有成功');
      render();
      return Boolean(r.ok);
    }

    const cardOf = (el) => { const a = el && el.closest && el.closest('.bd-card'); return a ? cards.get(a.dataset.key) : null; };
    const pick = (c, i) => {
      const a = c.entry.ask;
      if (c.entry.dot === 'asking' && a && a.sig && !a.multiSelect && i !== a.freeTextIndex && a.options && a.options[i] !== undefined) run(c.entry, { action: 'answer', index: i, sig: a.sig });
    };

    function reply(c, on) {
      const form = c.el.querySelector('.bd-reply');
      if (on && (c.entry.dot === 'asking' || c.entry.state === 'offline' || c.entry.state === 'unknown')) return;
      form.hidden = !on;
      if (on) form.querySelector('textarea').focus();
      else c.el.focus({ preventScroll: true });
    }

    async function send(c) {
      const box = c.el.querySelector('textarea');
      const text = box.value.trim();
      if (!text || busy.has(c.entry.key)) return;
      box.disabled = true;
      const ok = await run(c.entry, { action: 'reply', text });
      box.disabled = false;
      if (!ok) { box.focus(); return; }
      box.value = '';
      reply(c, false);
    }

    mount.addEventListener('click', (ev) => {
      const b = ev.target.closest('button');
      if (b && b.classList.contains('bd-close')) return close();
      if (b && b.dataset.node !== undefined) { node = b.dataset.node; return render(); }
      if (b && b.classList.contains('bd-more')) { allIdle = !allIdle; return render(); }
      const c = cardOf(ev.target);
      if (!c) return;
      if (b && b.dataset.pick !== undefined) return pick(c, Number(b.dataset.pick));
      if (b && b.dataset.act === 'reply') return reply(c, c.el.querySelector('.bd-reply').hidden);
      if (b && b.dataset.act === 'cancel') return reply(c, false);
      if (b && b.dataset.act) return void run(c.entry, { action: b.dataset.act });
      if (ev.target.closest('.bd-reply') || String(window.getSelection())) return;
      open(c.entry);
    });
    mount.addEventListener('submit', (ev) => { ev.preventDefault(); send(cardOf(ev.target)); });

    function move(c, key) {
      const lanes = LANES.map((l) => [...laneEl[l.id].querySelectorAll('.bd-card')]);
      let x = lanes.findIndex((l) => l.includes(c && c.el));
      if (x < 0) { const first = lanes.find((l) => l.length); if (first) first[0].focus(); return; }
      let y = lanes[x].indexOf(c.el);
      if (key === 'ArrowUp') y -= 1;
      else if (key === 'ArrowDown') y += 1;
      else {
        const d = key === 'ArrowLeft' ? -1 : 1;
        do x += d; while (lanes[x] && !lanes[x].length);
        if (!lanes[x]) return;
      }
      const el = lanes[x][Math.max(0, Math.min(lanes[x].length - 1, y))];
      el.focus();
      el.scrollIntoView({ block: 'nearest' });
    }

    mount.addEventListener('keydown', (ev) => {
      const c = cardOf(ev.target);
      if (ev.target.tagName === 'TEXTAREA') {
        if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing && ev.keyCode !== 229) { ev.preventDefault(); send(c); }
        else if (ev.key === 'Escape' && !ev.isComposing) { ev.preventDefault(); ev.stopPropagation(); reply(c, false); }
        return;
      }
      if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
      if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); close(); return; }
      if (/^Arrow/.test(ev.key)) { ev.preventDefault(); move(c, ev.key); return; }
      if (!c || ev.target !== c.el) return;
      if (ev.key === 'Enter') { ev.preventDefault(); open(c.entry); }
      else if (/^[1-9]$/.test(ev.key)) { ev.preventDefault(); pick(c, Number(ev.key) - 1); }
      else if (ev.key.toLowerCase() === 'r') { ev.preventDefault(); reply(c, true); }
    });

    return {
      render,
      show() {
        shown = true;
        mount.hidden = false;
        render();
        const first = mount.querySelector('.bd-card');
        (first || mount.querySelector('.bd-close')).focus({ preventScroll: true });
        clearInterval(timer);
        timer = setInterval(() => { if (document.visibilityState === 'visible') cards.forEach(tick); }, 1000);
      },
      hide() {
        shown = false;
        mount.hidden = true;
        clearInterval(timer);
      },
    };
  }

  window.TaktBoard = { create, arrange, stepText, lineOf, changesHtml, laneOf, projectOf, askText, clock };
})();
