<script>
  import { renderMarkdown, giteaHref } from '../lib/hl.mjs';

  let { blocks, onAnswer, onVote } = $props();
  // onAnswer/onVote are optional — when absent (task view, ended chats,
  // the sidebar widget) the interactive blocks render as static cards

  const answer = (b, o) => {
    if (b.answered) return;
    b.answered = o; // collapse the options into the chosen answer
    onAnswer?.(b, o);
  };
  // the TALLY (b.votes) is server-authoritative (issue #40 §2): the server
  // broadcasts a poll_vote event per click and the transcript reducer
  // applies it, so the tally is shared across clients and survives reload.
  // We only track b.myVote locally (this client's own vote) and post the
  // delta(s) through onVote — no local tally mutation (the echo does it).
  // MULTI polls track b.myVotes as a SET (option→true): each click toggles
  // only the clicked option — the other options' votes are NOT retracted
  const vote = (b, o) => {
    if (b.multi) {
      b.myVotes = b.myVotes || {};
      if (b.myVotes[o]) delete b.myVotes[o];
      else b.myVotes[o] = true;
      onVote?.(b, o); // prev is undefined — castVote reads the toggled set
      return;
    }
    const prev = b.myVote;
    b.myVote = prev === o ? null : o; // toggle off / switch / set
    onVote?.(b, o, prev);
  };
  // the copy buttons live inside {@html} output (svelte can't bind them) —
  // delegate from the component root instead
  const onCopy = (e) => {
    const btn = e.target.closest('.copybtn');
    if (!btn) return;
    const code = btn.closest('pre')?.querySelector('code');
    if (!code) return;
    // ?.writeText(...) short-circuits the whole chain when navigator.clipboard
    // is undefined (insecure context — the UI is reachable over plain http),
    // so the .then/.catch never run on undefined and no TypeError is thrown
    navigator.clipboard?.writeText(code.textContent || '')
      ?.then(() => {
        btn.textContent = '✓';
        setTimeout(() => { btn.textContent = 'copy'; }, 1200);
      })
      ?.catch(() => {});
  };
</script>

<div class="tblocks" onclick={onCopy}>
{#each blocks as b (b)}
  {#if b.kind === 'user'}
    <div class="muser">{b.text}</div>
  {:else if b.kind === 'text'}
    <div class="mtext md" class:streaming={!b.settled}>{@html renderMarkdown(b.text)}</div>
  {:else if b.kind === 'thinking'}
    <!-- transient (live-lane only) — collapsed by default, native <details> -->
    <details class="mthinking">
      <summary>thinking</summary>
      <div class="mthinking-body">{b.text}</div>
    </details>
  {:else if b.kind === 'tool'}
    <div class="mtool">⚙ <b>{b.name}</b> <code>{b.arg}</code></div>
  {:else if b.kind === 'ref'}
    <div class="mref">🔗 <b>{b.refKind} #{b.number}</b> · <a href={giteaHref(b.url)} target="_blank" rel="noopener">{b.url}</a></div>
  {:else if b.kind === 'question'}
    <div class="mq">
      <div class="mqhead">question</div>
      <div class="mqprompt">{b.prompt}</div>
      {#if b.answered}
        <div class="mqans">You chose: <b>{b.answered}</b></div>
      {:else}
        <div class="mqopts">
          {#each b.options as o, i}
            {#if onAnswer}<button type="button" class="mqopt" onclick={() => answer(b, o)}>{o}</button>
            {:else}<span class="mqopt">{o}</span>{/if}
          {/each}
        </div>
      {/if}
    </div>
  {:else if b.kind === 'poll'}
    <div class="mpoll">
      <div class="mqhead">poll{#if b.multi} · multi{/if}</div>
      <div class="mqprompt">{b.prompt}</div>
      <div class="mqopts">
        {#each b.options as o, i}
          {#if onVote}
            <button type="button" class="mqopt" class:me={b.myVote === o || b.myVotes?.[o]} onclick={() => vote(b, o)}>{o}{#if b.votes[o]}<span class="mvotes">· {b.votes[o]}</span>{/if}</button>
          {:else}
            <span class="mqopt">{o}{#if b.votes[o]}<span class="mvotes">· {b.votes[o]}</span>{/if}</span>
          {/if}
        {/each}
      </div>
    </div>
  {:else if b.kind === 'diff'}
    <div class="mdiff">
      {#if b.path}<div class="mdiffpath">{b.path}</div>{/if}
      <pre><code>{#each b.lines as l, i}<span class="diffl {l.t === '+' ? 'add' : l.t === '-' ? 'del' : l.t === '@' ? 'hdr' : ''}">{l.text}</span>{"\n"}{/each}</code></pre>
    </div>
  {:else if b.kind === 'progress'}
    <div class="mprog">
      <span class="mprogstep">step {b.step}/{b.total}</span>
      <span class="mproglbl">{b.label}</span>
      <div class="bar"><i style="width: {Math.min(100, Math.round((b.step / b.total) * 100))}%"></i></div>
    </div>
  {:else if b.kind === 'status'}
    <div class="mstat {b.level}">{b.level === 'success' ? '✓ ' : b.level === 'error' ? '✗ ' : 'ℹ '}{b.text}</div>
  {:else if b.kind === 'settle'}
    <div class="msettle">{b.text}</div>
  {:else if b.kind === 'compacted'}
    <div class="mcompacted">— context compacted —</div>
  {:else if b.kind === 'error'}
    <div class="merr">error: {b.message}</div>
  {:else if b.kind === 'console'}
    <!-- plain console line (pre-transcript task logs) — dim monospace -->
    <div class="mconsole">{b.text}</div>
  {/if}
{/each}
</div>
