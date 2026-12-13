<script lang="ts">
  // A signed-in admin approving another device's sign-in code
  // (reached by scanning that device's QR code, or from the Passkeys panel).
  import { passkeyAuth } from "../../lib/admin-api.ts";
  let { code, ondone }: { code: string; ondone: () => void } = $props();
  let info = $state<{ device: string; approved: boolean } | null>(null);
  let error = $state<string | null>(null);
  let done = $state(false);
  passkeyAuth.deviceInfo(code).then((i) => (info = i)).catch((e) => (error = (e as Error).message));
  async function approve() {
    try { await passkeyAuth.approveDevice(code); done = true; } catch (e) { error = (e as Error).message; }
  }
</script>

<main class="center">
  <div class="card">
    <div class="eyebrow">Playerr admin</div>
    <h1>Sign in another device?</h1>
    {#if error}<p class="err">{error}</p>
    {:else if done}<p>Approved. “{info?.device}” is signing in now.</p>
    {:else if info}
      <p>“{info.device}” is asking to sign in with code <strong class="num">{code.slice(0, 4)}-{code.slice(4)}</strong>. Approve only if that code is on a screen of yours, right now.</p>
      <button class="btn primary" onclick={approve}>Approve</button>
    {:else}<p>Checking the code…</p>{/if}
    <button class="small-link" onclick={ondone}>{done ? "Back to albums" : "Cancel"}</button>
  </div>
</main>

<style>
  .center { min-height: 100%; display: grid; place-items: center; padding: 24px 16px; }
  .card { width: min(440px, 100%); padding: 28px; display: grid; gap: 12px; }
  h1 { font-size: 20px; margin: 0; font-weight: 600; }
  p { color: var(--muted); margin: 0; font-size: 14px; }
  .err { color: var(--bad); }
  .small-link { font-size: 13px; color: var(--muted); justify-self: start; }
</style>
