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

## Requirements

1. The board aggregates every repo on the Gitea instance (not only managed
   repos), read via the Gitea API with `ADMIN_TOKEN`.
2. Issues and PRs are grouped into a kanban of six columns: `open`,
   `progress`, `agent`, `ready`, `merged`, `closed`.
3. The column for an item reflects its live state: merged PRs are `merged`,
   open PRs are `progress`, issues with an active agent task are `agent`,
   issues whose work + review both passed are `ready`, assigned issues and
   issues with a linked open PR are `progress`, the rest are `open`, closed
   items are `closed`.
4. Issues closed *by* a merged PR are not double-counted in `closed`.
5. The board is filterable (repo / label / assignee / state / milestone) and
   sortable (age / priority / due), with milestone progress % and stale
   highlighting (open items untouched for 7+ days).
6. The page stays fast without hammering the Gitea API (short server-side
   cache).
7. A repo the token cannot read must not fail the whole board.
8. The API surface is `GET /api/board` (JSON) plus a `/board` route serving
   the SPA page.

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

## Design

- **`2pizzas/ui/board.mjs`** — the whole feature in one UI module: fetches
  every repo on the instance via the Gitea REST API (`ADMIN_TOKEN`),
  page-through the 50-per-page lists (issues, PRs, labels, milestones,
  assignees), computes column assignment + counts + milestone progress +
  staleness, and serves `GET /api/board` (30s in-memory TTL cache) and the
  `/board` SPA route. It works around Gitea 1.27's missing API fields (no
  `is_pr`/`head_branch`/`issue_refs` on the issues endpoint — PRs flagged by
  the `pull_request` boolean, head refs joined from `/pulls`, linked issues
  inferred from `#N` refs in PR bodies).
- **Data flow**: browser → `/board` (SPA shell) → `GET /api/board` → cached
  aggregate → JSON `{ items, labels, milestones, assignees, counts, errs }`.
- **Key decisions**: one module in the existing `ui/` router (not a new
  service — it reuses 2pizzas's Gitea client + token); server-side 30s cache
  (not client-side — the aggregation is the expensive part); read-only view
  (no write endpoints — the Gitea per-repo UI remains the editing surface).
- **Seams**: the `ui/` router in `2pizzas/server.mjs` (new route),
  `ADMIN_TOKEN` from `.env` (already used by `/android`).
- **Testing surface**: the Behavior contract maps to API-shape checks
  (response keys, column assignment, exclusion rule, `errs` behavior) and a
  page smoke (`/board` serves the SPA shell, `/api/board` returns counts).

## Task plan

1. `GET /api/board`: repo enumeration + page-through of issues/PRs/labels/
   milestones/assignees, with per-repo errors collected into `errs`.
2. Column assignment + `counts` per the Behavior contract (incl. the
   closed-by-PR exclusion and Gitea 1.27 field workarounds).
3. Filters, sort, milestone progress %, stale flagging (7-day threshold).
4. 30s response cache.
5. `/board` SPA route: kanban board UI with filters/sort/milestone panel.
6. Verify: `node --check 2pizzas/ui/board.mjs`, rebuild 2pizzas,
   `curl :3001/api/board | jq '.counts'`, the `/board` page renders.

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
