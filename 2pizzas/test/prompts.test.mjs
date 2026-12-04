// prompts.test.mjs — context pre-loading (issue #54): agent task prompts
// carry the repo, the base branch, and the PR diff (capped, with a
// changed-file-list fallback) up front — no discovery tokens. Rework
// prompts carry the full review comment. Feature PRs base on develop.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  commentPrompt, reviewPrompt, agentReviewPrompt, reworkPrompt,
  formatPrDiff, contextHeader, DIFF_CAP_LINES,
} from '../prompts.mjs';

test('formatPrDiff: under the cap → the full diff; empty → empty', () => {
  const diff = 'diff --git a/x b/x\n+hello';
  assert.equal(formatPrDiff(diff), diff);
  assert.equal(formatPrDiff(''), '');
  assert.equal(formatPrDiff(null), '');
});

test('formatPrDiff: over the cap → note + changed-file list, no partial diff', () => {
  const files = ['a/one.mjs', 'b/two.mjs'];
  const diff = files.map((f) => `diff --git a/${f} b/${f}\n${'line\n'.repeat(1000)}`).join('\n');
  assert.ok(diff.split('\n').length > DIFF_CAP_LINES);
  const out = formatPrDiff(diff);
  assert.match(out, /truncated|too large/i);
  assert.match(out, /a\/one\.mjs/);
  assert.match(out, /b\/two\.mjs/);
  assert.doesNotMatch(out, /line\nline/); // no partial diff content
});

test('contextHeader: repo + base branch + PR + diff; no ctx → empty', () => {
  const h = contextHeader({ repo: 'o/r', base: 'develop', pr: 7, diff: 'the-diff' });
  assert.match(h, /o\/r/);
  assert.match(h, /develop/);
  assert.match(h, /#7/);
  assert.match(h, /the-diff/);
  assert.equal(contextHeader(null), '');
});

test('commentPrompt: context pre-loaded, feature PRs base on develop', () => {
  const p = commentPrompt({
    issue: 54, title: 't', body: 'b', isPull: false, request: 'do it',
    ctx: { repo: 'o/r', base: 'develop', diff: 'diff --git a/x b/x\n+y' },
  });
  assert.match(p, /Repo: o\/r/);
  assert.match(p, /Base branch: develop/);
  assert.match(p, /diff --git a\/x b\/x/);
  assert.match(p, /"base": "develop"/);
});

test('commentPrompt: no ctx degrades gracefully (old callers keep working)', () => {
  const p = commentPrompt({ issue: 54, title: 't', body: 'b', isPull: false, request: 'do it' });
  assert.match(p, /"base": "develop"/);
  assert.doesNotMatch(p, /Repo: /);
});

test('commentPrompt PR guide rebases against the PR base branch (develop)', () => {
  const p = commentPrompt({
    issue: 5, title: 't', body: 'b', isPull: true, request: 'x',
    ctx: { repo: 'o/r', base: 'develop' },
  });
  assert.match(p, /git rebase origin\/develop/);
  assert.doesNotMatch(p, /git rebase origin\/main/);
});

test('reworkPrompt: context + the FULL review comment', () => {
  const concerns = 'CONCERN-ONE at a/b.mjs:12\nCONCERN-TWO at c/d.mjs:34';
  const p = reworkPrompt({
    issue: 5, pr: 9, request: concerns,
    ctx: { repo: 'o/r', base: 'develop', diff: 'the-diff' },
  });
  assert.match(p, /Repo: o\/r/);
  assert.match(p, /Base branch: develop/);
  assert.match(p, /CONCERN-ONE/);
  assert.match(p, /CONCERN-TWO/);
  assert.match(p, /the-diff/);
});

test('agentReviewPrompt: context header included', () => {
  const p = agentReviewPrompt({
    issue: 5, pr: 9, refs: [], request: 'r',
    ctx: { repo: 'o/r', base: 'develop', diff: 'the-diff' },
  });
  assert.match(p, /Repo: o\/r/);
  assert.match(p, /the-diff/);
});

test('agentReviewPrompt: refs-based (no-PR) scope diffs against develop by default', () => {
  const p = agentReviewPrompt({
    issue: 5, pr: null, request: 'r',
    refs: [{ ref: 'refs/heads/issue/5-x', old: '0000000000000000000000000000000000000000', new: 'abc123' }],
    // no ctx → base must default to develop (consistent with work/review prompts)
  });
  assert.match(p, /git merge-base origin\/develop/);
  assert.doesNotMatch(p, /git merge-base origin\/main/);
});

test('reviewPrompt: context header included', () => {
  const p = reviewPrompt({
    issue: 5, request: 'r', cpath: 'a/b', line: 3,
    ctx: { repo: 'o/r', base: 'develop', diff: 'the-diff' },
  });
  assert.match(p, /Repo: o\/r/);
  assert.match(p, /the-diff/);
});
