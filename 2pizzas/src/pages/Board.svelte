<script>
  import { onMount } from 'svelte';
  import { live } from '../lib/live.mjs';
  import { getJson } from '../lib/api.mjs';
  import { giteaRepoHref } from '../lib/hl.mjs';
  import { runPill } from '../lib/fmt.mjs';
  import Loading from '../components/Loading.svelte';

  let data = $state(null);
  let err = $state('');
  // filters + sort (all client-side over the live API data)
  let fRepo = $state('');
  let fLabel = $state('');
  let fAssignee = $state('');
  let fState = $state('');
  let fMile = $state('');
  let sort = $state('age');
  const load = () =>
    getJson('/api/board')
      .then((d) => { data = d; err = d.err || ''; })
      .catch((e) => { err = e.message; });

  onMount(load);
  // refetch this page's JSON on any live event — no HTML swap, focus-safe
  $effect(() => { if ($live) load(); });

  const key = (i) => `${i.repo}#${i.number}`;
  // the whole card is one clickable element → open in Gitea in a NEW tab
  // (the old expand/collapse button + "open in gitea" link are gone)
  const openGitea = (i) =>
    window.open(giteaRepoHref(i.repo, `${i.kind === 'pr' ? 'pulls' : 'issues'}/${i.number}`), '_blank', 'noopener');

  const age = (iso) => {
    if (!iso) return '—';
    const d = Date.now() - new Date(iso).getTime();
    const h = Math.floor(d / 36e5);
    const dy = Math.floor(h / 24);
    if (dy >= 30) return `${Math.floor(dy / 30)}mo`;
    if (dy >= 1) return `${dy}d`;
    if (h >= 1) return `${h}h`;
    return `${Math.max(1, Math.floor(d / 6e4))}m`;
  };
  const staleDays = (i) => {
    const t = new Date(i.updated);
    return Math.max(1, Math.floor((Date.now() - (t.getTime() || Date.now())) / 864e5));
  };

  // Gitea label colors are hex WITHOUT '#' (e.g. "2c58cc") — add the prefix
  // or the browser drops the whole declaration; pick text color by luminance
  // so chips stay readable on light label colors too.
  const labStyle = (c) => {
    const hex = String(c || '').replace(/^#/, '');
    if (!/^[0-9a-fA-F]{6}$/.test(hex)) return '';
    const lum =
      0.2126 * parseInt(hex.slice(0, 2), 16) +
      0.7152 * parseInt(hex.slice(2, 4), 16) +
      0.0722 * parseInt(hex.slice(4, 6), 16);
    return `background:#${hex};color:${lum > 150 ? '#000' : '#fff'}`;
  };

  // priority by conventional label names — p0/high first, no label last
  const prRank = (i) => {
    for (const l of i.labels) {
      const n = l.name.toLowerCase();
      if (['urgent', 'p0', 'high', 'critical'].includes(n)) return 0;
      if (['p1', 'medium', 'normal'].includes(n)) return 1;
      if (['p2', 'low'].includes(n)) return 2;
    }
    return 3;
  };

  const opts = $derived(
    data
      ? {
          repos: data.repos.map((r) => r.repo),
          labels: [...new Set(data.labels.map((l) => l.name))].sort((a, b) => a.localeCompare(b)),
          assignees: data.assignees.map((a) => a.login),
          miles: [...new Set(data.items.filter((i) => i.milestone).map((i) => i.milestone.title))].sort((a, b) => a.localeCompare(b)),
        }
      : { repos: [], labels: [], assignees: [], miles: [] },
  );

  const filtered = $derived(
    (data?.items || []).filter(
      (i) =>
        (!fRepo || i.repo === fRepo) &&
        (!fLabel || i.labels.some((l) => l.name === fLabel)) &&
        (!fAssignee || i.assignees.includes(fAssignee)) &&
        // the 'closed' filter must agree with the closed COLUMN, which hides
        // issues closed by a merged PR (their PR sits in the merged column)
        (!fState || (i.column === fState && (fState !== 'closed' || !i.closedByPull))) &&
        (!fMile || (i.milestone && i.milestone.title === fMile)),
    ),
  );

  const sorted = $derived.by(() => {
    const arr = [...filtered];
    const byAge = (a, b) => new Date(a.created) - new Date(b.created);
    if (sort === 'priority') arr.sort((a, b) => prRank(a) - prRank(b) || byAge(a, b));
    else if (sort === 'due')
      arr.sort((a, b) => {
        const da = a.milestone?.deadline ? new Date(a.milestone.deadline).getTime() : Infinity;
        const db = b.milestone?.deadline ? new Date(b.milestone.deadline).getTime() : Infinity;
        return da - db || byAge(a, b);
      });
    else arr.sort(byAge); // age: oldest first
    return arr;
  });

  const cols = $derived.by(() => ({
    open: sorted.filter((i) => i.column === 'open'),
    progress: sorted.filter((i) => i.column === 'progress'),
    agent: sorted.filter((i) => i.column === 'agent'),
    ready: sorted.filter((i) => i.column === 'ready'),
    merged: sorted.filter((i) => i.column === 'merged'),
    // closed = unmerged closed items — issues closed BY a merged PR are
    // redundant (their PR already sits in the merged column)
    closed: sorted.filter((i) => i.column === 'closed' && !i.closedByPull),
  }));
  const colHead = (c) =>
    c === 'progress' ? 'in progress'
    : c === 'agent' ? 'queue'
    : c;

  const msSorted = $derived(
    [...(data?.milestones || [])].sort((a, b) => b.pct - a.pct || a.title.localeCompare(b.title)),
  );

  const pill = (ci) => (ci ? runPill(ci) : null);
  const prState = (l) => (l.merged ? 'merged' : l.draft ? 'draft' : l.state === 'open' ? 'open' : 'closed');
</script>

{#snippet card(i)}
  <div class="kcard" class:stale={i.stale && i.state === 'open'}
       role="link" tabindex="0"
       onclick={() => openGitea(i)}
       onkeydown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openGitea(i); } }}>
    <span class="ktitle">{i.kind === 'pr' ? '⎇ ' : ''}{i.title}</span>
    <span class="kmeta">
      {i.repo} · {i.assignees.length ? i.assignees.join(', ') : 'unassigned'} · {age(i.created)}
      {#if i.agent} · <span class="kagent">⚙ {i.agent.agent} · {i.agent.status}</span>
      {:else if i.ready} · <span class="kagent">✓ reviewed</span>
      {/if}
    </span>
    {#if i.labels.length}
      <span class="klabs">
        {#each i.labels.slice(0, 3) as l}
          <span class="klab" style={labStyle(l.color)}>{l.name}</span>
        {/each}
        {#if i.labels.length > 3}<span class="kplus">+{i.labels.length - 3}</span>{/if}
      </span>
    {/if}
    {#if i.kind === 'issue'}
      <div class="ksec">{i.linked.length ? `linked PRs · ${i.linked.length}` : 'no linked PRs'}</div>
      {#each i.linked as l}
        <a class="kpr" href={giteaRepoHref(i.repo, `pulls/${l.number}`)} target="_blank" rel="noopener"
           onclick={(e) => e.stopPropagation()} onkeydown={(e) => e.stopPropagation()}>
          <span class="kpr-title">#{l.number} {l.title}</span>
          <span class="badge {l.merged ? 'badge-success' : l.draft ? 'badge-info' : ''}">{prState(l)}</span>
          {#if pill(l.ci)}<span class="{pill(l.ci).cls}">{pill(l.ci).text}</span>{/if}
        </a>
      {/each}
    {/if}
    <div class="kfoot">
      CI: {#if pill(i.ci)}<span class="{pill(i.ci).cls}">{pill(i.ci).text}</span>{:else}
      <span class="meta">no CI</span>{/if}
      · {i.comments} comments · updated {age(i.updated)}
    </div>
    {#if i.milestone}
      <div class="kfoot">milestone: {i.milestone.title}
        {#if i.milestone.deadline}· due {new Date(i.milestone.deadline).toLocaleDateString()}{/if}
      </div>
    {/if}
    {#if i.agent}
      <div class="kready">⚙ {i.agent.agent} is {i.agent.status === 'running' ? 'working' : 'queued'} ({i.agent.kind})</div>
    {/if}
    {#if i.ready}
      <div class="kready">✓ work + review done — ready for a human look</div>
    {/if}
    {#if i.stale && i.state === 'open'}
      <div class="kstale">⚠ no activity in {staleDays(i)} days</div>
    {/if}
  </div>
{/snippet}

{#if err}
  <p class="err">{err}</p>
{:else if !data}
  <Loading />
{:else}
  <p class="meta">
    {data.repos.length} repos · updated {new Date(data.at).toLocaleTimeString()}
  </p>

  <div class="filters">
    <select class="sel" value={fRepo} onchange={(e) => (fRepo = e.target.value)}>
      <option value="">all repos</option>
      {#each opts.repos as r}<option value={r}>{r}</option>{/each}
    </select>
    <select class="sel" value={fLabel} onchange={(e) => (fLabel = e.target.value)}>
      <option value="">all labels</option>
      {#each opts.labels as l}<option value={l}>{l}</option>{/each}
    </select>
    <select class="sel" value={fAssignee} onchange={(e) => (fAssignee = e.target.value)}>
      <option value="">all assignees</option>
      {#each opts.assignees as a}<option value={a}>{a}</option>{/each}
    </select>
    <select class="sel" value={fState} onchange={(e) => (fState = e.target.value)}>
      <option value="">all states</option>
      <option value="open">open</option>
      <option value="progress">in progress</option>
      <option value="agent">queue</option>
      <option value="ready">ready</option>
      <option value="merged">merged</option>
      <option value="closed">closed</option>
    </select>
    <select class="sel" value={fMile} onchange={(e) => (fMile = e.target.value)}>
      <option value="">all milestones</option>
      {#each opts.miles as m}<option value={m}>{m}</option>{/each}
    </select>
    <select class="sel" value={sort} onchange={(e) => (sort = e.target.value)}>
      <option value="age">sort: age</option>
      <option value="priority">sort: priority</option>
      <option value="due">sort: due date</option>
    </select>
  </div>

  <!-- 4 live columns in a row: open → in progress → queue → ready; each
       fills the viewport height and scrolls internally (merged/closed/
       milestones scroll below) -->
  <div class="kanban">
    {#each [['open', cols.open], ['progress', cols.progress], ['agent', cols.agent], ['ready', cols.ready]] as [col, items] (col)}
      <div class="kcol">
        <h3>{colHead(col)} · {items.length}</h3>
        <div class="klist">
        {#if items.length}
          {#each items as i (key(i))}
            {@render card(i)}
          {/each}
        {:else}
          <div class="kempty">—</div>
        {/if}
        </div>
      </div>
    {/each}
  </div>

  <h2>milestones</h2>
  <div class="list">
    {#if msSorted.length}
      {#each msSorted as m (m.repo + ':' + m.id)}
        <div class="item">
          <div class="l1">
            {m.title}
            <span class="meta">{m.repo}</span>
            <span class="meta">{m.done}/{m.total} · {m.pct}%{#if m.deadline} · due {new Date(m.deadline).toLocaleDateString()}{/if}</span>
          </div>
          <div class="bar"><i style="width:{m.pct}%"></i></div>
        </div>
      {/each}
    {:else}
      <div class="item"><div class="l2">no milestones yet</div></div>
    {/if}
  </div>

  <h2>merged · {cols.merged.length}</h2>
  <div class="band">
    {#if cols.merged.length}
      {#each cols.merged as i (key(i))}
        {@render card(i)}
      {/each}
    {:else}
      <div class="kempty">—</div>
    {/if}
  </div>

  <h2>closed · {cols.closed.length}</h2>
  <div class="band">
    {#if cols.closed.length}
      {#each cols.closed as i (key(i))}
        {@render card(i)}
      {/each}
    {:else}
      <div class="kempty">—</div>
    {/if}
  </div>
  {#if data.errs.length}
    <p class="err">skipped: {data.errs.join('; ')}</p>
  {/if}
{/if}

<style>
  .filters { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 14px; }
  .sel {
    background: var(--surface); border: 2px solid var(--line); color: var(--ink);
    border-radius: 0; padding: 4px 8px; font: 700 12px var(--font-mono);
    box-shadow: 2px 2px 0 var(--shadow); cursor: pointer;
  }
  /* 4 live columns (open / in progress / queue / ready) in a single row;
     they fill the whole remaining viewport height and scroll internally —
     milestones, merged and closed all live BELOW the fold */
  .kanban {
    display: flex; gap: 12px; overflow-x: auto; margin-bottom: 16px;
    /* 100dvh minus the fixed top bar + main padding + the meta line and the
       filter row above the board — the 4 live columns (open / in progress /
       queue / ready) fill the viewport height, scroll internally, and scroll
       HORIZONTALLY (3 fit the viewport, the 4th is scrolled in); milestones,
       merged and closed all scroll below it */
    height: calc(100dvh - 190px);
  }
  .kcol {
    flex: 0 0 calc((100% - 24px) / 3);
    display: flex; flex-direction: column; min-height: 0; min-width: 0;
    border: 2px solid var(--line); border-radius: 0; background: var(--surface);
    box-shadow: 4px 4px 0 var(--shadow);
  }
  .kcol h3 {
    flex: none; margin: 0; padding: 9px 12px; font: 900 12px var(--font-mono);
    text-transform: uppercase; letter-spacing: .04em;
    border-bottom: 2px solid var(--line); background: var(--cheese); color: var(--cheese-ink);
  }
  /* the cards scroll inside the column; the header (h3) stays pinned; the
     padding keeps every card off the column borders (like the linked PRs
     inside an issue card) */
  .klist { flex: 1; min-height: 0; overflow-y: auto; padding: 10px; }
  /* merged + closed = full-width 3-up grids of cards below the live board,
     each capped at one viewport (internal scroll) */
  .band {
    display: grid; grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 12px; margin: 0 0 16px; padding: 12px;
    border: 2px solid var(--line); border-radius: 0; background: var(--surface);
    box-shadow: 4px 4px 0 var(--shadow);
    max-height: calc(100dvh - 190px); overflow-y: auto;
  }
  /* every card is its own shadowed element; the whole card is clickable →
     opens in Gitea in a new tab (no expand/collapse button, no "open in
     gitea" link) */
  .kcard {
    display: block;
    border: 2px solid var(--line); border-radius: 0;
    padding: 10px 12px; margin-bottom: 10px;
    background: var(--surface); box-shadow: 3px 3px 0 var(--shadow);
    cursor: pointer;
  }
  .kcard:last-child { margin-bottom: 0; }
  .kcard:hover {
    background: var(--cheese); color: var(--cheese-ink);
    transform: translate(1px, 1px); box-shadow: 2px 2px 0 var(--shadow);
  }
  .kcard.stale { box-shadow: inset 4px 0 0 var(--sauce), 3px 3px 0 var(--shadow); }
  .ktitle { display: block; font: 700 13px var(--font-mono); line-height: 1.35; }
  .kmeta { display: block; color: var(--muted-2); font-size: 11.5px; margin-top: 3px; }
  .klabs { display: block; margin-top: 5px; }
  .klab { display: inline-block; padding: 0 6px; font-size: 10px; font-weight: 800; margin-right: 4px; }
  .kplus { color: var(--muted-2); font-size: 10px; font-weight: 800; }
  .kempty { padding: 10px 12px; color: var(--faint); font-size: 12px; }
  .ksec { font: 800 10.5px var(--font-mono); text-transform: uppercase; letter-spacing: .04em; color: var(--muted-2); margin: 8px 0 5px; }
  /* a linked PR is its own clickable shadowed element (opens in a new tab) */
  .kpr {
    display: flex; align-items: center; gap: 6px; flex-wrap: wrap;
    margin: 5px 0; padding: 5px 8px;
    border: 2px solid var(--line); border-radius: 0;
    background: var(--surface); box-shadow: 2px 2px 0 var(--shadow);
    text-decoration: none; color: var(--ink); font-size: 12px;
  }
  .kpr:hover { background: var(--cheese); color: var(--cheese-ink); transform: translate(1px, 1px); box-shadow: 1px 1px 0 var(--shadow); }
  .kpr-title { font-weight: 600; }
  .kfoot { margin: 5px 0; display: flex; align-items: center; gap: 6px; flex-wrap: wrap; font-size: 12.5px; color: var(--muted); }
  .kstale { color: var(--sauce-dark); font-weight: 700; margin: 5px 0; font-size: 12.5px; }
  .kagent { color: var(--sauce); font-weight: 800; }
  .kready { color: var(--sauce); font-weight: 700; margin: 5px 0; font-size: 12.5px; }
  /* 2×2 on narrow screens — no fixed height, each column scrolls on its
     own once it passes 60vh */
  @media (max-width: 1100px) {
    /* 2 columns visible at a time — the rest scroll horizontally */
    .kanban { height: auto; }
    .kcol { flex: 0 0 calc((100% - 12px) / 2); }
    .klist { max-height: 60vh; }
    .band { grid-template-columns: 1fr; max-height: 70vh; }
  }
</style>
