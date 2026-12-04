// ── git-flow pure logic (issue #54) ────────────────────────────────────────
// Side-effect-free: the async glue (API calls, the tag/milestone watchers,
// the release endpoint, the auto-merge poll) lives in repos.mjs,
// releasewatch.mjs, tasks.mjs and server.mjs. Unit-tested in test/.

// develop/release branching: feature PRs base on `develop` (auto-created
// from `main` head); release PRs (release/vX.Y → main) are human-merged and
// 2pizzas tags them; `main` is never written by 2pizzas directly.

// "1.2" / "v1.2" → "v1.2"; anything else → null (the API requires X.Y)
export function normalizeVersion(s) {
  const m = /^(?:v)?(\d+(?:\.\d+)+)$/.exec(String(s ?? '').trim());
  return m ? `v${m[1]}` : null;
}

// milestone mode: the milestone title IS the version string ("v1.2");
// if unparseable, the slug of the milestone name (owner decision, #54)
export function milestoneVersion(title) {
  const n = normalizeVersion(title);
  if (n) return n;
  const slug = String(title ?? '').trim().toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return slug || 'release';
}

// a milestone is complete when EVERY item in it is done: issues closed,
// PRs MERGED (a closed-unmerged PR — e.g. a legacy main-based one — blocks)
export function milestoneComplete(items) {
  return Array.isArray(items) && items.length > 0 &&
    items.every((it) => (it.pull_request ? !!it.merged : it.state === 'closed'));
}

// the release PR body: a summary of what lands in main. The PR is merged
// by a HUMAN (the one gate on main); 2pizzas tags after the merge.
export function releaseSummaryBody(version, commits = []) {
  const list = (commits || []).slice(0, 50)
    .map((c) => `- ${String(c.sha ?? '').slice(0, 7)} ${String(c.message ?? '').split('\n')[0]}`);
  return [
    `Release **${version}** — cut from \`develop\` head.`,
    '',
    `This PR is reviewed and merged **by a human** (the one gate on \`main\`).
After the merge, 2pizzas creates tag \`${version}\` on the merged commit.`,
    '',
    list.length
      ? `Commits on \`develop\` ahead of \`main\` (${(commits || []).length}):`
      : 'No new commits on `develop` ahead of `main`.',
    ...list,
  ].join('\n');
}

// CI gate for the auto-merge: the Gitea statuses of the PR head SHA.
// Empty (a repo without CI workflows) = green; any failure/error = red;
// pending = keep polling (the 30-min cap is enforced by the caller).
// Gitea's field is `status` (GitHub's is `state`) — accept both.
export function ciVerdict(statuses) {
  if (!Array.isArray(statuses) || statuses.length === 0) return 'green';
  const st = (s) => s.status || s.state;
  if (statuses.some((s) => ['failure', 'error'].includes(st(s)))) return 'red';
  if (statuses.some((s) => st(s) === 'pending')) return 'pending';
  return 'green';
}

// One poll iteration of the auto-merge CI gate. Returns the action:
//   'merge'   — the fetch SUCCEEDED and CI is green (proceed to merge)
//   'red'     — the fetch succeeded and CI is red (no merge)
//   'timeout' — past the deadline (CI pending OR a fetch failure → unknown)
//   'poll'    — keep polling (CI pending, OR the fetch failed)
// A fetch failure (`fetched:false`) can NEVER yield 'merge': a single
// transient Gitea API error must not be read as "no CI" (ciVerdict([]) is
// green) and bypass the gate. Gitea returns 200 + [] when no statuses
// exist, so only a real fetch failure lands in the caller's catch.
export function ciGatePoll({ fetched, statuses, now, deadline }) {
  if (fetched) {
    const v = ciVerdict(statuses);
    if (v === 'green') return 'merge';
    if (v === 'red') return 'red';
  }
  if (now > deadline) return 'timeout';
  return 'poll';
}

// The auto-merge PR guard (pure): given a PR's state, decide what
// autoMerge does — before touching the API or posting comments.
//   'skip-merged'    — already merged (nothing to do)
//   'skip-closed'    — closed unmerged (nothing to do)
//   'left-for-human' — base is not `develop`: main is NEVER written by
//                      2pizzas (spec Non-goals / Requirement 1) — a pass
//                      verdict must NOT merge a legacy main-based PR
//   'proceed'        — base is develop → run the CI gate + merge
export function autoMergeDecision({ merged, state, baseRef }) {
  if (merged) return 'skip-merged';
  if (state === 'closed') return 'skip-closed';
  if (baseRef !== 'develop') return 'left-for-human';
  return 'proceed';
}

// develop bootstrap (Behavior contract 1): create `develop` at the current
// `main` head when missing. `api` = { get, post, token } (injected — the
// real one is built in repos.mjs). NEVER throws: a failure is returned
// (logged; the repo continues main-based until develop exists).
export async function ensureDevelop(repo, api, { baseBranch = 'main' } = {}) {
  const { get, post, token } = api;
  try {
    const existing = await get(`/repos/${repo}/branches/develop`, { token, ok404: true });
    if (existing) return { repo, created: false };
    const base = await get(`/repos/${repo}/branches/${baseBranch}`, { token });
    await post(`/repos/${repo}/branches`,
      { new_branch_name: 'develop', old_branch_name: baseBranch }, { token });
    return { repo, created: true, sha: base.sha };
  } catch (e) {
    return { repo, created: false, error: e.message };
  }
}
