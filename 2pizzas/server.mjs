#!/usr/bin/env node
/**
 * 2pizzas — webhook-driven agent dispatcher.
 *
 * Replaces the Gitea Actions agent workflows (comment-assist / pr-review):
 *
 *   Gitea webhook ──► sqlite queue ──► docker run --runtime=runsc agent-sandbox:<agent>
 *
 * Review chain (after any work task that pushed commits):
 *   work (round N) ──pushed──► agent-review (round N, read-only clone)
 *     verdict <!-- review:pass --> → done
 *     verdict <!-- review:fail --> → rework (round N+1, original agent)
 *       → pushes → agent-review (round N+1) → … capped at REVIEW_MAX_ROUNDS
 *   Internal tasks (agent-review/rework) are enqueued by 2pizzas itself, never
 *   via the webhook (the reviewer's comment carries the via:agent marker).
 *
 * This file is the HTTP router only — the logic lives in sibling modules:
 *   config.mjs    env config, mention regexes, via:agent marker
 *   db.mjs        sqlite schema + task log helpers
 *   gitea.mjs     Gitea API client
 *   repos.mjs     managed repos (env seed ∪ self-enrolled) + enroll
 *   inference.mjs backend registry + model selection (inference.json)
 *   theme.mjs     Gitea theme mirroring for the UI
 *   prompts.mjs   agent prompts (comment / review / agent-review / rework)
 *   queue.mjs     enqueue + internal review-chain tasks
 *   tasks.mjs     task runner (runsc job containers) + pump + afterTask
 *   webhook.mjs   Gitea webhook verification + handling
 *   poll.mjs      60s poll fallback (rescues lost webhooks)
 *   chat.mjs      long-lived chat sessions (pi RPC)
 *   ui/*.mjs      dashboard pages
 *
 * Endpoints:
 *   POST /webhook      Gitea native webhook (issue_comment, pull_request_review_comment)
 *   GET  /             home — latest from every section (tasks, android, pages)
 *   GET  /tasks        task dashboard (auto-refresh)
 *   GET  /task/<id>    task detail + log tail
 *   GET  /android      latest builds on the android-runner (label `android`)
 *   GET  /pages        gh-pages sites (last deployed commit per site)
 *   GET  /stats        usage stats (tasks, tokens, models, daily activity)
 *   GET  /board        cross-repo issue/PR kanban board (live Gitea API)
 *   GET  /funky        funky stats — satirical roast-metrics (ui/funky.mjs)
 *   GET  /backends     agents + inference providers (current setup)
 *   GET  /api/backends              list backends (no apiKey — for API clients/TUI)
 *   POST   /api/backends              add backend {id,url,apiKey,defaultModel}
 *   PATCH  /api/backends/:id          update fields
 *   POST   /api/backends/:id/up|down  reorder priority
 *   DELETE /api/backends/:id          remove (last one is protected)
 *   GET  /api/backends/baked          provider ids baked into the agent images
 *   GET  /chat         agent chat — live sessions (pi RPC)
 *   GET  /chat/<id>    chat view (SSE stream)
 *   GET  /api/chat     active chat sessions
 *   GET  /api/chat/persistent   the pinned (always-on) chat — {id, live, …}
 *   GET  /api/chat/sessions   all sessions (live + past, from chat_sessions)
 *   POST /api/chat     start a chat session {agent: 'pi'}
 *   GET  /api/chat/<id>/history   transcript of a dead session
 *   POST /api/chat/<id>/message   {message}
 *   POST /api/chat/<id>/vote      {idx, option, dir} — cast a poll vote
 *   POST /api/chat/<id>/abort
 *   DELETE /api/chat/<id>
 *   GET  /api/tasks    JSON task list (?limit=N, default 100, max 1000)
 *   GET  /healthz
 *
 * Reliability:
 *   - webhooks are at-least-once: deliveries are deduped, tasks deduped on
 *     (repo, kind, comment_id)
 *   - a poll fallback (every 60s) rescues lost webhooks
 *
 * Loop prevention: replies are stamped `<!-- via:agent -->` by
 * assets/post-comment.sh; comments carrying the marker (or authored by the
 * bot) are never enqueued.
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { CFG, isHostLocal } from './config.mjs';
import { db, logPath } from './db.mjs';
import { execFileP, dockerNames, pagesStatus } from './util.mjs';
import { managedRepos, releaseMode, setReleaseMode } from './repos.mjs';
import { normalizeVersion } from './release.mjs';
import { cutRelease } from './releasewatch.mjs';
import { readRegistry, backendModels, pickModel, piDefaultModel, bakedProviderIds, bakedModelTables, addBackend, updateBackend, deleteBackend, moveBackend, probeBackend } from './inference.mjs';
import { verifySignature, handleWebhook } from './webhook.mjs';
import { giteaTheme } from './theme.mjs';
import { liveAdd, liveRemove, liveBroadcast } from './live.mjs';
import { chats, chatAuthed, chatJson, chatKill, createChat, chatMessage, chatAbort, chatVote, CHAT_COOKIE, chatSessions, chatSessionRow, chatSessionByRowid, chatHistory, chatRowLive, chatRepos, persistentChat } from './chat.mjs';
import { THEME_CSS, THEME_SCRIPT } from './ui/layout.mjs';
import { androidRuns } from './gitea.mjs';
import { statsData } from './ui/stats.mjs';
import { funkyData } from './ui/funky.mjs';
import { boardData } from './ui/board.mjs';

// importing these for their side effects: pump interval, poll interval,
// theme discovery, chat orphan reaping + idle killer
import { activeCount, cancelTask } from './tasks.mjs';
import { kick } from './kick.mjs';
import './poll.mjs';
import './live.mjs';
import './releasewatch.mjs'; // side effect: the tag-on-merge + milestone-cut watcher


const server = http.createServer(async (req, res) => {
  // 401 for the chat gate — an UNLOCK form: the first chat use prompts for
  // the token, stores it in localStorage (this browser only), and retries
  // with ?token=… which sets the 30-day session cookie. If a token was
  // JUST rejected (it's in the URL), don't auto-redirect with the saved
  // one — that would 401→redirect→401 loop; show the form for a correction
  const chat401 = () => {
    return send(401, 'text/html',
    `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">${THEME_SCRIPT}
    <title>chat token required — 2pizzas</title>
    <style>${THEME_CSS}
    body{font:14px/1.6 -apple-system,"Segoe UI",system-ui,Roboto,"Helvetica Neue",Arial,sans-serif;background:var(--bg);color:var(--ink);max-width:60ch;margin:4em auto;padding:0 16px}
    h2{font-size:22px;font-weight:900;text-transform:uppercase;letter-spacing:-.02em}
    a{color:var(--sauce);font-weight:600}
    input[type=password]{width:100%;box-sizing:border-box;padding:9px 11px;margin:12px 0;font-size:14px;background:var(--surface);border:2px solid var(--line);border-radius:0;color:var(--ink)}
    input[type=password]::placeholder{color:var(--faint)}
    input[type=password]:focus{outline:none;box-shadow:3px 3px 0 var(--sauce)}
    button{background:var(--surface);border:2px solid var(--line);border-radius:0;color:var(--ink);padding:9px 18px;cursor:pointer;font-size:13px;font-weight:800;text-transform:uppercase;box-shadow:3px 3px 0 var(--shadow)}
    button:hover{background:var(--cheese);color:var(--charcoal);transform:translate(1px,1px);box-shadow:2px 2px 0 var(--shadow)}</style></head>
    <body>
    <h2>🍕 chat is token-protected</h2>
    <p id="hint">Enter your <code>CHAT_TOKEN</code> (from <code>.env</code>) to unlock. It is stored only in
    this browser and sets a 30-day session cookie — you won't be asked again.
    You can also manage it from the <a href="/settings">settings page</a>.</p>
    <form id="f"><input type="password" id="tk" placeholder="chat token" autocomplete="off" autofocus>
    <button type="submit">unlock</button></form>
    <script>
    const params = new URLSearchParams(location.search);
    const saved = localStorage.getItem('tea_chat_token');
    if (params.get('token') !== null) {
      document.getElementById('hint').textContent = 'The token in the URL was rejected.' + (saved ? ' Edit the saved token below and unlock again.' : '');
      document.getElementById('tk').value = saved || '';
    } else if (saved) {
      location.replace('/chat?token=' + encodeURIComponent(saved));
    }
    document.getElementById('f').onsubmit = (e) => {
      e.preventDefault();
      const v = document.getElementById('tk').value.trim();
      if (!v) return;
      localStorage.setItem('tea_chat_token', v);
      location.replace('/chat?token=' + encodeURIComponent(v));
    };
    </script>
    </body></html>`);
  };

  // Whole-UI gate (UI_TOKEN, CHAT_TOKEN accepted as the value / fallback):
  // cookie first, then ?token= / x-ui-token. A request that authenticates
  // via param/header gets the 30-day HttpOnly cookie, so the token is typed
  // ONCE and every page afterwards works bare.
  const UI_COOKIE = 'tea_ui_token';
  const uiTokenSet = () => !!(CFG.uiToken || CFG.chatToken);
  const uiAuthed = (req, url, res) => {
    const toks = [CFG.uiToken, CFG.chatToken].filter(Boolean);
    if (!toks.length) return true;
    if (isHostLocal(req)) return true; // SSH TUI / local curl — see config.mjs
    const cookies = (req.headers.cookie || '').split('; ');
    const c = cookies.find((x) => x.startsWith(`${UI_COOKIE}=`));
    if (c && toks.includes(c.slice(UI_COOKIE.length + 1))) return true;
    const v = url.searchParams.get('token') || req.headers['x-ui-token'];
    const ok = toks.includes(v);
    if (ok && res)
      res.setHeader('set-cookie', `${UI_COOKIE}=${v}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${30 * 86400}`);
    return ok;
  };
  const ui401 = () => {
    // same unlock-form UX as chat401: a just-rejected token (in the URL)
    // shows the form for correction — no auto-redirect, that would 401-loop
    return send(401, 'text/html',
    `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">${THEME_SCRIPT}
    <title>token required — 2pizzas</title>
    <style>${THEME_CSS}
    body{font:14px/1.6 -apple-system,"Segoe UI",system-ui,Roboto,"Helvetica Neue",Arial,sans-serif;background:var(--bg);color:var(--ink);max-width:60ch;margin:4em auto;padding:0 16px}
    h2{font-size:22px;font-weight:900;text-transform:uppercase;letter-spacing:-.02em}
    a{color:var(--sauce);font-weight:600}
    input[type=password]{width:100%;box-sizing:border-box;padding:9px 11px;margin:12px 0;font-size:14px;background:var(--surface);border:2px solid var(--line);border-radius:0;color:var(--ink)}
    input[type=password]::placeholder{color:var(--faint)}
    input[type=password]:focus{outline:none;box-shadow:3px 3px 0 var(--sauce)}
    button{background:var(--surface);border:2px solid var(--line);border-radius:0;color:var(--ink);padding:9px 18px;cursor:pointer;font-size:13px;font-weight:800;text-transform:uppercase;box-shadow:3px 3px 0 var(--shadow)}
    button:hover{background:var(--cheese);color:var(--charcoal);transform:translate(1px,1px);box-shadow:2px 2px 0 var(--shadow)}</style></head>
    <body>
    <h2>🍕 2pizzas is token-protected</h2>
    <p id="hint">Enter your <code>UI_TOKEN</code> (from <code>.env</code>) to unlock. It is stored only in
    this browser and sets a 30-day session cookie — you won't be asked again.
    You can also manage it from the <a href="/settings">settings page</a>.</p>
    <form id="f"><input type="password" id="tk" placeholder="ui token" autocomplete="off" autofocus>
    <button type="submit">unlock</button></form>
    <script>
    const params = new URLSearchParams(location.search);
    const saved = localStorage.getItem('tea_ui_token');
    if (params.get('token') !== null) {
      document.getElementById('hint').textContent = 'The token in the URL was rejected.' + (saved ? ' Edit the saved token below and unlock again.' : '');
      document.getElementById('tk').value = saved || '';
    } else if (saved) {
      const u = new URL(location.href); u.searchParams.set('token', saved); location.replace(u);
    }
    document.getElementById('f').onsubmit = (e) => {
      e.preventDefault();
      const v = document.getElementById('tk').value.trim();
      if (!v) return;
      localStorage.setItem('tea_ui_token', v);
      const u = new URL(location.href); u.searchParams.set('token', v); location.replace(u);
    };
    </script>
    </body></html>`);
  };

  const send = (code, type, body) => {
    const headers = { 'content-type': type };
    if (type === 'text/html' || type === 'text/css') headers['cache-control'] = 'no-store'; // never serve stale UI/theme
    res.writeHead(code, headers);
    res.end(body);
  };
  const url = new URL(req.url, 'http://x');

  if (req.method === 'POST' && url.pathname === '/webhook') {
    let body = '';
    req.on('data', (d) => { body += d; if (body.length > 1_000_000) req.destroy(); });
    req.on('end', async () => {
      if (!verifySignature(req, Buffer.from(body))) return send(403, 'text/plain', 'bad signature');
      let payload = {};
      try { payload = JSON.parse(body); } catch { return send(400, 'text/plain', 'bad json'); }
      const event = req.headers['x-gitea-event'] || '';
      const delivery = req.headers['x-gitea-delivery'] || '';
      const handled = await handleWebhook(event, delivery, payload);
      console.log(`[webhook] ${event} delivery=${delivery.slice(0, 8)} ${handled ? '→ enqueued' : '→ ignored'}`);
      send(200, 'text/plain', 'ok');
    });
    return;
  }

  // whole-UI gate: everything except the HMAC-signed webhook, healthz, and
  // the theme asset (loaded by the 401 page itself)
  if (uiTokenSet() && !['/healthz', '/assets/gitea-theme.css'].includes(url.pathname) && !uiAuthed(req, url, res))
    return ui401();

  // ── chat ──
  if (url.pathname === '/api/chat' && req.method === 'POST') {
    if (!chatAuthed(req, url, res)) return chat401();
    let body = '';
    req.on('data', (d) => { body += d; if (body.length > 256 * 1024) { send(413, 'text/plain', 'body too large'); req.destroy(); } });
    req.on('end', async () => {
      let agent = '', resumeFrom = null;
      try { const b = JSON.parse(body); agent = b.agent; resumeFrom = b.resumeFrom ?? null; } catch { /* empty body */ }
      try {
        const c = await createChat(agent, resumeFrom);
        if (!c) return send(502, 'application/json', JSON.stringify({ error: 'agent container failed to start' }));
        send(200, 'application/json', JSON.stringify({ id: c.id }));
      } catch (e) { send(400, 'application/json', JSON.stringify({ error: e.message })); }
    });
    return;
  }
  if (url.pathname === '/api/chat' && req.method === 'GET') {
    if (!chatAuthed(req, url, res)) return chat401();
    return send(200, 'application/json', JSON.stringify([...chats.values()].map(chatJson)));
  }
  if (url.pathname === '/api/chat/repos' && req.method === 'GET') {
    if (!chatAuthed(req, url, res)) return chat401();
    return send(200, 'application/json', JSON.stringify(await chatRepos()));
  }
  // the persistent (pinned) chat — the always-on session the sidebar chat
  // widget and the mobile sheet connect to (auto-created at startup, the
  // conversation resumed across restarts). `live:false` in the brief boot
  // window — clients poll until it is live
  if (url.pathname === '/api/chat/persistent' && req.method === 'GET') {
    if (!chatAuthed(req, url, res)) return chat401();
    return send(200, 'application/json', JSON.stringify(persistentChat() ?? { live: false }));
  }
  if (url.pathname === '/api/chat/sessions' && req.method === 'GET') {
    if (!chatAuthed(req, url, res)) return chat401();
    // live status overlaid on the persisted rows (a live session's row has
    // ended_at NULL). chatSeq ids restart at 1 per 2pizzas run, so overlay
    // ONLY the row whose created_at matches the live session's start — an
    // older row with the same id is a dead session that merely shares the id
    const rows = chatSessions().map((r) => {
      const live = chats.get(r.id);
      const isActive = chatRowLive(r);
      return { ...r, active: isActive, isStreaming: isActive ? live.isStreaming : false, lastActive: isActive ? live.lastActive : (r.ended_at || r.created_at) };
    });
    return send(200, 'application/json', JSON.stringify(rows));
  }
  // r<rowid> = a specific persisted session (rowid is the only globally
  // unique key — chatSeq ids restart per run, so a bare id shadows older rows)
  const chatHistoryMatch = url.pathname.match(/^\/api\/chat\/(r)?(\d+)\/history$/);
  if (chatHistoryMatch && req.method === 'GET') {
    if (!chatAuthed(req, url, res)) return chat401();
    const row = chatHistoryMatch[1] === 'r'
      ? chatSessionByRowid(+chatHistoryMatch[2])
      : chatSessionRow(+chatHistoryMatch[2]);
    if (!row) return send(404, 'application/json', JSON.stringify({ error: 'no such session' }));
    const { lines, logMissing, logError } = chatHistory(row);
    return send(200, 'application/json', JSON.stringify({ session: row, lines, logMissing, logError }));
  }
  // grant/revoke the "chat" user write access to a repo (collaborator API)
  if (url.pathname === '/api/chat/grant' && req.method === 'POST') {
    if (!chatAuthed(req, url, res)) return chat401();
    if (!CFG.chatGiteaToken) return send(502, 'application/json', JSON.stringify({ error: 'AGENT_CHAT_TOKEN not configured' }));
    let body = '';
    req.on('data', (d) => { body += d; if (body.length > 256 * 1024) { send(413, 'text/plain', 'body too large'); req.destroy(); } });
    req.on('end', async () => {
      try {
        const { repo, grant } = JSON.parse(body);
        if (!/^[^/]+\/[^/]+$/.test(repo ?? '')) throw new Error('repo must be owner/name');
        const res = await fetch(`${CFG.giteaApi}/repos/${repo}/collaborators/${CFG.chatLogin}`, {
          method: grant ? 'PUT' : 'DELETE',
          headers: { Authorization: `token ${CFG.adminToken}`, 'content-type': 'application/json' },
          body: grant ? JSON.stringify({ role: 'write', permission: 'write' }) : undefined,
        });
        if (!res.ok) throw new Error(`collaborator API → ${res.status}`);
        if (grant) db.prepare('INSERT INTO chat_grants (repo) VALUES (?) ON CONFLICT(repo) DO UPDATE SET granted_at=datetime(\'now\')').run(repo);
        else db.prepare('DELETE FROM chat_grants WHERE repo=?').run(repo);
        console.log(`[chat] ${CFG.chatLogin} ${grant ? 'granted write on' : 'revoked from'} ${repo}`);
        send(200, 'application/json', '{"ok":true}');
      } catch (e) { send(400, 'application/json', JSON.stringify({ error: e.message })); }
    });
    return;
  }
  const chatMsgMatch = url.pathname.match(/^\/api\/chat\/(\d+)\/message$/);
  if (chatMsgMatch && req.method === 'POST') {
    if (!chatAuthed(req, url, res)) return chat401();
    let body = '';
    req.on('data', (d) => { body += d; if (body.length > 256 * 1024) { send(413, 'text/plain', 'body too large'); req.destroy(); } });
    req.on('end', async () => {
      try {
        await chatMessage(+chatMsgMatch[1], JSON.parse(body).message);
        send(200, 'application/json', '{"ok":true}');
      } catch (e) { send(400, 'application/json', JSON.stringify({ error: e.message })); }
    });
    return;
  }
  const chatAbortMatch = url.pathname.match(/^\/api\/chat\/(\d+)\/abort$/);
  if (chatAbortMatch && req.method === 'POST') {
    if (!chatAuthed(req, url, res)) return chat401();
    try { await chatAbort(+chatAbortMatch[1]); send(200, 'application/json', '{"ok":true}'); }
    catch (e) { send(400, 'application/json', JSON.stringify({ error: e.message })); }
    return;
  }
  // cast a poll vote (issue #40 §2) — the server echoes it as a poll_vote
  // transcript event (logged + broadcast), so the tally is shared and
  // survives reload
  const chatVoteMatch = url.pathname.match(/^\/api\/chat\/(\d+)\/vote$/);
  if (chatVoteMatch && req.method === 'POST') {
    if (!chatAuthed(req, url, res)) return chat401();
    let body = '';
    req.on('data', (d) => { body += d; if (body.length > 256 * 1024) { send(413, 'text/plain', 'body too large'); req.destroy(); } });
    req.on('end', async () => {
      try {
        const v = JSON.parse(body);
        chatVote(+chatVoteMatch[1], v.idx, v.option, v.dir);
        send(200, 'application/json', '{"ok":true}');
      } catch (e) { send(400, 'application/json', JSON.stringify({ error: e.message })); }
    });
    return;
  }
  const chatItemMatch = url.pathname.match(/^\/api\/chat\/(\d+)$/);
  if (chatItemMatch) {
    if (!chatAuthed(req, url, res)) return chat401();
    const c = chats.get(+chatItemMatch[1]);
    if (!c) return send(404, 'application/json', '{}');
    if (req.method === 'DELETE') { chatKill(c, 'closed by user'); return send(200, 'application/json', '{"ok":true}'); }
    return send(200, 'application/json', JSON.stringify(chatJson(c)));
  }
  const chatStreamMatch = url.pathname.match(/^\/chat\/(\d+)\/stream$/);
  if (chatStreamMatch) {
    if (!chatAuthed(req, url, res)) return chat401();
    const c = chats.get(+chatStreamMatch[1]);
    if (!c) return send(404, 'text/plain', 'no such chat');
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    // add the client BEFORE writing the replay: a chatSay() in the window
    // between the replay writes and a late add would be lost forever for
    // this client (already replayed, not yet in the live set) — the
    // response renders "missing" in the UI. With the add first, a racing
    // chatSay reaches this client live. The replay then iterates a SNAPSHOT
    // of the lines — a line appended mid-replay is already in the live set
    // (delivered exactly once, live) and is NOT re-delivered by the replay;
    // iterating the live array would deliver it twice (once live, once when
    // the iterator reaches the appended element) — and the transcript
    // reducer is NOT idempotent for a duplicated settled block
    c.clients.add(res);
    req.on('close', () => c.clients.delete(res));
    for (const line of [...c.lines]) res.write(`data: ${line}\n\n`); // replay (snapshot), then live
    // chatKill may have run between chats.get() and the add above (it
    // clears the client set) — such a response would never be ended, so
    // end it ourselves (if the kill runs LATER, we are in its client set
    // and it ends us — the add/check is synchronous, so no gap)
    if (c.dead) { res.write('event: done\ndata: \n\n'); res.end(); }
    return;
  }
  // clear the chat session cookie (authenticates via cookie/param, then
  // the clearing set-cookie overwrites the one chatAuthed() just set)
  if (url.pathname === '/api/chat/logout' && req.method === 'POST') {
    if (!chatAuthed(req, url, res)) return chat401();
    res.setHeader('set-cookie', `${CHAT_COOKIE}=; Path=/; Max-Age=0`);
    res.setHeader('set-cookie', `${UI_COOKIE}=; Path=/; Max-Age=0`);
    return send(200, 'application/json', '{"ok":true}');
  }

  // /chat, /chat/<id>, /chat/r<rowid> are SPA-migrated (SPA_ROUTES serves
  // the shell; the SPA falls back to the transcript view for dead sessions)

  // live update feed for the dashboard: pages swap their <main> in place
  // on any event (see live.mjs) — replaces the old 3s full-page reload
  if (url.pathname === '/live/stream') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    res.write('data: hello\n\n');
    liveAdd(res);
    req.on('close', () => liveRemove(res));
    return;
  }

  if (url.pathname === '/healthz') return send(200, 'application/json', JSON.stringify({ ok: true, active: activeCount(), repos: managedRepos() }));
  if (url.pathname === '/api/tasks') {
    // ?limit=N (default 100, capped at 1000) — the task history is unbounded,
    // so callers that want more than the default page ask for it explicitly
    const lim = Math.min(Math.max(parseInt(url.searchParams.get('limit'), 10) || 100, 1), 1000);
    return send(200, 'application/json', JSON.stringify(db.prepare('SELECT * FROM tasks ORDER BY id DESC LIMIT ?').all(lim)));
  }
  // POST /api/tasks/<id>/retry — manually re-run a failed task
  const taskRetryMatch = url.pathname.match(/^\/api\/tasks\/(\d+)\/retry$/);
  if (taskRetryMatch && req.method === 'POST') {
    const id = +taskRetryMatch[1];
    const t = db.prepare('SELECT * FROM tasks WHERE id=?').get(id);
    if (!t) return send(404, 'application/json', JSON.stringify({ error: `no task ${id}` }));
    if (t.status !== 'failure' && t.status !== 'canceled')
      return send(400, 'application/json', JSON.stringify({ error: `task ${id} is '${t.status}', not 'failure'/'canceled'` }));
    db.prepare(
      `INSERT INTO tasks (repo, issue, agent, kind, cpath, line, body, parent_id, round, pr, retried_of)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(t.repo, t.issue, t.agent, t.kind, t.cpath, t.line, t.body, t.parent_id, t.round, t.pr, t.id);
    const newId = db.prepare('SELECT last_insert_rowid() id').get().id;
    kick();
    liveBroadcast('tasks');
    return send(200, 'application/json', JSON.stringify({ ok: true, newTaskId: newId }));
  }
  // POST /api/tasks/<id>/stop — cancel a queued/running task on demand
  const taskStopMatch = url.pathname.match(/^\/api\/tasks\/(\d+)\/stop$/);
  if (taskStopMatch && req.method === 'POST') {
    const id = +taskStopMatch[1];
    try {
      await cancelTask(id);
      send(200, 'application/json', '{"ok":true}');
    } catch (e) {
      send(400, 'application/json', JSON.stringify({ error: e.message }));
    }
    return;
  }
  if (url.pathname === '/api/stats' && req.method === 'GET')
    return send(200, 'application/json', JSON.stringify(statsData()));
  // GET /api/board — the /board page: cross-repo issue/PR board, live from
  // the Gitea API (ui/board.mjs, 30s TTL cache). 200 with {err} (not 5xx)
  // so the page can render the diagnostic inline
  if (url.pathname === '/api/board' && req.method === 'GET') {
    try { return send(200, 'application/json', JSON.stringify(await boardData())); }
    catch (e) { return send(200, 'application/json', JSON.stringify({ err: e.message })); }
  }
  // GET /api/funky — the /funky page: roast-metrics from Gitea + the task DB.
  // 200 with {err} (not 5xx) so the page can render the diagnostic inline
  if (url.pathname === '/api/funky' && req.method === 'GET') {
    try { return send(200, 'application/json', JSON.stringify(await funkyData())); }
    catch (e) { return send(200, 'application/json', JSON.stringify({ err: e.message })); }
  }
  // ── inference backends (inference.json — see inference.mjs) ──
  const readJson = (rq) => new Promise((resolve, reject) => {
    let body = '';
    rq.on('data', (d) => { body += d; if (body.length > 256 * 1024) { reject(new Error('body too large')); rq.destroy(); } });
    rq.on('end', () => { try { resolve(body ? JSON.parse(body) : {}); } catch { reject(new Error('bad json')); } });
  });
  const backendApi = async (fn) => {
    try { await fn(); send(200, 'application/json', '{"ok":true}'); }
    catch (e) { send(400, 'application/json', JSON.stringify({ error: e.message })); }
  };
  if (url.pathname === '/api/backends/baked' && req.method === 'GET')
    return send(200, 'application/json', JSON.stringify({ providers: await bakedProviderIds() }));
  // full data for the SPA /backends page: the registry WITH apiKey (the UI
  // is token-gated — same trust domain as the old server-rendered page,
  // which also embedded the key in the edit form), the live pickModel()
  // result, the pi baked default, the baked provider ids, and each
  // backend's model list (null = unreachable)
  if (url.pathname === '/api/backends/full' && req.method === 'GET') {
    const backends = readRegistry();
    const [picked, piDef, baked, bakedModels] = await Promise.all([pickModel(), piDefaultModel(), bakedProviderIds(), bakedModelTables()]);
    const models = await Promise.all(backends.map((b) => backendModels(b).catch(() => null)));
    return send(200, 'application/json', JSON.stringify({ backends, models, picked, piDefault: piDef, baked, bakedModels, images: CFG.images }));
  }
  // list backends as JSON (apiKey redacted) — the /backends page renders the
  // registry server-side, but API clients (the TUI) need a plain list
  if (url.pathname === '/api/backends' && req.method === 'GET')
    return send(200, 'application/json', JSON.stringify(readRegistry().map(({ apiKey, ...rest }) => rest)));
  if (url.pathname === '/api/backends' && req.method === 'POST')
    return backendApi(async () => { await addBackend(await readJson(req)); });
  // reachability probe — tests from 2pizzas's OWN vantage (the container that
  // calls the backend), not the host. POST = an arbitrary url (add-form, before
  // saving); GET :id/test = a saved backend. Always 200; the body carries
  // ok/models/error/hint so the UI can render the diagnostic.
  if (url.pathname === '/api/backends/test' && req.method === 'POST') {
    const f = await readJson(req);
    return send(200, 'application/json', JSON.stringify(await probeBackend({ url: String(f.url || ''), apiKey: String(f.apiKey || '') })));
  }
  const backendTestMatch = url.pathname.match(/^\/api\/backends\/([^/]+)\/test$/);
  if (backendTestMatch && req.method === 'GET') {
    const id = decodeURIComponent(backendTestMatch[1]);
    const b = readRegistry().find((x) => x.id === id);
    if (!b) return send(404, 'application/json', JSON.stringify({ error: `no backend ${id}` }));
    return send(200, 'application/json', JSON.stringify(await probeBackend(b)));
  }
  const backendItemMatch = url.pathname.match(/^\/api\/backends\/([^/]+)(?:\/(up|down))?$/);
  if (backendItemMatch && url.pathname !== '/api/backends/baked') {
    const id = decodeURIComponent(backendItemMatch[1]);
    if (req.method === 'DELETE') return backendApi(() => deleteBackend(id));
    if (req.method === 'PATCH') return backendApi(async () => { await updateBackend(id, await readJson(req)); });
    if (backendItemMatch[2] && req.method === 'POST') return backendApi(() => moveBackend(id, backendItemMatch[2]));
  }
  // GET /api/repos — the SPA /repos page: per-repo task counts + the global
  // webhook status (checked via psql like seed.sh — Gitea 1.27 has no API
  // for system webhooks)
  if (url.pathname === '/api/repos' && req.method === 'GET') {
    let webhook = { ok: false, msg: 'check failed (gitea-db unreachable?)' };
    try {
      const out = await execFileP('docker', ['exec', CFG.giteaDbContainer, 'psql', '-U', CFG.giteaDbUser, '-d', CFG.giteaDbName, '-tAc', "SELECT id FROM webhook WHERE is_system_webhook AND url LIKE '%:3001/webhook' LIMIT 1"], { timeout: 5000 });
      webhook = out.trim() ? { ok: true, id: out.trim() } : { ok: false, msg: 'missing — run ./seed.sh' };
    } catch { /* left as failed */ }
    const repos = (await managedRepos()).map((r) => {
      const [tot, ok, bad, last, added] = [
        db.prepare('SELECT COUNT(*) n FROM tasks WHERE repo=?').get(r).n,
        db.prepare("SELECT COUNT(*) n FROM tasks WHERE repo=? AND status='success'").get(r).n,
        db.prepare("SELECT COUNT(*) n FROM tasks WHERE repo=? AND status='failure'").get(r).n,
        db.prepare('SELECT MAX(created_at) t FROM tasks WHERE repo=?').get(r).t,
        db.prepare('SELECT added_at FROM managed_repos WHERE owner=? AND name=?').get(...r.split('/'))?.added_at,
      ];
      return { repo: r, auto: !CFG.repos.includes(r), added, tot, ok, bad, last, mode: releaseMode(r) };
    });
    return send(200, 'application/json', JSON.stringify({ webhook, repos }));
  }
  // GET /api/android — the SPA /android page (job list folded to a flag
  // server-side; the runs API doesn't expose labels)
  if (url.pathname === '/api/android' && req.method === 'GET') {
    let runs = [], err = null;
    if (!CFG.adminToken) err = 'ADMIN_TOKEN not set — cannot list actions runs (add it to 2pizzas in docker-compose.yml)';
    else { try { runs = await androidRuns(30); } catch (e) { err = e.message; } }
    return send(200, 'application/json', JSON.stringify({
      err,
      runs: runs.map((r) => ({
        id: r.id, repo: r.repository.full_name, head_branch: r.head_branch || '',
        display_title: r.display_title || '', run_attempt: r.run_attempt,
        started_at: r.started_at || '—', status: r.status, conclusion: r.conclusion,
      })),
    }));
  }
  // GET /api/pages — the SPA /pages page (per-site sync status)
  if (url.pathname === '/api/pages' && req.method === 'GET')
    return send(200, 'application/json', JSON.stringify({ sites: await pagesStatus() }));
  // GET /api/infra — the SPA /infra page: live docker status + agent task
  // activity + inference backend state for the block diagram
  if (url.pathname === '/api/infra' && req.method === 'GET') {
    const backends = readRegistry();
    const first = backends[0];
    const [running, models, busy] = await Promise.all([
      dockerNames(),
      first ? backendModels(first).catch(() => null) : null,
      Promise.resolve(db.prepare("SELECT agent FROM tasks WHERE status IN ('queued','running')").all().map((r) => r.agent)),
    ]);
    const up = (n) => running === null ? null : running.has(n);
    const pagesUp = CFG.pagesSites.length
      ? CFG.pagesSites.map((s) => s.split(':')[2]).map(up).every((u) => u === true)
      : null;
    return send(200, 'application/json', JSON.stringify({
      agents: { pi: CFG.agents.pi.login, opencode: CFG.agents.opencode.login, review: CFG.review.login },
      busy: [...new Set(busy)],
      docker: running === null ? null : {
        gitea: up('gitea') && up('gitea-db-1'),
        db: up('gitea-db-1'),
        dispatcher: up('gitea-2pizzas'),
        runner: up('gitea-runner'),
        androidRunner: up('gitea-android-runner'),
        pages: pagesUp,
        chatN: [...running].filter((n) => n.startsWith('tea-chat-')).length,
      },
      managedN: (await managedRepos()).length,
      backend: {
        id: first?.id ?? '', url: first?.url ?? '', n: backends.length,
        loaded: models ? models.filter((m) => m.loaded).map((m) => m.id) : [],
        reachable: !!models,
      },
      pagesSites: CFG.pagesSites.map((s) => { const [repo, port] = s.split(':'); return { repo, port }; }),
    }));
  }
  // ── git-flow release cuts (issue #54) — below readJson's declaration ──
  // POST /api/repos/<owner>/<name>/release {version} — cut release/vX.Y from
  // develop head + a PR into main (human-merged; 2pizzas tags after merge)
  const repoReleaseMatch = url.pathname.match(/^\/api\/repos\/(.+)\/release$/);
  if (repoReleaseMatch && req.method === 'POST') {
    const repo = decodeURIComponent(repoReleaseMatch[1]);
    try {
      const b = await readJson(req);
      const version = normalizeVersion(b.version);
      if (!version) return send(400, 'application/json', JSON.stringify({ error: 'version must look like X.Y (e.g. "1.2")' }));
      const res = await cutRelease(repo, version);
      send(200, 'application/json', JSON.stringify({ ok: true, version, ...res }));
    } catch (e) { send(400, 'application/json', JSON.stringify({ error: e.message })); }
    return;
  }
  // PATCH /api/repos/<owner>/<name>/mode {mode} — release mode manual|milestone
  const repoModeMatch = url.pathname.match(/^\/api\/repos\/(.+)\/mode$/);
  if (repoModeMatch && req.method === 'PATCH') {
    const repo = decodeURIComponent(repoModeMatch[1]);
    try {
      const b = await readJson(req);
      setReleaseMode(repo, b.mode);
      send(200, 'application/json', JSON.stringify({ ok: true, mode: b.mode }));
    } catch (e) { send(400, 'application/json', JSON.stringify({ error: e.message })); }
    return;
  }
  // remove a self-enrolled repo (env-listed ones are pinned — no-op → 404)
  const repoDelMatch = url.pathname.match(/^\/api\/repos\/(.+)$/);
  if (repoDelMatch && req.method === 'DELETE') {
    const [owner, name] = decodeURIComponent(repoDelMatch[1]).split('/');
    const res = db.prepare('DELETE FROM managed_repos WHERE owner=? AND name=?').run(owner, name);
    if (!res.changes) return send(404, 'application/json', JSON.stringify({ error: 'not self-enrolled (env-pinned or unknown)' }));
    console.log(`[repos] ${owner}/${name} removed from managed repos`);
    return send(200, 'application/json', '{"ok":true}');
  }
  const apiTaskMatch = url.pathname.match(/^\/api\/task\/(\d+)$/);
  if (apiTaskMatch) {
    const t = db.prepare('SELECT * FROM tasks WHERE id=?').get(+apiTaskMatch[1]);
    if (!t) return send(404, 'application/json', '{}');
    // kids (review chain) for the SPA detail view — TUI ignores the extra field
    const kids = db.prepare('SELECT id FROM tasks WHERE parent_id = ?').all(t.id).map((k) => k.id);
    return send(200, 'application/json', JSON.stringify({ ...t, kids }));
  }
  // settled log tail (last 400 renderable lines) for the SPA task view
  // Does a raw log line render in the settled view? Server-side twin of
  // parseTaskLine (src/lib/hl.mjs) — true iff parseTaskLine(line) is
  // non-null: settled event JSON (user_message/text_block/tool_call/
  // gitea_ref/settle/compacted/error) + plain console text + [2pizzas]
  // markers, EXCEPT [2pizzas] usage: (carried by the ctx footer) and the
  // live-only events the filters also write to the log (text_delta,
  // thinking_delta, tool_end, working, auto_retry, …).
  const settledLineRenders = (line) => {
    if (typeof line !== 'string' || !line.trim()) return false;
    if (line.startsWith('[2pizzas] usage:')) return false;
    try {
      return ['user_message', 'text_block', 'tool_call', 'gitea_ref', 'settle', 'compacted', 'error']
        .includes(JSON.parse(line).type);
    } catch { return true; } // non-JSON string → console block / [2pizzas] marker
  };
  const taskLogMatch = url.pathname.match(/^\/api\/task\/(\d+)\/log$/);
  if (taskLogMatch && req.method === 'GET') {
    const t = db.prepare('SELECT id FROM tasks WHERE id=?').get(+taskLogMatch[1]);
    if (!t) return send(404, 'application/json', '{}');
    const f = logPath(t.id);
    // Serve the tail PRE-FILTERED to the renderable lines. The filters write
    // live-only events (text_delta, thinking_delta, tool_end, working, …) to
    // the log too, and the settled parse skips them — slicing raw lines would
    // push the rendered events out of the window (a long delta-heavy final
    // response leaves only the last block visible). Take the last 400 of the
    // renderable lines, not the raw ones. Fall back to raw only if nothing
    // renders (degenerate/in-progress log), so the view is never blank.
    // an absent log is an EMPTY log — '(no log yet)' would parse as an
    // agent text block in the view; the page shows its own placeholder
    let log = '';
    if (fs.existsSync(f)) {
      const lines = fs.readFileSync(f, 'utf8').split('\n');
      const rendered = lines.filter(settledLineRenders);
      log = (rendered.length ? rendered : lines).slice(-400).join('\n');
    }
    return send(200, 'application/json', JSON.stringify({ log }));
  }
  const streamMatch = url.pathname.match(/^\/task\/(\d+)\/stream$/);
  if (streamMatch) {
    const t = db.prepare('SELECT * FROM tasks WHERE id=?').get(+streamMatch[1]);
    if (!t) return send(404, 'text/plain', 'no such task');
    // SSE tail of the task log: emits each complete line as it hits the file.
    // off = bytes already sent; pend = bytes read but not yet flushed (the
    // pending partial line). The read MUST start at off+pend — starting at
    // `off` re-reads the pending bytes and concatenates them onto `tail`
    // again on every tick, garbling a long partial line (e.g. streamed
    // thinking) into growing-prefix duplicates.
    const logfile = logPath(t.id);
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    const dec = new StringDecoder('utf8'); // never split a multi-byte char at a chunk edge
    let off = 0, pend = 0, tail = '';
    const tick = () => {
      try {
        const size = fs.statSync(logfile).size;
        if (size > off + pend) {
          const len = Math.min(size - off - pend, 1 << 20);
          const buf = Buffer.alloc(len);
          const fd = fs.openSync(logfile, 'r');
          fs.readSync(fd, buf, 0, len, off + pend);
          fs.closeSync(fd);
          pend += len;
          const txt = tail + dec.write(buf);
          const end = txt.lastIndexOf('\n');
          if (end >= 0) {
            const complete = txt.slice(0, end + 1);
            for (const line of complete.split('\n').slice(0, -1)) res.write(`data: ${line.replace(/\r?$/, '')}\n\n`);
            const flushed = Buffer.byteLength(complete); // exact: only full chars in `complete`
            off += flushed;
            pend -= flushed;
            tail = txt.slice(end + 1);
          } else tail = txt;
        }
      } catch { /* log file not created yet */ }
      const cur = db.prepare('SELECT status FROM tasks WHERE id=?').get(t.id);
      if (cur && !['queued', 'running'].includes(cur.status)) {
        clearInterval(iv);
        res.write('event: done\ndata: \n\n');
        res.end();
      }
    };
    const iv = setInterval(tick, 250);
    tick();
    req.on('close', () => clearInterval(iv));
    return;
  }
  if (url.pathname === '/assets/gitea-theme.css') {
    const th = giteaTheme();
    return send(200, 'text/css', th.css || '/* gitea theme css unavailable — UI uses fallback palette */');
  }

  // ── Svelte SPA (built by vite — see vite.config.mjs / Dockerfile ui stage) ──
  // Every route serves the SPA shell (ui/ keeps only the theme CSS for the
  // 401 unlock form + the /api/stats JSON data). Static assets live under
  // /ui/ (the vite `base`), so they never collide with /assets/*.
  const UI_DIST = path.join(path.dirname(new URL(import.meta.url).pathname), 'ui', 'dist');
  // must stay in sync with SPA routes in src/lib/router.mjs
  const SPA_ROUTES = [/^\/stats$/, /^\/funky$/, /^\/tasks$/, /^\/task\/\d+$/, /^\/chat$/, /^\/chat\/\d+$/, /^\/chat\/r\d+$/, /^\/backends$/, /^\/settings$/, /^\/repos$/, /^\/board$/, /^\/android$/, /^\/pages$/, /^\/infra$/, /^\/$/];
  const uiFile = (reqPath) => {
    const rel = reqPath === '/ui' ? 'index.html' : reqPath.slice(4);
    const file = path.normalize(path.join(UI_DIST, rel));
    if (!file.startsWith(UI_DIST) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return null;
    return file;
  };
  if (url.pathname === '/ui' || url.pathname.startsWith('/ui/')) {
    const file = uiFile(url.pathname);
    if (!file) return send(404, 'text/plain', 'not found');
    const t = file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : file.endsWith('.svg') ? 'image/svg+xml' : 'text/html';
    return send(200, t, fs.readFileSync(file));
  }
  if (SPA_ROUTES.some((re) => re.test(url.pathname)))
    return send(200, 'text/html', fs.readFileSync(path.join(UI_DIST, 'index.html')));

  // / (home) is SPA-migrated (SPA_ROUTES serves the shell)
  // /infra is SPA-migrated (SPA_ROUTES serves the shell)
  // /tasks + /task/<id> are SPA-migrated (SPA_ROUTES above serves the shell)
  // /repos, /android, /pages, /backends, /settings are SPA-migrated (SPA_ROUTES serves the shell)
  // /backends and /settings are SPA-migrated (SPA_ROUTES serves the shell)
  send(404, 'text/plain', 'not found');
});

server.listen(CFG.port, () => {
  console.log(`[2pizzas] listening on :${CFG.port}`);
  console.log(`[2pizzas] repos (poll fallback): ${managedRepos().join(', ') || '(none)'} — new repos self-enroll on @agent mention`);
  console.log(`[2pizzas] images: pi=${CFG.images.pi} opencode=${CFG.images.opencode} review=${CFG.images.review}`);
  console.log(`[2pizzas] review chain: ${CFG.review.token ? `enabled (max ${CFG.reviewMaxRounds} rounds)` : 'DISABLED (no AGENT_REVIEW_TOKEN)'}`);
  console.log(`[2pizzas] webhook secret: ${CFG.secret ? 'set' : 'NOT SET (dev mode: signatures not verified)'}`);
  (async () => {
    try {
      for (const b of readRegistry()) {
        try {
          const ms = await backendModels(b);
          const loaded = ms.filter((m) => m.loaded).map((m) => m.id).join(', ') || 'none';
          console.log(`[inference] ${b.id} (p${b.priority}) ${b.url}: ${ms.map((m) => m.id).join(', ') || 'no models'} · loaded: ${loaded}`);
        } catch (e) { console.error(`[inference] ${b.id} (${b.url}): ${e.message}`); }
      }
      console.log(`[inference] pi baked default: ${JSON.stringify(await piDefaultModel())}`);
    } catch (e) { console.error(`[inference] ${e.message}`); }
  })();
});
