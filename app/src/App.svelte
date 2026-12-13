<script lang="ts">
  import SharePage from "./routes/SharePage.svelte";
  import Home from "./routes/Home.svelte";
  import AdminAlbums from "./routes/admin/AdminAlbums.svelte";
  import AdminAlbum from "./routes/admin/AdminAlbum.svelte";
  import AdminGate from "./components/AdminGate.svelte";
  import AdminApprove from "./routes/admin/AdminApprove.svelte";
  import Handoff from "./routes/Handoff.svelte";
  import Projects from "./routes/Projects.svelte";
  import { member } from "./lib/member-api.ts";
  import { admin, AdminAuthError, adminToken, passkeyAuth } from "./lib/admin-api.ts";

  // Routes: /s/:token (client share page), /admin, /admin/albums/:id.
  let path = $state(location.pathname);
  const token = $derived(/^\/s\/([A-Za-z0-9_-]{20,24})\/?$/.exec(path)?.[1] ?? null);
  const handoffCode = $derived(/^\/handoff\/([A-Za-z2-9]{8})\/?$/.exec(path)?.[1]?.toUpperCase() ?? null);
  const adminAlbumId = $derived(/^\/admin\/albums\/([^/]+)\/?$/.exec(path)?.[1] ?? null);
  const approveCode = $derived(/^\/admin\/approve\/([A-Za-z2-9]{8})\/?$/.exec(path)?.[1]?.toUpperCase() ?? null);
  const isAdmin = $derived(path === "/admin" || path.startsWith("/admin/"));
  // A signed-in collaborator's albums: /projects, /projects/:albumId.
  const isProjects = $derived(path === "/projects" || path.startsWith("/projects/"));
  const projectId = $derived(/^\/projects\/([^/]+)\/?$/.exec(path)?.[1] ?? null);
  window.addEventListener("popstate", () => { path = location.pathname; });
  function navigate(to: string) { history.pushState(null, "", to); path = to; }
  function replace(to: string) { history.replaceState(null, "", to); path = to; }

  // The installed app opens at "/". A signed-in admin goes straight to the
  // album list: immediately when a token is stored, or after a quiet probe
  // (Cloudflare Access cookie) that visitors without access never notice.
  const atRoot = $derived(path === "/" || path === "");
  let rootChecked = $state(false);
  $effect(() => {
    if (!atRoot || rootChecked) return;
    rootChecked = true;
    if (adminToken.get()) { replace("/admin"); return; }
    admin.whoami().then(() => { if (atRoot) replace("/admin"); })
      .catch(() => member.me().then(() => { if (atRoot) replace("/projects"); }).catch(() => {}));
  });
  async function signOut() { await passkeyAuth.signOut(); adminState = "gate"; rootChecked = true; replace("/"); }

  // Admin auth: probe once (session cookie, stored token or Access cookie);
  // a 401 shows the gate, which signs in with a passkey.
  let adminState = $state<"unknown" | "ok" | "gate">("unknown");
  $effect(() => {
    if (!isAdmin || adminState === "ok") return;
    admin.whoami().then(() => (adminState = "ok")).catch((e) => (adminState = e instanceof AdminAuthError ? "gate" : "gate"));
  });
</script>

{#if token}
  <SharePage {token} onnavigate={navigate} />
{:else if isProjects}
  <Projects albumId={projectId} onnavigate={navigate} />
{:else if handoffCode}
  <Handoff code={handoffCode} />
{:else if isAdmin}
  {#if adminState === "gate"}
    <AdminGate onready={() => (adminState = "unknown")} />
  {:else if adminState === "unknown"}
    <main class="center"><p class="muted">Checking access…</p></main>
  {:else if approveCode}
    <AdminApprove code={approveCode} ondone={() => navigate("/admin")} />
  {:else if adminAlbumId}
    <AdminAlbum id={adminAlbumId} onback={() => navigate("/admin")} />
  {:else}
    <AdminAlbums onopen={(id) => navigate(`/admin/albums/${id}`)} onsignout={signOut} />
  {/if}
{:else}
  <Home onopen={(url) => { const m = /\/s\/([A-Za-z0-9_-]{20,24})/.exec(url); if (m) navigate(`/s/${m[1]}`); }} />
{/if}

<style>
  .center { min-height: 100%; display: grid; place-items: center; }
  .muted { color: var(--muted); }
</style>
