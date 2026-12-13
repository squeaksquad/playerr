<script lang="ts">
  import { adminToken, deviceName, isCancel, passkeyAuth } from "../lib/admin-api.ts";
  import QrCode from "./QrCode.svelte";
  import { onDestroy } from "svelte";
  import { API_BASE } from "../lib/api.ts";
  let { onready }: { onready: () => void } = $props();
  let token = $state("");
  let busy = $state(false);
  let error = $state<string | null>(null);
  const canPasskey = passkeyAuth.supported();
  // The token form is for local dev and first setup; it stays folded away
  // where passkeys work.
  let showToken = $state(!canPasskey);

  // Sign in from another device: show a code, poll until it's approved there.
  let device = $state<{ code: string; poll: string; status: "waiting" | "expired" } | null>(null);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const pretty = (c: string) => `${c.slice(0, 4)}-${c.slice(4)}`;
  async function startDevice() {
    error = null; clearTimeout(timer);
    try { const d = await passkeyAuth.startDevice(deviceName()); device = { code: d.code, poll: d.poll, status: "waiting" }; tick(); }
    catch (e) { error = (e as Error).message; }
  }
  function tick() {
    timer = setTimeout(async () => {
      if (!device || device.status !== "waiting") return;
      const st = await passkeyAuth.pollDevice(device.code, device.poll).catch(() => "waiting" as const);
      if (st === "ready") { history.replaceState(null, "", "/admin?passkey=offer"); onready(); return; }
      if (st === "expired") { device.status = "expired"; return; }
      tick();
    }, 2500);
  }
  onDestroy(() => clearTimeout(timer));

  // A one-time code by email: how a new device gets in to add its passkey.
  let email = $state((() => { try { return localStorage.getItem("playerr.admin.email") ?? ""; } catch { return ""; } })());
  let code = $state("");
  let emailStep = $state<"idle" | "sent">("idle");
  let emailMsg = $state<string | null>(null);
  async function sendCode() {
    busy = true; error = null;
    try {
      const r = await passkeyAuth.emailStart(email.trim());
      try { localStorage.setItem("playerr.admin.email", email.trim()); } catch {}
      emailStep = "sent"; emailMsg = r.message;
    } catch (e) { error = (e as Error).message; } finally { busy = false; }
  }
  async function checkCode() {
    busy = true; error = null;
    try {
      const who = await passkeyAuth.emailVerify(email.trim(), code);
      // A collaborator (not an admin): their albums are under /projects.
      if (who.member) { location.assign("/projects"); return; }
      history.replaceState(null, "", "/admin?passkey=offer"); onready();
    }
    catch (e) { error = (e as Error).message; } finally { busy = false; }
  }

  async function signIn() {
    busy = true; error = null;
    try { await passkeyAuth.signIn(); onready(); }
    catch (e) { if (!isCancel(e)) error = (e as Error).message; }
    finally { busy = false; }
  }
</script>

<main class="gate">
  <div class="card">
    <div class="eyebrow">Playerr admin</div>
    <h1>Sign in</h1>
    {#if canPasskey}
      <p>Use the passkey you added on this device or another of yours (Face ID, Touch ID, or your phone).</p>
      <button class="btn primary" disabled={busy} onclick={signIn}>{busy ? "Waiting for passkey…" : "Sign in with a passkey"}</button>
      {#if error}<p class="err">{error}</p>{/if}
    {/if}
    <div class="email">
      {#if emailStep === "idle"}
        <form onsubmit={(e) => { e.preventDefault(); void sendCode(); }}>
          <p class="hint">New device? Get a sign-in code by email, then add a passkey here.</p>
          <input type="email" bind:value={email} placeholder="Your email" autocomplete="username" aria-label="Email" />
          <button class="btn" type="submit" disabled={busy || !email.trim()}>Email me a code</button>
        </form>
      {:else}
        <form onsubmit={(e) => { e.preventDefault(); void checkCode(); }}>
          <p class="hint">{emailMsg} Enter it here (sent to {email.trim()}).</p>
          <input bind:value={code} inputmode="numeric" autocomplete="one-time-code" maxlength="7" placeholder="6-digit code" aria-label="Code" />
          <button class="btn primary" type="submit" disabled={busy || code.replace(/\D/g, "").length !== 6}>Sign in</button>
          <button class="small-link" type="button" onclick={() => { emailStep = "idle"; code = ""; }}>use another address or send again</button>
        </form>
      {/if}
    </div>
    {#if device}
      <div class="device">
        {#if device.status === "waiting"}
          <p>On a device that's already signed in, open <strong>Passkeys</strong> on the album list and enter this code, or scan it there:</p>
          <div class="code num">{pretty(device.code)}</div>
          <QrCode text="{location.origin}/admin/approve/{device.code}" size={160} />
          <p class="hint">Waiting for approval… The code works for 10 minutes. Once you're in, add a passkey on this device.</p>
        {:else}
          <p>That code expired. <button class="small-link" onclick={startDevice}>Get a new one</button></p>
        {/if}
      </div>
    {:else}
      <button class="small-link center" onclick={startDevice}>or approve this device from one that's signed in</button>
    {/if}
    <div class="alt">
      <a href="{API_BASE}/auth/access">Cloudflare Access</a>
      {#if canPasskey}<button class="small-link" onclick={() => (showToken = !showToken)}>{showToken ? "Hide" : "Use the ingest token"}</button>{/if}
    </div>
    {#if showToken}
      <form onsubmit={(e) => { e.preventDefault(); adminToken.set(token.trim()); onready(); }}>
        <p class="hint">The Worker's INGEST_TOKEN. Once you're in, add a passkey and this browser forgets the token.</p>
        <input id="admin-token" type="password" bind:value={token} placeholder="Ingest token" autocomplete="off" />
        <button class="btn" type="submit" disabled={!token.trim()}>Continue</button>
      </form>
    {/if}
  </div>
</main>

<style>
  .gate { min-height: 100%; display: grid; place-items: center; padding: 24px 16px; }
  .card { width: min(440px, 100%); padding: 28px; display: grid; gap: 12px; }
  h1 { font-size: 20px; margin: 0; font-weight: 600; }
  p { color: var(--muted); margin: 0; font-size: 14px; }
  .err { color: var(--bad); }
  .hint { font-size: 13px; }
  .alt { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 8px 16px; font-size: 13px; }
  .alt a { color: var(--muted); }
  .alt a:hover { color: var(--accent); }
  .small-link { font-size: 13px; color: var(--muted); }
  .small-link:hover { color: var(--accent); }
  .email form { border-top: 1px solid var(--line); padding-top: 12px; }
  .center { justify-self: center; }
  .device { display: grid; gap: 10px; justify-items: center; text-align: center; padding: 12px 0 4px; border-top: 1px solid var(--line); }
  .code { font-size: 30px; font-weight: 600; letter-spacing: .08em; }
  form { display: grid; gap: 10px; padding-top: 4px; border-top: 1px solid var(--line); }
</style>
