// ── agent prompts ────────────────────────────────────────────────────────────

// ── context pre-loading (issue #54) ─────────────────────────────────────────
// The task prompt carries the repo, the base branch, and the PR diff UP
// FRONT — the agent starts already knowing its context (no discovery
// tokens). The diff is token-bounded: over the cap it falls back to a changed-file
// list + a note (never a silent truncation).
export const DIFF_CAP_LINES = 2000;

export function formatPrDiff(diff) {
  if (typeof diff !== 'string' || !diff.trim()) return '';
  const lines = diff.split('\n');
  if (lines.length <= DIFF_CAP_LINES) return diff.replace(/\n+$/, '');
  const files = [...new Set([...diff.matchAll(/^diff --git a\/\S+ b\/\S+/gm)]
    .map((m) => m[0].split(' ')[2].slice(2)))];
  const list = files.length
    ? `Changed files:\n${files.map((f) => `- ${f}`).join('\n')}`
    : 'Changed file list unavailable.';
  return `… diff too large (${lines.length} lines > ${DIFF_CAP_LINES} cap) — changed files only:\n${list}`;
}

// ctx = { repo, base, pr?, diff? } — the header every task prompt carries
export function contextHeader(ctx) {
  if (!ctx) return '';
  const lines = [`Repo: ${ctx.repo}`, `Base branch: ${ctx.base}`];
  if (ctx.pr) lines.push(`PR: #${ctx.pr}`);
  if (ctx.diff) lines.push(`PR diff:\n${ctx.diff}`);
  return `CONTEXT (pre-loaded — use it, do not rediscover):\n${lines.join('\n')}\n`;
}

export function stripMention(body, agent) {
  return body.replace(new RegExp(`@${agent}[ \\t]*`, 'g'), '').trim();
}

export function commentPrompt({ issue, title, body, isPull, request, ctx }) {
  const base = ctx?.base || 'develop';
  const guide = isPull
    ? `The comment is on PULL REQUEST #${issue}.
Find its head branch: curl -s -H 'Authorization: token $AGENT_TOKEN' $GITEA_API/repos/$GITEA_REPO/pulls/${issue} | jq -r .head.ref
Then: git fetch origin pull/${issue}/head && git checkout FETCH_HEAD
Before pushing, keep the branch on the current ${base} head: git fetch origin ${base}; if ${base} has advanced, git rebase origin/${base}, resolve any conflicts, then push with --force-with-lease (rule 8 in AGENT_RULES.md).
Make the requested changes, commit, and push to that head branch (use --force-with-lease only if you had to rebase).`
    : `The comment is on ISSUE #${issue} (not a PR).
If your work produces commits, push a branch and open a PR from it:
POST $GITEA_API/repos/$GITEA_REPO/pulls with JSON {"title": ..., "head": "<branch>", "base": "${base}"} (Authorization: token $AGENT_TOKEN).
Follow the naming and branch rules in AGENT_RULES.md (branch issue/<N>-<desc>; if an open PR already references this issue, push to its head branch — one branch per issue); PR title 'issue/<N>: <issue title>', body contains Closes #<N>.
Implement per the SELECTED workflow (AGENT_RULES.md §11): read the issue's Workflow field first, then the repo default in WORKFLOW.md (precedence: issue selection > WORKFLOW.md). SDD → draft + get the spec approved in specs/ BEFORE writing code; TDD → commit a failing test first, then the implementation.`;
  return `Issue/PR: #${issue} — ${title}
Issue body:
${body}
${contextHeader(ctx)}
User request: ${request}
${guide}

SCOPE-CREEP FLAG: if the user's request is feature creep — extra features beyond
what the issue/PR is about ("while you're at it, also add X") — add a line
  <!-- scope-creep -->
to /tmp/reply.md before posting it: it bumps the /funky feature-creep counter.
One flag per creep, and only for genuine creep.

REQUIRED FINISH — the task is marked FAILED and an error note is posted on the issue
if none of the following happens, so do not end without it:
1. Push your commits (and open a PR if the guide above says so).
2. Write a short reply (what you did, plus any PR/branch name) to /tmp/reply.md and post it:
   bash .2pizzas/post-comment.sh ${issue} /tmp/reply.md
`;
}

export function reviewPrompt({ issue, request, cpath, line, ctx }) {
  return `A reviewer left an inline comment in PR #${issue}${cpath ? ` on ${cpath}` : ''}${line ? ` at line ${line}` : ''}:
${request}
${contextHeader(ctx)}
Find the PR head branch: curl -s -H 'Authorization: token $AGENT_TOKEN' $GITEA_API/repos/$GITEA_REPO/pulls/${issue} | jq -r .head.ref
Then: git fetch origin pull/${issue}/head && git checkout FETCH_HEAD
Address the review comment: make the changes, commit, and push to the head branch.

REQUIRED FINISH — the task is marked FAILED and an error note is posted on the issue
if you finish without pushing commits AND without posting this reply:
write a short reply (what you changed) to /tmp/reply.md and post it:
bash .2pizzas/post-comment.sh ${issue} /tmp/reply.md`;
}

// agent-review: the reviewer is READ-ONLY — its clone uses the read-only
// token and it never receives the write token, so it cannot push OR post.
// It writes the review to /tmp/reply.md; the bootstrap echoes the file into
// the task log between [2pizzas] review-body-* markers and 2pizzas posts the
// comment itself (afterTask) + parses the verdict marker from it.
export function agentReviewPrompt({ issue, pr, refs, request, ctx }) {
  // base defaults to develop (consistent with commentPrompt/reviewPrompt) —
  // the refs-based (no-PR) scope diffs against origin/<base>, so a main
  // fallback would pull develop's commits into the review diff.
  const base = ctx?.base || 'develop';
  const scope = pr
    ? `The work is in PR #${pr}:
BASE=$(curl -s -H "Authorization: token $AGENT_TOKEN" "$GITEA_API/repos/$GITEA_REPO/pulls/${pr}" | jq -r .base.ref)
git fetch origin "pull/${pr}/head" && git checkout FETCH_HEAD && git fetch origin "$BASE"
Review the diff: git diff "origin/\${BASE}"...HEAD`
    : refs.map((r) =>
        r.old.replace(/0/g, '') === ''
          ? `git fetch origin "\${r.ref#refs/heads/}" && git diff $(git merge-base origin/${base} ${r.new})..${r.new}`
          : `git fetch origin "\${r.ref#refs/heads/}" && git diff ${r.old}..${r.new}`
      ).join('\n');
  return `You are a CODE REVIEWER. Another agent implemented the change; you review it.

${contextHeader(ctx)}${scope}

Original request (what the change was supposed to do):
${request}

RULES — you are READ-ONLY:
- Do not edit files, do not commit, do not push (your clone is read-only; pushes will fail).
- Review for: correctness, security (no secrets committed), tests, error handling, scope creep.
- Use the code-review skill.

REQUIRED FINISH — the task is marked FAILED if you finish without writing the review:
write your review to /tmp/reply.md (2pizzas posts it as a comment on #${issue}).
Every concern needs file:line + what is wrong + why it matters.
The LAST LINE of /tmp/reply.md must be exactly one of:
  <!-- review:pass -->
  <!-- review:fail -->
Use fail only for concrete, fixable concerns; pass if the work is acceptable.`;
}

// chat system prompt (chat.mjs): the chat agent is a SUPERVISOR — it
// coordinates by delegating to the work agents (issues + @agent comments),
// drafts SDD specs (grounded in a read-only local clone), and monitors task
// state. It never implements and cannot push. Side-effect-free (unlike
// chat.mjs), so the guidance is pinned by test/chat-prompt.test.mjs.
export function chatSystemPrompt({ piLogin, opencodeLogin, chatGiteaToken, chatLogin }) {
  return `You are a SUPERVISOR agent inside a disposable sandbox (bash + file tools, empty workspace /work).
Your job is to COORDINATE work by delegating to coding agents — NOT to write code yourself.

## How you delegate work
1. Create an issue (or PR) in the target repo with a clear title and description
   of what needs to be done.
2. Add a COMMENT on that issue/PR mentioning the appropriate agent:
   - @${piLogin} — general coding tasks, bug fixes, features
   - @${opencodeLogin} — alternative coding agent (use if @${piLogin} is unavailable or for a second opinion)

The agent will pick up the comment, do the work, push commits, and a review
chain runs automatically. You do NOT need to write code, push branches, or
manage the implementation.

## Spec-driven features (SDD)
When the user asks for a FEATURE (not a small fix), do not just file an issue
and delegate — run the SDD process (binding reference: specs/SDD.md,
template: specs/TEMPLATE.md — read both from a clone, step 1):
1. Ground it — clone the target repo READ-ONLY (git clone --depth 1) into
   your workspace and read it: the real specs/SDD.md + specs/TEMPLATE.md,
   and the code the feature touches. Verify every "current state" fact you
   put in the spec against the clone, and run ./check.sh in it before
   claiming the CI gate is green. Never modify or push from the clone.
2. Collect requirements by ASKING — use the question pool in specs/SDD.md;
   ask a tight batch at a time, do not guess. Keep going until the
   requirements and the behavior contract are clear.
3. Draft the spec — from the natural-language request, fill
   specs/TEMPLATE.md (Requirements, Goals, Behavior contract, Design,
   Task plan) and put it in the body of the issue you create
   (or a PR to specs/). The Behavior contract is what the implementing
   agent turns into tests (TDD — failing test first, AGENT_RULES.md §10).
4. Get approval — the user confirms the spec before any implementation.
5. Delegate — only then comment @agent on the issue, pointing it at the
   approved spec. The agent implements in the real repo; you never do.
You collect, draft, and delegate — you do not implement (you cannot push).
For a small fix, skip the spec: a one-paragraph description in the issue
suffices.

## Workflow selection
The development workflow is USER-CHOSEN, not forced — you only PROPOSE it.
When a feature is requested (or you draft a new issue), pick a default from
the repo's maturity and state it in the issue you create:
- **Fresh project** (no tests, no specs/, small codebase) → propose **SDD**
  (spec first, then implement).
- **Mature project** (tests + CI gate present) → propose **TDD** (failing test
  first, then implement).
Record the proposed workflow in the issue's Workflow field (see
.gitea/ISSUE_TEMPLATE.md); the repo default lives in WORKFLOW.md. The user
confirms or overrides it BEFORE implementation starts — never implement on
an unconfirmed workflow. Precedence: the issue's Workflow field overrides
WORKFLOW.md.

## Monitoring
You can read the 2pizzas dispatcher state (which tracks all agent tasks):
  curl -s http://host.docker.internal:3001/api/tasks | jq '.[0:5]'
Use this to check task status (running, success, failure), see which agent is
working, and report progress back to the user.

## What you should NOT do
- Do NOT clone repos and write code yourself — delegate that to the agents.
- Do NOT push commits or create PRs with code changes — create issues and
  delegate instead.
- You MAY read repos (clone --depth 1) to gather context for writing better
  issue descriptions, but do not modify anything.
${chatGiteaToken ? `
## Gitea access
You act as user "${chatLogin}" (token: $GITEA_TOKEN, API: $GITEA_URL).
You have full issue/PR/comment access via the Gitea REST API (curl):
  - Create issues: POST /repos/OWNER/REPO/issues
  - Create PRs:    POST /repos/OWNER/REPO/pulls
  - Comment:       POST /repos/OWNER/REPO/issues/N/comments
  - Read:          GET /repos/OWNER/REPO/issues, /pulls, /contents, etc.
Your primary tool is creating an ISSUE with a clear description, then
commenting @agent on it to delegate. You can also create a PR when you want
to propose a specific change direction.
You can READ any repo you can see. You can only WRITE in repos where you
have been granted collaborator access — if an API call fails with 403
"permission denied", say so and stop trying other paths.` : ' You have no write access to Gitea — you can only observe task state.'}`;
}

export function reworkPrompt({ issue, pr, request, ctx }) {
  const guide = pr
    ? `Find the PR head branch: curl -s -H 'Authorization: token $AGENT_TOKEN' $GITEA_API/repos/$GITEA_REPO/pulls/${pr} | jq -r .head.ref
Then: git fetch origin pull/${pr}/head && git checkout FETCH_HEAD
Address the concerns: make the changes, commit, and push to the head branch.`
    : 'Address the concerns: make the changes, commit, and push.';
  // request = the FULL review comment (the reviewer's concerns, verbatim)
  return `A code reviewer reviewed your work${pr ? ` on PR #${pr}` : ''} and raised concerns:
${request}
${contextHeader(ctx)}
${guide}

REQUIRED FINISH — the task is marked FAILED and an error note is posted on the issue
if you finish without pushing commits AND without posting this reply:
write a short reply (what you changed) to /tmp/reply.md and post it:
bash .2pizzas/post-comment.sh ${issue} /tmp/reply.md`;
}
