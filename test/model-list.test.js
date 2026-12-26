'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { modelList } = require('../server/claude-chat/model-list');

test('models are listed by version, newest first, older ones marked', () => {
  const l = modelList(['claude-opus-4-8', 'claude-haiku-4-5-20251001', 'claude-opus-5', 'claude-opus-5-5', 'claude-opus-5-6', 'claude-sonnet-5-6', 'gpt-x', 'claude-opus-4-5-20251101', 'claude-opus-4-5']);
  assert.deepStrictEqual(l.map((m) => m.name).slice(1), ['Opus 5.6', 'Opus 5.5', 'Opus 5', 'Opus 4.8', 'Opus 4.5', 'Sonnet 5.6', 'Haiku 4.5']);
  assert.deepStrictEqual(l.filter((m) => m.older).map((m) => m.id), ['claude-opus-5', 'claude-opus-4-8', 'claude-opus-4-5']);
  assert.deepStrictEqual(l.filter((m) => m.latest).map((m) => m.id), ['claude-opus-5-6', 'claude-sonnet-5-6', 'claude-haiku-4-5-20251001']);
});

test('a node without the table still offers versions', () => {
  for (const v of [undefined, [], ['x']]) assert.ok(modelList(v).some((m) => m.id === 'claude-opus-5-5'));
});
