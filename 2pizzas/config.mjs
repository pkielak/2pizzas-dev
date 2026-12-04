// 2pizzas configuration — everything is env-injected by docker-compose (.env).
import fs from 'node:fs';

// Host-local bypass for the UI/chat token gates: Docker's DNAT rewrites
// host-originated sources (127.0.0.1:3001 — the SSH TUI, local curl) to the
// bridge gateway, so "local" == "source IP is our default-route gateway".
// Remote clients (tailscale/LAN — the ports are ufw-scoped to lo+tail+LAN)
// keep their real source IPs and stay token-gated. Someone already on the
// host has root anyway, so this widens nothing. Opt out with
// UI_TRUST_LOCAL=0 (e.g. a multi-user host with untrusted local users —
// then pass UI_TOKEN to the TUI/curl explicitly).
const hostGateway = (() => {
  try {
    for (const r of fs.readFileSync('/proc/net/route', 'utf8').trim().split('\n').slice(1)) {
      const [, dest, gw] = r.trim().split(/\s+/);
      if (dest === '00000000' && gw !== '00000000')
        return [6, 4, 2, 0].map((s) => parseInt(gw.slice(s, s + 2), 16)).join('.');
    }
  } catch { /* not linux? */ }
  return null;
})();
export const isHostLocal = (req) => {
  if (process.env.UI_TRUST_LOCAL === '0') return false;
  const ip = (req.socket?.remoteAddress || '').replace(/^::ffff:/, '');
  return !!hostGateway && ip === hostGateway;
};

export const CFG = {
  port: +(process.env.PORT || 3001),
  dataDir: process.env.DATA_DIR || '/data',
  // the host-side ABSOLUTE path of dataDir. 2pizzas talks to the HOST docker
  // daemon, which resolves `-v` sources as host paths — a container path
  // (e.g. /data/chat-sessions/…) would auto-create a stray host dir and
  // session resume would silently never work. setup.sh writes it to .env
  dataHostDir: process.env.DATA_HOST_DIR || '',
  secret: process.env.WEBHOOK_SECRET || '',
  // Per-agent Gitea identities: each work agent is its OWN user (native
  // @mention autocomplete + per-agent commit/PR attribution). The review
  // user carries TWO tokens: a read one (the reviewer container clones
  // with it — it physically cannot push) and a write one held by 2pizzas
  // ONLY (it posts the review verdicts). The legacy single "bot" user is
  // dormant on old instances; fresh instances never create it.
  // Agent names are configurable (setup.sh agent identities section) — the
  // internal keys (pi, opencode) map to docker images and stay stable;
  // the login is the Gitea username (lore name or technical name).
  agents: {
    pi: { login: process.env.AGENT_WORK1_NAME || 'pi', email: `${process.env.AGENT_WORK1_NAME || 'pi'}@localhost`, token: process.env.AGENT_WORK1_TOKEN || '' },
    opencode: { login: process.env.AGENT_WORK2_NAME || 'opencode', email: `${process.env.AGENT_WORK2_NAME || 'opencode'}@localhost`, token: process.env.AGENT_WORK2_TOKEN || '' },
  },
  review: {
    login: process.env.AGENT_REVIEW_NAME || 'review',
    email: `${process.env.AGENT_REVIEW_NAME || 'review'}@localhost`,
    token: process.env.AGENT_REVIEW_TOKEN || '',        // read:repository — reviewer clone
    postToken: process.env.AGENT_REVIEW_POST_TOKEN || '', // write — 2pizzas posts verdicts as review
  },
  giteaApi: process.env.GITEA_API || 'http://gitea:3000/api/v1', // reachable from THIS container
  giteaHost: process.env.GITEA_HOST || 'host.docker.internal:3000', // reachable from JOB containers (0.0.0.0 bind covers the gateway)
  // seed list of managed repos — self-enrolling (an @agent mention on an
  // unmanaged repo persists it in managed_repos and grants the bot write
  // access) makes this a convenience, not a gate
  repos: (process.env.AGENTD_REPOS || '').split(',').map((s) => s.trim()).filter(Boolean),
   images: {
    pi: process.env.AGENT_IMAGE_PI || 'agent-sandbox:pi',
    opencode: process.env.AGENT_IMAGE_OPENCODE || 'agent-sandbox:opencode',
    review: process.env.AGENT_IMAGE_REVIEW || 'agent-sandbox:review',
  },
  reviewMaxRounds: +(process.env.REVIEW_MAX_ROUNDS || 3),
  // auto-merge CI gate (issue #54): poll the PR head-SHA statuses until
  // green; after ciTimeoutMs a "CI unknown" comment is posted and no merge
  ciTimeoutMs: +(process.env.CI_TIMEOUT_MINUTES || 30) * 60_000,
  ciPollMs: +(process.env.CI_POLL_SECONDS || 30) * 1000,
  // legacy sender — old instances have comments/commits by the dormant
  // "bot" user; keep it on the no-self-react list (fresh instances: no such user)
  botLogin: 'bot',
  themeUser: process.env.AGENTD_THEME_USER || 'admin',   // whose Gitea theme the UI mirrors
  giteaContainer: process.env.GITEA_CONTAINER || 'gitea',  // theme asset discovery (docker exec grep on the binary)
  giteaDbContainer: process.env.GITEA_DB_CONTAINER || 'gitea-db-1',
  giteaDbUser: process.env.GITEA_DB_USER || 'postgres',
  giteaDbName: process.env.GITEA_DB_NAME || 'gitea',
  adminToken: process.env.ADMIN_TOKEN || '', // admin-scope token — actions runs API
  pagesSites: (process.env.PAGES_SITES || '').split(',').map((s) => s.trim()).filter(Boolean),
  chatToken: process.env.CHAT_TOKEN || '',   // optional gate for /chat + /api/chat* (UI is tailnet-reachable)
  uiToken: process.env.UI_TOKEN || '',       // gate for the WHOLE 2pizzas UI (falls back to CHAT_TOKEN)
  // /chat agents act as the separate "chat" Gitea user (audit separation from
  // task work): the token goes into the chat containers; per-repo WRITE
  // access is still gated by collaborator grants (managed from the /chat UI)
  chatGiteaToken: process.env.AGENT_CHAT_TOKEN || '',
  chatLogin: process.env.AGENT_CHAT_NAME || 'chat',
  // dormant agent logins — old usernames kept for history attribution
  // (existing commits/comments reference them; they never act again)
  dormantLogins: (process.env.AGENT_DORMANT_LOGINS || '').split(',').map((s) => s.trim()).filter(Boolean),
  chatIdleMs: +(process.env.CHAT_IDLE_MINUTES || 30) * 60_000,  // kill idle chat containers
  chatNetwork: process.env.CHAT_NETWORK || 'gitea_gitea',  // chat containers join it (reached by name)
  // resource caps for the long-lived, user-spawned chat containers — inference
  // runs on the host's llama.cpp, so the container only needs room for node +
  // git clones + light builds; without caps a runaway chat process is a host DoS
  chatMemory: process.env.CHAT_MEMORY || '4g',
  chatCpus: process.env.CHAT_CPUS || '2',
  // cap for the one-shot agent JOB containers (task pump runs 1 concurrent) —
  // keeps the host cores reserved for llama.cpp (see setup.sh CPU plan)
  agentCpus: process.env.AGENT_CPUS || '2',
  pollIntervalMs: 60_000,
  concurrency: 1,
  // inference backend registry (repo-root file, mounted ro) — see inference.mjs
  inferenceFile: process.env.INFERENCE_FILE || '/app/inference.json',
  // legacy single-backend fallback when inference.json is absent
  llamaUrl: (process.env.LLAMA_CPP_URL || 'http://localhost:8080').replace(/\/+$/, ''),
};

export const MARKER = '<!-- via:agent -->';
export const MENTIONS = [
  { agent: 'pi', re: new RegExp(`@${CFG.agents.pi.login}\\b`) },
  { agent: 'opencode', re: new RegExp(`@${CFG.agents.opencode.login}\\b`) },
];
