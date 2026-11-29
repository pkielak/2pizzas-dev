# Workflow selection (WORKFLOW.md + issue field + proposal logic)

One spec per feature. File name: `specs/<issue#>-<slug>.md` (the issue that
owns the feature). Fill in every section, in this order — this file is the
artifact of the SDD process in `specs/SDD.md` (requirements → design → task
plan → approve → implement). Keep the Behavior contract testable — each
criterion should map to a check a human (or the CI gate) can verify without
reading the implementation.

## Problem

The repo now has both SDD (specs/ + AGENT_RULES §9) and TDD (node --test +
check.sh + AGENT_RULES §10) as first-class workflows, but there is **no way
to declare which one applies** to a given piece of work. An agent picking up
a `feat` issue has to guess: is this a spec-first feature or a test-first
change? The choice is currently implicit and inconsistent. We need a
deterministic, user-overridable way to say "this repo / this issue works
this way", and the chat supervisor needs to *propose* the right default
based on project maturity.

## Requirements

1. A repo-level default: a `WORKFLOW.md` at the repo root declares
   `workflow: sdd | tdd | mixed`. Agents read it as the default for new work
   in that repo.
2. A per-issue override: the Gitea issue template (`.gitea/ISSUE_TEMPLATE.md`)
   carries a "Workflow" field for `sdd` / `tdd`. Precedence: **issue
   selection > repo default**.
3. A proposal point: when a feature is requested in chat (or a new issue is
   drafted), the agent proposes a workflow based on repo state — fresh
   (no tests / no `specs/`) → SDD, mature (tests + CI gate present) → TDD —
   and states it in the issue it creates/drafts. The user confirms or
   changes it before implementation starts.
4. `AGENT_RULES.md` ties the selection to the existing rules: SDD → spec
   approved before code (existing §9); TDD → failing test committed first,
   then implementation (existing §10).
5. Scope fence: prompt guidance only. No new 2pizzas endpoints, no code that
   parses `WORKFLOW.md` at runtime, no chat UI changes.

## Goals

- `WORKFLOW.md` exists at the repo root declaring this repo's default
  workflow.
- `.gitea/ISSUE_TEMPLATE.md` exists with a Workflow field.
- The chat supervisor prompt proposes a workflow (fresh→SDD, mature→TDD) and
  records the choice in the issue.
- The agent task prompt implements per the selected workflow (issue field
  first, then `WORKFLOW.md`).
- `AGENT_RULES.md` has a workflow-selection section referencing §9/§10.
- The prompt changes are pinned by `node --test` tests in `2pizzas/test/`.

## Non-goals

- No runtime parser for `WORKFLOW.md` in 2pizzas (agents read it from the
  clone; there is no code that reads it).
- No new 2pizzas endpoints, no new chat UI, no changes to the SDD/TDD gates
  themselves (those are phases 1–5, already merged).
- No coverage tooling (explicitly out of scope in the umbrella).
- No forced workflow — the selection is user-chosen; the agent only
  *proposes*.

## Behavior contract

1. `WORKFLOW.md` exists at the repo root and contains a line matching
   `workflow: (sdd|tdd|mixed)`. For this repo the value is `mixed` (it has
   tests + CI gate AND uses SDD for features — mature, and both apply).
2. `.gitea/ISSUE_TEMPLATE.md` exists and contains a `## Workflow` section
   offering `sdd` / `tdd` (checkboxes) plus a note that the issue choice
   overrides the repo default in `WORKFLOW.md`.
3. `chatSystemPrompt()` contains workflow-selection guidance: it proposes
   **SDD for a fresh repo** (no tests / no specs/) and **TDD for a mature
   repo** (tests + CI present), states the proposed workflow in the issue it
   drafts, and requires the user to confirm/override before implementation.
4. `commentPrompt()` (the agent task prompt) tells the agent to implement per
   the **selected** workflow: read the issue's Workflow field first, then
   `WORKFLOW.md` as the repo default; SDD → spec approved before code, TDD →
   failing test first.
5. `AGENT_RULES.md` has a workflow-selection rule (a new section) stating the
   precedence (issue > `WORKFLOW.md` default) and mapping each choice to §9
   (SDD) / §10 (TDD).
6. `2pizzas/test/` has `node:test` tests asserting items 3 and 4 (the prompt
   strings carry the workflow-selection guidance).
7. `./check.sh` is green (node --test passes, spec gate passes).

## Design

**Components**

- `WORKFLOW.md` (new, repo root) — a short markdown file whose only load-
  bearing line is `workflow: mixed`. Human-readable; agents read it from a
  clone. No tooling parses it.
- `.gitea/ISSUE_TEMPLATE.md` (new) — Gitea's issue template. Adds a
  `## Workflow` section with `- [ ] sdd` / `- [ ] tdd` checkboxes and a
  precedence note. Gitea surfaces this as the pre-filled issue body.
- `2pizzas/prompts.mjs` — two prompt functions gain workflow-selection text:
  - `chatSystemPrompt()`: a "Workflow selection" subsection — propose SDD for
    a fresh repo, TDD for a mature one, record it in the issue, let the user
    confirm/override before delegating.
  - `commentPrompt()`: a short directive in the issue guide — implement per
    the selected workflow (issue field > `WORKFLOW.md`), SDD→spec-then-code,
    TDD→test-then-code.
- `AGENT_RULES.md` — new §11 "Workflow selection" tying the two sources
  (issue field, `WORKFLOW.md`) to §9/§10.
- `2pizzas/test/workflow-prompt.test.mjs` (new) — node:test assertions on the
  two prompt functions (same style as `chat-prompt.test.mjs`).
- `specs/42-workflow-selection.md` (this file).

**Data flow** — no runtime path. `WORKFLOW.md` + the issue field are *inputs
to the agent's reasoning*, read from the clone / issue body. The prompts
teach the agent the precedence; nothing in 2pizzas parses these files.

**Key decisions**

- **`mixed` for this repo's default**, not `tdd` alone: the repo is mature
  (tests + CI + `specs/`) and uses both — SDD for features, TDD for
  behavior changes. `mixed` is the honest value and matches §9/§10.
  Rejected alternative: hard-coding `tdd` — it would understate the spec-
  first discipline this repo just adopted.
- **Prompt guidance, not code.** The selection is advisory text in the
  prompts; agents read `WORKFLOW.md`/the issue themselves. Rejected
  alternative: a 2pizzas endpoint that reads `WORKFLOW.md` — over-engineered
  for the scope and adds a parse path to maintain.
- **`node:test` tests pin the prompt strings** (the prompt module is
  side-effect-free, so it's testable without a live chat) — consistent with
  `chat-prompt.test.mjs` and the repo's zero-dep policy.

**Seams** — `prompts.mjs` is imported by `chat.mjs` (chatSystemPrompt) and
`queue.mjs`/`tasks.mjs` (commentPrompt). The edits are additive text to
existing template literals; no signature changes.

**Testing surface** — `2pizzas/test/workflow-prompt.test.mjs` asserts the
workflow-selection phrases appear in `chatSystemPrompt()` and
`commentPrompt()`; `specs/validate.mjs` validates this spec.

## Task plan

1. Draft this spec (`specs/42-workflow-selection.md`); Status: approved
   (requirements are fully specified by the umbrella issue #42).
2. Add failing `node:test` tests for the workflow-selection prompt text
   (`2pizzas/test/workflow-prompt.test.mjs`).
3. Add `WORKFLOW.md` (repo default: `mixed`).
4. Add `.gitea/ISSUE_TEMPLATE.md` (Workflow field).
5. Extend `prompts.mjs`: `chatSystemPrompt()` (propose fresh→SDD / mature→
   TDD, record in issue, user confirms) and `commentPrompt()` (implement per
   selection, issue > WORKFLOW.md).
6. Add `AGENT_RULES.md` §11 (workflow selection: precedence + §9/§10 mapping).
7. Verify: `./check.sh` green (node --test + spec gate), rebase on main,
   push, open PR.

## Edge cases

- **Issue field present but repo default differs** — the issue field wins
  (documented precedence). An agent reading only `WORKFLOW.md` would be
  wrong; the prompt says to read the issue first.
- **No `WORKFLOW.md` and no issue field** — fall back to the maturity-
  based proposal (the chat supervisor's default heuristic). `WORKFLOW.md`
  is a convenience default, not a requirement.
- **`mixed` value** — means "use both": features go SDD (spec first),
  behavior changes go TDD (test first). The agent applies §9 to `feat` and
  §10 to any behavior change, exactly as it already does.
- **Template checkboxes unchecked** — an unchecked/absent Workflow field is
  treated as "no per-issue override" (repo default applies), not as an
  error.

## Open questions

None.

## Status

Allowed values, in lifecycle order: `draft` → `approved` → `implemented` →
`superseded`.

- `draft` — being written, not ready for review.
- `approved` — agreed, safe to implement.
- `implemented` — built and merged; the Behavior contract holds.
- `superseded` — replaced by a newer spec (link it here).

Status: approved
