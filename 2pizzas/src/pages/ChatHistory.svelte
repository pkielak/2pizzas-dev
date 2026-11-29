<script>
  import { onMount } from 'svelte';
  import { authUrl } from '../lib/chatauth.mjs';
  import { getJson } from '../lib/api.mjs';
  import { blocksFromLog } from '../lib/transcript.mjs';
  import EndedChat from '../components/EndedChat.svelte';
  import Loading from '../components/Loading.svelte';

  // /chat/r<rowid> — read-only transcript of a dead session (rowid is the
  // only globally-unique session key; bare ids shadow older runs)
  let { rowid } = $props();
  let hist = $state(null);
  let err = $state('');

  onMount(async () => {
    try {
      const h = await getJson(authUrl(`/api/chat/r${rowid}/history`));
      // blocksFromLog replays the log through the live reducer — so a dead
      // session's poll tallies (the poll_vote events) rebuild exactly as
      // they did live, not just the settled blocks
      hist = { session: h.session, blocks: blocksFromLog(h.lines || []), logMissing: h.logMissing, logError: h.logError };
    } catch (e) { err = e.message; }
  });
</script>

{#if err}
  <p class="err">{err}</p>
{:else if hist}
  <EndedChat session={hist.session} blocks={hist.blocks} logMissing={hist.logMissing} logError={hist.logError} />
{:else}
  <Loading />
{/if}
