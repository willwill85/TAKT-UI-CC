'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
global.window = global.window || {};
require('../server/public/chat/markdown');
const Md = global.window.TaktChatMarkdown;

test('paths and addresses in an answer are links, whatever they are written in', () => {
  const html = Md.renderMarkdown('见 /srv/a/图.png，`https://e.test/x?a=1&b=2` 和 [说明](./docs/a.md) ![远程](https://e.test/p.png) host:/srv/b.png 1/2.5');
  assert.deepEqual([...html.matchAll(/data-file-path="([^"]+)"/g)].map((m) => m[1]), ['/srv/a/图.png', './docs/a.md']);
  assert.deepEqual([...html.matchAll(/href="(https[^"]+)"/g)].map((m) => m[1]), ['https://e.test/x?a=1&amp;b=2', 'https://e.test/p.png']);
  assert.doesNotMatch(html, /<img/); // a picture on the web is never loaded by itself
});

test('plain text keeps its characters; nothing in it becomes markup', () => {
  const html = Md.linkText('<b>看</b> https://e.test/a。"/srv/x.log:12" \n**x**');
  assert.match(html, /^&lt;b&gt;看&lt;\/b&gt; <a href="https:\/\/e\.test\/a"[^>]*>https:\/\/e\.test\/a<\/a>。&quot;<a href="#"[^>]*data-file-path="\/srv\/x\.log:12"/);
  assert.match(html, /\n\*\*x\*\*$/);
  assert.doesNotMatch(Md.linkText('https://e.test/"onclick="x'), /<a[^>]* onclick/);
});

test('pictures mentioned by path: in order, once, not from code blocks, patterns or web addresses', () => {
  const text = '`out/b.png` 和 /srv/a.jpg、/srv/a.jpg\n```sh\ncp /srv/c.png x\n```\n`shots/*.png` https://e.test/d.png `k.png`';
  assert.deepEqual(Md.imagePaths(text), ['out/b.png', '/srv/a.jpg']);
});
