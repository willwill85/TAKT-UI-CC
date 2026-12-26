// Notifications on this phone: turning them on and off, opening the conversation of a tapped one, and taking back
// those already dealt with. The rest is in sw.js (showing them) and server/phone-push.js (sending them).
(function () {
  'use strict';

  const P = window.TaktPhone;
  const { esc, api, store, toast, entries } = P;
  const can = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const alone = navigator.standalone === true || window.matchMedia('(display-mode: standalone)').matches;
  let set = store.get('push', { on: false, asking: true, done: true });
  let busy = false;
  let want = ''; // the session of a tapped notification, until the states are there
  let giveUp = 0;
  let redraw = () => {};

  const bytes = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
  function keep(o) {
    set = { on: Boolean(o.on), asking: o.asking !== false, done: o.done !== false };
    store.set('push', set);
    redraw();
  }

  /** Why it can't be turned on here; '' when it can */
  function obstacle() {
    if (can) return Notification.permission === 'denied' ? '通知被系统关掉了：请在手机的设置里允许 TAKT 发通知。' : '';
    return ios && !alone ? '要收通知，先在 Safari 里点分享按钮，选「添加到主屏幕」，再从主屏幕打开 TAKT。' : '这个浏览器不支持通知。';
  }

  async function subscribe(prefs) {
    const reg = await navigator.serviceWorker.ready;
    const { publicKey } = await api('/push');
    let sub = await reg.pushManager.getSubscription();
    // made for another key (the computer was set up anew): that one is no use any more
    if (sub && sub.options && sub.options.applicationServerKey
      && btoa(String.fromCharCode(...new Uint8Array(sub.options.applicationServerKey))) !== btoa(String.fromCharCode(...bytes(publicKey)))) {
      await sub.unsubscribe();
      sub = null;
    }
    if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: bytes(publicKey) });
    return api('/push', { method: 'POST', body: { subscription: sub.toJSON(), ...prefs } });
  }

  async function act(what) {
    if (busy) return;
    busy = true;
    try {
      if (what === 'on') {
        // asked right in the tap: iOS allows it only there
        if (await Notification.requestPermission() !== 'granted') { redraw(); return; }
        toast('正在开启…');
        const r = await subscribe({ asking: true, done: true, test: true });
        keep(r);
        store.set('pushHint', 1);
        toast(!r.on ? '手机系统没有接受，请再试一次' : r.sent ? '通知已开启' : '已开启，但试发的一条没有送出，请稍后再试');
      } else if (what === 'asking' || what === 'done') keep(await subscribe({ ...set, [what]: !set[what] }));
      else if (what === 'test') toast((await subscribe({ ...set, test: true })).sent ? '已发送' : '没有送出，请稍后再试');
      else if (what === 'off') {
        keep(await api('/push', { method: 'POST', body: { off: true } }));
        const sub = await (await navigator.serviceWorker.ready).pushManager.getSubscription();
        if (sub) await sub.unsubscribe();
      } else if (what === 'later') { store.set('pushHint', 1); redraw(); }
    } catch (e) {
      toast(e.name === 'NotAllowedError' ? '系统没有允许通知' : e.name === 'AbortError' ? '连不上手机系统的推送服务，请稍后再试' : e.message);
    } finally { busy = false; }
  }

  /** For the card of this phone */
  function cardHtml() {
    const no = obstacle();
    if (no) return `<div class="m-push"><b>通知</b><small>${esc(no)}</small></div>`;
    if (!set.on) return '<div class="m-push"><b>通知</b><small>Claude 等你确认或做完时提醒你，不用开着页面。</small><button type="button" class="m-btn" data-push="on">开启通知</button></div>';
    const sw = (k, name) => `<button type="button" class="m-switch" role="switch" aria-checked="${set[k]}" data-push="${k}"><span>${name}</span><i></i></button>`;
    return `<div class="m-push"><b>通知</b>${sw('asking', '等我确认时')}${sw('done', '做完时')}
      <div class="m-card-acts"><button type="button" class="m-link" data-push="test">发一条试试</button><button type="button" class="m-link" data-push="off">关闭通知</button></div></div>`;
  }

  /** On the first page, once, until it is turned on or put away */
  function hintHtml() {
    if (set.on || store.get('pushHint', 0) || (obstacle() && (can || !ios))) return '';
    return `<div class="m-hint"><p>${esc(obstacle() || 'Claude 等你确认或做完时，可以直接通知这台手机。')}</p><div class="m-card-acts">${obstacle() ? '' : '<button type="button" class="m-link" data-push="on">开启通知</button>'}<button type="button" class="m-link" data-push="later">${obstacle() ? '知道了' : '以后再说'}</button></div></div>`;
  }

  // ---- a tapped notification ----
  function open(key) {
    want = String(key || '');
    clearTimeout(giveUp);
    giveUp = setTimeout(() => {
      if (want) toast('这个会话已经关闭，可以在「对话」里找到');
      want = '';
    }, 8000);
    openWanted();
  }
  function openWanted() {
    const e = want && entries.get(want);
    if (!e) return;
    want = '';
    clearTimeout(giveUp);
    P.openConversation(P.tabFor(e));
  }

  // ---- notifications whose conversation no longer waits are taken back ----
  let tidying = 0;
  function tidy() {
    if (!can || document.visibilityState !== 'visible') return;
    clearTimeout(tidying);
    tidying = setTimeout(async () => {
      try {
        const need = Array.from(entries.values()).filter((e) => e.dot === 'asking' || e.dot === 'done');
        if (navigator.setAppBadge) await (need.length ? navigator.setAppBadge(need.length) : navigator.clearAppBadge());
        const waiting = new Set(need.map((e) => e.key));
        const reg = await navigator.serviceWorker.getRegistration();
        for (const n of reg ? await reg.getNotifications() : []) if (!waiting.has(n.tag)) n.close();
      } catch {}
    }, 500);
  }

  P.push = {
    cardHtml, hintHtml, act, open,
    onStates() { openWanted(); tidy(); },
    start(draw) {
      redraw = draw;
      if (!can) return;
      navigator.serviceWorker.addEventListener('message', (e) => { if (e.data && e.data.open) open(e.data.open); });
      document.addEventListener('visibilitychange', tidy);
      // the browser may have renewed the subscription, or this phone was paired anew
      if (set.on && Notification.permission === 'granted') setTimeout(() => subscribe(set).then(keep).catch(() => {}), 4000);
      else if (set.on) keep({ ...set, on: false });
    },
  };
  document.addEventListener('click', (ev) => {
    const b = ev.target.closest('[data-push]');
    if (b) act(b.dataset.push);
  });
})();
