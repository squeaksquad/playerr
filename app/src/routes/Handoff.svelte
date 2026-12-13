<script lang="ts">
  // Opened on a phone that scanned the QR with its native camera: pick one of
  // the share links this phone has opened and send it to the other screen.
  import { pairing, recentShares, type RecentShare } from "../lib/api.ts";
  let { code }: { code: string } = $props();
  let recent = $state<RecentShare[]>(recentShares());
  let sent = $state<string | null>(null);
  let error = $state<string | null>(null);
  async function send(r: RecentShare) {
    try { await pairing.claim(code, r.url); sent = r.title; } catch (e) { error = (e as Error).message; }
  }
</script>

<main class="center">
  <div class="card">
    <div class="eyebrow">Send to the other screen</div>
    {#if sent}
      <h1>Sent</h1><p>"{sent}" is opening on the other screen. You can close this.</p>
    {:else}
      <h1>Which album?</h1>
      {#if recent.length === 0}
        <p>This phone hasn't opened a Playerr link yet. Open the share link here first, then use its "Send to another screen" button.</p>
      {:else}
        <p>Code <span class="num">{code}</span>. Pick the link to open over there:</p>
        <ul>{#each recent as r (r.url)}<li><button class="btn" onclick={() => send(r)}>{r.title}</button></li>{/each}</ul>
      {/if}
      {#if error}<p class="err">{error}</p>{/if}
    {/if}
  </div>
</main>

<style>
  .center { min-height: 100%; display: grid; place-items: center; padding: 24px 16px; }
  .card { width: min(480px, 100%); background: var(--panel); border: 1px solid var(--line); border-radius: var(--radius); padding: 24px; display: grid; gap: 10px; }
  h1 { font-size: 20px; margin: 0; } p { margin: 0; color: var(--muted); }
  ul { list-style: none; margin: 0; padding: 0; display: grid; gap: 6px; }
  .err { color: var(--bad); }
</style>
