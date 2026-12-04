# Agent Rules

Constraints, not suggestions. Follow them exactly.

## 1. Issue naming

Format: `<type>: <imperative short description>`

- Types: `feat`, `fix`, `chore`, `docs`, `refactor`, `test`
- Description: imperative mood, max ~60 chars.

Examples:
- `feat: add kanban board with 4 columns`
- `fix: board column overflow on mobile`
- `chore: update gitea to 1.27`

## 2. Branch naming

Format: `issue/<N>-<kebab-short-description>`

- `N` = the issue number.
- Description: 2–5 words, kebab-case, derived from the issue title.
- Feature PRs base on `develop` (2pizzas auto-creates it from the current
  `main` head in every managed repo, and auto-merges reviewed + CI-green
  PRs into it). `main` is the release branch — never a feature target.

Examples:
- `issue/34-kanban-board-layout`
- `issue/41-fix-mobile-overflow`

`release/*` branches are bot/human-only — work agents never create, push to,
or rebase against them.

## 3. One branch per issue (default)

- Working on issue #N: work only on the single branch `issue/<N>-*` for that issue.
- If an open PR already references the issue, push to THAT branch — do not create a new one.
- Multiple branches for one issue only if the issue description or a user comment explicitly requests it (e.g. "split this into two PRs").

## 4. PR title and body

- Title: `issue/<N>: <issue title>`
- Body: must contain `Closes #<N>` (or `Fixes #<N>`).

## 5. Commit messages

- Imperative mood, reference the issue: `fix: correct overflow in board (issue/34)`
- One logical change per commit. Do not mix unrelated changes.

## 6. Scope discipline

- Only make changes the issue/request asks for.
- Unrelated issues you notice: mention them in your reply comment — do NOT fix them in the same branch/PR.
- Do not reformat, rename, or "improve" code outside the requested change.

## 7. No force-push (except rebasing own work)

- `--force-with-lease` only when rebasing your own commits on top of updated develop.
- Never force-push a branch that another agent or human has pushed to.

## 8. Stay on the current develop head

- Before you start, and again right before pushing, verify your branch is based on the current `develop` head: `git fetch origin develop` then `git merge-base --is-ancestor origin/develop HEAD`.
- If `develop` has advanced (the check fails), resync: `git rebase origin/develop` and resolve any conflicts.
- Push with `--force-with-lease` after rebasing (allowed for your own commits — see rule 7).
- Keep the branch mergeable at all times; never leave a stale branch that will conflict at merge time.
- `main` moves only via release PRs (human-merged) — do not open feature PRs against it and never push to it directly.

## 9. Spec-driven development (SDD)

A `feat` issue requires a spec in `specs/` — `specs/<issue#>-<slug>.md`,
started from `specs/TEMPLATE.md`. Follow the SDD process in `specs/SDD.md` —
do not jump to code:

1. **Collect requirements** — ask, don't assume (use the question pool in
   `specs/SDD.md`). In chat, ask the user; in a task, state your assumptions
   as Open questions.
2. **Design** — outline the technical architecture (components, data flow,
   key decisions, seams) in the spec.
3. **Plan** — break the work into ordered, verifiable tasks in the spec.
4. **Draft** — fill the template; `Status: draft`.
5. **Approve** — get the spec approved (every Open question resolved).
6. **Implement** — only after approval; build to the Behavior contract and
   keep `Status` in sync as the work lands.

If no spec exists for a `feat` issue, draft one (PR to `specs/`) and implement
only **after** it is `approved` (the spec's `Status` field). A `fix:` issue may
skip a full spec — a one-paragraph spec in the issue body suffices. The spec's
**Behavior contract** is the acceptance checklist; in TDD it becomes the tests
(see §10).

## 10. Test-driven development (TDD)

- Behavior change → write the **failing test first**, then the implementation.
- Every PR that adds or changes behavior adds or extends a test (zero-dep
  `node:test` — `*.test.mjs` files, run by `check.sh` via `node --test`).
- A behavior PR with no test is incomplete.

## 11. Workflow selection

Which of §9 (SDD) / §10 (TDD) applies to a piece of work is **user-chosen**,
determined by two sources in this precedence (highest first):

1. **The issue's `Workflow` field** — set from `.gitea/ISSUE_TEMPLATE.md`
   (`sdd` / `tdd`). An explicit per-issue pick always wins.
2. **The repo default in `WORKFLOW.md`** — `workflow: sdd | tdd | mixed` at
   the repo root, the fallback when the issue picks nothing.

`mixed` means both: `feat` work goes SDD (spec approved before code, §9), and
any behavior change goes TDD (failing test first, §10). If neither source
names a workflow, the chat supervisor proposes one from repo maturity (fresh
→ SDD, mature → TDD) and the user confirms before implementation. Implement
per the selected workflow — do not pick one silently.
