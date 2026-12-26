'use strict';

// The phone's service worker: a push always shows something, a tap leads to the conversation.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function worker(windows = []) {
  const on = {};
  const did = [];
  const self = {
    addEventListener: (k, fn) => { on[k] = fn; },
    registration: { showNotification: async (title, o) => { did.push(['show', title, o.body, o.tag, o.data.key]); } },
    navigator: { setAppBadge: async (n) => { did.push(['badge', n]); } },
    clients: { matchAll: async () => windows, openWindow: async (u) => { did.push(['open', u]); } },
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../server/public/m/sw.js'), 'utf8'), { self, URL, location: { origin: 'https://takt.example.com' } });
  const fire = async (k, e) => { let p; on[k]({ ...e, waitUntil: (x) => { p = x; } }); await p; return did.splice(0); };
  return { fire, did };
}

test('push: shown with its conversation, also when it cannot be read', async () => {
  const w = worker();
  assert.deepEqual(await w.fire('push', { data: { json: () => ({ title: 'Deploy', body: '等你确认', tag: 'n/1', key: 'n/1', badge: 2 }) } }), [['show', 'Deploy', '等你确认', 'n/1', 'n/1'], ['badge', 2]]);
  assert.deepEqual(await w.fire('push', { data: null }), [['show', 'TAKT', '', 'takt', '']]);
});

test('tap: into the open page, else a new one', async () => {
  const notification = { data: { key: 'n1/takt_a b' }, close() {} };
  assert.deepEqual(await worker().fire('notificationclick', { notification }), [['open', '/#o=n1%2Ftakt_a%20b']]);
  const got = [];
  const page = { url: 'https://takt.example.com/#p=run', focus: async () => { got.push('focus'); }, postMessage: (m) => got.push(m.open) };
  assert.deepEqual(await worker([page]).fire('notificationclick', { notification }), []);
  assert.deepEqual(got, ['focus', 'n1/takt_a b']);
});
