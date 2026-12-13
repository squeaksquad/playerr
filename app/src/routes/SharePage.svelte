<script lang="ts">
  import { onMount, onDestroy } from "svelte";
  import { Player } from "../lib/player.svelte.ts";
  import { api, ApiError, codeFromScan, pairing, rememberShare, shareBase, type Comment } from "../lib/api.ts";
  import { admin } from "../lib/admin-api.ts";
  import QrScanner from "../components/QrScanner.svelte";
  import PasswordGate from "../components/PasswordGate.svelte";
  import Transport from "../components/Transport.svelte";
  import TrackList from "../components/TrackList.svelte";
  import Comments from "../components/Comments.svelte";
  import SavedOnDevice from "../components/SavedOnDevice.svelte";
  import CollaboratorPanel from "../components/CollaboratorPanel.svelte";
  import InstallCard from "../components/InstallCard.svelte";
  import type { CollaboratorLink } from "$engine/engine.ts";
  import { member as memberApi, MEMBER_EMAIL_KEY, onBehalfName } from "../lib/member-api.ts";

  // `member`: a signed-in collaborator's player (/projects/:albumId). The token behind it came from
  // their session, so it isn't remembered on this device or sent to another screen.
  type Collab = { albumId: string; canAddLinks: boolean; email: string; name: string | null };
  let { token, onnavigate, member }: { token: string; onnavigate: (to: string) => void; member?: Collab } = $props();
  // A collaborator signed in on this device who opened the client's link: they get their panel and
  // approve on the artist's behalf here too (the Worker refuses a plain client approval from them).
  let signedInCollab = $state<Collab | null>(null);
  const collab = $derived(member ?? signedInCollab);
  const collabName = $derived(collab ? onBehalfName(collab, collab.email) : undefined);
  const shareLabel = $derived(member ? `Collaborator · ${member.email}` : player.manifest?.share.label ?? "Shared for review");
  async function findCollab(albumId: string) {
    if (member) return;
    try { if (!localStorage.getItem(MEMBER_EMAIL_KEY)) return; } catch { return; }
    const me = await memberApi.me().catch(() => null);
    const a = me?.albums.find((x) => x.id === albumId);
    if (me && a) signedInCollab = { albumId, canAddLinks: a.can_add_links, email: me.email, name: a.name };
    if (a?.can_add_links) collabLinks = await memberApi.links(albumId).catch(() => []);
  }
  // Their own links when on the client's link: that share's manifest doesn't carry them.
  let collabLinks = $state<CollaboratorLink[]>([]);

  // A signed-in admin gets links back to the album's admin page and the album list; everyone else sees nothing.
  let isAdmin = $state(false);
  let showLog = $state(false);
  admin.whoami().then(() => (isAdmin = true)).catch(() => {});

  const player = new Player();
  let status = $state<"loading" | "password" | "ready" | "error">("loading");
  let error = $state<string | null>(null);
  let unlock = $state<string | undefined>(undefined);
  let comments = $state<Comment[]>([]);
  let commentsFor = $state<string | null>(null);
  let scanning = $state(false);
  let sentNote = $state<string | null>(null);
  async function onScan(text: string) {
    scanning = false;
    const code = codeFromScan(text);
    if (!code) { sentNote = "That QR code isn't a Playerr handoff code."; return; }
    try { await pairing.claim(code, `${location.origin}/s/${token}`); sentNote = "Sent. The album is opening on the other screen."; }
    catch (e) { sentNote = (e as Error).message; }
    setTimeout(() => (sentNote = null), 6000);
  }

  async function load() {
    status = "loading"; error = null;
    try {
      const m = await player.load(token, unlock);
      document.title = m.album ? `${m.album.title}${m.album.artist ? ` by ${m.album.artist}` : ""} · Playerr` : "Playerr";
      if (!member) rememberShare(`${location.origin}/s/${token}`, m.album?.title ?? "Shared audio");
      if (m.album) void findCollab(m.album.id);
      status = "ready";
    } catch (e) {
      if ((e instanceof ApiError || e instanceof Error) && (e as { needsPassword?: boolean }).needsPassword) { status = "password"; error = unlock ? e.message : null; }
      else { status = "error"; error = (e as Error).message; }
    }
  }

  async function submitPassword(password: string) {
    try { unlock = (await api.unlock(token, password)) ?? undefined; await load(); }
    catch (e) { error = (e as Error).message; }
  }

  // Comments follow the active version.
  $effect(() => {
    const vid = player.versionId;
    if (!vid || vid === commentsFor) return;
    commentsFor = vid;
    comments = [];
    api.comments(token, vid, unlock).then((c) => { if (commentsFor === vid) comments = c; }).catch(() => {});
  });

  async function approve(name: string) {
    if (collab) { await memberApi.approveAlbum(collab.albumId); await refreshApprovals(); return; }
    const state = await api.approve(token, name, unlock);
    if (player.manifest?.album) Object.assign(player.manifest.album, state);
    await refreshApprovals();
  }
  // Approving the album approved the remaining tracks too (and on a single, a track approves the album); take the fresh state.
  async function refreshApprovals() {
    const fresh = await api.manifest(token, unlock).catch(() => null);
    if (!fresh || !player.manifest) return;
    if (player.manifest.album && fresh.album) Object.assign(player.manifest.album, fresh.album);
    player.manifest.my_links = fresh.my_links;
    player.manifest.can_approve_tracks = fresh.can_approve_tracks;
    for (const t of player.manifest.tracks) {
      const f = fresh.tracks.find((x) => x.id === t.id);
      t.approval = f?.approval ?? null; t.deliverables_url = f?.deliverables_url ?? null; t.deliverables_pending = f?.deliverables_pending ?? false; t.links = f?.links ?? [];
    }
  }
  // Per-track approval (unlocks the track's own deliverables, if any): allowed until the album is approved.
  const approvals = $derived(Object.fromEntries((player.manifest?.tracks ?? []).map((t) => [t.id, t.approval ?? null])));
  // A collaborator may approve tracks for the artist until the album is approved (the manifest's flag is the client's).
  const trackApprovable = $derived(collab ? !!player.manifest?.album && !player.manifest.album.approval : !!player.manifest?.can_approve_tracks);
  async function approveTrack(trackId: string, versionId: string, name: string) {
    const { approval } = collab ? await memberApi.approveTrack(trackId, versionId) : await api.approveTrack(token, trackId, versionId, name, unlock);
    const t = player.manifest?.tracks.find((x) => x.id === trackId);
    if (t) t.approval = approval;
    await refreshApprovals(); // a single's album approval, or this track's deliverables
  }
  async function unapproveTrack(trackId: string) {
    if (collab) await memberApi.unapproveTrack(trackId); else await api.unapproveTrack(token, trackId, unlock);
    const t = player.manifest?.tracks.find((x) => x.id === trackId);
    if (t) t.approval = null;
    await refreshApprovals();
  }

  async function addComment(body: { author_name: string; body: string; position_samples?: number; parent_id?: string }) {
    const vid = player.versionId;
    if (!vid) throw new Error("nothing is playing");
    const c = await api.addComment(token, vid, body, unlock);
    comments = [...comments, c].sort((a, b) => a.position_samples - b.position_samples || a.created_at.localeCompare(b.created_at));
  }
  // Signed in as the admin: comments can be deleted from the share page too.
  async function deleteComment(id: string) {
    await admin.deleteComment(id);
    comments = comments.filter((c) => c.id !== id && c.parent_id !== id);
  }
  async function resolveComment(id: string, resolved: boolean) {
    const vid = player.versionId;
    if (!vid) return;
    await api.resolve(token, vid, id, resolved, unlock);
    comments = comments.map((c) => (c.id === id ? { ...c, resolved: resolved ? 1 : 0 } : c));
  }

  onMount(() => { void load(); });
  // Leaving the page (back/forward inside the app) must stop the audio, or it
  // plays on with no controls attached to it.
  onDestroy(() => { player.destroy(); document.title = "Playerr"; }); // the tab named the album; not once it's gone
</script>

<svelte:window onkeydown={(e) => player.handleKey(e)} />

{#if status === "password"}
  <PasswordGate onsubmit={submitPassword} {error} />
{:else if status === "error"}
  <main class="center"><div class="card"><div class="eyebrow">Playerr</div><h1>Can't open this link</h1><p>{error}</p></div></main>
{:else if status === "loading"}
  <main class="center"><p class="muted">Loading…</p></main>
{:else}
  <div class="page">
    <header>
      <div class="titleblock">
        {#if player.artworkUrl}<img class="art" src={player.artworkUrl} alt="" onerror={() => (player.artworkUrl = null)} />{/if}
        <div>
        <div class="eyebrow wide">{shareLabel}</div>
        <h1>{player.manifest?.album?.title ?? "Untitled"}</h1>
        {#if player.manifest?.album?.artist}<div class="artist">{player.manifest.album.artist}</div>{/if}
        </div>
      </div>
      <div class="right">
        {#if !isAdmin}<div class="eyebrow narrow">{shareLabel}</div>{/if}
        {#if collab}<nav class="adminnav">
          {#if !member && player.manifest?.share.scope === "track"}<a class="fullalbum" href="/projects/{collab.albumId}" onclick={(e) => { e.preventDefault(); onnavigate(`/projects/${collab.albumId}`); }} title="This link has one song; as a collaborator you can play the whole album">Open the full album</a>{/if}
          <a href="/projects" onclick={(e) => { e.preventDefault(); onnavigate("/projects"); }}>Your projects</a></nav>
        {:else if !isAdmin}<nav class="adminnav"><a href="/projects?return={encodeURIComponent(`/s/${token}`)}{player.manifest?.album ? `&album=${player.manifest.album.id}${player.manifest.share.scope === "track" ? "&track=1" : ""}` : ""}" title="For the people working on this project: sign in with the address you were added with">Collaborator? Sign in</a></nav>{/if}
        {#if isAdmin}
          <nav class="adminnav">
            <a href="/admin" onclick={(e) => { e.preventDefault(); onnavigate("/admin"); }}>Albums</a>
            {#if player.manifest?.album}
              <a href="/admin/albums/{player.manifest.album.id}" onclick={(e) => { e.preventDefault(); onnavigate(`/admin/albums/${player.manifest!.album!.id}`); }}>Manage this album</a>
            {/if}
          </nav>
        {/if}
        {#if !member}<button class="btn small" onclick={() => (scanning = true)} title="Open this album on another screen by scanning the QR code it shows"><span class="long">Send to another screen</span><span class="short">Send to screen</span></button>{/if}
        <div class="hints">space play · ← → seek 5 s · shift 30 s · 1–9 version · m mute</div>
      </div>
    </header>
    {#if player.offline}<div class="note offline">You're offline. This album is playing from the copy kept on this device; comments need a connection.</div>{/if}
    {#if sentNote}<div class="note">{sentNote}</div>{/if}
    {#if scanning}<QrScanner onscan={onScan} onclose={() => (scanning = false)} />{/if}
    <main>
      <div class="left">
        {#if !player.offline}<InstallCard link={member ? null : `${location.origin}/s/${token}`} collaborator={collab?.email ?? null} />{/if}
        {#if collab?.canAddLinks && !player.offline && player.manifest}
          <CollaboratorPanel albumId={collab.albumId} links={member ? player.manifest.my_links ?? [] : collabLinks} approved={!!player.manifest.album?.approval || !!player.manifest.album?.single && !!player.manifest.tracks[0]?.approval}
            tracks={player.manifest.album?.single ? [] : player.manifest.tracks.map((t) => ({ id: t.id, title: t.title, approved: !!t.approval }))}
            onchanged={(l: CollaboratorLink[]) => { if (member) { if (player.manifest) player.manifest.my_links = l; } else collabLinks = l; void refreshApprovals(); }} />
        {/if}
        <TrackList {player} {unlock} shareUrl={shareBase(token)} onapprove={approve} {approvals} onBehalf={collabName}
          onapprovetrack={trackApprovable ? approveTrack : undefined} onunapprovetrack={trackApprovable ? unapproveTrack : undefined}
          onnotifydeliverables={async (email, trackId) => { await api.notifyDeliverables(token, email, unlock, trackId); }} />
      </div>
      <aside>
        {#if !player.offline}<Comments {comments} frame={player.frame} rate={player.rate} onseek={(f) => player.seek(f)} onadd={addComment} onresolve={resolveComment} ondelete={isAdmin ? deleteComment : undefined} />{/if}
        <SavedOnDevice {player} />
        {#if isAdmin}
          <button class="small-link" onclick={() => (showLog = !showLog)}>{showLog ? "hide" : "show"} engine log</button>
          {#if showLog}<pre class="log num">{player.log.join("\n")}</pre>{/if}
        {/if}
      </aside>
    </main>
    <footer>
      <Transport {player} {comments} oncommentadd={player.offline ? undefined : addComment} oncommentresolve={player.offline ? undefined : resolveComment} oncommentdelete={isAdmin && !player.offline ? deleteComment : undefined} />
    </footer>
  </div>
{/if}

<style>
  .center { min-height: 100%; display: grid; place-items: center; padding: 24px 16px; }
  .card { width: min(480px, 100%); background: var(--panel); border: 1px solid var(--line); border-radius: var(--radius); padding: 24px; }
  .card h1 { font-size: 20px; margin: 6px 0 8px; } .card p { margin: 0; color: var(--muted); }
  .muted { color: var(--muted); }
  /* minmax(0, …) columns: a long unbreakable string (an email, a URL, a file name) must not widen
     the page past the screen, which makes phones open it zoomed out or cut off at the right. */
  .page { min-height: 100%; display: grid; grid-template-rows: auto 1fr auto; grid-template-columns: minmax(0, 1fr); }
  header { display: flex; justify-content: space-between; align-items: flex-end; gap: 16px; padding: 28px clamp(16px, 3vw, 48px) 18px; max-width: 1600px; width: 100%; margin: 0 auto; }
  h1 { font-size: 28px; margin: 4px 0 0; font-weight: 600; letter-spacing: -.02em; }
  .artist { color: var(--muted); }
  .titleblock { display: flex; align-items: flex-end; gap: 16px; min-width: 0; }
  .art { width: 88px; height: 88px; flex: none; object-fit: cover; border-radius: var(--radius-sm); border: 1px solid var(--line); background: var(--panel); }
  @media (max-width: 700px) { .art { width: 64px; height: 64px; } }
  .right { display: grid; gap: 8px; justify-items: end; }
  .short, .narrow { display: none; }
  .hints { font-size: 11px; color: var(--faint); }
  .adminnav { display: flex; gap: 14px; font-size: 13px; }
  .adminnav a { color: var(--muted); white-space: nowrap; }
  .adminnav a:hover { color: var(--accent); }
  .adminnav a.fullalbum { color: var(--accent); }
  .note { max-width: 1600px; margin: 0 auto 12px; padding: 0 clamp(16px, 3vw, 48px); color: var(--accent); font-size: 14px; }
  .note.offline { color: var(--warn); }
  main { display: grid; grid-template-columns: minmax(0, 1.6fr) minmax(320px, 1fr); gap: 24px; padding: 0 clamp(16px, 3vw, 48px) calc(var(--transport-h, 120px) + 28px); max-width: 1600px; width: 100%; margin: 0 auto; align-content: start; }
  aside { display: grid; gap: 16px; align-content: start; }
  /* With no comments column above it, the first card lines up with the track list's first card, under its heading. */
  @media (min-width: 821px) { aside > :global(.saved:first-child) { margin-top: 44px; } }
  footer { position: fixed; left: 0; right: 0; bottom: 0; z-index: 2; }
  .small-link { font-size: 12px; color: var(--faint); justify-self: start; }
  .log { font-size: 11px; background: var(--panel); border: 1px solid var(--line); border-radius: var(--radius); padding: 8px 10px; max-height: 240px; overflow: auto; white-space: pre-wrap; margin: 0; }
  @media (max-width: 820px) { main { grid-template-columns: minmax(0, 1fr); } .hints { display: none; } }
  @media (hover: none) { .hints { display: none; } }
  /* Phone: the label and actions become one row above the title instead of a
     narrow column beside it that wraps every word; the artwork centres on the title. */
  @media (max-width: 600px) {
    header { flex-direction: column; align-items: stretch; gap: 14px; padding-top: 16px; }
    .right { order: -1; display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 12px; }
    .right .btn { margin-left: auto; white-space: nowrap; }
    .long { display: none; }
    .short { display: inline; }
    .wide { display: none; }
    /* Its own line, so the links and button beside it can't squeeze the label to a letter. */
    .narrow { display: block; flex: 1 0 100%; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .titleblock { align-items: center; gap: 14px; }
    h1 { font-size: 26px; margin-top: 0; line-height: 1.2; }
  }
</style>
