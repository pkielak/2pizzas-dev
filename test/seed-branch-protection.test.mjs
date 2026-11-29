// seed.sh's branch-protection gate (issue #42, step 4) — deterministic
// test of the jq filter embedded in seed.sh: the `main` rule must gate
// MERGES on the two CI status contexts (Check + Security scan) and keep
// force-push allowed for the admin user only (seed.sh re-runs
// `git push -f` to main and must keep working on a protected instance).
// Runs `jq -n` against the extracted filter — no Gitea required.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const seed = readFileSync(new URL('../seed.sh', import.meta.url), 'utf8');

// The filter is a single-quoted block assigned to BP_JQ_FILTER — the
// single source of truth seed.sh sends to the branch_protections API.
function bpJson() {
  const m = seed.match(/^BP_JQ_FILTER='([\s\S]*?)'\s*$/m);
  assert.ok(m, 'seed.sh must define BP_JQ_FILTER (single-quoted jq filter block)');
  const out = execFileSync('jq', ['-n', '--arg', 'u', 'admin', m[1]], { encoding: 'utf8' });
  return JSON.parse(out.trim());
}

test('main rule gates merges on Check + Security scan statuses', () => {
  const bp = bpJson();
  assert.equal(bp.rule_name, 'main');
  assert.equal(bp.enable_status_check, true);
  assert.deepEqual(bp.status_check_contexts, [
    'Check / check (pull_request)',
    'Security scan / security (pull_request)',
  ]);
});

test('force-push stays allowed for the admin user only', () => {
  const bp = bpJson();
  assert.equal(bp.enable_force_push, true);
  assert.equal(bp.enable_force_push_allowlist, true);
  assert.deepEqual(bp.force_push_allowlist_usernames, ['admin']);
});

test('direct pushes stay open to write users; merge not whitelist-gated', () => {
  const bp = bpJson();
  assert.equal(bp.enable_push, true);
  assert.equal(bp.enable_push_whitelist, false);
  assert.equal(bp.enable_merge_whitelist, false);
});
