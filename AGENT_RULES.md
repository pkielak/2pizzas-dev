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

Examples:
- `issue/34-kanban-board-layout`
- `issue/41-fix-mobile-overflow`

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

- `--force-with-lease` only when rebasing your own commits on top of updated main.
- Never force-push a branch that another agent or human has pushed to.

## 8. Stay on the current main head

- Before you start, and again right before pushing, verify your branch is based on the current `main` head: `git fetch origin main` then `git merge-base --is-ancestor origin/main HEAD`.
- If `main` has advanced (the check fails), resync: `git rebase origin/main` and resolve any conflicts.
- Push with `--force-with-lease` after rebasing (allowed for your own commits — see rule 7).
- Keep the branch mergeable at all times; never leave a stale branch that will conflict at merge time.
