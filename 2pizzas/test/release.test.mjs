// release.test.mjs — git-flow logic (issue #54): the pure decision functions
// in release.mjs — version normalization, milestone completion detection,
// release PR body, the CI × verdict auto-merge decision, and the develop
// bootstrap (with an injected API). The async glue (endpoints, watchers)
// lives in releasewatch.mjs / tasks.mjs / server.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  normalizeVersion, milestoneVersion, milestoneComplete,
  releaseSummaryBody, ciVerdict, ciGatePoll, autoMergeDecision, ensureDevelop,
} from '../release.mjs';

test('normalizeVersion: X.Y → vX.Y, v-prefixed passes through, junk → null', () => {
  assert.equal(normalizeVersion('1.2'), 'v1.2');
  assert.equal(normalizeVersion('v1.2'), 'v1.2');
  assert.equal(normalizeVersion('  2.0.1 '), 'v2.0.1');
  assert.equal(normalizeVersion('banana'), null);
  assert.equal(normalizeVersion('1'), null); // needs at least X.Y
  assert.equal(normalizeVersion(''), null);
  assert.equal(normalizeVersion(null), null);
});

test('milestoneVersion: the title IS the version; unparseable → slug', () => {
  assert.equal(milestoneVersion('v1.2'), 'v1.2');
  assert.equal(milestoneVersion('1.2'), 'v1.2');
  assert.equal(milestoneVersion('Platform Fall'), 'platform-fall');
  assert.equal(milestoneVersion('---'), 'release'); // degenerate title
});

test('milestoneComplete: every item closed (issue) / merged (PR); empty → false', () => {
  assert.equal(milestoneComplete([]), false);
  assert.equal(milestoneComplete(null), false);
  assert.equal(milestoneComplete([{ state: 'closed' }]), true);
  assert.equal(milestoneComplete([{ state: 'open' }]), false);
  // a PR counts only when MERGED — a closed-unmerged PR blocks the cut
  assert.equal(milestoneComplete([{ state: 'open', pull_request: {}, merged: true }]), true);
  assert.equal(milestoneComplete([{ state: 'closed', pull_request: {}, merged: false }]), false);
  assert.equal(milestoneComplete([
    { state: 'closed' },
    { state: 'closed', pull_request: {}, merged: true },
  ]), true);
});

test('releaseSummaryBody: version, commits, human-merge note', () => {
  const b = releaseSummaryBody('v1.2', [
    { sha: 'abc1234def', message: 'feat: add thing\n\nbody line' },
    { sha: 'def5678abc', message: 'fix: other' },
  ]);
  assert.match(b, /v1\.2/);
  assert.match(b, /human/i); // the PR is merged by a human
  assert.match(b, /abc1234/);
  assert.match(b, /add thing/);
  assert.match(b, /other/);
});

test('ciVerdict: empty = green; failure/error = red; pending = pending', () => {
  assert.equal(ciVerdict([]), 'green');   // repo without CI → green
  assert.equal(ciVerdict(null), 'green');
  assert.equal(ciVerdict([{ state: 'success' }]), 'green');
  assert.equal(ciVerdict([{ state: 'success' }, { state: 'success' }]), 'green');
  assert.equal(ciVerdict([{ state: 'failure' }]), 'red');
  assert.equal(ciVerdict([{ state: 'success' }, { state: 'error' }]), 'red');
  assert.equal(ciVerdict([{ state: 'pending' }]), 'pending');
  assert.equal(ciVerdict([{ state: 'success' }, { state: 'pending' }]), 'pending');
  assert.equal(ciVerdict([{ state: 'failure' }, { state: 'pending' }]), 'red');
  // Gitea's field is `status` (not GitHub's `state`) — both accepted
  assert.equal(ciVerdict([{ status: 'success' }]), 'green');
  assert.equal(ciVerdict([{ status: 'error' }]), 'red');
  assert.equal(ciVerdict([{ status: 'pending' }]), 'pending');
});

test('ciGatePoll: green requires a SUCCESSFUL fetch (a failure is never green)', () => {
  const now = 0, deadline = 1000;
  // a successful fetch with green CI → merge
  assert.equal(ciGatePoll({ fetched: true, statuses: [], now, deadline }), 'merge');
  assert.equal(ciGatePoll({ fetched: true, statuses: [{ state: 'success' }], now, deadline }), 'merge');
  // a fetch FAILURE is NOT "no CI" — it is unknown → keep polling (even with empty/null statuses)
  assert.equal(ciGatePoll({ fetched: false, statuses: [], now, deadline }), 'poll');
  assert.equal(ciGatePoll({ fetched: false, statuses: null, now, deadline }), 'poll');
  // red requires a successful fetch too (a failed fetch can't be red)
  assert.equal(ciGatePoll({ fetched: true, statuses: [{ state: 'failure' }], now, deadline }), 'red');
  assert.equal(ciGatePoll({ fetched: false, statuses: [{ state: 'failure' }], now, deadline }), 'poll');
  // pending → poll
  assert.equal(ciGatePoll({ fetched: true, statuses: [{ state: 'pending' }], now, deadline }), 'poll');
  // past the deadline → timeout (whether pending or a fetch failure)
  assert.equal(ciGatePoll({ fetched: true, statuses: [{ state: 'pending' }], now: 2000, deadline: 1000 }), 'timeout');
  assert.equal(ciGatePoll({ fetched: false, statuses: null, now: 2000, deadline: 1000 }), 'timeout');
  // green wins even past the deadline (it IS green — the CI verdict is final)
  assert.equal(ciGatePoll({ fetched: true, statuses: [], now: 2000, deadline: 1000 }), 'merge');
});

test('autoMergeDecision: merged/closed skip; non-develop base → left-for-human; develop → proceed', () => {
  assert.equal(autoMergeDecision({ merged: true, state: 'open', baseRef: 'develop' }), 'skip-merged');
  assert.equal(autoMergeDecision({ merged: false, state: 'closed', baseRef: 'develop' }), 'skip-closed');
  // the guard the TDZ bug broke (rework of PR #55): a legacy main-based PR
  // with a pass verdict is LEFT FOR A HUMAN — 2pizzas never merges into main
  // directly, and the skip must be graceful (status comment, not a throw)
  assert.equal(autoMergeDecision({ merged: false, state: 'open', baseRef: 'main' }), 'left-for-human');
  // a release PR (base main) that somehow lands in the chain is skipped too
  assert.equal(autoMergeDecision({ merged: false, state: 'open', baseRef: 'release/v1.2' }), 'left-for-human');
  assert.equal(autoMergeDecision({ merged: false, state: 'open', baseRef: 'develop' }), 'proceed');
});

test('ensureDevelop: creates from main head when missing, skips when present, never throws', async () => {
  const post = [];
  const api = {
    token: 't',
    get: async (p) => {
      if (p.endsWith('/branches/develop')) return null; // missing
      if (p.endsWith('/branches/main')) return { sha: 'mainsha1' };
      throw new Error(`unexpected GET ${p}`);
    },
    post: async (p, body) => { post.push([p, body]); return {}; },
  };
  const r = await ensureDevelop('o/r', api);
  assert.equal(r.created, true);
  assert.deepEqual(post, [['/repos/o/r/branches', { new_branch_name: 'develop', old_branch_name: 'main' }]]);

  // already exists → no POST
  const api2 = { ...api, get: async (p) => (p.endsWith('/branches/develop') ? { sha: 'devsha' } : api.get(p)) };
  const r2 = await ensureDevelop('o/r', api2);
  assert.equal(r2.created, false);

  // API failure → error surfaced, NOT thrown (repo continues main-based)
  const api3 = { token: 't', get: async () => { throw new Error('boom'); }, post: async () => ({}) };
  const r3 = await ensureDevelop('o/r', api3);
  assert.equal(r3.created, false);
  assert.match(r3.error, /boom/);
});
