// Unit tests for assets/rich.mjs — the shared rich-event format.
// Run with: node --test 2pizzas/test/ (wired into check.sh, the PR gate).
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { richValid, extractRich } from '../assets/rich.mjs';

const J = (o) => JSON.stringify(o);

test('richValid: multi poll with options', () =>
  assert.ok(richValid({ type: 'poll', question: 'pick', options: ['a', 'b'], multi: true })));

test('richValid: question needs prompt + non-empty string options', () => {
  assert.ok(richValid({ type: 'question', prompt: 'q', options: ['x'] }));
  assert.ok(!richValid({ type: 'question', prompt: '', options: ['x'] }));
  assert.ok(!richValid({ type: 'question', prompt: 'q', options: [] }));
  assert.ok(!richValid({ type: 'question', prompt: 'q', options: ['x', ''] }));
});

test('richValid: diff / progress / status', () => {
  assert.ok(richValid({ type: 'diff', lines: [{ t: '+', text: 'x' }] }));
  assert.ok(!richValid({ type: 'diff', lines: [] }));
  assert.ok(richValid({ type: 'progress', step: 1, total: 3, label: 'l' }));
  assert.ok(!richValid({ type: 'progress', step: 1, total: 0, label: 'l' }));
  assert.ok(richValid({ type: 'status', text: 'hi' }));
  assert.ok(!richValid({ type: 'status', text: ' ' }));
});

test('richValid: unknown / malformed events', () => {
  assert.ok(!richValid(null));
  assert.ok(!richValid({ type: 'nope', text: 'x' }));
  assert.ok(!richValid('poll'));
});

test('extractRich: pulls the fenced event out, strips the fence', () => {
  const { text, events } = extractRich('before\n```json\n' + J({ type: 'status', text: 'hi' }) + '\n```\nafter');
  assert.equal(events.length, 1);
  assert.deepEqual(events[0], { type: 'status', text: 'hi' });
  assert.ok(!text.includes('```'));
  assert.ok(text.includes('before') && text.includes('after'));
});

test('extractRich: invalid / non-rich fences stay in the text', () => {
  const bad = extractRich('x\n```json\n{not json\n```\ny');
  assert.equal(bad.events.length, 0);
  assert.ok(bad.text.includes('```'));
  const nonrich = extractRich('x\n```json\n' + J({ type: 'nope' }) + '\n```\ny');
  assert.equal(nonrich.events.length, 0);
  assert.ok(nonrich.text.includes('"nope"'));
});
