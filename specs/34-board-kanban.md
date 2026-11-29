# Cross-repo issue/PR kanban board (`/board`)

Spec for the live `/board` page — a cross-repo kanban view of every issue and
pull request on the Gitea instance, served by `2pizzas/ui/board.mjs`
(`GET /api/board`).

## Problem

Issues and PRs are scattered across many repos with no single place to see
what is open, what is being worked, what is waiting on a human, and what is
done. A developer checking status today has to open each repo's issue list in
turn. There was no at-a-glance pipeline view, no staleness signal, and no
milestone progress.

## Goals

- One board aggregating every repo on the instance (not just managed repos).
- A kanban with six columns: `open`, `progress`, `agent`, `ready`, `merged`,
  `closed`.
- Live data from the Gitea API via `ADMIN_TOKEN`, with a short cache so the
  page stays fast without hammering the API.
- Filters (repo / label / assignee / state / milestone) and sort
  (age / priority / due).
- Milestone progress computed from the items themselves.
- Stale highlighting for open items that have not moved recently.

## Non-goals

- No writing back to Gitea from the board (read-only view).
- No per-item detail editing; items link out to Gitea.
- Not a replacement for the per-repo Gitea UI — it is a cross-repo rollup.

## Behavior contract

1. `GET /api/board` returns `{ items, labels, milestones, assignees, counts }`
   where `counts` has one key per column (`open`, `progress`, `agent`,
   `ready`, `merged`, `closed`).
2. Column assignment:
   - a merged PR → `merged`; an open PR → `progress`; a closed (unmerged)
     PR → `closed`.
   - an open issue with an active agent task (queued/running) → `agent`;
   - an open issue whose work + review both passed → `ready`;
   - an open issue with an assignee or a linked open PR → `progress`;
   - any other open issue → `open`;
   - any closed issue → `closed`.
3. An issue closed *by* a merged PR is excluded from the `closed` column
   (the merged PR already represents it in `merged`); `counts.closed`
   reflects that exclusion.
4. An open item is flagged `stale` when its `updated` time is older than the
   stale threshold (7 days).
5. The response is cached for a short TTL (30s) so repeated page loads do not
   re-fetch every repo on every request.
6. A repo the token cannot read is skipped and reported in `errs`, not
   allowed to fail the whole board.
7. The board tolerates Gitea 1.27's missing fields: PRs are detected via the
   `pull_request` boolean, head refs come from `/pulls`, and linked issues
   are inferred from `#N` references in PR bodies.

## Edge cases

- Empty instance (no repos): the board returns empty `items` and zero counts,
  not an error.
- A repo with > 50 issues/labels/milestones: lists are page-through, capped,
  so the API's 50-per-page limit does not truncate the board.
- A PR with no linked issue: it stands alone in `progress`/`merged`; no
  linked-issue lookup is required.
- A milestone with no items: progress renders as 0%, not a divide-by-zero.
- `ADMIN_TOKEN` lacking read on a repo: that repo lands in `errs`, the rest of
  the board still renders.

## Open questions

None.

## Status

Allowed values, in lifecycle order: `draft` → `approved` → `implemented` →
`superseded`.

Status: implemented
