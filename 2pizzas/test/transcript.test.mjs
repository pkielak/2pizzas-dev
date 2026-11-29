// Unit tests for src/lib/transcript.mjs — the poll-vote reducer
// (server-authoritative tally; the #40 review's blocking item).
// Run with: node --test 2pizzas/test/ (wired into check.sh, the PR gate).
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { pushTranscriptLine, blocksFromLog } from '../src/lib/transcript.mjs';

const J = (o) => JSON.stringify(o);

test('poll block + poll_vote deltas (server-authoritative tally)', () => {
  const blocks = [];
  pushTranscriptLine(blocks, J({ type: 'poll', idx: 7, question: 'q', options: ['a', 'b'], multi: true }));
  const p = blocks.find((b) => b.kind === 'poll');
  assert.ok(p && p.idx === 7 && p.multi);
  pushTranscriptLine(blocks, J({ type: 'poll_vote', idx: 7, option: 'a', dir: 1 }));
  pushTranscriptLine(blocks, J({ type: 'poll_vote', idx: 7, option: 'b', dir: 1 }));
  // MULTI: two votes coexist — no retraction
  assert.deepEqual(p.votes, { a: 1, b: 1 });
  pushTranscriptLine(blocks, J({ type: 'poll_vote', idx: 7, option: 'a', dir: -1 }));
  assert.deepEqual(p.votes, { b: 1 }); // un-vote deletes the zeroed option
});

test('poll_vote clamps at zero (never negative)', () => {
  const blocks = [];
  pushTranscriptLine(blocks, J({ type: 'poll', idx: 1, question: 'q', options: ['a'] }));
  pushTranscriptLine(blocks, J({ type: 'poll_vote', idx: 1, option: 'a', dir: -1 }));
  assert.deepEqual(blocks[0].votes, {});
});

test('poll_vote for an unknown idx is a no-op (creates no block)', () => {
  const blocks = [];
  pushTranscriptLine(blocks, J({ type: 'poll_vote', idx: 99, option: 'a', dir: 1 }));
  assert.equal(blocks.length, 0);
});

test('blocksFromLog: a dead session replay rebuilds the tally in order', () => {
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
