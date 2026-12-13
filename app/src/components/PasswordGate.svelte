<script lang="ts">
  let { onsubmit, error }: { onsubmit: (password: string) => Promise<void>; error: string | null } = $props();
  let password = $state("");
  let busy = $state(false);
</script>

<main class="gate">
  <form class="card" onsubmit={async (e) => { e.preventDefault(); busy = true; try { await onsubmit(password); } finally { busy = false; } }}>
    <div class="eyebrow">Private share</div>
    <h1>Enter the password</h1>
    <p>This link is protected. Ask whoever sent it if you don't have the password.</p>
    <input id="share-password" type="password" bind:value={password} autocomplete="current-password" placeholder="Password" />
    {#if error}<div class="err">{error}</div>{/if}
    <button class="btn primary" type="submit" disabled={busy || !password}>Unlock</button>
  </form>
</main>

<style>
  .gate { min-height: 100%; display: grid; place-items: center; padding: 24px 16px; }
  .card { width: min(420px, 100%); background: var(--panel); border: 1px solid var(--line); border-radius: var(--radius); padding: 28px; display: grid; gap: 10px; }
  h1 { font-size: 20px; margin: 0; font-weight: 600; }
  p { color: var(--muted); margin: 0; }
  .err { color: var(--bad); font-size: 14px; }
</style>
