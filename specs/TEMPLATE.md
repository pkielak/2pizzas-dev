# <Feature title>

One spec per feature. File name: `specs/<issue#>-<slug>.md` (the issue that
owns the feature). Fill in every section, in this order — this file is the
artifact of the SDD process in `specs/SDD.md` (requirements → design → task
plan → approve → implement). Keep the Behavior contract testable — each
criterion should map to a check a human (or the CI gate) can verify without
reading the implementation.

## Problem

What is broken, missing, or painful, and for whom? 2–4 sentences of
context, not a proposed solution.

## Requirements

What the feature must do, gathered by ASKING (the pool in `specs/SDD.md`), not
assumed. Numbered. Mix functional ("it does X") and non-functional ("it does X
within Y"). Each is a fact the design must satisfy — not a goal and not an
implementation detail.

1. …
2. …

## Goals

What this feature must achieve. Bullet list. Each goal is verifiable on its
own.

## Non-goals

What this feature explicitly does NOT do. Prevents scope creep — list the
things a reader might assume are in scope that are not.

## Behavior contract

Testable acceptance criteria. Numbered list. Each item is a concrete,
checkable statement of observable behavior (input → output / state). In a
TDD workflow these become the tests; in a review they are the checklist.

1. …
2. …

## Design

The technical architecture that satisfies the Requirements (see `specs/SDD.md`
Step 2): the components / files / endpoints that change or are new and their
responsibilities; the data flow; the 2–4 key decisions (and the one rejected
alternative); the seams it plugs into; and where the Behavior contract becomes
tests. A design, not a code spec — no full implementations.

## Task plan

Ordered, verifiable tasks for the implementer (see `specs/SDD.md` Step 3).
Each maps to a commit and, in TDD, to a test. Small, independently checkable,
ordered so an early task unblocks the later ones; the last task is verify
(`./check.sh` + the Behavior contract).

1. …
2. …

## Edge cases

Inputs, states, and failure modes at the boundaries: empty/missing data,
concurrency, permission denials, oversized input, retries, stale state.
State the expected behavior for each.

## Open questions

Unresolved decisions. Each must be resolved (and removed) before the status
moves to `approved`. If there are none, write "None."

## Status

Allowed values, in lifecycle order: `draft` → `approved` → `implemented` →
`superseded`.

- `draft` — being written, not ready for review.
- `approved` — agreed, safe to implement.
- `implemented` — built and merged; the Behavior contract holds.
- `superseded` — replaced by a newer spec (link it here).

Status: draft
