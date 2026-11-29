# Workflow

Default development workflow for NEW work in this repo. An agent reads this
line as the repo-level default for any issue that does not pick its own.

    workflow: mixed

Values:

- `sdd` — spec-first: draft + approve a spec in `specs/` before code
  (`AGENT_RULES.md` §9).
- `tdd` — test-first: a failing test is committed before the implementation
  (`AGENT_RULES.md` §10).
- `mixed` — both: features go SDD (spec approved before code), behavior
  changes go TDD (failing test first). This is this repo's default.

**Precedence:** a per-issue `Workflow` field (set in the issue body from
`.gitea/ISSUE_TEMPLATE.md`) OVERRIDES this repo default. Issue selection >
`WORKFLOW.md`.
