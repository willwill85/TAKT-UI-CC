'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createUtf8Collector } = require('../server/utf8-text');

const REPLACEMENT = String.fromCharCode(0xfffd);

test('a multi-byte character split across chunks is decoded once, not as U+FFFD', () => {
  const text = '对话模式：中文、日本語、한국어 and emoji 🚀 — 完';
  const bytes = Buffer.from(text, 'utf8');
  for (let cut = 1; cut < bytes.length; cut++) {
    const c = createUtf8Collector();
    c.push(bytes.subarray(0, cut));
    c.push(bytes.subarray(cut));
    const out = c.end();
    assert.equal(out, text, `cut at byte ${cut}`);
    assert.ok(!out.includes(REPLACEMENT));
  }
});

test('many small chunks (pipe-sized reads of a large CJK JSON line) round-trip exactly', () => {
  const line = JSON.stringify({ records: Array.from({ length: 4000 }, (_, i) => ({ i, t: '中文内容' + i })) });
  const bytes = Buffer.from(line, 'utf8');
  const c = createUtf8Collector();
  for (let i = 0; i < bytes.length; i += 4093) c.push(bytes.subarray(i, i + 4093));
  assert.equal(c.end(), line);
});

test('string chunks pass through and end() is idempotent', () => {
  const c = createUtf8Collector();
  c.push('abc');
  c.push(Buffer.from('é', 'utf8').subarray(0, 1));
  assert.equal(c.end(), 'abc' + REPLACEMENT);
  assert.equal(c.end(), 'abc' + REPLACEMENT);
  c.push('ignored after end');
  assert.equal(c.text, 'abc' + REPLACEMENT);
});
