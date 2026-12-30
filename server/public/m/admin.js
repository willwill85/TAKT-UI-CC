(function () {
  'use strict';
  /* global qrcode */
  const $ = (id) => document.getElementById(id);
  const light = window.matchMedia('(prefers-color-scheme: light)');
  const theme = () => document.documentElement.setAttribute('data-theme', light.matches ? 'light' : 'dark');
  light.addEventListener('change', theme);
  theme();
  let host = '';
  let until = 0;
  let known = -1;
  let signature = '';
  let full = false; // the code is for a computer: it may change the setup too

  const post = (url, body) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) }).then((r) => r.json());

  function draw(text) {
    const q = qrcode(0, 'M');
    q.addData(text);
    q.make();
    const c = $('qr');
    const g = c.getContext('2d');
    const n = q.getModuleCount();
    const cell = Math.floor(c.width / (n + 8));
    const off = Math.floor((c.width - cell * n) / 2);
    g.fillStyle = '#fff';
    g.fillRect(0, 0, c.width, c.height);
    g.fillStyle = '#000';
    for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (q.isDark(y, x)) g.fillRect(off + x * cell, off + y * cell, cell, cell);
  }

  async function fresh() {
    const r = await post('/code', { full });
    until = r.until;
    $('code').textContent = r.code;
    $('qr').style.opacity = 1;
    draw(`https://${host}/#p=${r.code}`);
    tick();
  }

  function tick() {
    const s = Math.max(0, Math.round((until - Date.now()) / 1000));
    $('left').textContent = s ? `还有 ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}` : '这个码已失效';
    if (!s) $('qr').style.opacity = 0.12;
  }

  async function refresh() {
    const st = await (await fetch('/state', { cache: 'no-store' })).json();
    host = st.host;
    $('host').textContent = host;
    $('kinds').hidden = !st.cloud;
    if (known >= 0 && st.devices.length > known) until = 0; // the code was used
    known = st.devices.length;
    const sig = JSON.stringify(st.devices);
    if (sig === signature) return;
    signature = sig;
    const box = $('devices');
    box.textContent = st.devices.length ? '' : '还没有。';
    for (const d of st.devices) {
      const row = document.createElement('div');
      row.className = 'p-dev';
      const name = document.createElement('b');
      name.textContent = d.name;
      const when = document.createElement('span');
      when.textContent = `${new Date(d.createdAt).toLocaleDateString('zh-CN')} ${d.by ? `由 ${d.by} ` : ''}配对，最近使用 ${new Date(d.seenAt).toLocaleString('zh-CN')}`;
      if (d.full) name.textContent += ' · 电脑';
      const b = document.createElement('button');
      b.textContent = '移除';
      b.addEventListener('click', async () => {
        await post('/revoke', { id: d.id });
        known -= 1;
        refresh();
      });
      row.append(name, when, b);
      box.append(row);
    }
  }

  const PHONE = $('how').textContent;
  $('kinds').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    full = b.dataset.kind === 'computer';
    for (const x of $('kinds').children) x.classList.toggle('on', x === b);
    $('what').textContent = full ? '在电脑上用 TAKT' : '用手机看 TAKT';
    $('how').textContent = full ? '在那台电脑的浏览器里打开下面的地址，输入配对码。每个码只能配对一台设备，5 分钟内有效。配对后的电脑可以用全部功能，包括终端、文件和设置，所以只配对你自己的电脑。' : PHONE;
    fresh();
  });
  $('new').addEventListener('click', fresh);
  refresh().then(fresh);
  setInterval(tick, 1000);
  setInterval(() => refresh().catch(() => {}), 3000);
})();
