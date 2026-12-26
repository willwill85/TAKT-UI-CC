'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const hp = require('../server/heal-policy');

const OK = { masterAlive: true, reachable: true, pingOk: true };
const PING_FAIL = { masterAlive: true, reachable: true, pingOk: false };

function probes(list, start = 1000000, step = 15000) {
  let s = hp.blankNodeHealth();
  let t = start;
  for (const obs of list) {
    s = hp.noteProbe(s, obs, t);
    t += step;
  }
  return { s, t: t - step };
}

test('a healthy tunnel is never healed, not even on request', () => {
  const { s, t } = probes([OK, OK]);
  assert.equal(hp.tunnelStatus(s, t), 'ok');
  assert.equal(hp.shouldAutoHeal(s, t).heal, false);
  assert.equal(hp.shouldHealOnRequest(s, t).heal, false);
  assert.equal(hp.needsHeal(s, t), false);
});

test('a slow ping over a jittery link is not a failure until it settles (4 fails over a minute)', () => {
  let { s, t } = probes([OK, PING_FAIL, PING_FAIL]);
  assert.equal(hp.tunnelStatus(s, t), 'degraded');
  assert.equal(hp.shouldAutoHeal(s, t).heal, false);
  assert.equal(hp.needsHeal(s, t), false);
  // a good probe resets everything
  s = hp.noteProbe(s, OK, t + 15000);
  assert.equal(hp.tunnelStatus(s, t + 15000), 'ok');
  ({ s, t } = probes([PING_FAIL, PING_FAIL, PING_FAIL, PING_FAIL, PING_FAIL]));
  assert.equal(hp.tunnelStatus(s, t), 'failed');
  assert.equal(hp.shouldAutoHeal(s, t).heal, true);
  assert.equal(hp.needsHeal(s, t), true);
});

test('a dead tunnel master is healed at once; an unreachable node is left alone', () => {
  let s = hp.noteProbe(null, { masterAlive: false, reachable: true, pingOk: false }, 5000);
  assert.equal(hp.tunnelStatus(s, 5000), 'failed');
  assert.equal(hp.shouldAutoHeal(s, 5000).heal, true);
  // network down: the master is still up, the node can't be reached -> no heal (it would only drop the tunnel)
  s = hp.noteProbe(null, { masterAlive: true, reachable: false, pingOk: false }, 5000);
  assert.equal(hp.tunnelStatus(s, 5000), 'unreachable');
  assert.equal(hp.shouldAutoHeal(s, 5000).heal, false);
  assert.equal(hp.shouldHealOnRequest(s, 5000).heal, false);
  assert.equal(hp.needsHeal(s, 5000), false);
  // network down and the master gone: nothing to heal with until the node answers again
  s = hp.noteProbe(null, { masterAlive: false, reachable: false, pingOk: false }, 5000);
  assert.equal(hp.shouldAutoHeal(s, 5000).heal, false);
  assert.equal(hp.needsHeal(s, 5000), false);
});

test('automatic heals back off; requests skip the backoff but never heal one node twice within a minute', () => {
  let s = hp.noteProbe(null, { masterAlive: false, reachable: true, pingOk: false }, 0);
  const t0 = 100000;
  s = hp.noteHeal(s, t0, { ok: false, error: 'x' });
  s = hp.noteProbe(s, { masterAlive: false, reachable: true, pingOk: false }, t0 + 1000);
  assert.equal(hp.shouldAutoHeal(s, t0 + 1000).heal, false); // healed recently
  assert.equal(hp.shouldHealOnRequest(s, t0 + 1000).heal, false);
  assert.equal(hp.shouldAutoHeal(s, t0 + 60000).heal, true); // first backoff 30 s < min gap 60 s
  s = hp.noteHeal(s, t0 + 60000, { ok: false });
  s = hp.noteHeal(s, t0 + 120000, { ok: false });
  // third heal in a row: next automatic one only after 2 min
  assert.equal(s.nextAutoHealAt, t0 + 120000 + 120000);
  assert.equal(hp.shouldAutoHeal(s, t0 + 200000).heal, false);
  assert.equal(hp.shouldHealOnRequest(s, t0 + 200000).heal, true);
  assert.equal(hp.healBackoffMs(1), 30000);
  assert.equal(hp.healBackoffMs(20), 600000);
  // success resets the backoff
  s = hp.noteProbe(s, OK, t0 + 300000);
  assert.equal(s.healsInRow, 0);
  assert.equal(s.nextAutoHealAt, 0);
});

test('not probed yet: unknown, a request may build the tunnel', () => {
  const s = hp.blankNodeHealth();
  assert.equal(hp.tunnelStatus(s, 1), 'unknown');
  assert.equal(hp.shouldAutoHeal(s, 1).heal, false);
  assert.equal(hp.shouldHealOnRequest(s, 1).heal, true);
});

test('heal gate: at most once per node per minute, per node', () => {
  let now = 1000;
  const gate = hp.createHealGate({ minGapMs: 60000, now: () => now });
  assert.deepEqual(gate.take('a,b'), ['a', 'b']);
  now += 1000;
  assert.deepEqual(gate.take(['a', 'c']), ['c']);
  now += 59000;
  assert.deepEqual(gate.take('a, b ,c'), ['a', 'b']);
  assert.deepEqual(hp.parseNodeList(' a,,b,a '), ['a', 'b']);
  assert.deepEqual(hp.parseNodeList(null), []);
});
