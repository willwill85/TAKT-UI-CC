'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function loadMarkdown() {
  const ctx = {
    window: {},
    URL,
    URLSearchParams,
    console,
    Date,
    Math,
    Number,
    String,
    Array,
    Object,
    Set,
    Map,
    JSON,
    Boolean,
  };
  vm.createContext(ctx);
  const code = fs.readFileSync(path.join(__dirname, '..', 'server', 'public', 'chat', 'markdown.js'), 'utf8');
  vm.runInContext(code, ctx, { filename: 'markdown.js' });
  return ctx.window.TaktChatMarkdown;
}

const Md = loadMarkdown();
const render = (s) => Md.renderMarkdown(s);
const count = (html, needle) => html.split(needle).length - 1;
const F3 = '```';
const F4 = '````';

test('ordered lists keep their first number and absorb indented code blocks and blank lines', () => {
  assert.equal(render('3. x\n4. y'), '<ol class="cc-ol" start="3"><li>x</li><li>y</li></ol>');
  assert.equal(render('1. a\n2. b'), '<ol class="cc-ol"><li>a</li><li>b</li></ol>');

  const html = render('1. Run:\n   ' + F3 + 'bash\n   npm i\n   ' + F3 + '\n2. Then go');
  assert.equal(count(html, '<ol'), 1);
  assert.match(html, /^<ol class="cc-ol"><li>Run:<div class="md-code cc-code">.*<code>npm i<\/code>.*<\/div><\/li><li>Then go<\/li><\/ol>$/);

  // Loose lists stay one list.
  assert.equal(render('1. a\n\n2. b'), '<ol class="cc-ol"><li>a</li><li>b</li></ol>');
  assert.equal(render('* a\n\n\n* b\n\n'), '<ul class="cc-ul"><li>a</li><li>b</li></ul>');

  // Blank-separated paragraphs and code inside an item.
  const loose = render('1. **Step one**\n\n   Some explanation.\n\n   ' + F3 + 'bash\n   cmd\n   ' + F3 + '\n\n2. **Step two**');
  assert.equal(count(loose, '<ol'), 1);
  assert.match(loose, /<li><strong>Step one<\/strong><p class="cc-p">Some explanation\.<\/p><div class="md-code cc-code">.*<\/div><\/li><li><strong>Step two<\/strong><\/li>/);

  // A list interrupted by an unindented paragraph resumes with the right number.
  assert.equal(render('1. a\n\ntext\n\n2. b'), '<ol class="cc-ol"><li>a</li></ol><p class="cc-p">text</p><ol class="cc-ol" start="2"><li>b</li></ol>');

  // Tight continuation lines join the item text.
  assert.equal(render('- a\n  continues\n- b'), '<ul class="cc-ul"><li>a<br/>continues</li><li>b</li></ul>');
  // Different list types do not merge.
  assert.equal(render('1. a\n\n- b'), '<ol class="cc-ol"><li>a</li></ol><ul class="cc-ul"><li>b</li></ul>');
  assert.equal(render('1. a\n2. b\n\nAfter'), '<ol class="cc-ol"><li>a</li><li>b</li></ol><p class="cc-p">After</p>');
});

test('nested lists and task lists keep working', () => {
  assert.equal(
    render('1. One\n   - Sub A\n   - Sub B\n2. Two'),
    '<ol class="cc-ol"><li>One<ul class="cc-ul"><li>Sub A</li><li>Sub B</li></ul></li><li>Two</li></ol>',
  );
  assert.equal(
    render('- a\n  - b\n  more about a\n  - c'),
    '<ul class="cc-ul"><li>a<ul class="cc-ul"><li>b</li></ul><p class="cc-p">more about a</p><ul class="cc-ul"><li>c</li></ul></li></ul>',
  );
  assert.equal(
    render('1. a\n   3. nested\n   4. more'),
    '<ol class="cc-ol"><li>a<ol class="cc-ol" start="3"><li>nested</li><li>more</li></ol></li></ol>',
  );
  const tasks = render('- [ ] todo\n- [x] done');
  assert.ok(tasks.includes('<li class="cc-task-li"><div class="cc-task-row"><span class="cc-task-box"></span><span>todo</span></div></li>'));
  assert.ok(tasks.includes('<span class="cc-task-box is-checked">✓</span><span>done</span>'));
});

test('an unclosed fence renders the rest as code', () => {
  const html = render('Intro\n\n' + F3 + 'js\n#include <x>\n- item\n*a*');
  assert.ok(html.startsWith('<p class="cc-p">Intro</p><div class="md-code cc-code">'));
  assert.ok(html.includes('<code>#include &lt;x&gt;\n- item\n*a*</code>'));
  assert.ok(!/<h1|<ul|<em>/.test(html));
  // An unclosed svg fence is shown as code, not as a half-written preview.
  assert.ok(!render(F3 + 'svg\n<svg viewBox="0 0 1 1">').includes('cc-svg-card'));
});

test('fences: tildes, longer backtick fences and info strings', () => {
  const tilde = render('~~~python\nprint(1)\n~~~\nafter');
  assert.ok(tilde.includes('<span>python</span>'));
  assert.ok(tilde.includes('<code>print(1)</code>'));
  assert.ok(tilde.endsWith('<p class="cc-p">after</p>'));

  const four = render(F4 + 'markdown\n' + F3 + 'js\nx\n' + F3 + '\n' + F4 + '\nafter');
  assert.equal(count(four, 'md-code cc-code'), 1);
  assert.ok(four.includes('<span>markdown</span>'));
  assert.ok(four.includes('<code>' + F3 + 'js\nx\n' + F3 + '</code>'));
  assert.ok(four.endsWith('<p class="cc-p">after</p>'));

  // A tilde line does not close a backtick fence.
  assert.ok(render(F3 + '\na\n~~~\nb\n' + F3).includes('<code>a\n~~~\nb</code>'));

  for (const [info, lang] of [['c#', 'c#'], ['objective-c++', 'objective-c++'], ['js title=x', 'js'], ['Python', 'python'], ['', 'text']]) {
    const html = render(F3 + info + '\ncode\n' + F3);
    assert.ok(html.includes('<div class="cc-code-head"><span>' + lang + '</span>'), info);
    assert.ok(html.includes('<code>code</code>'), info);
  }
});

test('code blocks keep the copy button markup and svg preview', () => {
  const html = render(F3 + 'js\nconst a = "<b>";\n' + F3);
  assert.ok(html.startsWith('<div class="md-code cc-code"><div class="cc-code-head"><span>js</span><button type="button" class="cc-code-btn cc-code-copy" title="复制代码" aria-label="复制代码"><svg class="cc-copy-ico"'));
  assert.ok(html.includes('<span>复制</span></button></div>'));
  assert.ok(html.endsWith('<pre class="cc-code-pre"><code>const a = &quot;&lt;b&gt;&quot;;</code></pre></div>'));
  const svg = render(F3 + 'svg\n<svg viewBox="0 0 10 10"></svg>\n' + F3);
  assert.ok(svg.includes('class="md-code cc-svg-card"'));
  assert.ok(svg.includes('<img src="data:image/svg+xml;charset=utf-8,%3Csvg'));
  assert.ok(svg.includes('class="cc-code-btn cc-code-copy"'));
});

test('bare URLs stop at CJK text and are linked after CJK characters', () => {
  const a = render('见https://a.com/x查看详情');
  assert.ok(a.includes('见<a href="https://a.com/x" target="_blank" rel="noopener noreferrer" class="cc-ext-link">https://a.com/x</a>查看详情'));
  const b = render('见 https://a.com/x，然后。');
  assert.ok(b.includes('href="https://a.com/x"'));
  assert.ok(b.includes('</a>，然后。'));
  const c = render('See https://a.com/x. And (https://b.com/y), ok');
  assert.ok(c.includes('href="https://a.com/x"'));
  assert.ok(c.includes('</a>. And ('));
  assert.ok(c.includes('href="https://b.com/y"'));
  assert.ok(c.includes('</a>), ok'));
  const d = render('查看 https://example.com/a?x=1&y=2，说明 [文档](https://example.com/doc?k=v&z=1)。');
  assert.ok(d.includes('href="https://example.com/a?x=1&amp;y=2"'));
  assert.ok(d.includes('>https://example.com/a?x=1&amp;y=2</a>，说明'));
  assert.ok(d.includes('href="https://example.com/doc?k=v&amp;z=1"'));
  assert.ok(!d.includes('&amp;amp;'));
  const e = render('**https://a.com/x** and <https://r.com>');
  assert.ok(e.includes('<strong><a href="https://a.com/x"'));
  assert.ok(e.includes('&lt;<a href="https://r.com"'));
  assert.ok(!render('xhttps://a.com').includes('<a '));
});

test('markdown links allow balanced parentheses in the URL', () => {
  const html = render('[Foo](https://en.wikipedia.org/wiki/Foo_(bar)) and https://en.wikipedia.org/wiki/Foo_(bar) end');
  assert.equal(count(html, 'href="https://en.wikipedia.org/wiki/Foo_(bar)"'), 2);
  assert.ok(html.includes('>Foo</a> and '));
  assert.ok(html.includes('</a> end'));
});

test('inline math avoids env vars and dollar amounts; display math stays within a paragraph', () => {
  assert.equal(render('set $HOME and $PATH'), '<p class="cc-p">set $HOME and $PATH</p>');
  assert.equal(render('export PATH=$HOME/bin:$PATH'), '<p class="cc-p">export PATH=$HOME/bin:$PATH</p>');
  assert.equal(render('costs $5-$10 or $100.'), '<p class="cc-p">costs $5-$10 or $100.</p>');
  assert.ok(!render('$HOME and$x').includes('cc-math'));
  assert.ok(!render('$ x $').includes('cc-math'));

  const math = render('formula $x + y$ and $\\frac{a}{b}$ and $N^2$');
  assert.equal(count(math, 'class="cc-math"'), 3);
  assert.ok(math.includes('<span class="cc-math">x + y</span>'));

  const display = render('$$\nE = mc^2\n$$');
  assert.equal(display, '<div class="cc-math-block"><code>E = mc^2</code></div>');
  // $$ never spans a blank line or a code span.
  const pid = render('pid $$ here\n\nand later $$ there');
  assert.ok(!pid.includes('cc-math'));
  assert.ok(pid.includes('pid $$ here'));
  assert.ok(!render('`kill $$` and `echo $$`').includes('cc-math'));
});

test('emphasis needs non-space inside delimiters and _ only works at word boundaries', () => {
  assert.equal(render('2 * 3 * 4'), '<p class="cc-p">2 * 3 * 4</p>');
  assert.equal(render('a ** b ** c'), '<p class="cc-p">a ** b ** c</p>');
  assert.equal(render('snake_case_names and __init__'), '<p class="cc-p">snake_case_names and __init__</p>');
  assert.equal(render('an _x_ here'), '<p class="cc-p">an <em>x</em> here</p>');
  assert.equal(render('**bold** *it* ~~del~~'), '<p class="cc-p"><strong>bold</strong> <em>it</em> <del>del</del></p>');
  assert.equal(render('这是**重点**内容'), '<p class="cc-p">这是<strong>重点</strong>内容</p>');
});

test('blockquotes render block content', () => {
  assert.equal(render('> just a quote\n> line two'), '<blockquote class="cc-quote">just a quote<br/>line two</blockquote>');
  const html = render('> 1. a\n> 2. b\n>\n> ' + F3 + 'js\n> x\n> ' + F3 + '\n> para');
  assert.match(html, /^<blockquote class="cc-quote"><ol class="cc-ol"><li>a<\/li><li>b<\/li><\/ol><div class="md-code cc-code">.*<code>x<\/code>.*<p class="cc-p">para<\/p><\/blockquote>$/);
  assert.ok(render('> > nested').includes('<blockquote class="cc-quote"><blockquote class="cc-quote">nested</blockquote></blockquote>'));
});

test('tables: escaped pipes, alignment and inline content', () => {
  const html = render('| a | b | c | d |\n|:---|:---:|---:|---|\n| x \\| y | **2** | 3 | `src/a.js` |');
  assert.ok(html.startsWith('<div class="cc-table-wrap"><table class="cc-table"><thead><tr>'));
  assert.ok(html.includes('<th style="text-align:left">a</th><th style="text-align:center">b</th><th style="text-align:right">c</th><th>d</th>'));
  assert.ok(html.includes('<td style="text-align:left">x | y</td>'));
  assert.ok(html.includes('<td style="text-align:center"><strong>2</strong></td>'));
  assert.ok(html.includes('<td style="text-align:right">3</td>'));
  assert.ok(html.includes('class="md-file-link cc-file-chip" data-file-path="src/a.js"'));
});

test('headings and paragraphs', () => {
  assert.equal(render('# Title\n## Sub *x*'), '<h1 class="cc-h cc-h1">Title</h1><h2 class="cc-h cc-h2">Sub <em>x</em></h2>');
  assert.equal(render('Line one\nline two'), '<p class="cc-p">Line one<br/>line two</p>');
  // Half-streamed or indented heading markers must not stall the renderer.
  assert.equal(render('text\n  # comment\n# '), '<p class="cc-p">text</p><h1 class="cc-h cc-h1">comment</h1><p class="cc-p"># </p>');
  assert.equal(render('---'), '<hr class="cc-hr" />');
});

test('looksLikeFilePath keeps real paths and rejects prose with slashes', () => {
  for (const p of ['src/server.js', 'server/public/chat', 'server/server.js:12', '/etc/hosts', './x', '../y', '~/work', '.github/workflows', 'src/utils', 'package.json', 'README.md', '/tmp']) {
    assert.equal(Md.looksLikeFilePath(p), true, p);
  }
  for (const p of ['a/b', 'and/or', 'http/2', 'TCP/IP', '1/2', '01/02/03', 'HTTP/1.1', 'origin/main', '@types/node', 'Node.js', '1.2', 'console.log', '/compact', '/', 'https://a.com/x.js', 'two words.js']) {
    assert.equal(Md.looksLikeFilePath(p), false, p);
  }
  const html = render('Check `server/server.js:12` and `and/or` and `01/02/03`');
  assert.equal(count(html, 'md-file-link'), 1);
  assert.ok(html.includes('<a href="#" class="md-file-link cc-file-chip" data-file-path="server/server.js:12"'));
  assert.ok(html.includes('<code class="cc-inline-code">and/or</code>'));
});

test('XSS: raw HTML, javascript: links and attribute-breaking quotes stay inert', () => {
  const html = render([
    '<script>alert(1)</script> <img src=x onerror=alert(1)>',
    '[x](javascript:alert(1)) [y](https://a.com/"onmouseover="alert(1)) https://b.com/"onclick="x',
    '',
    F3 + 'js" onload="x',
    'code </code><script>',
    F3,
    '',
    F3 + 'svg',
    '<svg onload="alert(1)"><script>alert(1)</script></svg>',
    F3,
    '',
    '| <b>h</b> | b |',
    '|---|---|',
    '| "q" | \'r\' |',
    '',
    '> <iframe src="x">',
    '- `a"b.js`',
    '',
    'see TOK0 here',
  ].join('\n'));
  assert.ok(!/<script|<img src=x|<iframe|<b>/i.test(html));
  assert.ok(!/href="(?!https?:\/\/|#")/.test(html));
  assert.ok(!/"\s*on\w+=/.test(html));
  assert.ok(html.includes('[x](javascript:alert(1))'));
  assert.ok(html.includes('href="https://a.com/&quot;onmouseover=&quot;alert(1)"'));
  assert.ok(html.includes('href="https://b.com/"'));
  assert.ok(html.includes('<span>js&quot;</span>'));
  assert.ok(html.includes('data-file-path="a&quot;b.js"'));
  assert.ok(html.includes('<img src="data:image/svg+xml;charset=utf-8,%3Csvg%20onload%3D%22alert(1)%22'));
  assert.ok(html.includes('see TOK0 here'));
});

test('pathological inputs render in linear-ish time', () => {
  const inputs = [
    '['.repeat(20000),
    '$a '.repeat(20000),
    '*a '.repeat(20000),
    '_a '.repeat(20000),
    'https://a.com/' + '.'.repeat(20000) + 'x',
    '[x](https://a.com/' + '('.repeat(20000),
    '> '.repeat(5000) + 'x',
    ' '.repeat(20000) + '#',
    '$$ '.repeat(10000),
    (F3 + '\n').repeat(5000),
    Array.from({ length: 2000 }, (_, i) => ' '.repeat(i % 40) + '- item ' + i).join('\n'),
  ];
  const t0 = Date.now();
  for (const s of inputs) render(s);
  assert.ok(Date.now() - t0 < 3000, 'took ' + (Date.now() - t0) + 'ms');
});
