<script>
  import { onMount } from 'svelte';
  import { live } from '../lib/live.mjs';
  import { getJson, postJson, patchJson } from '../lib/api.mjs';
  import { giteaRepoHref } from '../lib/hl.mjs';
  import Loading from '../components/Loading.svelte';

  let data = $state(null);
  let err = $state('');

  const load = () =>
    getJson('/api/repos')
      .then((d) => { data = d; err = ''; })
      .catch((e) => { err = e.message; });

  onMount(load);
  $effect(() => { if ($live) load(); });

  const del = async (repo) => {
    if (!confirm(`remove ${repo} from managed repos?`)) return;
    try {
      const r = await fetch(`/api/repos/${encodeURIComponent(repo)}`, { method: 'DELETE' });
      if (r.ok) load();
      else alert((await r.json().catch(() => ({}))).error || `request failed: ${r.status}`);
    } catch (e) { alert(e.message); }
  };

  // git-flow (issue #54): cut a release — branch release/vX.Y from develop
  // head + a PR into main (human-merged; 2pizzas tags after the merge)
  const cut = async (repo) => {
    const v = prompt(`release version for ${repo} (e.g. 1.2):`);
    if (v === null) return;
    try {
      const r = await postJson(`/api/repos/${encodeURIComponent(repo)}/release`, { version: v });
      alert(`release ${r.version} → PR #${r.pr}${r.created ? '' : ' (existing — branch/PR already there)'}`);
    } catch (e) { alert(e.message); }
  };
  const setMode = async (repo, mode) => {
    // the /mode route is PATCH-only — postJson (POST) would 404
    try { await patchJson(`/api/repos/${encodeURIComponent(repo)}/mode`, { mode }); load(); }
    catch (e) { alert(e.message); }
  };
</script>

{#if err}
  <p class="err">{err}</p>
{:else if !data}
  <Loading />
{:else}
  <p>
    global webhook:
    {#if data.webhook.ok}
      <span class="hook ok">✓ id {data.webhook.id} — fires for every repo, new ones included</span>
    {:else}
      <span class="hook bad">✗ {data.webhook.msg}</span>
    {/if}
  </p>
  <div class="list">
    {#each data.repos as r (r.repo)}
      <div class="item">
        <a class="l1" href={giteaRepoHref(r.repo)}>
          {r.repo}
          <span class="meta">{r.auto ? `auto · ${r.added ?? ''}` : 'env'}</span>
          {#if r.auto}<span class="del" title="remove from managed repos"
            onclick={(e) => { e.preventDefault(); e.stopPropagation(); del(r.repo); }}>✕</span>{/if}
        </a>
        <div class="l2">{r.tot} tasks ({r.ok} ok / {r.bad} failed) · last activity: {r.last ?? '—'}</div>
        <div class="ctl">
          <select class="mode" title="release mode — manual cut, or auto-cut when a milestone completes"
            value={r.mode} onchange={(e) => setMode(r.repo, e.target.value)}>
            <option value="manual">release: manual</option>
            <option value="milestone">release: milestone</option>
          </select>
          <button class="cut" onclick={() => cut(r.repo)}>cut release</button>
        </div>
      </div>
    {/each}
    <div class="item">
      <div class="l2">
        repos self-enroll: mention <code>@pi</code> or <code>@opencode</code> on an issue in ANY repo —
        2pizzas persists it and grants the agent users write access automatically. <code>AGENTD_REPOS</code> in .env
        pins repos (no ✕); the ✕ removes a self-enrolled repo (its collaborator grants stay in Gitea — remove them there
        too if you want them gone)
      </div>
    </div>
  </div>
{/if}
