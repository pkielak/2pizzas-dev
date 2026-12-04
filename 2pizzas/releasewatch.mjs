// ── release cuts (issue #54) ────────────────────────────────────────────────
// The git-flow tail: `release/vX.Y` branches cut from `develop` head, PRs
// into `main` (reviewed + merged BY A HUMAN — the one gate on main), and
// 2pizzas creating tag vX.Y on the merged commit. Milestone mode auto-cuts
// when a milestone's issues+PRs are all closed/merged (idempotent via the
// release_cuts table — a completed milestone never re-triggers).
//
// Pure decisions (version, completeness, PR body) live in release.mjs.
import { CFG } from './config.mjs';
import { db } from './db.mjs';
import { apiGet, apiPost, apiList } from './gitea.mjs';
import { managedRepos, releaseMode } from './repos.mjs';
import { milestoneComplete, milestoneVersion, releaseSummaryBody } from './release.mjs';

const tok = () => ({ token: CFG.adminToken });

// Cut a release: branch release/<version> at develop head + PR into main
// with a release summary. Idempotent — an open release PR for the branch
// wins (returned, not re-created). Throws on hard errors (e.g. no develop).
export async function cutRelease(repo, version) {
  const branch = `release/${version}`;
  const open = await apiList(`/repos/${repo}/pulls?state=open`, tok());
  const existing = open.find((p) => p.head.ref === branch);
  if (existing) return { pr: existing.number, created: false, branch };
  const br = await apiGet(`/repos/${repo}/branches/${branch}`, { ...tok(), ok404: true });
  if (!br) {
    // 404 here → clear error: the repo has no develop to cut from
    await apiGet(`/repos/${repo}/branches/develop`, tok());
    await apiPost(`/repos/${repo}/branches`, { new_branch_name: branch, old_branch_name: 'develop' }, tok());
  }
  let commits = [];
  try { commits = (await apiGet(`/repos/${repo}/compare/main...${branch}`, tok())).commits || []; }
  catch { /* summary renders without the commit list */ }
  const pr = await apiPost(`/repos/${repo}/pulls`, {
    title: `release: ${version}`, head: branch, base: 'main',
    body: releaseSummaryBody(version, commits),
  }, tok());
  console.log(`[release] ${repo}: cut ${branch} → PR #${pr.number} (human merges into main)`);
  return { pr: pr.number, created: true, branch };
}

// tag-on-merge: a MERGED release/* PR whose tag does not exist yet gets
// tag <version> on the merged commit (lightweight ref)
async function tagMergedReleases(repo) {
  const prs = await apiList(`/repos/${repo}/pulls?state=all`, tok());
  for (const pr of prs) {
    const m = /^release\/(.+)$/.exec(pr.head.ref || '');
    if (!m || !pr.merged) continue;
    const version = m[1];
    const ref = `refs/tags/${version}`;
    const exists = await apiGet(`/repos/${repo}/git/refs/${ref}`, { ...tok(), ok404: true });
    if (exists) continue;
    await apiPost(`/repos/${repo}/git/refs`, { ref, sha: pr.merge_commit_sha }, tok());
    await apiPost(`/repos/${repo}/issues/${pr.number}/comments`,
      { body: `[2pizzas] Release PR merged → tag \`${version}\` created at \`${String(pr.merge_commit_sha).slice(0, 8)}\`.` },
      tok()).catch(() => {});
    console.log(`[release] ${repo}: tag ${version} → ${String(pr.merge_commit_sha).slice(0, 8)}`);
  }
}

// milestone mode: every complete milestone (all issues closed / PRs merged)
// produces exactly ONE auto-cut release PR. The row is inserted BEFORE the
// cut — a racing poll tick or a failed cut never double-fires.
async function milestoneCuts(repo) {
  if (releaseMode(repo) !== 'milestone') return;
  // apiList pages through ALL milestones — a bare limit=50 GET would scan
  // a repo with >50 milestones only partially (a completed one missed)
  const ms = await apiList(`/repos/${repo}/milestones?state=all`, tok());
  for (const m of ms) {
    if (db.prepare('SELECT 1 FROM release_cuts WHERE repo=? AND milestone_id=?').get(repo, m.id)) continue;
    const items = await apiList(`/repos/${repo}/issues?milestone_id=${m.id}&state=all`, tok());
    if (!milestoneComplete(items)) continue;
    const version = milestoneVersion(m.title);
    db.prepare('INSERT OR IGNORE INTO release_cuts (repo, milestone_id, version) VALUES (?, ?, ?)')
      .run(repo, m.id, version);
    try {
      const res = await cutRelease(repo, version);
      db.prepare('UPDATE release_cuts SET pr=? WHERE repo=? AND milestone_id=?').run(res.pr, repo, m.id);
      console.log(`[release] ${repo}: milestone ${m.id} (${m.title}) complete → release ${version} PR #${res.pr}`);
    } catch (e) {
      // the row stays (no re-fire) — a human re-cuts manually
      console.error(`[release] ${repo}: milestone ${m.id} cut failed: ${e.message} (marked cut — a human should re-cut)`);
    }
  }
}

async function watch() {
  for (const repo of managedRepos()) {
    try {
      await tagMergedReleases(repo);
      await milestoneCuts(repo);
    } catch (e) { console.error(`[release] ${repo}: ${e.message}`); }
  }
}
setInterval(watch, 60_000).unref?.();
