# git-flow develop/release branching with auto-merge and pre-loaded agent context

One spec per feature. File name: `specs/<issue#>-<slug>.md` (the issue that
owns the feature). Fill in every section, in this order — this file is the
artifact of the SDD process in `specs/SDD.md` (requirements → design → task
plan → approve → implement). Keep the Behavior contract testable — each
criterion should map to a check a human (or the CI gate) can verify without
reading the implementation.

## Problem

The last merge round (platform-fall) was cumbersome: agents spent time on
avoidable friction and review rounds dragged. Today every feature PR targets
`main` directly (`AGENT_RULES.md` §2–4, §8), there is no integration branch
and no release cycle, and agents burn tokens discovering their own context
(repo, PR head branch, diff) at the start of every task (`2pizzas/prompts.mjs`
+ bootstrap in `2pizzas/tasks.mjs` do a full clone and only pass the issue
body).

## Requirements

1. Feature PRs created by agents base on `develop`; `develop` is auto-created
   in every managed repo (from current `main` head) when missing. Existing
   open PRs targeting `main` are left untouched — the change applies to new
   work only.
2. **Auto-merge**: when the review verdict is `pass` AND the CI gate
   (`check.sh` via Gitea PR statuses on the head SHA) is green, 2pizzas
   auto-merges the feature PR into `develop`; the linked issue is closed via
   the PR's `Closes #N`.
3. The review chain stays as-is: single review agent, `fail` → rework,
   `REVIEW_MAX_ROUNDS` cap (default 3). No review tiers.
4. **Release cut (manual)**: an operator can trigger a release for a repo
   with a version; 2pizzas creates a `release/vX.Y` branch from `develop`
   head + a PR into `main` containing a release summary. The PR is reviewed
   and merged **by a human**; 2pizzas creates tag `vX.Y` on the merged
   commit.
5. **Release cut (milestone mode)**: per-repo release mode
   (`managed_repos` config, default `manual`). In `milestone` mode, when all
   issues+PRs of a milestone are closed/merged, 2pizzas auto-creates the
   release PR (version derived from the milestone title). Idempotent — never
   fires twice for the same milestone.
6. **Context pre-loading**: agent task prompts include, up front: the repo
   full name, the base branch, the issue/PR body, the PR diff (truncated to
   a cap with a note when exceeded, falling back to a changed-file list),
   and — for rework tasks — the full review comment.
7. `./check.sh` stays green; existing behavior preserved (no-action
   enforcement, review-body/verdict markers, failure policy, loop
   prevention).

## Goals

- A deterministic `develop → release → main` pipeline with exactly one human
  gate (the release merge into `main`).
- Feature PRs land in `develop` automatically once reviewed + green — no
  manual merge clicks per feature.
- Agents start every task already knowing repo, branch, and diff — no
  discovery tokens.
- Release triggering flexible per project (manual cut or milestone-driven).

## Non-goals

- Review-agent tiers (dropped — auto-merge into `develop` removes the pain
  that motivated them).
- Shallow-clone / clone-depth changes.
- Hotfix branch type.
- Rebasing existing open PRs onto `develop`.
- 2pizzas merging anything directly into `main` (release PRs are always
  human-merged).

## Fix / hotfix workflow

There is **no dedicated hotfix branch type** (a non-goal above). A `fix:` takes
the **same path as a feature**:

- Base the fix PR on `develop` → single review agent → CI gate → 2pizzas
  **auto-merges it into `develop`** (via the Gitea API, squash).
- To get the fix onto `main`, the operator **cuts a release** (manual mode):
  `release/vX.Y` from `develop` → PR into `main` → **a human merges** → 2pizzas
  tags `vX.Y`. So an urgent fix lands on `develop` first, then a release cut
  promotes it to `main`. There is **no fast-path that bypasses `develop`**, and
  `release/*` branches are bot/human-only (work agents never touch them).
- If a true urgent hot-fix that must reach `main` *without* a release cut is
  wanted, that is a **new requirement** (a separate hotfix branch type), not in
  this spec.

## Behavior contract

1. A managed repo without `develop` has it after 2pizzas startup, at current
   `main` head.
2. Agent-created feature PRs have base ref `develop`.
3. Given a PR whose head SHA has all required statuses green and whose
   latest review verdict is `pass`, the PR is auto-merged into `develop` and
   the linked issue is closed.
4. Given review `pass` but CI red / unknown / timed-out: no merge; a status
   comment is posted on the PR; a human can merge manually.
5. `POST /api/repos/:owner/:name/release` with a version creates the
   `release/vX.Y` branch at `develop` head + a PR into `main` with a release
   summary; after that PR is merged, tag `vX.Y` exists on the merged commit.
6. In `milestone` mode: a milestone whose issues+PRs are all closed/merged
   produces exactly one auto-created release PR (version from the milestone
   title); a completed milestone never re-triggers.
7. Work/rework/review task prompts contain the repo name, base branch, and
   the PR diff (or changed-file list when over the cap); rework prompts
   contain the full review comment.
8. Existing open PRs targeting `main` are not modified by the new code.
9. `./check.sh` passes; new logic has `node:test` unit tests.

## Design

**Components**
- `2pizzas/repos.mjs` — ensure `develop` exists at startup + on
  self-enrollment; new `release_mode` column (`manual` | `milestone`,
  default `manual`) on `managed_repos`.
- `2pizzas/prompts.mjs` — context header (repo, base branch) + inlined PR
  diff (cap ~2000 lines; changed-file list fallback) in `commentPrompt` /
  `agentReviewPrompt` / `reworkPrompt`; PR-creation guide bases on
  `develop`; `reworkPrompt` carries the full review comment.
- `2pizzas/tasks.mjs` — `afterTask()`: on review `pass`, query Gitea PR
  statuses for the head SHA (poll with timeout), merge the PR via API into
  `develop`, post a merge comment. PR diff fetched server-side (Gitea API)
  for prompt inlining.
- `2pizzas/server.mjs` — `POST /api/repos/:owner/:name/release` (+ button on
  `/repos`); release-PR-merged watcher that creates the tag;
  milestone-completion poller for `milestone` mode.
- `AGENT_RULES.md` §2–4, §8 — base branch becomes `develop`; rebase against
  `develop`; release branches are bot/human-only.

**Key decisions**
- CI gate read via Gitea statuses API (not actions-runs parsing) —
  deterministic and repo-agnostic.
- Release PRs are bot-created but **human-merged** — the human gate on
  `main` is preserved; bot tags after merge.
- Per-repo `release_mode` in `managed_repos` — flexibility per project
  (milestone vs manual), no global flag.
- Diff inlining capped with changed-file fallback — token-bounded context.

**Rejected alternative**: tiered review agents (more/less capable reviewers
per PR) — dropped per owner decision; the auto-merge into `develop` removes
the review friction that motivated tiers. Shallow clones — deferred.

**Testing surface**: `2pizzas/test/` — prompt building (context header, diff
truncation/fallback), auto-merge decision (status × verdict matrix), release
PR body + tag flow, milestone-completion detection.

## Task plan

1. Land this spec in `specs/54-git-flow-release.md` (Status → `approved` on
   user approval).
2. `develop` bootstrap + `release_mode` config (`repos.mjs`) + tests.
3. Rules + prompts: base `develop`, context pre-loading (`prompts.mjs`,
   `AGENT_RULES.md`) + tests.
4. Auto-merge on review `pass` + CI green (`tasks.mjs`) + tests.
5. Release cut: API endpoint + UI button + tag-on-merge + milestone auto-cut
   (`server.mjs`) + tests.
6. Verify: `./check.sh` green + Behavior contract holds.

## Edge cases

- `develop` creation fails (permissions) → log, repo continues `main`-based
  until it exists; no crash loop.
- Statuses API empty (repo without CI workflows) → treated as green for
  auto-merge.
- Auto-merge API fails (conflict) → status comment posted for a human; task
  stays success (review passed).
- `release/vX.Y` branch already exists → not recreated; comment points at
  the existing one.
- Release PR into `main` where `main` advanced (legacy main-based PRs
  merged) → human resolves conflicts on the release PR.
- Milestone containing legacy main-based PRs → counts as complete only when
  merged.
- Diff over the cap → changed-file list + note, never a silent truncation.
- Rework round re-review → auto-merge acts on the LATEST round's verdict
  only.

## Open questions

All resolved (owner confirmation, 2026-12-03):

1. Auto-merge merge style: **squash** merge into `develop`.
2. CI wait timeout: **30 min**, then "CI unknown" comment and no merge.
3. Milestone → version: the milestone title **IS** the version string
   (e.g. `v1.2`); if unparseable, slug of the milestone name.

## Status

Allowed values, in lifecycle order: `draft` → `approved` → `implemented` →
`superseded`.

- `draft` — being written, not ready for review.
- `approved` — agreed, safe to implement.
- `implemented` — built and merged; the Behavior contract holds.
- `superseded` — replaced by a newer spec (link it here).

Status: approved
