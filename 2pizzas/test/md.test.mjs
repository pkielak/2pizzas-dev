// Unit tests for src/lib/md.mjs — the XSS-safe markdown renderer.
// Run with: node --test 2pizzas/test/ (wired into check.sh, the PR gate).
import { test } from 'node:test';
import assert from 'node:assert/strict';

// md.mjs's giteaHref() reads the browser's `location` — shim it before the
// dynamic import (ESM imports are hoisted, so a static import would run first)
globalThis.location = { protocol: 'http:', hostname: 'example.com' };
const { renderMarkdown } = await import('../src/lib/md.mjs');

test('renderMarkdown: source HTML is escaped (no DOM injection)', () => {
  const h = renderMarkdown('<script>alert(1)</script>');
  assert.ok(!h.includes('<script>'));
  assert.ok(h.includes('&lt;script&gt;'));
});

test('renderMarkdown: javascript: / data: link targets are blocked', () => {
  const h = renderMarkdown('[x](javascript:alert(1)) [y](data:text/html,x) [z](vbscript:x)');
  assert.ok(!/href="javascript:/i.test(h));
  assert.ok(!/href="data:/i.test(h));
  assert.ok(!/href="vbscript:/i.test(h));
  assert.ok(h.includes('href="#"'));
});

test('renderMarkdown: gitea links AND images are re-pointed at the host', () => {
  const h = renderMarkdown('[i](http://gitea:3000/o/r/issues/5) ![img](http://gitea:3000/o/r/raw/img.png)');
  assert.ok(h.includes('href="http://example.com:3000/o/r/issues/5"'));
  assert.ok(h.includes('src="http://example.com:3000/o/r/raw/img.png"'));
});

test('renderMarkdown: fenced code is escaped + carries the copy button', () => {
  const h = renderMarkdown('```js\nconst a = "<b>";\n```');
  assert.ok(h.includes('<pre class="mdcode">'));
  assert.ok(h.includes('&lt;b&gt;'));
  assert.ok(!/const a = "<b>"/.test(h));
});

test('renderMarkdown: unclosed fence (streaming) renders as plain text', () => {
  const h = renderMarkdown('```js\nconst a = 1;');
  assert.ok(!h.includes('<pre'));
  assert.ok(h.includes('const a = 1;'));
});

test('renderMarkdown: tables, lists, headings, bold', () => {
  const h = renderMarkdown('| a | b |\n|---|---|\n| 1 | 2 |\n\n- x\n- y\n\n## h\n\n**b**');
  assert.ok(h.includes('<table>') && h.includes('<th>a</th>') && h.includes('<td>1</td>'));
  assert.ok(h.includes('<ul><li>x</li><li>y</li></ul>'));
  assert.ok(h.includes('<h4>h</h4>'));
  assert.ok(h.includes('<strong>b</strong>'));
});

test('renderMarkdown: nested code span inside a link restores (no raw NUL / missing tag)', () => {
  const h = renderMarkdown('[`code <x>`](https://e.com)');
  assert.ok(!h.includes('\u0000'));
  assert.ok(h.includes('<code>code &lt;x&gt;</code>'));
  assert.ok(h.includes('href="https://e.com"'));
});

test('renderMarkdown: a NUL-digit-NUL in SOURCE text is not a stash placeholder', () => {
  // esc() escapes source \u0000 to &#0; — the restore loop must not
  // misread source NULs as stash placeholders and emit "undefined"
  const h = renderMarkdown('a\u000012\u0000b');
  assert.ok(!h.includes('undefined'));
});
