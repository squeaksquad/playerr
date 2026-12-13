<script lang="ts">
  import { onDestroy } from "svelte";
  import { audioCache } from "$engine/audio-cache.ts";
  import type { ShareManifest } from "$engine/engine.ts";
  import { pairing, recentShares } from "../lib/api.ts";
  import QrCode from "../components/QrCode.svelte";
  import InstallCard from "../components/InstallCard.svelte";
  import { install } from "../lib/install.svelte.ts";
  let { onopen }: { onopen: (url: string) => void } = $props();

  // Albums kept on this device: they open here even without a connection, which
  // matters most for the installed app, whose start page this is.
  let kept = $state<{ path: string; title: string; artist: string | null; art: string | null }[]>([]);
  const urls: string[] = [];
  audioCache().then(async (cache) => {
    if (!cache) return;
    const list = (await cache.shares())
      .flatMap((s) => (s.kept && s.path && s.manifest ? [{ path: s.path, manifest: s.manifest as ShareManifest }] : []));
    // Artwork saved by the player, read from the device so it shows offline. Artwork of albums no longer kept goes.
    const keptAlbums = new Set(list.flatMap(({ manifest: m }) => (m.album ? [m.album.id] : [])));
    for (const id of await cache.artworkIds()) if (!keptAlbums.has(id)) await cache.deleteArtwork(id);
    kept = (await Promise.all(list.map(async ({ path, manifest: m }) => {
      const blob = m.album?.has_artwork ? await cache.artwork(m.album.id) : null;
      const art = blob ? URL.createObjectURL(blob) : null;
      if (art) urls.push(art);
      return { path, title: m.album?.title ?? m.share.label ?? "Shared audio", artist: m.album?.artist ?? null, art };
    }))).sort((a, b) => a.title.localeCompare(b.title));
  }).catch(() => {});
  onDestroy(() => urls.forEach((u) => URL.revokeObjectURL(u)));
  // Links opened in this browser (the installed app shares them on Android; on iPhone it starts empty).
  const recent = recentShares().map((r) => ({ ...r, path: /\/s\/[A-Za-z0-9_-]{20,24}/.exec(r.url)?.[0] ?? null })).filter((r) => r.path);
  const recentOnly = $derived(recent.filter((r) => !kept.some((k) => k.path === r.path)).slice(0, 6));

  // The installed app: paste the link copied in Safari (iPhone keeps the two apart).
  const canPaste = typeof navigator !== "undefined" && !!navigator.clipboard?.readText;
  let pasteError = $state<string | null>(null);
  async function pasteLink() {
    pasteError = null;
    try {
      const text = (await navigator.clipboard.readText()).trim();
      if (/\/s\/[A-Za-z0-9_-]{20,24}/.test(text)) onopen(text);
      else pasteError = "There's no Playerr link on the clipboard. Copy the link you were sent, then try again.";
    } catch { pasteError = "Couldn't read the clipboard. Paste the link in the box instead."; }
  }

  let url = $state("");
  let code = $state<string | null>(null);
  let status = $state<"idle" | "waiting" | "expired" | "error">("idle");
  let timer: ReturnType<typeof setInterval> | null = null;

  async function startPairing() {
    try {
      const p = await pairing.create();
      code = p.code; status = "waiting";
      timer = setInterval(async () => {
        try {
          const r = await pairing.poll(code!);
          if (r.status === "ready" && r.url) { stop(); onopen(r.url); }
          else if (r.status === "expired") { stop(); status = "expired"; }
        } catch { stop(); status = "expired"; }
      }, 2000);
    } catch { status = "error"; }
  }
  function stop() { if (timer) clearInterval(timer); timer = null; }
  onDestroy(stop);
</script>

<main class="home">
  <a class="signin" href="/admin">Sign in</a>
  {#if kept.length}
    <div class="card kept">
      <div class="eyebrow">Kept on this device</div>
      <ul>
        {#each kept as k (k.path)}
          <li><button class="album" onclick={() => onopen(k.path)}>
            <span class="thumb" aria-hidden="true">{#if k.art}<img src={k.art} alt="" />{/if}</span>
            <span class="t">{k.title}</span>{#if k.artist}<span class="a">{k.artist}</span>{/if}
          </button></li>
        {/each}
      </ul>
      <p class="small">These play without an internet connection.</p>
    </div>
  {/if}
  {#if recentOnly.length}
    <div class="card kept">
      <div class="eyebrow">Recently opened</div>
      <ul>
        {#each recentOnly as r (r.path)}
          <li><button class="album" onclick={() => onopen(r.path!)}><span class="t">{r.title}</span></button></li>
        {/each}
      </ul>
    </div>
  {/if}
  <div class="installwrap"><InstallCard /></div>
  <div class="card">
    <div class="eyebrow">Playerr</div>
    <h1>Open a share link</h1>
    <p>Paste the link you were sent. It looks like <span class="num">…/s/xxxxxxxxxxxxxxxxxxxxxx</span>.</p>
    {#if install.standalone && canPaste}
      <button class="btn primary paste" onclick={pasteLink}>Paste link</button>
      {#if pasteError}<p class="err">{pasteError}</p>{/if}
    {/if}
    <form onsubmit={(e) => { e.preventDefault(); onopen(url.trim()); }}>
      <input id="share-url" type="url" bind:value={url} placeholder="https://…/s/…" class="num" />
      <button class="btn primary" type="submit">Open</button>
    </form>
    <div class="or"><span>or</span></div>
    {#if status === "idle" || status === "error"}
      <button class="btn" onclick={startPairing}>Open from my phone</button>
      <p class="small">Shows a QR code. On your phone, open the album and tap "Send to another screen", then scan it. No typing, no sign-in.</p>
      {#if status === "error"}<p class="err">Couldn't start. Try again.</p>{/if}
    {:else if status === "waiting" && code}
      <div class="qr">
        <QrCode text="{location.origin}/handoff/{code}" />
        <div>
          <p class="small">Scan this from the album page on your phone. Or, with the phone's camera app, scan it and pick the album.</p>
          <p class="code num">{code}</p>
          <button class="small-link" onclick={() => { stop(); status = "idle"; code = null; }}>cancel</button>
        </div>
      </div>
    {:else if status === "expired"}
      <p class="err">That code expired.</p><button class="btn" onclick={startPairing}>Show a new one</button>
    {/if}
  </div>
</main>

<style>
  .home { min-height: 100%; display: grid; place-items: center; align-content: center; gap: 16px; padding: 24px 16px; position: relative; }
  .signin { position: absolute; top: calc(18px + var(--top-cover, 0px)); right: 20px; padding: 8px 14px; border: 1px solid var(--line-strong); border-radius: var(--radius-sm); color: var(--ink); font-size: 14px; font-weight: 500; background: var(--panel); }
  .signin:hover { background: var(--hover); }
  .card { width: min(560px, 100%); background: var(--panel); border: 1px solid var(--line); border-radius: var(--radius); padding: 28px; }
  h1 { font-size: 22px; margin: 6px 0 8px; font-weight: 600; }
  p { color: var(--muted); margin: 0 0 18px; }
  form { display: flex; gap: 8px; }
  input { flex: 1; min-width: 0; }
  .or { display: flex; align-items: center; gap: 12px; color: var(--faint); font-size: 12px; margin: 16px 0 12px; }
  .or::before, .or::after { content: ""; flex: 1; height: 1px; background: var(--line); }
  .small { color: var(--muted); font-size: 13px; margin: 8px 0 0; }
  .qr { display: flex; gap: 16px; align-items: flex-start; flex-wrap: wrap; }
  .code { font-size: 22px; letter-spacing: .12em; font-weight: 600; margin: 8px 0; }
  .small-link { font-size: 12.5px; color: var(--muted); }
  .err { color: var(--bad); font-size: 14px; }
  .kept { padding: 20px 28px; }
  .installwrap { width: min(560px, 100%); }
  .installwrap:empty { display: none; }
  .paste { width: 100%; justify-content: center; margin: 0 0 12px; }
  .kept ul { list-style: none; margin: 10px 0 0; padding: 0; display: grid; gap: 6px; }
  .album { display: flex; align-items: center; gap: 12px; width: 100%; text-align: left; padding: 10px 12px; border: 1px solid var(--line); border-radius: var(--radius-sm); background: var(--panel-2); }
  .album:hover { background: var(--hover); }
  .album .t { font-weight: 500; flex: 1; min-width: 0; }
  .thumb { width: 40px; height: 40px; flex: none; border-radius: 6px; overflow: hidden; background: var(--hover); border: 1px solid var(--line); }
  .thumb img { width: 100%; height: 100%; object-fit: cover; display: block; }
  .album .a { color: var(--muted); font-size: 13px; }
</style>
