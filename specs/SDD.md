# Spec-Driven Development (SDD) — process + tools

How an agent turns a feature request into an approved, implementable spec.
This is the deterministic reference (no LLM in the gate): the per-feature
artifact is `specs/TEMPLATE.md`, the binding rules are `AGENT_RULES.md` §9.

The point of SDD here: a spec is a **contract**, written **before** any code,
that a human can approve and a reviewer / CI gate can check against. The agent
collects requirements, designs the approach, and plans the work **into the
spec** — so "implement" is a mechanical step, not a guess.

## The lifecycle

```
request → requirements → design → task plan → draft spec → APPROVE → implement → verify
```

1. **Requirements** — collect them by ASKING (use the pool below). No code yet.
2. **Design** — outline the technical architecture that satisfies them.
3. **Task plan** — break the work into ordered, verifiable tasks.
4. **Draft the spec** — fill `specs/TEMPLATE.md` (one file per feature:
   `specs/<issue#>-<slug>.md`). Status: `draft`.
5. **Approve** — a human confirms the spec and every Open question is resolved.
   Status: `approved`. **Do not implement until approved.**
6. **Implement** — build to the Behavior contract; in TDD it becomes the tests.
   Status: `implemented` when merged.
7. **Verify** — `./check.sh` green; the Behavior contract holds.

## Step 1 — Collect requirements (ask, use the pool)

Do not guess. **Ask.** In **chat**, ask the user directly (one tight batch at a
time, a few questions per turn). In a **task**, you cannot ask — so state the
assumptions you are making and flag each as an **Open question** for the user
to confirm before approval.

Draw questions from this **pool** — cover every area that applies, and write
why you skipped one:

- **Who / what** — who uses it, the job it does, the one-line "done" state.
- **Inputs & outputs** — what goes in, what comes out, in what form (API shape,
  file format, UI).
- **Existing behavior** — what must keep working; what this replaces.
- **Data** — what is stored, where, who owns it; migration / backfill needed.
- **Integration** — which existing modules / endpoints / services it touches,
  and the seams (imports, DB tables, env vars).
- **Non-functional** — performance, limits, permissions / security, failure
  modes.
- **Edge cases** — empty / missing data, concurrency, oversized input,
  retries, stale state, denials.
- **Constraints** — what must NOT change; tech / dependency limits; deadline.
- **Non-goals** — what is explicitly out of scope (the scope fence).

Record each answer as a numbered **Requirement** in the spec. An unanswered
question that would change the design is an **Open question** — it blocks
`approved`.

## Step 2 — Outline the technical architecture

Answer these in the spec's **Design** section (a design, not a code spec — no
full implementations):

- **Components** — the modules / files / endpoints that change or are new, and
  each one's responsibility.
- **Data flow** — how a request moves through the change: who calls whom, what
  is persisted, what is returned.
- **Key decisions** — the 2–4 choices that matter, one line each, plus the one
  rejected alternative (e.g. "a sqlite table, not a new service").
- **Seams** — the existing code it plugs into (function / file, DB table, env
  var).
- **Testing surface** — where the Behavior contract becomes tests.

## Step 3 — Plan the tasks

Break the work into **ordered, verifiable** tasks for the implementer. Each
maps to a commit and, in TDD, to a test:

1. …
2. …

A good plan: each task is small and independently checkable, ordered so an
early task unblocks the later ones, and the **last task is verify**
(`./check.sh` + the Behavior contract).

## Writing a spec from a request

Given a natural-language request:
1. Run the pool (Step 1) — ask, or assume-and-flag; record the requirements.
2. Sketch the design (Step 2).
3. List the tasks (Step 3).
4. Fill `specs/TEMPLATE.md` in order; set **Status: draft**.
5. Post it for approval — chat: in the body of the issue you create (or a PR to
   `specs/`); task: a PR to `specs/`.

A spec is **approved** when every section is filled, the Behavior contract is
testable, and there are no Open questions.

## SDD vs TDD

- **SDD** is about the *artifact and the gate*: requirements → design → plan →
  approved spec → implement.
- **TDD** is about the *implementation discipline*: for a behavior change, the
  Behavior contract becomes a **failing test first**, then the code
  (`AGENT_RULES.md` §10). A `feat` spec's Behavior contract is the test suite
  you write first.

They compose: SDD decides *what* and *why*; TDD proves *it works*.
