// Cross-repo issue/PR board data (JSON) — shared by the SPA
// (src/pages/Board.svelte via GET /api/board). Live from the Gitea API
// (admin token — sees every repo on the instance, private included),
// short TTL cache so page reloads / live refetches don't hammer Gitea.
//
// Gitea 1.27 gotchas (verified against the live instance):
//   - the issues endpoint includes PRs (flagged by the `pull_request`
//     boolean — there is NO `is_pr` field) but does not serialize
//     `head_branch` or `issue_refs` on them — PR head refs come from the
//     /pulls endpoint, and issue links are inferred from "#N" refs in the
//     PR body (Gitea stores issue_refs only for "fix #n" at create time).
//   - /actions/runs returns {workflow_runs: [...]}, not a bare array,
//     and PR runs carry `pull_requests[]` (the join to PRs) — not a
//     scalar `pull_request` + `head_branch`.
import { CFG } from '../config.mjs';
import { apiGet } from '../gitea.mjs';
import { db, readLog } from '../db.mjs';

const TTL = 30_000;
const STALE_MS = 7 * 86_400_000; // "no activity in 7+ days"
let cache = { at: 0, data: null };

// Gitea caps issue/label/milestone lists at 50 per page — page through, capped
// at 4 pages = 200 items per list per repo (silently undercounts bigger repos)
async function paginated(p) {
  const out = [];
  for (let page = 1; page <= 4; page++) {
    const batch = await apiGet(`${p}&page=${page}`, { token: CFG.adminToken });
    out.push(...batch);
    if (batch.length < 50) break;
  }
  return out;
}

function normCommon(it, repo, kind) {
  const pr = it.pull_request;
  return {
    kind,
    id: it.id,
    number: it.number,
    title: it.title,
    repo,
    state: it.state === 'open' ? 'open' : 'closed',
    draft: kind === 'pr' && !!(it.draft || (pr && pr.draft)),
    merged: kind === 'pr' && !!(it.merged || (pr && (pr.merged_at || pr.merged))),
    closedByPull: !!it.closed_by_pull,
    assignees: (it.assignees || (it.assignee ? [it.assignee] : [])).map((u) => u.login),
    labels: (it.labels || []).map((l) => ({ name: l.name, color: l.color })),
    milestone: it.milestone
      ? { id: it.milestone.id, title: it.milestone.title, deadline: it.milestone.deadline || null }
      : null,
    created: it.created_at,
    updated: it.updated_at,
    comments: it.comments || 0,
    headBranch: kind === 'pr' ? (it.head?.ref || '') : '',
    body: kind === 'pr' ? it.body || '' : '',
  };
}

async function repoBoard(full) {
  const [issues, pulls, labels, milestones, runs] = await Promise.all([
    paginated(`/repos/${full}/issues?state=all&limit=50`),
    paginated(`/repos/${full}/pulls?state=all&limit=50`),
    paginated(`/repos/${full}/labels?limit=50`).catch(() => []),
    paginated(`/repos/${full}/milestones?limit=50`).catch(() => []),
    // runs list is {workflow_runs: [...]} (not a bare array — paginated() can't
    // short-circuit it), so page it by hand with the same 4-page cap
    (async () => {
      const out = [];
      for (let page = 1; page <= 4; page++) {
        const r = await apiGet(`/repos/${full}/actions/runs?limit=50&page=${page}`, {
          token: CFG.adminToken,
          ok404: true,
        }).catch(() => null);
        const batch = (r && r.workflow_runs) || [];
        out.push(...batch);
        if (batch.length < 50) break;
      }
      return { workflow_runs: out };
    })(),
  ]);
  // issues endpoint → issues only (PRs flagged by the pull_request boolean);
  // pulls endpoint → PRs (carries head.ref, which the issues endpoint lacks)
  const list = [
    ...issues.filter((i) => !i.pull_request).map((i) => normCommon(i, full, 'issue')),
    ...pulls.map((p) => normCommon(p, full, 'pr')),
  ];
  const issueNumbers = new Set(list.filter((i) => i.kind === 'issue').map((i) => i.number));

  // agent activity from the 2pizzas task queue (same sqlite): the active
  // (queued/running) task per repo#issue → the "agent" column, and the
  // NEWEST review verdict per repo#issue (the `<!-- review:pass|fail -->`
  // marker lives in the review task's log — afterTask() parses it) → the
  // "ready" column (work AND review are done, a human should look)
  const active = new Map(); // repo#issue -> task
  for (const t of db.prepare(
    "SELECT id, repo, issue, agent, kind, status FROM tasks WHERE status IN ('queued','running')",
  ).all()) {
    const k = `${t.repo}#${t.issue}`;
    const cur = active.get(k);
    if (!cur || t.id > cur.id) active.set(k, t);
  }
  const verdicts = new Map(); // repo#issue -> 'pass' | 'fail'
  // Newest agent-review task per repo#issue ONLY — one log read per key
  // keeps the /api/board hot path off the event loop (readFileSync is
  // synchronous). A newest review that crashed/was canceled (no marker in
  // its log) means "no verdict" for that key — we never fall back to an
  // older cycle's stale verdict (e.g. an old `pass` from a previous push
  // lighting up "ready" after a newer review cycle died).
  for (const t of db.prepare(
    "SELECT t.id, t.repo, t.issue FROM tasks t " +
      "WHERE t.kind='agent-review' " +
      "AND t.id = (SELECT MAX(t2.id) FROM tasks t2 " +
      "            WHERE t2.repo=t.repo AND t2.issue=t.issue AND t2.kind='agent-review')",
  ).all()) {
    const m = /<!-- review:(pass|fail) -->/.exec(readLog(t.id));
    if (m) verdicts.set(`${t.repo}#${t.issue}`, m[1]);
  }
  for (const i of list) {
    const a = active.get(`${i.repo}#${i.number}`);
    i.agent = a ? { agent: a.agent, status: a.status, kind: a.kind } : null;
    i.ready = !a && verdicts.get(`${i.repo}#${i.number}`) === 'pass';
  }

  // linked PRs: issue_refs when present (newer Gitea), plus "#N" refs in
  // the PR body that resolve to a same-repo issue (best effort — Gitea
  // 1.27 drops issue_refs from the API response)
  const linked = new Map();
  for (const pr of list) {
    if (pr.kind !== 'pr') continue;
    const refs = new Set((pr.issue_refs || []).map((r) => r.number));
    for (const m of String(pr.body || '').matchAll(/#(\d+)/g)) {
      const n = +m[1];
      if (issueNumbers.has(n) && n !== pr.number) refs.add(n);
    }
    for (const n of refs) {
      const arr = linked.get(n) || [];
      arr.push(pr);
      linked.set(n, arr);
    }
  }

  // latest actions run per PR — 1.27's runs list carries `pull_requests[]`
  // (with the PR number) where available; head_branch is the fallback key
  const ciByPr = new Map();
  const ciByBranch = new Map();
  for (const r of (runs && runs.workflow_runs) || []) {
    const ts = r.started_at || r.completed_at || r.created_at || '';
    for (const p of r.pull_requests || []) {
      if (!p.number) continue;
      const cur = ciByPr.get(p.number);
      if (!cur || ts >= cur.ts) ciByPr.set(p.number, { ts, ci: { status: r.status, conclusion: r.conclusion } });
    }
    if (r.pull_request && r.head_branch) {
      const cur = ciByBranch.get(r.head_branch);
      if (!cur || ts >= cur.ts) ciByBranch.set(r.head_branch, { ts, ci: { status: r.status, conclusion: r.conclusion } });
    }
  }
  const ciOf = (i) => {
    const byNum = ciByPr.get(i.number);
    const byBranch = i.kind === 'pr' ? ciByBranch.get(i.headBranch) : null;
    // byNum and byBranch can point at DIFFERENT runs for the same PR — take
    // the newest (sort descending, [0]) so the pill never shows a stale status
    const best = [byNum, byBranch].filter(Boolean).sort((a, b) => b.ts.localeCompare(a.ts))[0];
    return best ? best.ci : null;
  };

  const now = Date.now();
  for (const i of list) {
    i.linked = (linked.get(i.number) || []).map((p) => ({
      number: p.number,
      title: p.title,
      state: p.state,
      merged: p.merged,
      draft: p.draft,
      ci: ciOf(p),
    }));
    i.ci = i.kind === 'pr' ? ciOf(i) : (i.linked.find((l) => l.state === 'open')?.ci ?? i.linked[0]?.ci ?? null);
    // kanban column: merged PRs → merged; open PRs → in progress; open
    // issues with an active agent task (queued/running) → agent; open
    // issues whose work+review passed → ready; open issues with an
    // assignee or a linked open PR → in progress; the rest of open issues
    // → open; everything closed (unmerged) → closed (issues closed BY a
    // merged PR are dropped from the closed column in the UI — the merged
    // PR already sits in the merged column)
    i.column =
      i.kind === 'pr'
        ? i.merged ? 'merged' : i.state === 'open' ? 'progress' : 'closed'
        : i.state === 'open'
          ? i.agent
            ? 'agent'
            : i.ready
              ? 'ready'
              : i.assignees.length || i.linked.some((l) => l.state === 'open')
                ? 'progress'
                : 'open'
          : 'closed';
    i.stale = i.state === 'open' && now - new Date(i.updated).getTime() > STALE_MS;
    delete i.body; // ref scan is done — keep the payload small
  }

  // milestones — progress computed from the items (the API's own counts
  // are unreliable about PRs)
  const ms = (milestones || []).map((m) => ({
    repo: full,
    id: m.id,
    title: m.title,
    deadline: m.deadline || null,
    total: 0,
    done: 0,
    open: 0,
  }));
  const msById = new Map(ms.map((m) => [m.id, m]));
  for (const i of list) {
    const m = i.milestone && msById.get(i.milestone.id);
    if (!m) continue;
    m.total++;
    if (i.kind === 'pr' ? i.merged : i.state === 'closed') m.done++;
    else m.open++;
  }
  for (const m of ms) m.pct = m.total ? Math.round((m.done / m.total) * 100) : 0;

  return { items: list, labels: (labels || []).map((l) => ({ repo: full, name: l.name, color: l.color })), milestones: ms };
}

export async function boardData() {
  if (cache.data && Date.now() - cache.at < TTL) return cache.data;
  if (!CFG.adminToken) throw new Error('ADMIN_TOKEN not set — cannot list Gitea repos (add it to 2pizzas in docker-compose.yml)');
  // /repos/search has no total_count — paginate until a short page, else a
  // >50-repo instance silently drops repos from the board/counts (same loop
  // as chat.mjs's repo listing)
  const repos = [];
  for (let page = 1; ; page++) {
    const rs = await apiGet(`/repos/search?limit=50&page=${page}`, { token: CFG.adminToken });
    const batch = rs.data || [];
    repos.push(...batch);
    if (batch.length < 50) break;
  }
  const results = await Promise.all(
    repos.map(async (r) => {
      try {
        return { board: await repoBoard(r.full_name) };
      } catch (e) {
        return { repo: r.full_name, err: e.message };
      }
    }),
  );
  const boards = results.filter((x) => x.board).map((x) => x.board);
  const errs = results.filter((x) => x.err).map((x) => `${x.repo}: ${x.err}`);
  const items = boards.flatMap((b) => b.items);
  // the board UI only consumes the assignee logins (the filter dropdown) —
  // no per-assignee workload is rendered, so don't compute it
  const assigneeLogins = new Set();
  for (const i of items) for (const a of i.assignees) assigneeLogins.add(a);
  const data = {
    at: new Date().toISOString(),
    repos: repos.map((r) => ({ repo: r.full_name, private: r.private })),
    items,
    labels: boards.flatMap((b) => b.labels),
    milestones: boards.flatMap((b) => b.milestones),
    assignees: [...assigneeLogins].sort((a, b) => a.localeCompare(b)).map((login) => ({ login })),
    counts: {
      open: items.filter((i) => i.column === 'open').length,
      progress: items.filter((i) => i.column === 'progress').length,
      agent: items.filter((i) => i.column === 'agent').length,
      ready: items.filter((i) => i.column === 'ready').length,
      merged: items.filter((i) => i.column === 'merged').length,
      // closed = unmerged closed items — issues closed by a merged PR are
      // redundant (their PR is in the merged column) and stay out of it
      closed: items.filter((i) => i.column === 'closed' && !i.closedByPull).length,
    },
    errs, // repos whose data fetch failed (token without access) — shown in the UI
  };
  cache = { at: Date.now(), data };
  return data;
}
