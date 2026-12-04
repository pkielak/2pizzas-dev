import { CFG } from './config.mjs';
import { db } from './db.mjs';
import { apiGet, apiPost } from './gitea.mjs';
import { ensureDevelop } from './release.mjs';

// ── managed repos: env seed list ∪ self-enrolled (db) ───────────────────────
// The @agent mention on an unmanaged repo IS the opt-in: enroll() persists
// the repo and grants the agent users access, then the task proceeds as usual.
export const dbRepos = () => db.prepare("SELECT owner || '/' || name AS repo FROM managed_repos").all().map((r) => r.repo);
export const managedRepos = () => [...new Set([...CFG.repos, ...dbRepos()])];
export const isManaged = (repo) => managedRepos().includes(repo);

// per-repo collaborator grants: work agents write (clone/push/PR/comment),
// the reviewer reads (clone only — its token is read-scoped anyway)
const GRANTS = [
  ...Object.values(CFG.agents).map((a) => [a.login, 'write']),
  [CFG.review.login, 'read'],
];

async function grantRepo(repo) {
  for (const [login, role] of GRANTS) {
    const res = await fetch(`${CFG.giteaApi}/repos/${repo}/collaborators/${login}`, {
      method: 'PUT',
      headers: { Authorization: `token ${CFG.adminToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ role, permission: role }),
    });
    if (!res.ok) throw new Error(`PUT collaborators ${login} → ${res.status}`);
  }
}

export async function enroll(repo) {
  const [owner, name] = repo.split('/');
  if (!owner || !name) throw new Error(`bad repo name ${repo}`);
  db.prepare('INSERT OR IGNORE INTO managed_repos (owner, name) VALUES (?, ?)').run(owner, name);
  // the agents must be collaborators: they clone, commit and comment as
  // their own users (same grants seed.sh makes for env-listed repos)
  await grantRepo(repo);
  console.log(`[enroll] ${repo} self-enrolled (agent collaborators granted)`);
  // git-flow (issue #54): new managed repos get `develop` too
  const d = await ensureDevelop(repo, developApi());
  if (d.created) console.log(`[develop] ${repo}: created at ${String(d.sha).slice(0, 8)}`);
  else if (d.error) console.log(`[develop] ${repo}: ${d.error} (continues main-based until it exists)`);
}

// ── git-flow (issue #54) ─────────────────────────────────────────────────────
// `develop` is the feature base branch: auto-created at the current `main`
// head in every managed repo (startup + self-enrollment). ensureDevelop
// never throws — a failure logs and the repo continues main-based.
const developApi = () => ({ get: apiGet, post: apiPost, token: CFG.adminToken });

export async function ensureDevelopRepo(repo) {
  const d = await ensureDevelop(repo, developApi());
  if (d.created) console.log(`[develop] ${repo}: created at ${String(d.sha).slice(0, 8)}`);
  else if (d.error) console.log(`[develop] ${repo}: ${d.error} (continues main-based until it exists)`);
  return d;
}

// per-repo release mode: 'manual' (default) | 'milestone' — milestone mode
// auto-cuts a release PR when a milestone's issues+PRs are all done
export const releaseMode = (repo) => {
  const [owner, name] = repo.split('/');
  return db.prepare('SELECT release_mode FROM managed_repos WHERE owner=? AND name=?')
    .get(owner, name)?.release_mode || 'manual';
};
// upsert: env-pinned repos have no managed_repos row until they are —
// the row only carries the mode (the repo stays managed via AGENTD_REPOS).
// Guarded on isManaged() so an API call for a NON-managed repo can't
// silently self-enroll it (the UI only offers the control on managed rows;
// this closes the API-only exposure). The upsert itself is still needed
// because env-pinned managed repos have no managed_repos row yet.
export function setReleaseMode(repo, mode) {
  if (!['manual', 'milestone'].includes(mode)) throw new Error('release mode must be manual|milestone');
  if (!isManaged(repo)) throw new Error(`no managed repo ${repo}`);
  const [owner, name] = repo.split('/');
  db.prepare('INSERT INTO managed_repos (owner, name, release_mode) VALUES (?, ?, ?)'
    + ' ON CONFLICT(owner, name) DO UPDATE SET release_mode=excluded.release_mode').run(owner, name, mode);
  console.log(`[repos] ${repo} release mode → ${mode}`);
}

// startup: re-verify grants on every managed repo — new agent users on
// migrated instances, env-list edits and repos added while 2pizzas was down
// — and make sure `develop` exists (created from the current main head)
for (const repo of managedRepos()) {
  grantRepo(repo).catch((e) => console.error(`[repos] ${repo}: ${e.message}`));
  ensureDevelopRepo(repo).catch((e) => console.error(`[develop] ${repo}: ${e.message}`));
}
