(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  async function pair(code) {
    $('go').disabled = true;
    $('err').textContent = '';
    try {
      const r = await fetch('/pair', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }) });
      const o = await r.json();
      if (o.ok) {
        location.replace('/');
        return;
      }
      $('err').textContent = o.error || '配对失败';
    } catch {
      $('err').textContent = '连接不上，请检查网络后再试';
    }
    $('go').disabled = false;
  }
  $('form').addEventListener('submit', (e) => {
    e.preventDefault();
    if ($('code').value.trim()) pair($('code').value);
  });
  // from the QR code: https://<host>/#p=<code> (the part after # is never sent to a server or logged)
  const m = /^#p=([\w-]+)$/.exec(location.hash);
  if (m) {
    history.replaceState(null, '', '/');
    $('code').value = m[1];
    pair(m[1]);
  }
})();
