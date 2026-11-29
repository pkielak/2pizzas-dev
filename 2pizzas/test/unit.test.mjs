#!/usr/bin/env node
// Zero-dependency unit tests — run with: node 2pizzas/test/unit.test.mjs
// (wired into check.sh, the PR gate). Covers the code the #40 review
// flagged as test-worthy: the shared rich-event format (assets/rich.mjs),
// the server-authoritative poll-vote reducer (lib/transcript.mjs), and the
// XSS-safe markdown renderer (lib/md.mjs).
import assert from 'node:assert/strict';

// md.mjs's giteaHref() reads the browser's `location` — shim it before the
// dynamic import (ESM imports are hoisted, so a static import would run first)
globalThis.location = { protocol: 'http:', hostname: 'example.com' };
const { renderMarkdown } = await import('../src/lib/md.mjs');
const { pushTranscriptLine, blocksFromLog } = await import('../src/lib/transcript.mjs');
const { richValid, extractRich } = await import('../assets/rich.mjs');

let n = 0;
const t = (name, fn) => { n++; fn(); process.stdout.write(`  ok ${n} — ${name}\n`); };
const J = (o) => JSON.stringify(o);

// ── assets/rich.mjs ───────────────────────────────────────────────────────
t('richValid: multi poll with options', () =>
  assert.ok(richValid({ type: 'poll', question: 'pick', options: ['a', 'b'], multi: true })));
t('richValid: question needs prompt + non-empty string options', () => {
  assert.ok(richValid({ type: 'question', prompt: 'q', options: ['x'] }));
  assert.ok(!richValid({ type: 'question', prompt: '', options: ['x'] }));
  assert.ok(!richValid({ type: 'question', prompt: 'q', options: [] }));
  assert.ok(!richValid({ type: 'question', prompt: 'q', options: ['x', ''] }));
});
t('richValid: diff / progress / status', () => {
  assert.ok(richValid({ type: 'diff', lines: [{ t: '+', text: 'x' }] }));
  assert.ok(!richValid({ type: 'diff', lines: [] }));
  assert.ok(richValid({ type: 'progress', step: 1, total: 3, label: 'l' }));
  assert.ok(!richValid({ type: 'progress', step: 1, total: 0, label: 'l' }));
  assert.ok(richValid({ type: 'status', text: 'hi' }));
  assert.ok(!richValid({ type: 'status', text: ' ' }));
});
t('richValid: unknown / malformed events', () => {
  assert.ok(!richValid(null));
  assert.ok(!richValid({ type: 'nope', text: 'x' }));
  assert.ok(!richValid('poll'));
});
t('extractRich: pulls the fenced event out, strips the fence', () => {
  const { text, events } = extractRich('before\n```json\n' + J({ type: 'status', text: 'hi' }) + '\n```\nafter');
  assert.equal(events.length, 1);
  assert.deepEqual(events[0], { type: 'status', text: 'hi' });
  assert.ok(!text.includes('```'));
  assert.ok(text.includes('before') && text.includes('after'));
});
t('extractRich: invalid / non-rich fences stay in the text', () => {
  const bad = extractRich('x\n```json\n{not json\n```\ny');
  assert.equal(bad.events.length, 0);
  assert.ok(bad.text.includes('```'));
  const nonrich = extractRich('x\n```json\n' + J({ type: 'nope' }) + '\n```\ny');
  assert.equal(nonrich.events.length, 0);
  assert.ok(nonrich.text.includes('"nope"'));
});

// ── lib/transcript.mjs — the poll-vote reducer ─────────────────────────────
t('poll block + poll_vote deltas (server-authoritative tally)', () => {
  const blocks = [];
  pushTranscriptLine(blocks, J({ type: 'poll', idx: 7, question: 'q', options: ['a', 'b'], multi: true }));
  const p = blocks.find((b) => b.kind === 'poll');
  assert.ok(p && p.idx === 7 && p.multi);
  pushTranscriptLine(blocks, J({ type: 'poll_vote', idx: 7, option: 'a', dir: 1 }));
  pushTranscriptLine(blocks, J({ type: 'poll_vote', idx: 7, option: 'b', dir: 1 }));
  // MULTI: two votes coexist — no retraction (the #40 review's blocking item)
  assert.deepEqual(p.votes, { a: 1, b: 1 });
  pushTranscriptLine(blocks, J({ type: 'poll_vote', idx: 7, option: 'a', dir: -1 }));
  assert.deepEqual(p.votes, { b: 1 }); // un-vote deletes the zeroed option
});
t('poll_vote clamps at zero (never negative)', () => {
  const blocks = [];
  pushTranscriptLine(blocks, J({ type: 'poll', idx: 1, question: 'q', options: ['a'] }));
  pushTranscriptLine(blocks, J({ type: 'poll_vote', idx: 1, option: 'a', dir: -1 }));
  assert.deepEqual(blocks[0].votes, {});
});
t('poll_vote for an unknown idx is a no-op (creates no block)', () => {
  const blocks = [];
  pushTranscriptLine(blocks, J({ type: 'poll_vote', idx: 99, option: 'a', dir: 1 }));
  assert.equal(blocks.length, 0);
});
t('blocksFromLog: a dead session replay rebuilds the tally in order', () => {
  const lines = [
    J({ type: 'poll', idx: 3, question: 'q', options: ['a', 'b'] }),
    J({ type: 'poll_vote', idx: 3, option: 'a', dir: 1 }),
    J({ type: 'poll_vote', idx: 3, option: 'a', dir: 1 }),
    J({ type: 'poll_vote', idx: 3, option: 'b', dir: 1 }),
    J({ type: 'poll_vote', idx: 3, option: 'a', dir: -1 }),
  ];
  const p = blocksFromLog(lines).find((b) => b.kind === 'poll');
  assert.deepEqual(p.votes, { a: 1, b: 1 });
});

// ── lib/md.mjs — XSS safety + rendering ────────────────────────────────────
t('renderMarkdown: source HTML is escaped (no DOM injection)', () => {
  const h = renderMarkdown('<script>alert(1)</script>');
  assert.ok(!h.includes('<script>'));
  assert.ok(h.includes('&lt;script&gt;'));
});
t('renderMarkdown: javascript: / data: link targets are blocked', () => {
  const h = renderMarkdown('[x](javascript:alert(1)) [y](data:text/html,x) [z](vbscript:x)');
  assert.ok(!/href="javascript:/i.test(h));
  assert.ok(!/href="data:/i.test(h));
  assert.ok(!/href="vbscript:/i.test(h));
  assert.ok(h.includes('href="#"'));
});
t('renderMarkdown: gitea links AND images are re-pointed at the host', () => {
  const h = renderMarkdown('[i](http://gitea:3000/o/r/issues/5) ![img](http://gitea:3000/o/r/raw/img.png)');
  assert.ok(h.includes('href="http://example.com:3000/o/r/issues/5"'));
  assert.ok(h.includes('src="http://example.com:3000/o/r/raw/img.png"'));
});
t('renderMarkdown: fenced code is escaped + carries the copy button', () => {
  const h = renderMarkdown('```js\nconst a = "<b>";\n```');
  assert.ok(h.includes('<pre class="mdcode">'));
  assert.ok(h.includes('&lt;b&gt;'));
  assert.ok(!/const a = "<b>"/.test(h));
});
t('renderMarkdown: unclosed fence (streaming) renders as plain text', () => {
  const h = renderMarkdown('```js\nconst a = 1;');
  assert.ok(!h.includes('<pre'));
  assert.ok(h.includes('const a = 1;'));
});
t('renderMarkdown: tables, lists, headings, bold', () => {
  const h = renderMarkdown('| a | b |\n|---|---|\n| 1 | 2 |\n\n- x\n- y\n\n## h\n\n**b**');
  assert.ok(h.includes('<table>') && h.includes('<th>a</th>') && h.includes('<td>1</td>'));
  assert.ok(h.includes('<ul><li>x</li><li>y</li></ul>'));
  assert.ok(h.includes('<h4>h</h4>'));
  assert.ok(h.includes('<strong>b</strong>'));
});
t('renderMarkdown: nested code span inside a link restores (no raw NUL / missing tag)', () => {
  const h = renderMarkdown('[`code <x>`](https://e.com)');
  assert.ok(!h.includes('\u0000'));
  assert.ok(h.includes('<code>code &lt;x&gt;</code>'));
  assert.ok(h.includes('href="https://e.com"'));
});
t('renderMarkdown: a NUL-digit-NUL in SOURCE text is not a stash placeholder', () => {
  // esc() escapes source \u0000 to &#0; — the restore loop must not
  // misread source NULs as stash placeholders and emit "undefined"
  const h = renderMarkdown('a\u000012\u0000b');
  assert.ok(!h.includes('undefined'));
});

console.log(`\n${n} tests passed`);
