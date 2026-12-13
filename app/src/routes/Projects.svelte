<script lang="ts">
  import InstallCard from "../components/InstallCard.svelte";
  // /projects and /projects/:albumId: a collaborator's albums (someone an admin
  // added to an album: the mix engineer, a producer, management). They sign in
  // with a one-time code to that address; an album opens in the same player
  // clients get, plus their deliverables links when they may add them.
  import { member, MEMBER_EMAIL_KEY, MemberAuthError, type MemberAlbum } from "../lib/member-api.ts";
  import { admin, passkeyAuth } from "../lib/admin-api.ts";
  import SharePage from "./SharePage.svelte";

  let { albumId, onnavigate }: { albumId: string | null; onnavigate: (to: string) => void } = $props();
  // "Collaborator? Sign in" on a client's link comes here with ?return=/s/<token>, and goes back once signed in.
  // It also carries &album=<id>: someone signed in who isn't on that album stays here and is told so (going
  // back would just show the same page again). From a one-song link (&track=1) a collaborator on the album
  // goes to the whole album instead.
  const params = new URLSearchParams(location.search);
  const back = (() => { const r = params.get("return") ?? ""; return /^\/s\/[A-Za-z0-9_-]{20,24}$/.test(r) ? r : null; })();
  const backAlbum = params.get("album");
  const backTrack = params.get("track") === "1";
  /** Signed in, but not as a collaborator on the album they came from. */
  let notOnBack = $state(false);

  let state = $state<"loading" | "signin" | "ready" | "error">("loading");
  let me = $state<{ email: string; albums: MemberAlbum[] } | null>(null);
  let error = $state<string | null>(null);
  let token = $state<string | null>(null);
  let tokenFor = $state<string | null>(null);

  /** Where an admin goes: the album they came from in admin, else the album list. */
  const adminHome = () => (backAlbum ? `/admin/albums/${encodeURIComponent(backAlbum)}` : "/admin");
  async function load() {
    // An admin who lands here ("Collaborator? Sign in" shows when the link's page didn't see the admin
    // session, e.g. a link opened from another app) belongs in admin, not on the collaborator sign-in.
    if (await admin.whoami().then(() => true, () => false)) { location.assign(adminHome()); return; }
    try {
      me = await member.me();
      try { localStorage.setItem(MEMBER_EMAIL_KEY, me.email); } catch { /* private mode */ }
      const onAlbum = !!backAlbum && me.albums.some((a) => a.id === backAlbum);
      if (back && (onAlbum || !backAlbum)) { location.assign(onAlbum && backTrack ? `/projects/${encodeURIComponent(backAlbum!)}` : back); return; }
      notOnBack = !!back;
      state = "ready";
    }
    catch (e) { if (e instanceof MemberAuthError) state = "signin"; else { state = "error"; error = (e as Error).message; } }
  }
  void load();

  // Opening an album: the player's share token comes from the signed-in session, never from the address bar.
  $effect(() => {
    if (state !== "ready" || !albumId || tokenFor === albumId) return;
    const id = albumId;
    tokenFor = id; token = null; error = null;
    member.open(id).then((t) => { if (tokenFor === id) token = t; }).catch((e) => { error = (e as Error).message; });
  });
  const current = $derived(me?.albums.find((a) => a.id === albumId) ?? null);

  // ---- sign in: a one-time code by email ----
  let email = $state((() => { try { return localStorage.getItem(MEMBER_EMAIL_KEY) ?? ""; } catch { return ""; } })());
  let code = $state(""), step = $state<"email" | "code">("email"), busy = $state(false), msg = $state<string | null>(null);
  async function sendCode() {
    busy = true; error = null;
    try {
      msg = (await passkeyAuth.emailStart(email.trim())).message; step = "code";
      try { localStorage.setItem(MEMBER_EMAIL_KEY, email.trim()); } catch { /* private mode */ }
    } catch (e) { error = (e as Error).message; } finally { busy = false; }
  }
  async function checkCode() {
    busy = true; error = null;
    try {
      const who = await passkeyAuth.emailVerify(email.trim(), code);
      if (who.admin) { location.assign(adminHome()); return; } // an admin sees everything there
      state = "loading"; await load();
    } catch (e) { error = (e as Error).message; } finally { busy = false; }
  }
  /** Signed in with an address that isn't on this album: sign out and sign in again, keeping the way back. */
  async function switchAddress() { try { localStorage.removeItem(MEMBER_EMAIL_KEY); } catch { /* private mode */ } await passkeyAuth.signOut(); me = null; notOnBack = false; email = ""; step = "email"; code = ""; state = "signin"; }
  async function signOut() { try { localStorage.removeItem(MEMBER_EMAIL_KEY); } catch { /* private mode */ } await passkeyAuth.signOut(); me = null; token = null; tokenFor = null; step = "email"; code = ""; state = "signin"; onnavigate("/projects"); }
</script>

{#if state === "loading"}
  <main class="center"><p class="muted">Loading…</p></main>
{:else if state === "error"}
  <main class="center"><div class="card"><div class="eyebrow">Playerr</div><h1>Something went wrong</h1><p class="muted">{error}</p></div></main>
{:else if state === "signin"}
  <main class="center">
    <div class="card">
      <div class="eyebrow">Playerr · collaborators</div>
      <h1>Sign in</h1>
      {#if step === "email"}
        <form onsubmit={(e) => { e.preventDefault(); void sendCode(); }}>
          <p class="muted">Use the email address you were added to the project with. We'll send you a one-time code.{back ? " You'll go back to the album after signing in." : ""}</p>
          <input type="email" bind:value={email} placeholder="you@example.com" autocomplete="email" aria-label="Email" required />
          <button class="btn primary" type="submit" disabled={busy || !email.trim()}>{busy ? "Sending…" : "Email me a code"}</button>
        </form>
      {:else}
        <form onsubmit={(e) => { e.preventDefault(); void checkCode(); }}>
          <p class="muted">{msg} Enter it here (sent to {email.trim()}).</p>
          <input bind:value={code} inputmode="numeric" autocomplete="one-time-code" maxlength="7" placeholder="6-digit code" aria-label="Code" />
          <button class="btn primary" type="submit" disabled={busy || code.replace(/\D/g, "").length !== 6}>{busy ? "Signing in…" : "Sign in"}</button>
          <button class="small-link" type="button" onclick={() => { step = "email"; code = ""; }}>use another address or send again</button>
        </form>
      {/if}
      {#if error}<p class="err">{error}</p>{/if}
    </div>
  </main>
{:else if notOnBack && back}
  <main class="center">
    <div class="card">
      <div class="eyebrow">Playerr · collaborators</div>
      <h1>Not on this album</h1>
      <p class="muted">You're signed in as <strong>{me?.email}</strong>, which isn't a collaborator on this album. Sign in with the address you were added with, or ask the engineer to add this one.</p>
      <button class="btn primary" onclick={switchAddress}>Use another address</button>
      <p class="muted"><a href={back}>Back to the album</a> · <a href="/projects" onclick={(e) => { e.preventDefault(); notOnBack = false; onnavigate("/projects"); }}>Your projects</a></p>
    </div>
  </main>
{:else if albumId}
  {#if !current}
    <main class="center"><div class="card"><div class="eyebrow">Playerr</div><h1>Not one of your projects</h1><p class="muted">You aren't a collaborator on this album, or you were removed. <a href="/projects" onclick={(e) => { e.preventDefault(); onnavigate("/projects"); }}>Your projects</a></p></div></main>
  {:else if token}
    {#key token}<SharePage {token} {onnavigate} member={{ albumId: current.id, canAddLinks: current.can_add_links, email: me?.email ?? "", name: current.name }} />{/key}
  {:else if error}
    <main class="center"><div class="card"><div class="eyebrow">Playerr</div><h1>Can't open this album</h1><p class="muted">{error}</p></div></main>
  {:else}
    <main class="center"><p class="muted">Loading…</p></main>
  {/if}
{:else}
  <main class="list">
    <header>
      <div><div class="eyebrow">Playerr · collaborators</div><h1>Your projects</h1></div>
      <div class="who"><span class="muted">{me?.email}</span> <button class="small-link" onclick={signOut}>sign out</button></div>
    </header>
    <InstallCard collaborator={me?.email ?? null} />
    {#if me?.albums.length}
      <ul>
        {#each me.albums as a (a.id)}
          <li>
            <a href="/projects/{a.id}" onclick={(e) => { e.preventDefault(); onnavigate(`/projects/${a.id}`); }}>
              <span class="title">{a.title}</span>{#if a.artist}<span class="muted"> · {a.artist}</span>{/if}
              <span class="tags">{#if a.approved_at}<span class="tag ok">approved</span>{/if}{#if a.can_add_links}<span class="tag">you can add links</span>{/if}</span>
            </a>
          </li>
        {/each}
      </ul>
    {:else}
      <p class="muted">You aren't on any albums right now.</p>
    {/if}
  </main>
{/if}

<style>
  .center { min-height: 100%; display: grid; place-items: center; padding: 24px 16px; }
  .card { width: min(440px, 100%); background: var(--panel); border: 1px solid var(--line); border-radius: var(--radius); padding: 24px; display: grid; gap: 12px; }
  .card h1 { font-size: 20px; margin: 0; }
  .card form { display: grid; gap: 10px; }
  .card p { margin: 0; }
  .muted { color: var(--muted); }
  .err { color: var(--bad, #e5484d); margin: 0; }
  .list { max-width: 760px; margin: 0 auto; padding: 28px 16px; }
  .list header { display: flex; justify-content: space-between; align-items: flex-end; gap: 12px; flex-wrap: wrap; margin-bottom: 18px; }
  .list h1 { font-size: 26px; margin: 4px 0 0; }
  .who { font-size: 13px; }
  ul { list-style: none; margin: 0; padding: 0; display: grid; gap: 8px; }
  li a { display: flex; align-items: center; gap: 4px 8px; flex-wrap: wrap; padding: 14px 16px; background: var(--panel); border: 1px solid var(--line); border-radius: var(--radius); color: inherit; text-decoration: none; }
  li a:hover { border-color: color-mix(in srgb, var(--accent) 40%, var(--line)); }
  .title { font-weight: 600; }
  .tags { margin-left: auto; display: inline-flex; gap: 6px; }
  .tag { font-size: 12px; padding: 2px 8px; border-radius: 999px; background: var(--panel-2); color: var(--muted); }
  .tag.ok { color: var(--accent); }
</style>
