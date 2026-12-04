import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { CFG, MARKER } from './config.mjs';
import { db, readLog, logPath } from './db.mjs';
import { apiGet, apiGetRaw, apiPost } from './gitea.mjs';
import { pickModel, checkBakedSync } from './inference.mjs';
import { stripMention, commentPrompt, reviewPrompt, agentReviewPrompt, reworkPrompt, formatPrDiff } from './prompts.mjs';
import { ciGatePoll, autoMergeDecision } from './release.mjs';
import { execFileP } from './util.mjs';
import { enqueueReview, enqueueRework, onTaskFailure } from './queue.mjs';
import { setKick, kick } from './kick.mjs';
import { liveBroadcast } from './live.mjs';
import { redact } from './redact.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const running = new Map(); // task id -> { log, child }
let active = 0;
export const activeCount = () => active;

const parseRefs = (text) => [...text.matchAll(/\[2pizzas\] ref: (\S+) ([0-9a-f]{40}) ([0-9a-f]{40})/g)]
  .map((m) => ({ ref: m[1], old: m[2], new: m[3] }));

// the task's Gitea identity: work agents act as their own user; review
// tasks use the review user's READ token (the container can't push/post)
const identity = (t) => (t.agent === 'review' ? CFG.review : CFG.agents[t.agent]);

async function runTask(t) {
  const logfile = logPath(t.id);
  const log = { text: '', file: logfile };
  running.set(t.id, { log, child: null });
  // redact(): agents echo secrets in their bash tool calls (export
  // AGENT_TOKEN=…) — scrub every 2pizzas-held secret before it hits the log
  const say = (s) => { const r = redact(s); log.text += r; fs.appendFileSync(logfile, r); };
  let tokens = null; // captured from the filter's end-of-stream marker
  let tail = '';

  try {
    // 1. resolve prompt inputs
    const id = identity(t);
    const issueInfo = await apiGet(`/repos/${t.repo}/issues/${t.issue}`, { token: id.token });
    const isPull = issueInfo.pull_request != null;
    const parent = t.parent_id ? db.prepare('SELECT * FROM tasks WHERE id = ?').get(t.parent_id) : null;
    const request =
      t.kind === 'rework'
        ? t.body ?? ''                                    // the reviewer's concerns
        : stripMention(t.body ?? '', parent?.agent ?? t.agent);

    // 1b. context pre-loading (issue #54): repo, base branch, and the PR
    //     diff are fetched SERVER-SIDE and inlined into the prompt — the
    //     agent starts already knowing its context (no discovery tokens).
    //     Best-effort: on API trouble the prompt degrades to no header.
    let ctx = null;
    try {
      const prNum = isPull ? t.issue : (t.kind === 'agent-review' || t.kind === 'rework' ? t.pr : null);
      if (prNum) {
        const pr = await apiGet(`/repos/${t.repo}/pulls/${prNum}`, { token: id.token, ok404: true });
        if (pr) {
          const raw = await apiGetRaw(`/repos/${t.repo}/pulls/${prNum}/diff`,
            { token: id.token, ok404: true, headers: { accept: 'text/plain' } });
          ctx = { repo: t.repo, base: pr.base?.ref || 'develop', pr: prNum, diff: formatPrDiff(raw) };
        }
      }
      if (!ctx)
        ctx = { repo: t.repo, base: (await apiGet(`/repos/${t.repo}/branches/develop`, { token: id.token, ok404: true })) ? 'develop' : 'main' };
    } catch (e) { say(`[2pizzas] context pre-load: ${e.message}\n`); }

    const prompt =
      t.kind === 'review'
          ? reviewPrompt({ issue: t.issue, request, cpath: t.cpath, line: t.line, ctx })
          : t.kind === 'agent-review'
            ? agentReviewPrompt({
                issue: t.issue,
                pr: t.pr ?? null,
                refs: parseRefs(parent ? readLog(parent.id) : ''),
                request,
                ctx,
              })
            : t.kind === 'rework'
              ? reworkPrompt({ issue: t.issue, pr: t.pr ?? null, request, ctx })
              : commentPrompt({ issue: t.issue, title: issueInfo.title, body: issueInfo.body, isPull, request, ctx });

    // 2a. model selection — walk the inference backends by priority
    //     (inference.json). Backends that report load state (llama.cpp
    //     router): prefer a model already loaded (lazy-loading another 27B+
    //     model fails while one is resident); others: their default. Unreach-
    //     able backends are skipped (failover). The per-agent --model override
    //     must name a provider+model BAKED into the agent image —
    //     checkBakedSync turns a stale image into a warning, not an opaque fail.
    const modelSel = await pickModel();
    if (modelSel) {
      const modelFull = `${modelSel.provider}/${modelSel.id}`;
      db.prepare('UPDATE tasks SET model=?, model_ctx=? WHERE id=?').run(modelFull, modelSel.ctx, t.id);
      say(`$ model: ${modelFull} (ctx ${modelSel.ctx}, ${modelSel.source})\n`);
      const syncWarn = await checkBakedSync(t.agent, modelSel);
      if (syncWarn) say(`[2pizzas] WARNING: ${syncWarn}\n`);
    }

    // 2. self-contained bootstrap script, executed INSIDE the job container.
    //    No host-path bind mounts (2pizzas talks to the host docker daemon, so
    //    container paths are not host paths). Clone as bot → authenticated
    //    remote, so agent commits/PRs attribute to the bot user.
    //
    //    NOTE: docker -e values have their newlines flattened to spaces, so
    //    everything multi-line (prompt, helper scripts) goes into the script
    //    text via quoted heredocs, and the script itself is passed base64.
    // Enforcement: a finished agent must have taken a visible action (pushed
    // commits, opened a PR, or posted a reply). If it did none of that, post
    // a fallback error comment and flag the task as a failure (checked in
    // runTask via the '[2pizzas] no-action' marker).
    // agent-review: the reviewer writes /tmp/reply.md; it is echoed into the
    // log between markers (2pizzas posts it — the container has no write
    // token) and a missing file fails the task.
    const enforce = t.kind === 'agent-review' ? `

echo '$ enforcing: reviewer must have written a review'
if [ -s /tmp/reply.md ]; then
  echo '[2pizzas] review-body-begin'
  cat /tmp/reply.md
  echo ''
  echo '[2pizzas] review-body-end'
else
  echo '[2pizzas] no-action: reviewer wrote no review' >&2
  exit 1
fi
` : `

echo '$ enforcing: agent must have taken an action (commit/PR/reply)'
ACTION=""
git ls-remote --heads origin > /tmp/refs-after.txt 2>/dev/null || true
# only trust the diff when both snapshots succeeded (non-empty)
if [ -s /tmp/refs-before.txt ] && [ -s /tmp/refs-after.txt ] && ! cmp -s /tmp/refs-before.txt /tmp/refs-after.txt; then
  ACTION="pushed commits"
  # machine-readable ref changes (old new ref) — the review chain parses these;
  # an open bot PR on a changed branch is reported too (PR-based review prompt)
  for ref in $(awk '{print $2}' /tmp/refs-after.txt | sort -u); do
    old=$(awk -v r="$ref" '$2==r{print $1}' /tmp/refs-before.txt)
    new=$(awk -v r="$ref" '$2==r{print $1}' /tmp/refs-after.txt)
    [ -n "$new" ] || continue
    [ "\${old:-0000000000000000000000000000000000000000}" = "$new" ] && continue
    echo "[2pizzas] ref: $ref \${old:-0000000000000000000000000000000000000000} $new"
    p=$(curl -sf -H "Authorization: token $AGENT_TOKEN" "$GITEA_API/repos/$GITEA_REPO/pulls?state=open&limit=50" 2>/dev/null \\
      | jq -r --arg bot "$BOT_NAME" --arg b "\${ref#refs/heads/}" '[.[] | select(.user.login == $bot and .head.ref == $b)] | first | .number' 2>/dev/null || true)
    [ -n "$p" ] && [ "$p" != "null" ] && echo "[2pizzas] pr: #$p"
  done
fi
if [ -z "$ACTION" ]; then
  PRINFO="$(curl -sf -H "Authorization: token $AGENT_TOKEN" "$GITEA_API/repos/$GITEA_REPO/pulls?state=open&limit=10" 2>/dev/null | jq -r --arg bot "$BOT_NAME" '[.[] | select(.user.login == $bot)] | last | select(. != null) | (.created_at) + " #" + (.number | tostring)' || true)"
  # NOTE: the > operator must be QUOTED — unquoted, the shell parses it as
  # an output redirection ([ A > B ] = [ A ] with stdout redirected to file B,
  # which is always true for a non-empty A)
  if [ -n "$PRINFO" ] && [ "\${PRINFO%% #*}" \">" "$(cat /tmp/start-iso.txt)" ]; then
    ACTION="opened PR \${PRINFO#* }"
    echo "[2pizzas] pr: #\${PRINFO##*#}"
  fi
fi
if [ -z "$ACTION" ]; then
  LASTC="$(curl -sf -H "Authorization: token $AGENT_TOKEN" "$GITEA_API/repos/$GITEA_REPO/issues/$TASK_ISSUE/comments?limit=20" 2>/dev/null | jq -r --arg bot "$BOT_NAME" '[.[] | select(.user.login == $bot)] | last | select(. != null) | .created_at' || true)"
  if [ -n "$LASTC" ] && [ "$LASTC" \">" "$(cat /tmp/start-iso.txt)" ]; then
    ACTION="posted a reply comment"
  fi
fi
if [ -s /tmp/reply.md ]; then
  bash .2pizzas/post-comment.sh "$TASK_ISSUE" /tmp/reply.md
  echo '[2pizzas] posted reply from /tmp/reply.md'
elif [ -n "$ACTION" ]; then
  echo "[2pizzas] no reply file, but the agent already acted: $ACTION"
else
  echo '[2pizzas] ERROR: agent took no action (no commit, no PR, no reply)' >&2
  printf '%s\n' '[2pizzas] The agent finished but took no visible action (no commit, PR, or reply). Re-run the request or check the task log on the 2pizzas dashboard.' > /tmp/reply.md
  bash .2pizzas/post-comment.sh "$TASK_ISSUE" /tmp/reply.md
  echo '[2pizzas] no-action: fallback comment posted' >&2
fi
`;

    const assetsDir = path.join(__dirname, 'assets');
    const delim = () => `EOF_${crypto.randomBytes(6).toString('hex')}`;
    const dPrompt = delim(), dPost = delim(), dJq = delim(), dOc = delim();
    // (dJq: the name is historical — it now carries the node filter)
    // the filter scripts ship as SINGLE files (heredocs below) — prepend the
    // shared rich-event module (rich.mjs, `export ` stripped) so
    // richValid/extractRich live in ONE place
    const richSrc = fs.readFileSync(path.join(assetsDir, 'rich.mjs'), 'utf8').replace(/^export /gm, '').replace(/\n+$/, '');
    const cloneSection = `echo '$ git clone ${t.repo}'
git clone -q "$CLONE_URL" repo
cd repo
`;
    const bootstrap = `
set -e
mkdir -p /work && cd /work
date -u +%Y-%m-%dT%H:%M:%S > /tmp/start-iso.txt
${cloneSection}git config user.name "$BOT_NAME"
git config user.email "$BOT_EMAIL"
# BEFORE-snapshot of remote refs must be taken INSIDE the repo (a failure
# here is fatal — an empty snapshot would make the later diff a false
# positive and mask a no-op agent)
git ls-remote --heads origin > /tmp/refs-before.txt
mkdir -p .2pizzas
cat > .2pizzas/post-comment.sh <<'${dPost}'
${fs.readFileSync(path.join(assetsDir, 'post-comment.sh'), 'utf8').replace(/\n+$/, '')}
${dPost}
cat > .2pizzas/output_filter.mjs <<'${dJq}'
${richSrc}
${fs.readFileSync(path.join(assetsDir, 'output_filter.mjs'), 'utf8').replace(/^#![^\n]*\n/, '').replace(/\n+$/, '')}
${dJq}
cat > .2pizzas/opencode_filter.mjs <<'${dOc}'
${richSrc}
${fs.readFileSync(path.join(assetsDir, 'opencode_filter.mjs'), 'utf8').replace(/^#![^\n]*\n/, '').replace(/\n+$/, '')}
${dOc}
chmod +x .2pizzas/post-comment.sh
cat > /tmp/prompt.txt <<'${dPrompt}'
${prompt}
${dPrompt}
PROMPT="$(cat /tmp/prompt.txt)"
export PROMPT
echo ''
echo '$ ${t.agent} agent (runsc sandbox${modelSel ? `, model ${modelSel.provider}/${modelSel.id}` : ''})'
` + (t.agent === 'pi'
      ? `bash -o pipefail -c \'pi -p --mode json --model "${modelSel.provider}/${modelSel.id}" "$PROMPT" | tee /tmp/agent-out.jsonl | node .2pizzas/output_filter.mjs\'\n` +
        // pi >= 0.82: the SESSION-end event is `agent_settled` — emitted in
        // prompt()'s finally, AFTER `agent_end` and all post-run processing
        // (retries, compaction). `agent_end` only closes the loop, so it is
        // NOT the last stream line. A clean run: last line is agent_settled,
        // the last agent_end carries no errorMessage, and no finalError
        // (exhausted auto-retry) appears anywhere in the stream.
        'tail -n1 /tmp/agent-out.jsonl > /tmp/last-event.json\n' +
        'if ! grep -q \'"type":"agent_settled"\' /tmp/last-event.json; then\n' +
        '  echo "[2pizzas] ERROR: agent did not finish cleanly (see stream above)" >&2\n' +
        '  exit 1\nfi\n' +
        'if grep \'"type":"agent_end"\' /tmp/agent-out.jsonl | tail -n1 | grep -q \'"errorMessage"\' || grep -q \'"finalError"\' /tmp/agent-out.jsonl; then\n' +
        '  echo "[2pizzas] ERROR: agent did not finish cleanly (see stream above)" >&2\n' +
        '  exit 1\nfi\necho "[2pizzas] agent finished OK"'
      : `bash -o pipefail -c 'opencode run --format json --auto --model "${modelSel.provider}/${modelSel.id}" "$PROMPT" | tee /tmp/agent-out.jsonl | OPENCODE_MODEL="${modelSel.provider}/${modelSel.id}" node .2pizzas/opencode_filter.mjs'\n` +
        'tail -n1 /tmp/agent-out.jsonl > /tmp/last-event.json\n' +
        `if grep -q '"type":"error"' /tmp/last-event.json || ! grep -q '"type":"step_finish"' /tmp/last-event.json; then\n` +
        '  echo "[2pizzas] ERROR: agent did not finish cleanly (see stream above)" >&2\n' +
        '  exit 1\nfi\necho "[2pizzas] agent finished OK"') + enforce;
    const b64 = Buffer.from(bootstrap).toString('base64');

    say(`$ docker run --rm --runtime=runsc ${CFG.images[t.agent]} (bootstrap + ${t.agent})\n\n`);

    // 3. run the agent in a fresh container, in the gVisor sandbox.
    await new Promise((resolve, reject) => {
    const dockerArgs = [
      'run', '--rm',
      // cap the job container so it can't eat the cores reserved for
      // llama.cpp (setup.sh CPU plan: host cores = llama + ~4 for agents)
      '--cpus', CFG.agentCpus,
      '--runtime=runsc',
      '--name', `tea-task-${t.id}`,
      '--add-host=gitea:host-gateway',
      '--add-host=host.docker.internal:host-gateway',
        // agent-review runs on the READ-ONLY token for everything (clone +
        // API): the reviewer physically cannot push or post — 2pizzas posts
        // its comment from the task log.
        '-e', `BOOTSTRAP_B64=${b64}`,
        '-e', `CLONE_URL=http://${id.login}:${id.token}@${CFG.giteaHost}/${t.repo}.git`,
        '-e', `BOT_NAME=${id.login}`,
        '-e', `BOT_EMAIL=${id.email}`,
        '-e', `AGENT_TOKEN=${id.token}`,
        '-e', `TASK_ISSUE=${t.issue}`,
        '-e', `GITEA_API=http://${CFG.giteaHost}/api/v1`,
        '-e', `GITEA_REPO=${t.repo}`,
        CFG.images[t.agent], 'sh', '-c', 'sh -c "$(printf %s "$BOOTSTRAP_B64" | base64 -d)"',
    ];
    const child = spawn('docker', dockerArgs);
    running.get(t.id).child = child; // cancelTask() kills the container by name
      const onOut = (d) => {
        const s = d.toString();
        say(s);
        // the filter emits a usage marker per turn — keep the LAST one seen
        // (taking the first match across an unlucky chunk boundary would pin
        // tokens to an earlier, smaller turn's value)
        const mm = [...(tail + s).matchAll(/\[2pizzas\] usage: model=\S+ tokens=(\d+)/g)];
        if (mm.length) tokens = +mm[mm.length - 1][1];
        tail = s.length > 80 ? s.slice(-80) : s;
      };
      child.stdout.on('data', onOut);
      child.stderr.on('data', onOut);
      child.on('error', reject);
      child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`agent exited with code ${code}`))));
    });

    // enforcement result: the bootstrap posted a fallback comment when the
    // agent did nothing visible — surface that as a task failure
    if (log.text.includes('[2pizzas] no-action: fallback comment posted'))
      throw new Error('agent took no action (no commit/PR/reply) — fallback comment posted');
  } catch (e) {
    say(`\n[2pizzas] ERROR: ${e.message}\n`);
    throw e;
  } finally {
    if (tokens != null) db.prepare('UPDATE tasks SET tokens=? WHERE id=?').run(tokens, t.id);
    running.delete(t.id);
  }
}

// ── on-demand stop ─────────────────────────────────────────────────────────

// Queued → just mark it. Running → `docker rm -f` the NAMED job container
// (killing the docker CLI client alone leaves the container running). The
// resulting non-zero exit reaches pump(), which sees the id in `canceled`
// and skips failure handling (no retry).
const canceled = new Set();

export async function cancelTask(id) {
  const t = db.prepare('SELECT * FROM tasks WHERE id=?').get(id);
  if (!t) throw new Error(`no task ${id}`);
  if (t.status !== 'queued' && t.status !== 'running')
    throw new Error(`task ${id} is '${t.status}', not queued/running`);
  canceled.add(id);
  db.prepare("UPDATE tasks SET status='canceled', finished_at=datetime('now'), error='canceled on demand' WHERE id=?").run(id);
  fs.appendFileSync(logPath(id), `\n[2pizzas] task ${id} canceled on demand\n`);
  if (t.status === 'running') {
    await execFileP('docker', ['rm', '-f', `tea-task-${id}`], { timeout: 15000 }).catch(() => {}); // not up yet / already gone
  }
  liveBroadcast('tasks');
  kick();
}

// ── review chain (after a task finishes successfully) ───────────────────────

async function afterTask(t) {
  if (t.kind === 'agent-review') {
    // 2pizzas posts the review itself (the container had no write token),
    // then acts on the verdict marker in the review body.
    const m = /\[2pizzas\] review-body-begin\n([\s\S]*?)\n\[2pizzas\] review-body-end/.exec(readLog(t.id));
    if (!m) { console.log(`[review] task ${t.id}: no review body in log — chain stops`); return; }
    const body = m[1].trim();
    const postTok = { token: CFG.review.postToken }; // verdicts post AS the review user
    await apiPost(`/repos/${t.repo}/issues/${t.issue}/comments`, { body: `${body}\n\n${MARKER}` }, postTok);
    console.log(`[review] task ${t.id}: review posted on ${t.repo}#${t.issue}`);
    const v = /<!-- review:(pass|fail) -->/.exec(body);
    if (!v) { console.log(`[review] task ${t.id}: no verdict marker in review — chain stops`); return; }
    if (v[1] === 'pass') {
      console.log(`[review] task ${t.id}: verdict=pass`);
      // auto-merge (issue #54): poll CI on the head SHA (30 min cap), then
      // squash-merge the PR into its base branch. Fire-and-forget — the
      // poll must not block the task pump. Acts on THIS round's verdict —
      // the chain is sequential, so a later round's verdict is the latest.
      autoMerge(t).catch((e) => console.error(`[automerge] task ${t.id}: ${e.message}`));
      return;
    }
    const round = t.round ?? 1;
    if (round >= CFG.reviewMaxRounds) {
      await apiPost(`/repos/${t.repo}/issues/${t.issue}/comments`, {
        body: `[2pizzas] Review cycle exhausted: the reviewer still has concerns after ${round} round${round > 1 ? 's' : ''}. A human should take over.\n\n${MARKER}`,
      }, postTok);
      console.log(`[review] task ${t.id}: verdict=fail at round cap (${CFG.reviewMaxRounds}) — cycle exhausted`);
      return;
    }
    enqueueRework(t, body);
    return;
  }
  // work tasks: a push starts the review chain (one review per work task —
  // the parent_id+kind dedupe in enqueueReview keeps this idempotent)
  if (['comment', 'review', 'rework'].includes(t.kind)) {
    const logText = readLog(t.id);
    if (parseRefs(logText).length) enqueueReview(t, logText);
  }
}

// ── auto-merge (issue #54): review pass + CI green → squash-merge ──────────
// The CI gate is the Gitea statuses of the PR head SHA (deterministic,
// repo-agnostic — not actions-runs parsing). Empty = green (a repo without
// CI workflows). Red → no merge + a status comment; pending past the 30-min
// cap → "CI unknown" + no merge. A merge failure (conflict) leaves the PR
// for a human — the task stays success (the review passed). The linked
// issue closes via the PR's own `Closes #N` on merge.
async function autoMerge(t) {
  if (!t.pr) { console.log(`[automerge] task ${t.id}: verdict=pass but no PR — nothing to merge`); return; }
  const tok = { token: CFG.adminToken };
  const postTok = { token: CFG.review.postToken }; // comments post as the review user
  // declared FIRST — every guard path below (including the not-develop
  // skip) posts a status comment through it
  const comment = (body) => apiPost(`/repos/${t.repo}/issues/${t.issue}/comments`, { body: `${body}\n\n${MARKER}` }, postTok)
    .catch((e) => console.error(`[automerge] status comment: ${e.message}`));
  const pr = await apiGet(`/repos/${t.repo}/pulls/${t.pr}`, tok);
  // the guard is a pure decision (release.mjs, tested): main is NEVER
  // written by 2pizzas (spec Non-goals / Requirement 1) — it moves only via
  // human-merged release PRs. A legacy main-based feature PR that lands in
  // the review chain gets a pass + green CI — do NOT merge it straight into
  // main; leave it for a human (with a status comment).
  switch (autoMergeDecision({ merged: pr.merged, state: pr.state, baseRef: pr.base.ref })) {
    case 'skip-merged':
      console.log(`[automerge] PR #${t.pr} already merged — skip`);
      return;
    case 'skip-closed':
      console.log(`[automerge] PR #${t.pr} closed unmerged — skip`);
      return;
    case 'left-for-human':
      await comment(`[2pizzas] Review passed, but PR #${t.pr} targets \`${pr.base.ref}\` (not \`develop\`) — 2pizzas never merges into main directly (main moves only via human-merged release PRs). Left for a human.`);
      console.log(`[automerge] PR #${t.pr} targets ${pr.base.ref} (not develop) — not auto-merged`);
      return;
  }
  const sha = pr.head.sha;
  const deadline = Date.now() + CFG.ciTimeoutMs;
  for (;;) {
    // a Gitea fetch FAILURE is not "no CI": ciGatePoll treats it as unknown
    // (keep polling), never green — a single transient API error must not
    // bypass the gate. Gitea returns 200 + [] when no statuses exist, so
    // only a real fetch failure lands in the catch.
    let statuses = null;
    let fetched = false;
    try { statuses = await apiGet(`/repos/${t.repo}/statuses/${sha}`, tok); fetched = true; }
    catch { /* transient API failure — keep polling */ }
    const d = ciGatePoll({ fetched, statuses, now: Date.now(), deadline });
    if (d === 'merge') break;
    if (d === 'red') {
      await comment(`[2pizzas] Review passed, but CI is RED on \`${sha.slice(0, 8)}\` — not auto-merged. A human can merge PR #${t.pr} manually.`);
      console.log(`[automerge] PR #${t.pr}: CI red — no merge`);
      return;
    }
    if (d === 'timeout') {
      await comment(`[2pizzas] Review passed, but CI is still PENDING after ${Math.round(CFG.ciTimeoutMs / 60000)} min — status unknown, not auto-merged. A human can merge PR #${t.pr} manually.`);
      console.log(`[automerge] PR #${t.pr}: CI timed out — no merge`);
      return;
    }
    await new Promise((r) => setTimeout(r, CFG.ciPollMs));
  }
  try {
    await apiPost(`/repos/${t.repo}/pulls/${t.pr}/merge`, { merge_style: 'squash' }, tok);
    await comment(`[2pizzas] Review passed + CI green → auto-merged PR #${t.pr} into \`${pr.base.ref}\` (squash). The linked issue closes via the PR's Closes #N.`);
    console.log(`[automerge] PR #${t.pr} → merged into ${pr.base.ref} (squash)`);
  } catch (e) {
    await comment(`[2pizzas] Review passed + CI green, but the auto-merge failed (${e.message}) — a human should merge PR #${t.pr}.`);
    console.log(`[automerge] PR #${t.pr}: merge failed (${e.message}) — left for a human`);
  }
}

export async function pump() {
  if (active >= CFG.concurrency) return;
  const t = db.prepare(`SELECT * FROM tasks WHERE status = 'queued' ORDER BY id LIMIT 1`).get();
  if (!t) return;
  db.prepare(`UPDATE tasks SET status='running', started_at=datetime('now') WHERE id=?`).run(t.id);
  liveBroadcast('tasks');
  active++;
  try {
    await runTask(t);
    if (canceled.has(t.id)) {
      // race: the container was killed between the SELECT above and the
      // docker run starting — the run "succeeded" but the task stays canceled
      canceled.delete(t.id);
      liveBroadcast('tasks');
    } else {
      db.prepare(`UPDATE tasks SET status='success', finished_at=datetime('now') WHERE id=?`).run(t.id);
      liveBroadcast('tasks');
      try { await afterTask(t); }
      catch (e) { console.error(`[after] task ${t.id}: ${e.message}`); }
    }
  } catch (e) {
    if (canceled.has(t.id)) {
      // cancelTask() already marked it 'canceled' — the killed container
      // surfaces here as a non-zero exit; NOT a failure
      canceled.delete(t.id);
      liveBroadcast('tasks');
    } else {
      db.prepare(`UPDATE tasks SET status='failure', finished_at=datetime('now'), error=? WHERE id=?`)
        .run(String(e.message).slice(0, 2000), t.id);
      liveBroadcast('tasks');
      onTaskFailure(t, e.message); // no-action → 2 retries then give up; else one retry, then a line for a human
    }
  } finally {
    active--;
    kick(); // a slot just freed — start the next queued task now
  }
}
setKick(pump);
// 2s tick is a safety net (e.g. tasks queued while 2pizzas was down); the
// usual path is the event kick from enqueue()/pump() above
setInterval(pump, 2000).unref?.();
