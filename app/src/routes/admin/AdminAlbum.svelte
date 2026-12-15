<script lang="ts">
  import { admin, type AlbumDetail, type Collaborator, type CollaboratorLinkRow, type Share, type Track, type Version } from "../../lib/admin-api.ts";
  import { db, kHz, samplesToClock, versionName, bytes } from "../../lib/format.ts";
  import Icon from "../../components/Icon.svelte";
  import UploadZone from "../../components/UploadZone.svelte";
  import Transport from "../../components/Transport.svelte";
  import TrackList from "../../components/TrackList.svelte";
  import Comments from "../../components/Comments.svelte";
  import SavedOnDevice from "../../components/SavedOnDevice.svelte";
  import AdminActivity from "./AdminActivity.svelte";
  import QrScanner from "../../components/QrScanner.svelte";
  import { codeFromScan, pairing, type Comment } from "../../lib/api.ts";
  import { Player } from "../../lib/player.svelte.ts";
  import { versionTags } from "$engine/engine.ts";
  import { onDestroy, tick } from "svelte";

  let { id, onback }: { id: string; onback: () => void } = $props();

  let album = $state<AlbumDetail | null>(null);
  let shares = $state<Share[]>([]);
  let error = $state<string | null>(null);
  let notice = $state<string | null>(null);

  // Preview playback uses the same engine as the client page, fed by the admin audio route.
  const player = new Player();
  let loadedLayout = "";
  async function syncPlayer(a: AlbumDetail) {
    const layout = JSON.stringify(a.tracks.map((t) => [t.title, t.versions.map((v) => [v.id, v.version_number])]));
    if (layout === loadedLayout) return;
    loadedLayout = layout;
    // Rebuild the preview playlist when tracks or versions change (upload, stack, delete, rename).
    if (Object.keys(player.tracks).length) player.reset();
    await player.loadAdminAlbum(a);
  }
  const playingVersionId = $derived(player.playing ? player.versionId : null);
  // Phones: long section explanations show one line ("…") until tapped (CSS .fold, under 760px).
  const unfold = (e: Event) => (e.currentTarget as HTMLElement).classList.toggle("unfolded");
  onDestroy(() => player.destroy());
  // The browser tab shows the album (and the favicon, the logo), not just "Playerr"; back to that on leaving.
  $effect(() => { document.title = album ? `${album.title}${album.artist ? ` by ${album.artist}` : ""} · Playerr` : "Playerr"; });
  onDestroy(() => (document.title = "Playerr"));

  // ---- view: Manage (tables, uploads, links), Player (the share page's player on the same preview)
  // or Activity (what clients did through the links). Switching doesn't touch playback. The choice
  // rides in the URL hash, so a reload keeps it.
  type View = "manage" | "player" | "activity";
  let view = $state<View>(location.hash === "#player" ? "player" : location.hash === "#activity" ? "activity" : "manage");
  function setView(v: View) {
    view = v;
    history.replaceState(history.state, "", `${location.pathname}${location.search}${v === "manage" ? "" : `#${v}`}`);
  }
  // Comments on the version in the player, while the player view is open.
  let comments = $state<Comment[]>([]);
  let commentsFor: string | null = null;
  $effect(() => {
    const vid = view === "player" ? player.versionId : null;
    if (vid === commentsFor) return;
    commentsFor = vid;
    comments = [];
    if (vid) admin.comments(vid).then((c) => { if (commentsFor === vid) comments = c; }).catch(() => {});
  });
  async function addComment(body: { author_name: string; body: string; position_samples?: number; parent_id?: string }) {
    const vid = player.versionId;
    if (!vid) throw new Error("nothing is playing");
    const c = await admin.addComment(vid, body);
    comments = [...comments, c].sort((a, b) => a.position_samples - b.position_samples || a.created_at.localeCompare(b.created_at));
  }
  async function deleteComment(id: string) {
    await admin.deleteComment(id);
    comments = comments.filter((c) => c.id !== id && c.parent_id !== id);
  }
  async function resolveComment(id: string, resolved: boolean) {
    await admin.resolveComment(id, resolved);
    comments = comments.map((c) => (c.id === id ? { ...c, resolved: resolved ? 1 : 0 } : c));
  }

  async function refresh() {
    try {
      const [a, s] = await Promise.all([admin.album(id), admin.shares()]);
      album = a;
      void syncPlayer(a);
      const ids = new Set([a.id, ...a.tracks.map((t) => t.id)]);
      shares = s.filter((x) => ids.has(x.scope_id));
    } catch (e) { error = (e as Error).message; }
  }
  refresh();

  function flash(msg: string) { notice = msg; setTimeout(() => { if (notice === msg) notice = null; }, 4000); }

  // ---- artwork ----
  let artInput = $state<HTMLInputElement | null>(null);
  let artBusy = $state(false), artDrag = $state(false);
  const artUrl = $derived(album ? admin.artworkUrl(album) : null);
  /** Big images are scaled to 1600px JPEG first: plenty for a preview card or lock screen, and quick to load. */
  async function fitArtwork(file: File): Promise<Blob> {
    const ok = ["image/jpeg", "image/png", "image/webp"].includes(file.type);
    if (ok && file.size <= 2 * 1024 * 1024) return file;
    const bmp = await createImageBitmap(file);
    const scale = Math.min(1, 1600 / Math.max(bmp.width, bmp.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(bmp.width * scale); canvas.height = Math.round(bmp.height * scale);
    const g = canvas.getContext("2d")!;
    g.fillStyle = "#000"; g.fillRect(0, 0, canvas.width, canvas.height);
    g.drawImage(bmp, 0, 0, canvas.width, canvas.height);
    return await new Promise<Blob>((res, rej) => canvas.toBlob((b) => (b ? res(b) : rej(new Error("could not read that image"))), "image/jpeg", 0.9));
  }
  async function uploadArtwork(file: File) {
    if (!album || artBusy) return;
    if (!file.type.startsWith("image/")) { error = "Artwork must be an image (JPEG, PNG or WebP)."; return; }
    artBusy = true; error = null;
    try {
      const a = await admin.setArtwork(album.id, await fitArtwork(file));
      album.artwork_key = a.artwork_key;
      player.artworkUrl = admin.artworkUrl(album);
      flash("Artwork saved. It shows on share pages, the lock screen and new link previews.");
    } catch (e) { error = (e as Error).message; } finally { artBusy = false; }
  }
  async function removeArtwork() {
    if (!album) return;
    try { await admin.removeArtwork(album.id); album.artwork_key = null; player.artworkUrl = null; flash("Artwork removed."); }
    catch (e) { error = (e as Error).message; }
  }

  // ---- rename (album, track) ----
  let editingAlbum = $state(false);
  let albumTitle = $state(""), albumArtist = $state("");
  async function saveAlbum() {
    if (!album) return;
    try { const a = await admin.updateAlbum(album.id, { title: albumTitle, artist: albumArtist || null }); album = { ...album, ...a }; editingAlbum = false; }
    catch (e) { error = (e as Error).message; }
  }
  // ---- deliverables link (Dropbox etc.) ----
  let deliverablesDraft = $state<string | null>(null);   // null = not editing
  let deliverablesLabelDraft = $state("");                 // the button's name; empty = "Deliverables"
  async function saveDeliverables(url: string | null, label: string | null = null) {
    if (!album) return;
    try {
      const a = await admin.updateAlbum(album.id, { deliverables_url: url, deliverables_label: url ? label : null });
      album = { ...album, ...a }; deliverablesDraft = null;
      if (url && album.deliverables_requests?.some((r) => !r.notified_at)) setTimeout(() => void refresh(), 2500);
      flash(url ? `Deliverables link saved. Links that allow downloads show “${label || "Deliverables"}” once the album is approved.` : "Deliverables link removed.");
    } catch (e) { error = (e as Error).message; }
  }
  // ---- collaborators: emailed on approvals, sign in at /projects to listen, optionally add deliverables links ----
  const collaborators = $derived(album?.collaborators ?? []);
  const collabLinks = $derived(album?.collaborator_links ?? []);
  let collabEmail = $state(""), collabName = $state(""), collabCanAdd = $state(false);
  let namingCollab = $state<string | null>(null), collabNameDraft = $state("");
  async function collabCall(p: Promise<{ collaborators: Collaborator[]; collaborator_links: CollaboratorLinkRow[] }>, done?: string) {
    try { const r = await p; if (album) album = { ...album, ...r }; if (done) flash(done); return true; }
    catch (e) { error = (e as Error).message; return false; }
  }
  async function addCollaborator() {
    if (!album) return;
    const email = collabEmail.trim();
    if (await collabCall(admin.addCollaborator(album.id, { email, name: collabName.trim() || null, can_add_links: collabCanAdd }),
      `${email} added. They're emailed how to sign in${collabCanAdd ? " and add their deliverables" : ""}.`)) { collabEmail = ""; collabName = ""; collabCanAdd = false; }
  }
  async function reinvite(c: Collaborator) {
    try { const { sent } = await admin.reinviteCollaborator(c.id); flash(sent ? `Invitation sent to ${c.email}.` : "Couldn't send the email; check the email setup."); }
    catch (e) { error = (e as Error).message; }
  }
  const linkScope = (trackId: string | null) => (trackId ? `“${album?.tracks.find((t) => t.id === trackId)?.title ?? "a track"}”` : "whole album");
  // The admin preview shows collaborators' links as the client will (the album's at the top, a track's on its card).
  const previewLinks = $derived({
    album: collabLinks.filter((l) => !l.track_id).map((l) => ({ id: l.id, label: l.label, url: l.url, by: l.by })),
    tracks: Object.fromEntries((album?.tracks ?? []).map((t) => [t.id, collabLinks.filter((l) => l.track_id === t.id).map((l) => ({ id: l.id, label: l.label, url: l.url, by: l.by }))])),
  });
  // Labeled links of the engineer's own ("Mixing deliverables" beside the mastering link), album or one track.
  // `inTrack`: the form opened from a track's expanded row (it shows there, not in the Deliverables section).
  let linkDraft = $state<{ id: string | null; label: string; url: string; track_id: string; inTrack?: boolean } | null>(null);   // id null = adding
  async function saveLink() {
    if (!album || !linkDraft) return;
    const d = linkDraft, label = d.label.trim(), url = d.url.trim();
    if (await collabCall(d.id ? admin.updateLink(d.id, { label, url }) : admin.addLink(album.id, { label, url, track_id: d.track_id || null }),
      d.id ? `“${label}” saved.` : `“${label}” added. It shows on links that allow downloads once ${d.track_id ? "that track" : "the album"} is approved.`)) linkDraft = null;
  }
  // A track's own deliverables (a single released from the album).
  let trackDelivFor = $state<string | null>(null), trackDelivDraft = $state(""), trackDelivLabelDraft = $state("");
  async function saveTrackDeliverables(t: Track, url: string | null, label: string | null = null) {
    try {
      const fresh = await admin.setTrackDeliverables(t.id, url, url ? label : null);
      const mine = album?.tracks.find((x) => x.id === t.id);
      if (mine) { mine.deliverables_url = fresh.deliverables_url ?? null; mine.deliverables_label = fresh.deliverables_label ?? null; }
      trackDelivFor = null;
      if (url && t.approved_at && album?.deliverables_requests?.some((r) => r.track_id === t.id && !r.notified_at)) setTimeout(() => void refresh(), 2500);
      flash(url ? `Deliverables link saved for “${t.title}”. Its card shows it once the track is approved.` : `Deliverables link removed from “${t.title}”.`);
    } catch (e) { error = (e as Error).message; }
  }
  async function setApproved(approved: boolean) {
    if (!album) return;
    try {
      const a = await admin.updateAlbum(album.id, { approved });
      album = { ...album, ...a };
      if (approved || album.single) void refresh(); // marking approves the remaining tracks; a single's reset clears its track
      flash(approved ? "Marked approved. Links that allow downloads now show the deliverables." : "Approval reset. The client can approve again from an album link that allows downloads.");
    } catch (e) { error = (e as Error).message; }
  }
  // Per-track approvals: the admin can mark or clear any track at any time.
  const trackApprovals = $derived(Object.fromEntries((album?.tracks ?? []).map((t) => [t.id,
    t.approved_at ? { version_id: t.approved_version_id ?? null, approved_at: t.approved_at, approved_by: t.approved_by ?? null } : null])));
  async function setTrackApproved(trackId: string, approved: boolean, versionId?: string) {
    try {
      const t = await admin.setTrackApproved(trackId, approved, versionId);
      const mine = album?.tracks.find((x) => x.id === trackId);
      if (mine) Object.assign(mine, { approved_at: t.approved_at, approved_by: t.approved_by, approved_version_id: t.approved_version_id, approved_share_id: t.approved_share_id });
      if (album?.single) void refresh(); // a single's track approval is the album's
    } catch (e) { error = (e as Error).message; }
  }
  async function setSingle(single: boolean | null) {
    if (!album) return;
    try {
      await admin.updateAlbum(album.id, { single });
      await refresh();
      flash(single === null ? "Automatic: a single while it has one track." : single ? "Marked as a single: approving its track approves the album." : "No longer a single: tracks and the album are approved separately.");
    } catch (e) { error = (e as Error).message; }
  }
  const approvedVia = $derived(album?.approved_share_id ? shares.find((s) => s.id === album!.approved_share_id) : null);
  // A version's label, edited in place (top row: the newest version; expanded rows: each).
  let editingLabel = $state<string | null>(null), labelDraft = $state("");
  async function saveLabel(v: Version) {
    if (editingLabel !== v.id) return;
    editingLabel = null;
    const next = labelDraft.trim() || null;
    if (next === (v.label ?? null)) return;
    try { const r = await admin.updateVersion(v.id, { label: next }); v.label = r.label; void syncPlayer(album!); }
    catch (e) { error = (e as Error).message; }
  }
  // A rough is named "Rough" and the numbered versions count from v1 without it.
  async function setRough(v: Version, rough: boolean) {
    try { const r = await admin.updateVersion(v.id, { rough }); v.rough = r.rough; void syncPlayer(album!); }
    catch (e) { error = (e as Error).message; }
  }
  const tagOf = (t: Track, v: Version) => versionTags(t.versions).get(v.id) ?? `v${v.version_number}`;
  let editingTrack = $state<string | null>(null);
  let trackTitle = $state("");
  async function saveTrack(t: Track) {
    if (editingTrack !== t.id) return; // Enter already saved; this is the blur that followed
    if (!trackTitle.trim() || trackTitle.trim() === t.title) { editingTrack = null; return; }
    try { await admin.renameTrack(t.id, trackTitle); t.title = trackTitle.trim(); editingTrack = null; flash("Renamed. Versions, comments and links stay attached."); void syncPlayer(album!); }
    catch (e) { error = (e as Error).message; }
  }

  // ---- expand versions per track ----
  let expanded = $state(new Set<string>());
  function toggle(id: string) { const n = new Set(expanded); n.has(id) ? n.delete(id) : n.add(id); expanded = n; }

  // ---- drag: between rows reorders, onto a row stacks; plus buttons for keyboard and phone users ----
  let dragId = $state<string | null>(null);
  // The row under the pointer: its top and bottom quarters mean "above"/"below", the middle means "stack onto".
  let dropAt = $state<{ id: string; zone: "before" | "after" | "onto" } | null>(null);
  // A row is draggable only while the pointer is down on its grip, so scrolling
  // or tapping a row never starts a drag. Phones hide the grip and use the arrows.
  let armed = $state<string | null>(null);
  async function commitOrder(ids: string[]) {
    if (!album) return;
    const prev = album.tracks;
    album.tracks = ids.map((tid) => prev.find((t) => t.id === tid)!).map((t, i) => ({ ...t, position: i + 1 }));
    try { await admin.reorder(album.id, ids); } catch (e) { error = (e as Error).message; album.tracks = prev; }
  }
  function move(tid: string, delta: number) {
    if (!album) return;
    const ids = album.tracks.map((t) => t.id);
    const i = ids.indexOf(tid), j = i + delta;
    if (j < 0 || j >= ids.length) return;
    [ids[i], ids[j]] = [ids[j]!, ids[i]!];
    void commitOrder(ids);
  }
  function dragOver(e: DragEvent, t: Track) {
    e.preventDefault(); // also keeps a file dropped on the table from opening in the tab
    if (!dragId || dragId === t.id) { dropAt = null; return; }
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const y = (e.clientY - r.top) / r.height;
    const zone = y < 0.25 ? "before" : y > 0.75 ? "after" : "onto";
    if (e.dataTransfer) e.dataTransfer.dropEffect = zone === "onto" && stackProblem(dragId, t) ? "none" : "move";
    dropAt = { id: t.id, zone };
  }
  function drop() {
    const from = dragId, at = dropAt;
    dragId = dropAt = null;
    if (!album || !from || !at) return;
    if (at.zone === "onto") { askStack(from, at.id, "drag"); return; }
    const before = album.tracks.map((t) => t.id);
    const ids = before.filter((id) => id !== from);
    ids.splice(ids.indexOf(at.id) + (at.zone === "after" ? 1 : 0), 0, from);
    if (ids.join() !== before.join()) void commitOrder(ids);
  }

  // ---- stacks: a track's versions become another track's newest versions ----
  const trackOf = (id: string) => album?.tracks.find((t) => t.id === id);
  /** Why one track can't be stacked onto another, or null. The Worker checks the same. */
  function stackProblem(fromId: string, onto: Track): string | null {
    const a = trackOf(fromId)?.versions[0]?.sample_rate, b = onto.versions[0]?.sample_rate;
    return a && b && a !== b ? `${kHz(a)} ≠ ${kHz(b)}` : null;
  }
  /** "v3" or "v3–v4": the numbers a track's versions would take on top of another track's. */
  function stackedAs(from: Track, onto: Track): string {
    const first = onto.versions.length + 1, last = onto.versions.length + from.versions.length;
    return last > first ? `v${first}–v${last}` : `v${first}`;
  }
  let stacking = $state<{ from: Track; onto: Track; via: "drag" | "menu"; busy: boolean } | null>(null);
  function askStack(fromId: string, ontoId: string, via: "drag" | "menu") {
    const from = trackOf(fromId), onto = trackOf(ontoId);
    if (!from || !onto || from.id === onto.id) return;
    const problem = stackProblem(from.id, onto);
    if (problem) { error = `“${from.title}” can't be stacked onto “${onto.title}”: versions of a track need the same sample rate (${problem}).`; return; }
    confirmDelete = null;
    stacking = { from, onto, via, busy: false };
  }
  async function stack() {
    if (!stacking) return;
    const s = stacking;
    s.busy = true;
    try {
      const r = await admin.stackTrack(s.from.id, s.onto.id);
      stacking = null;
      expanded = new Set(expanded).add(s.onto.id); // show the stack it made
      flash(`Stacked. “${s.onto.title}” has ${r.versions} versions now.`);
      await refresh();
    } catch (e) { error = (e as Error).message; s.busy = false; }
  }
  async function unstack(v: Version) {
    try {
      const t = await admin.unstackVersion(v.id);
      flash(`v${v.version_number} is its own track now, “${t.title}”. Drag it onto a track to stack it again.`);
      await refresh();
    } catch (e) { error = (e as Error).message; }
  }

  // ---- delete ----
  let confirmDelete = $state<{ id: string; busy: boolean } | null>(null); // a version's or a track's id
  const filesNote = (n: number) => n ? ` ${n} audio file${n === 1 ? "" : "s"} removed from storage.` : "";
  function askDelete(id: string) { stacking = null; confirmDelete = { id, busy: false }; }
  async function deleteVersion(v: Version) {
    if (!confirmDelete) return;
    confirmDelete.busy = true;
    try {
      const r = await admin.deleteVersion(v.id);
      confirmDelete = null;
      flash(`Deleted v${v.version_number}.${filesNote(r.files_deleted)}`);
      await refresh();
    } catch (e) { error = (e as Error).message; if (confirmDelete) confirmDelete.busy = false; }
  }
  async function deleteTrack(t: Track) {
    if (!confirmDelete) return;
    confirmDelete.busy = true;
    try {
      const r = await admin.deleteTrack(t.id);
      confirmDelete = null;
      flash(`Deleted “${t.title}”.${filesNote(r.files_deleted)}`);
      await refresh();
    } catch (e) { error = (e as Error).message; if (confirmDelete) confirmDelete.busy = false; }
  }
  async function deleteAlbum() {
    if (!album || !confirmDelete) return;
    confirmDelete.busy = true;
    try {
      await admin.deleteAlbum(album.id);
      onback(); // the album list loads afresh, without it
    } catch (e) { error = (e as Error).message; if (confirmDelete) confirmDelete.busy = false; }
  }
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

  // ---- carry-forward ----
  async function carry(versionId: string) {
    try { const r = await admin.carryForward(versionId); flash(`Carried ${r.copied} comment${r.copied === 1 ? "" : "s"} from v${r.from_version} to v${r.to_version}${r.skipped ? ` (${r.skipped} already there)` : ""}.`); }
    catch (e) { error = (e as Error).message; }
  }

  // ---- shares ----
  let newShare = $state({ scope: "album" as "album" | "track", scope_id: "", label: "", allow_download: false, expires_days: "" as string, password: "", preview_title: "" });
  /** The preview-card title a link gets when it has none of its own (same rule as the worker's shareCard):
   *  the track (a track link, or a one-track album) or the album, and its most recent upload's version. */
  function defaultPreview(scope: "album" | "track", scopeId: string): string {
    if (!album) return "";
    const tracks = (scope === "track" ? album.tracks.filter((t) => t.id === scopeId) : album.tracks).filter((t) => t.versions.length);
    let newest: { tag: string; at: string } | null = null;
    for (const t of tracks) {
      const tags = versionTags(t.versions);
      for (const v of t.versions) if (!newest || v.created_at > newest.at) newest = { tag: tags.get(v.id)!, at: v.created_at };
    }
    const name = scope === "track" || tracks.length === 1 ? tracks[0]?.title ?? album.title : album.title;
    return newest ? `${name} · ${newest.tag}` : name;
  }
  let created = $state<(Share & { url: string }) | null>(null);
  async function createShare() {
    if (!album) return;
    try {
      const expires_at = newShare.expires_days ? new Date(Date.now() + Number(newShare.expires_days) * 864e5).toISOString() : null;
      const s = await admin.createShare({
        scope: newShare.scope, scope_id: newShare.scope === "album" ? album.id : newShare.scope_id, label: newShare.label || undefined,
        allow_download: newShare.allow_download, download_format: "both", expires_at, password: newShare.password || null,
        preview_title: newShare.preview_title.trim() || null,
      });
      created = { ...s, url: `${location.origin}/s/${s.token}` };
      shares = [s, ...shares];
      newShare = { scope: "album", scope_id: "", label: "", allow_download: false, expires_days: "", password: "", preview_title: "" };
    } catch (e) { error = (e as Error).message; }
  }
  // Inline editor for one live share. Password: keep, set a new one, or remove.
  let editing = $state<{ id: string; label: string; preview_title: string; expires: string; allow_download: boolean; password: string; passwordMode: "keep" | "set" | "remove"; saving: boolean } | null>(null);
  const toDateInput = (iso: string | null) => iso ? new Date(iso).toISOString().slice(0, 10) : "";
  function startEdit(s: Share) {
    confirmRevoke = null;
    editing = { id: s.id, label: s.label ?? "", preview_title: s.preview_title ?? "", expires: toDateInput(s.expires_at), allow_download: !!s.allow_download, password: "", passwordMode: "keep", saving: false };
  }
  async function saveEdit() {
    if (!editing) return;
    const e = editing;
    e.saving = true; error = null;
    try {
      // A date picked in the form expires at the end of that day, local time.
      const expires_at = e.expires ? new Date(`${e.expires}T23:59:59`).toISOString() : null;
      const body: Parameters<typeof admin.updateShare>[1] = { label: e.label.trim() || null, preview_title: e.preview_title.trim() || null, allow_download: e.allow_download, expires_at };
      if (e.passwordMode === "set") { if (!e.password.trim()) { error = "Enter the new password, or choose keep."; e.saving = false; return; } body.password = e.password; }
      else if (e.passwordMode === "remove") body.password = null;
      const updated = await admin.updateShare(e.id, body);
      shares = shares.map((x) => (x.id === updated.id ? { ...x, ...updated } : x));
      editing = null;
      flash(e.passwordMode === "set" ? "Link updated. Anyone who had unlocked it will need the new password." : e.passwordMode === "remove" ? "Link updated. The password is no longer required." : "Link updated.");
    } catch (err) { error = (err as Error).message; e.saving = false; }
  }
  let confirmRevoke = $state<string | null>(null);
  async function revoke(s: Share) {
    if (confirmRevoke !== s.id) { confirmRevoke = s.id; return; }
    confirmRevoke = null;
    try { await admin.revokeShare(s.id); s.revoked_at = new Date().toISOString(); flash("Link revoked. Anyone using it has lost access."); } catch (e) { error = (e as Error).message; }
  }
  async function copyLink(s: Share) {
    try { await copy(await admin.shareLink(s.id)); } catch (e) { error = (e as Error).message; }
  }
  async function openLink(s: Share) {
    try { window.open(await admin.shareLink(s.id), "_blank", "noopener"); } catch (e) { error = (e as Error).message; }
  }
  // "QR Scan": scan the QR code another screen shows under "Open from my
  // phone" and hand it this link, as the share page's button does.
  let scanFor = $state<Share | null>(null);
  async function onScan(text: string) {
    const s = scanFor; scanFor = null;
    const code = codeFromScan(text);
    if (!s) return;
    if (!code) { error = "That QR code isn't a Playerr handoff code."; return; }
    try { // Only the path: the pair route checks the link is on its own origin, which
      // PUBLIC_BASE_URL (what shareLink returns) needn't be.
      await pairing.claim(code, new URL(await admin.shareLink(s.id)).pathname); flash("Sent. The link is opening on the other screen."); }
    catch (e) { error = (e as Error).message; }
  }
  async function copy(text: string) { try { await navigator.clipboard.writeText(text); flash("Link copied."); } catch { flash("Copy failed; select the link and copy it."); } }
  // ---- Share panel in the Player view: the live links for this album and the
  // playing track, plus a one-click link for either. Full options stay under Manage.
  let sharePanel = $state(false);
  let quickBusy = $state(false);
  async function showLinkOptions() {
    sharePanel = false; setView("manage");
    await tick();
    document.getElementById("sharelinks")?.scrollIntoView({ behavior: "smooth", block: "start" });
  }
  const playingTrack = $derived(album?.tracks.find((t) => t.versions.some((v) => v.id === player.versionId)) ?? null);
  const panelShares = $derived(shares.filter((s) => !s.revoked_at && (s.scope === "album" || s.scope_id === playingTrack?.id)));
  async function quickShare(scope: "album" | "track") {
    if (!album || quickBusy) return;
    const scope_id = scope === "album" ? album.id : playingTrack?.id;
    if (!scope_id) return;
    quickBusy = true; error = null;
    try {
      const s = await admin.createShare({ scope, scope_id, download_format: "both" });
      created = { ...s, url: `${location.origin}/s/${s.token}` };
      shares = [s, ...shares];
    } catch (e) { error = (e as Error).message; } finally { quickBusy = false; }
  }
  // The system share sheet where there is one (phones, Safari), otherwise copy.
  async function sendLink(url: string, title: string) {
    if (navigator.share) {
      try { await navigator.share({ title, url }); return; }
      catch (e) { if ((e as Error).name === "AbortError") return; }
    }
    await copy(url);
  }
  async function sendShare(s: Share) {
    try { await sendLink(await admin.shareLink(s.id), shareTitle(s)); } catch (e) { error = (e as Error).message; }
  }
  const shareTitle = (s: Share) => s.scope === "album" ? album!.title : `${scopeName(s)} · ${album!.title}`;
  const scopeName = (s: Share) => s.scope === "album" ? "whole album" : (album?.tracks.find((t) => t.id === s.scope_id)?.title ?? "track");
  const when = (iso: string | null) => iso ? new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" }) : "";
</script>

<svelte:window onkeydown={(e) => { if (view === "player") player.handleKey(e); }} />

{#snippet labelEdit(v: Version)}
  {#if editingLabel === v.id}
    <!-- svelte-ignore a11y_autofocus -->
    <input class="labelinput" bind:value={labelDraft} maxlength="60" placeholder="e.g. Prod" aria-label="Label for v{v.version_number}" autofocus
      onkeydown={(e) => { if (e.key === "Enter") { e.preventDefault(); void saveLabel(v); } else if (e.key === "Escape") editingLabel = null; }}
      onblur={() => void saveLabel(v)} />
  {:else}
    <button class="vlabel" class:unset={!v.label} title={v.label ? `“${v.label}”: click to change` : "Add a label, shown beside the version number in the player"}
      onclick={() => { labelDraft = v.label ?? ""; editingLabel = v.id; }}>{v.label ?? "+ label"}</button>
  {/if}
{/snippet}

{#snippet approvalStatus()}
  <div class="approvalrow">
    {#if album.approved_at}
      <span class="tag ok"><Icon name="check" size={12} /> approved</span>
      <span class="muted">{album.approved_by && album.approved_by !== "you" ? `by ${album.approved_by}` : "by you"}, {when(album.approved_at)}{approvedVia ? ` via “${approvedVia.label ?? "Untitled link"}”` : ""}</span>
      <button class="small-link" onclick={() => setApproved(false)}>reset approval</button>
    {:else}
      <span class="tag">waiting for approval</span>
      <span class="muted">The client sees “Approve album” on album links that allow downloads.</span>
      <button class="small-link" onclick={() => setApproved(true)}>mark approved</button>
    {/if}
    <label class="singlebox" title="On a single, approving the track approves the album (unlocking the deliverables), and resetting one resets the other">
      <input type="checkbox" checked={!!album.single} onchange={(e) => void setSingle(e.currentTarget.checked)} /> Single
      {#if album.single_auto !== 0}<span class="faint" title="Automatic: a single while the album has exactly one track. Tick or untick to decide yourself.">(auto)</span>{/if}
    </label>
    {#if album.single_auto === 0}<button class="small-link" title="A single while the album has exactly one track" onclick={() => setSingle(null)}>automatic</button>{/if}
  </div>
{/snippet}

<div class="wrap">
  <div class="topbar">
    <button class="btn small back" onclick={onback}><Icon name="arrow-left" size={15} /> Albums</button>
    {#if error}<div class="banner bad" role="alert">{error} <button onclick={() => (error = null)}>dismiss</button></div>
    {:else if notice}<div class="banner ok" role="status">{notice}</div>{/if}
    {#if album && !editingAlbum}
      <div class="albumactions">
        <button class="btn small" onclick={() => { albumTitle = album!.title; albumArtist = album!.artist ?? ""; editingAlbum = true; }}>Rename</button>
        <button class="small-link danger" onclick={() => askDelete(album!.id)}>delete album</button>
      </div>
    {/if}
  </div>

  {#if !album}
    <p class="muted">Loading…</p>
  {:else}
    <header>
      <div class="titleblock">
      <!-- Artwork: click or drop an image. Shown on the share page, the lock screen and link previews. -->
      <div class="arttile" class:dragover={artDrag} class:has={!!artUrl}
        ondragover={(e) => { e.preventDefault(); artDrag = true; }} ondragleave={() => (artDrag = false)}
        ondrop={(e) => { e.preventDefault(); artDrag = false; const f = e.dataTransfer?.files[0]; if (f) void uploadArtwork(f); }}>
        <button class="artpick" title={artUrl ? "Replace the artwork" : "Add artwork (JPEG, PNG or WebP)"} disabled={artBusy} onclick={() => artInput?.click()}>
          {#if artUrl}<img src={artUrl} alt="Album artwork" />{:else}<span>{artBusy ? "Uploading…" : "+ Artwork"}</span>{/if}
        </button>
        {#if artUrl && !artBusy}<button class="artremove" title="Remove the artwork" onclick={removeArtwork}>×</button>{/if}
        <input bind:this={artInput} type="file" accept="image/jpeg,image/png,image/webp" hidden onchange={(e) => { const f = e.currentTarget.files?.[0]; e.currentTarget.value = ""; if (f) void uploadArtwork(f); }} />
      </div>
      {#if editingAlbum}
        <form class="edit" onsubmit={(e) => { e.preventDefault(); void saveAlbum(); }}>
          <input id="album-title" bind:value={albumTitle} placeholder="Album title" />
          <input id="album-artist" bind:value={albumArtist} placeholder="Artist" />
          <button class="btn primary small" type="submit">Save</button>
          <button class="btn small" type="button" onclick={() => (editingAlbum = false)}>Cancel</button>
        </form>
      {:else}
        <div>
          <div class="eyebrow">Album</div>
          <h1>{album.title}</h1>
          {#if album.artist}<div class="artist">{album.artist}</div>{/if}
        </div>
      {/if}
      </div>
      <div class="headactions">
        <div class="viewswitch" role="radiogroup" aria-label="View">
          <button role="radio" aria-checked={view === "manage"} class:on={view === "manage"} onclick={() => setView("manage")}>Manage</button>
          <button role="radio" aria-checked={view === "player"} class:on={view === "player"} onclick={() => setView("player")}>Player</button>
          <button role="radio" aria-checked={view === "activity"} class:on={view === "activity"} onclick={() => setView("activity")}>Activity</button>
        </div>
        <button class="btn small" aria-expanded={sharePanel} onclick={() => (sharePanel = !sharePanel)}><Icon name="share" size={14} /> Share</button>
      </div>
    </header>
    {#if confirmDelete?.id === album.id}
      {@const versions = album.tracks.reduce((n, t) => n + t.versions.length, 0)}
      {@const links = shares.filter((s) => !s.revoked_at).length}
      <div class="card albumdelete">
        <span class="confirm">Delete “{album.title}”{album.tracks.length ? `, its ${plural(album.tracks.length, "track")} and ${plural(versions, "version")}` : ""}? Comments go with them, the audio files are deleted from storage{links ? `, and ${links === 1 ? "its live link stops" : `its ${links} live links stop`} working` : ""}. This can't be undone.</span>
        <span class="confirm-actions"><button class="btn small danger-btn" disabled={confirmDelete.busy} onclick={deleteAlbum}>Delete album</button><button class="small-link" onclick={() => (confirmDelete = null)}>keep</button></span>
      </div>
    {/if}

    {#if sharePanel}
        <div class="card sharepanel">
          {#if created}
            <div class="eyebrow">New link · {created.scope === "album" ? "whole album" : scopeName(created)}</div>
            <div class="linkrow"><code class="num">{created.url}</code>
              <button class="btn small primary" onclick={() => sendLink(created!.url, shareTitle(created!))}>Share</button>
              <button class="btn small" onclick={() => copy(created!.url)}>Copy</button>
              <a class="btn small" href={created.url} target="_blank" rel="noopener">Open</a>
            </div>
            <button class="small-link" onclick={() => (created = null)}>done</button>
          {:else}
            {#if panelShares.length}
              <ul class="panellinks">
                {#each panelShares as s (s.id)}
                  <li>
                    <span class="slabel">{s.label ?? "Untitled link"}</span>
                    <span class="tag">{scopeName(s)}</span>
                    {#if s.has_password}<span class="tag">password</span>{/if}
                    {#if s.expires_at}<span class="tag num">expires {when(s.expires_at)}</span>{/if}
                    <span class="spacer"></span>
                    {#if s.link_available}
                      <button class="btn small" onclick={() => sendShare(s)}>Share</button>
                      <button class="btn small" onclick={() => copyLink(s)}>Copy</button>
                    {:else}
                      <span class="tag" title="Created before links became recoverable">not recoverable</span>
                    {/if}
                  </li>
                {/each}
              </ul>
            {:else}
              <p class="muted">No live links for this album{playingTrack ? " or this track" : ""} yet.</p>
            {/if}
            <div class="linkrow">
              <button class="btn small" disabled={quickBusy} onclick={() => quickShare("album")}>New album link</button>
              {#if playingTrack}<button class="btn small" disabled={quickBusy} onclick={() => quickShare("track")}>New link to “{playingTrack.title}”</button>{/if}
              <button class="small-link" onclick={showLinkOptions}>password, expiry, downloads…</button>
            </div>
          {/if}
        </div>
    {/if}
    {#if view === "player"}
      <div class="playerview">
        <div>
          {#if album.tracks.some((t) => t.versions.length)}<TrackList {player} deliverablesUrl={album.deliverables_url} deliverablesLabel={album.deliverables_label}
            trackDeliverableLabels={Object.fromEntries(album.tracks.map((t) => [t.id, t.deliverables_label ?? null]))} approvals={trackApprovals} askName={false}
            trackDeliverables={album.single ? {} : Object.fromEntries(album.tracks.map((t) => [t.id, t.deliverables_url ?? null]))} sharedLinks={previewLinks}
            albumApproval={album.approved_at ? { approved_at: album.approved_at, approved_by: album.approved_by } : null} onsetapproved={(a) => void setApproved(a)}
            onapprovetrack={(tid, vid) => setTrackApproved(tid, true, vid)} onunapprovetrack={(tid) => setTrackApproved(tid, false)} />
          {:else}<p class="muted">Nothing to play yet. Add bounces under Manage.</p>{/if}
        </div>
        <aside>
          {#if player.versionId}<Comments {comments} frame={player.frame} rate={player.rate} onseek={(f) => player.seek(f)} onadd={addComment} onresolve={resolveComment} ondelete={deleteComment} />{/if}
          <SavedOnDevice {player} />
        </aside>
      </div>
    {:else if view === "activity"}
      <AdminActivity {album} />
    {:else}
    <section>
      <div class="sect"><span class="eyebrow">Tracks</span><span class="hint wide">Newest version shown. Drag a track by ⋮⋮ between rows to reorder, or onto another track to stack it as that track's newest version. Click next to a version number to label it ("Prod"). Expand a row for every version, to label, unstack or delete. Click a title to rename.</span><span class="hint narrow fold" role="button" tabindex="0" onclick={unfold} onkeydown={(e) => e.key === "Enter" && unfold(e)}>Tap a title to rename; arrows reorder; › shows every version, stacking and delete.</span></div>
      <div class="tablewrap">
      <table class="tracks">
        <colgroup>
          <col class="c-grip" /><col class="c-pos" /><col class="c-exp" /><col class="c-play" /><col class="c-title" /><col class="c-ver" /><col class="c-fmt" /><col class="c-len" /><col class="c-lufs" /><col class="c-tp" /><col class="c-file" /><col class="c-act" />
        </colgroup>
        <thead>
          <tr><th class="col-grip"></th><th class="num col-pos">#</th><th></th><th></th><th>Title</th><th>Version</th><th class="col-fmt">Format</th><th class="r col-len">Length</th><th class="r">LUFS</th><th class="r col-tp">dBTP</th><th class="col-file">File</th><th></th></tr>
        </thead>
        <tbody>
          {#if album.tracks.length === 0}
            <tr><td colspan="12" class="empty">No tracks yet. Drop bounces below, or ingest with the CLI.</td></tr>
          {/if}
          {#each album.tracks as t (t.id)}
            {@const sorted = [...t.versions].sort((a, b) => b.version_number - a.version_number)}
            {@const newest = sorted[0]}
            {@const open = expanded.has(t.id)}
            {@const at = dropAt?.id === t.id ? dropAt.zone : null}
            {@const blocked = at === "onto" && !!dragId && !!stackProblem(dragId, t)}
            <tr class="track" class:before={at === "before"} class:after={at === "after"} class:onto={at === "onto" || stacking?.onto.id === t.id} class:blocked class:dragging={dragId === t.id} class:open
              draggable={armed === t.id}
              ondragstart={(e) => { if (armed !== t.id) { e.preventDefault(); return; } dragId = t.id; stacking = null; if (e.dataTransfer) { e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/plain", t.id); } }}
              ondragover={(e) => dragOver(e, t)}
              ondragleave={(e) => { if (dropAt?.id === t.id && !e.currentTarget.contains(e.relatedTarget as Node | null)) dropAt = null; }}
              ondrop={(e) => { e.preventDefault(); drop(); }}
              ondragend={() => { dragId = dropAt = null; armed = null; }}>
              <td class="grip col-grip" title="Drag between rows to reorder, or onto a track to stack" onpointerdown={() => (armed = t.id)} onpointerup={() => { if (dragId === null) armed = null; }}>⋮⋮</td>
              <td class="num pos col-pos">{t.position}</td>
              <td class="expcell"><button class="exp" aria-label={open ? "Collapse versions" : "Show all versions"} aria-expanded={open} onclick={() => toggle(t.id)}><span class="chev" class:down={open}>›</span></button></td>
              <td class="playcell">{#if newest}<button class="rowplay" class:on={playingVersionId === newest.id} aria-label={playingVersionId === newest.id ? "Pause" : `Preview ${t.title}`} onclick={() => playingVersionId === newest.id ? player.pause() : void player.playVersion(newest.id)}><Icon name={playingVersionId === newest.id ? "pause" : "play"} size={13} /></button>{/if}</td>
              <td class="titlecell">
                {#if editingTrack === t.id}
                  <!-- In place, like the version label: Enter or clicking away saves, Escape cancels. -->
                  <!-- svelte-ignore a11y_autofocus -->
                  <input class="titleinput" bind:value={trackTitle} aria-label="Track title" title="Enter to save, Esc to cancel" autofocus
                    onkeydown={(e) => { if (e.key === "Enter") { e.preventDefault(); void saveTrack(t); } else if (e.key === "Escape") editingTrack = null; }}
                    onblur={() => void saveTrack(t)} />
                {:else}
                  <button class="title" onclick={() => { trackTitle = t.title; editingTrack = t.id; }} title="Rename">{t.title}</button>
                  {#if t.approved_at}{@const av = t.versions.find((v) => v.id === t.approved_version_id)}<span class="tag ok trackok" title="Approved{t.approved_by && t.approved_by !== 'you' ? ` by ${t.approved_by}` : ' by you'}, {when(t.approved_at)}"><Icon name="check" size={11} /> {av && t.versions.length > 1 ? `${tagOf(t, av)} ` : ""}approved</span>{/if}
                  {#if (t.deliverables_url || collabLinks.some((l) => l.track_id === t.id)) && !album.single}<span class="tag trackok" title="Own deliverables: {[t.deliverables_url, ...collabLinks.filter((l) => l.track_id === t.id).map((l) => l.label)].filter(Boolean).join(", ")}"><Icon name="download" size={11} /> deliverables</span>{/if}
                {/if}
              </td>
              {#if newest}
                <td class="num col-ver"><span class="vcell"><span class="vname">{tagOf(t, newest)}</span>{#if t.versions.length > 1}<span class="vcount"> of {t.versions.length}</span>{/if}{@render labelEdit(newest)}</span></td>
                <td class="num col-fmt">{kHz(newest.sample_rate)} · {newest.bit_depth}-bit</td>
                <td class="num r col-len">{samplesToClock(newest.duration_samples, newest.sample_rate, false)}</td>
                <td class="num r col-lufs">{newest.integrated_lufs?.toFixed(1) ?? "–"}</td>
                <td class="num r col-tp">{newest.true_peak_dbtp?.toFixed(1) ?? "–"}</td>
                <td class="file col-file" title={newest.original_filename}><bdi>{newest.original_filename}</bdi></td>
              {:else}
                <td colspan="6" class="muted col-none">no versions</td>
              {/if}
              <td class="act">
                {#if at === "onto" && dragId}
                  {@const from = trackOf(dragId)}
                  <span class="droptag" class:bad={blocked}>{blocked ? `can't stack: ${stackProblem(dragId, t)}` : from ? `stack as ${stackedAs(from, t)}` : ""}</span>
                {/if}
                <button aria-label="Move up" onclick={() => move(t.id, -1)} disabled={t.position === 1}>↑</button>
                <button aria-label="Move down" onclick={() => move(t.id, 1)} disabled={t.position === album!.tracks.length}>↓</button>
              </td>
            </tr>
            {#if stacking?.via === "drag" && stacking.onto.id === t.id}
              <tr class="confirm-row"><td colspan="12"><div class="confirmbar">{@render stackConfirm(stacking)}</div></td></tr>
            {/if}
            {#if open}
              <tr class="versions-row">
                <td colspan="12">
                  {#if t.versions.length}
                  <table class="versions">
                    <colgroup><col class="v-ver" /><col class="v-label" /><col class="c-fmt" /><col class="c-len" /><col class="c-lufs" /><col class="c-tp" /><col class="c-file" /><col class="v-date" /><col class="v-act" /></colgroup>
                    <thead><tr><th>Version</th><th>Label</th><th class="col-fmt">Format</th><th class="r col-len">Length</th><th class="r">LUFS</th><th class="r col-tp">dBTP</th><th class="col-file">File</th><th class="col-date">Added</th><th></th></tr></thead>
                    <tbody>
                      {#each sorted as v, vi (v.id)}
                        <tr>
                          <td class="num"><button class="rowplay small" class:on={playingVersionId === v.id} aria-label={playingVersionId === v.id ? "Pause" : `Preview ${tagOf(t, v)}`} onclick={() => playingVersionId === v.id ? player.pause() : void player.playVersion(v.id)}><Icon name={playingVersionId === v.id ? "pause" : "play"} size={11} /></button><span class="vname">{tagOf(t, v)}</span>{#if vi === 0 && sorted.length > 1}<span class="newest">newest</span>{/if}</td>
                          <td class="label">{@render labelEdit(v)}</td>
                          <td class="num col-fmt">{kHz(v.sample_rate)} · {v.bit_depth}-bit</td>
                          <td class="num r col-len">{samplesToClock(v.duration_samples, v.sample_rate, false)}</td>
                          <td class="num r">{v.integrated_lufs?.toFixed(1) ?? "–"}</td>
                          <td class="num r col-tp">{v.true_peak_dbtp?.toFixed(1) ?? "–"}</td>
                          <td class="file col-file" title="{v.original_filename} ({bytes(v.original_bytes)})"><bdi>{v.original_filename}</bdi></td>
                          <td class="num col-date">{when(v.created_at)}</td>
                          <td class="vact"><div class="vactions">
                            <button class="small-link" onclick={() => setRough(v, !v.rough)} title={v.rough ? "Give this version a number again" : "Call this version “Rough”; the numbered versions count from v1 without it"}>{v.rough ? "number it" : "mark rough"}</button>
                            {#if v.version_number > 1}<button class="small-link" onclick={() => carry(v.id)} title="Copy unresolved comments from the previous version at the same sample positions">carry comments →</button>{/if}
                            {#if sorted.length > 1}
                              <span class="vmanage">
                                <button class="small-link" onclick={() => unstack(v)} title="Make this version a track of its own, just below this one">unstack</button>
                                <button class="small-link danger" onclick={() => askDelete(v.id)}>delete</button>
                              </span>
                            {/if}
                          </div></td>
                        </tr>
                        {#if confirmDelete?.id === v.id}
                          <tr class="confirm-row"><td colspan="9"><div class="confirmbar">
                            <span class="confirm">Delete {tagOf(t, v)} ({v.original_filename})? Its comments go with it and its audio files are deleted. This can't be undone.</span>
                            <span class="confirm-actions"><button class="btn small danger-btn" disabled={confirmDelete.busy} onclick={() => deleteVersion(v)}>Delete</button><button class="small-link" onclick={() => (confirmDelete = null)}>keep</button></span>
                          </div></td></tr>
                        {/if}
                      {/each}
                    </tbody>
                  </table>
                  {/if}
                  <div class="trackfoot">
                    {#if stacking?.via === "menu" && stacking.from.id === t.id}
                      {@render stackConfirm(stacking)}
                    {:else if confirmDelete?.id === t.id}
                      <span class="confirm">Delete “{t.title}”{t.versions.length > 1 ? ` and all ${t.versions.length} versions` : ""}? Comments go with it, the audio files are deleted, and links to just this track stop working. This can't be undone.</span>
                      <span class="confirm-actions"><button class="btn small danger-btn" disabled={confirmDelete.busy} onclick={() => deleteTrack(t)}>Delete track</button><button class="small-link" onclick={() => (confirmDelete = null)}>keep</button></span>
                    {:else}
                      {#if !t.versions.length}<span class="muted">No versions.</span>{/if}
                      {#if t.versions.length && album.tracks.length > 1}
                        <label class="stackpick">Stack onto
                          <select onchange={(e) => { const id = e.currentTarget.value; e.currentTarget.value = ""; if (id) askStack(t.id, id, "menu"); }}>
                            <option value="">choose a track</option>
                            {#each album.tracks as o (o.id)}
                              {#if o.id !== t.id}<option value={o.id} disabled={!!stackProblem(t.id, o)}>{o.position}. {o.title}{stackProblem(t.id, o) ? ` (${kHz(o.versions[0]!.sample_rate)})` : ""}</option>{/if}
                            {/each}
                          </select>
                        </label>
                      {/if}
                      {#if !album.single}
                        {#if trackDelivFor === t.id}
                          <form class="deliv trackdeliv" onsubmit={(e) => { e.preventDefault(); void saveTrackDeliverables(t, trackDelivDraft.trim() || null, trackDelivLabelDraft.trim() || null); }}>
                            <input class="linklabel" bind:value={trackDelivLabelDraft} placeholder="Name (optional), like “Mastering deliverables”" aria-label="Button name for {t.title}" maxlength="60" />
                            <input type="url" bind:value={trackDelivDraft} placeholder="https://www.dropbox.com/… (this track's deliverables)" aria-label="Deliverables link for {t.title}" required />
                            <button class="btn primary small" type="submit">Save</button>
                            <button class="btn small" type="button" onclick={() => (trackDelivFor = null)}>Cancel</button>
                          </form>
                        {:else if t.deliverables_url}
                          <span class="trackdeliv"><strong>{t.deliverables_label || "Deliverables"}</strong> <a class="dlink" href={t.deliverables_url} target="_blank" rel="noopener noreferrer">{t.deliverables_url}</a>
                            <button class="small-link" title="Rename or repoint this link" onclick={() => { trackDelivDraft = t.deliverables_url ?? ""; trackDelivLabelDraft = t.deliverables_label ?? ""; trackDelivFor = t.id; }}>change</button>
                            <button class="small-link danger" onclick={() => saveTrackDeliverables(t, null)}>remove</button></span>
                        {:else}
                          <button class="small-link" title="For a single released from the album: shown on this track's card once the client approves the track" onclick={() => { trackDelivDraft = ""; trackDelivLabelDraft = ""; trackDelivFor = t.id; }}>add deliverables link</button>
                        {/if}
                        <!-- More labeled links for this track (mixing deliverables beside the masters), each its own button on the track's card. -->
                        <div class="tracklinks">
                          {#each collabLinks.filter((l) => l.track_id === t.id) as l (l.id)}
                            <span class="trackdeliv"><strong>{l.label}</strong>{#if l.by}<span class="muted">from {l.by}</span>{/if}
                              <a class="dlink" href={l.url} target="_blank" rel="noopener noreferrer">{l.url}</a>
                              <button class="small-link" onclick={() => (linkDraft = { id: l.id, label: l.label, url: l.url, track_id: t.id, inTrack: true })}>change</button>
                              <button class="small-link danger" onclick={() => collabCall(admin.removeCollaboratorLink(l.id), `“${l.label}” removed.`)}>remove</button></span>
                          {/each}
                          {#if linkDraft?.inTrack && linkDraft.track_id === t.id}
                            <form class="deliv trackdeliv" onsubmit={(e) => { e.preventDefault(); void saveLink(); }}>
                              <input class="linklabel" bind:value={linkDraft.label} placeholder="Name, like “Mixing deliverables”" aria-label="Link name for {t.title}" maxlength="60" required />
                              <input type="url" bind:value={linkDraft.url} placeholder="https://www.dropbox.com/…" aria-label="Link for {t.title}" required />
                              <button class="btn primary small" type="submit">Save</button>
                              <button class="btn small" type="button" onclick={() => (linkDraft = null)}>Cancel</button>
                            </form>
                          {:else}
                            <button class="small-link" title="Another set of deliverables for this track, with its own name (mixing deliverables beside the masters): its own button on the track's card once the track is approved"
                              onclick={() => (linkDraft = { id: null, label: "", url: "", track_id: t.id, inTrack: true })}>+ add labeled link</button>
                          {/if}
                        </div>
                      {/if}
                      <span class="spacer"></span>
                      <button class="small-link danger" onclick={() => askDelete(t.id)}>delete track</button>
                    {/if}
                  </div>
                </td>
              </tr>
            {/if}
          {/each}
        </tbody>
      </table>
      </div>
    </section>

    <UploadZone albumId={album.id} onchanged={() => void refresh()} />

    <section>
      <div class="sect"><span class="eyebrow">Deliverables</span><span class="hint fold" role="button" tabindex="0" onclick={unfold} onkeydown={(e) => e.key === "Enter" && unfold(e)}>A link to the full deliverables, such as a Dropbox folder. Once the client approves the album from a link that allows downloads, that link shows a “Download deliverables” button. Clients can approve before it's added and ask to be emailed when it is. For more than one set (mixing deliverables beside the masters), add labeled links: each shows as its own button under the same rule.{album.single ? "" : " A track can have its own link too (a single from the album): expand its row under Tracks. It shows on that track once the track is approved."}</span></div>
      {#if deliverablesDraft !== null}
        <form class="card deliv" onsubmit={(e) => { e.preventDefault(); void saveDeliverables(deliverablesDraft!.trim() || null, deliverablesLabelDraft.trim() || null); }}>
          <input class="linklabel" bind:value={deliverablesLabelDraft} placeholder="Name (optional), like “Mastering deliverables”" aria-label="Button name" maxlength="60" />
          <input id="album-deliverables" type="url" bind:value={deliverablesDraft} placeholder="https://www.dropbox.com/…" required />
          <button class="btn primary small" type="submit">Save</button>
          <button class="btn small" type="button" onclick={() => (deliverablesDraft = null)}>Cancel</button>
        </form>
      {:else if album.deliverables_url}
        <div class="card deliv">
          <strong>{album.deliverables_label || "Deliverables"}</strong>
          <a class="dlink" href={album.deliverables_url} target="_blank" rel="noopener noreferrer">{album.deliverables_url}</a>
          <button class="btn small" onclick={() => { deliverablesLabelDraft = album!.deliverables_label ?? ""; deliverablesDraft = album!.deliverables_url; }}>Change</button>
          <button class="small-link danger" onclick={() => saveDeliverables(null)}>remove</button>
        </div>
        {@render approvalStatus()}
      {:else}
        <button class="btn small" onclick={() => { deliverablesLabelDraft = ""; deliverablesDraft = ""; }}>Add deliverables link</button>
        {@render approvalStatus()}
      {/if}
      {#if collabLinks.length}
        <ul class="card collabs clinks">
          {#each collabLinks as l (l.id)}
            <li><span class="cwho"><strong>{l.label}</strong> <span class="muted">{l.by ? `from ${l.by}` : "yours"} · {linkScope(l.track_id)}</span>
              <a class="dlink" href={l.url} target="_blank" rel="noopener noreferrer">{l.url}</a></span>
              <button class="small-link" onclick={() => (linkDraft = { id: l.id, label: l.label, url: l.url, track_id: l.track_id ?? "" })}>change</button>
              <button class="small-link danger" onclick={() => collabCall(admin.removeCollaboratorLink(l.id), `“${l.label}” removed.`)}>remove</button></li>
          {/each}
        </ul>
      {/if}
      {#if linkDraft && !linkDraft.inTrack}
        <form class="card deliv linkform" onsubmit={(e) => { e.preventDefault(); void saveLink(); }}>
          <input class="linklabel" bind:value={linkDraft.label} placeholder="Name, like “Mixing deliverables”" aria-label="Link name" maxlength="60" required />
          <input type="url" bind:value={linkDraft.url} placeholder="https://www.dropbox.com/…" aria-label="Link" required />
          {#if !linkDraft.id && !album.single && album.tracks.length > 1}
            <select bind:value={linkDraft.track_id} aria-label="For">
              <option value="">Whole album</option>
              {#each album.tracks as t (t.id)}<option value={t.id}>{t.title}</option>{/each}
            </select>
          {/if}
          <button class="btn primary small" type="submit">Save</button>
          <button class="btn small" type="button" onclick={() => (linkDraft = null)}>Cancel</button>
        </form>
      {:else}
        <button class="small-link addlink" title="More deliverables beside the main link, such as mixing deliverables next to the masters" onclick={() => (linkDraft = { id: null, label: "", url: "", track_id: "" })}>+ add another labeled link</button>
      {/if}
      {#if album.deliverables_requests?.length}
        {@const waiting = album.deliverables_requests.filter((r) => !r.notified_at && !r.track_id)}
        {@const waitingTracks = album.deliverables_requests.filter((r) => !r.notified_at && r.track_id)}
        <p class="hint requests">
          {#if waiting.length}{waiting.map((r) => r.email).join(", ")} {waiting.length === 1 ? "asked" : "asked"} to be emailed when the deliverables are ready{album.deliverables_url && album.approved_at ? " (sending now)" : album.deliverables_url ? "; that happens once the album is approved" : "; that happens when you add the link and the album is approved"}.{/if}
          {#each waitingTracks as r}{r.email} asked to be emailed when “{r.track_title}” deliverables are ready (its own link, or the album's once approved). {/each}
          {#if album.deliverables_requests.some((r) => r.notified_at)} Emailed: {album.deliverables_requests.filter((r) => r.notified_at).map((r) => `${r.email}${r.track_title ? ` (“${r.track_title}”)` : ""}`).join(", ")}.{/if}
        </p>
      {/if}
    </section>

    <section>
      <div class="sect"><span class="eyebrow">Collaborators</span><span class="hint fold" role="button" tabindex="0" onclick={unfold} onkeydown={(e) => e.key === "Enter" && unfold(e)}>People on the project (mix engineer, producer, management, the artist). They're emailed when the client approves the album, or a track with its own deliverables, and can sign in with their address (at /projects, or “Collaborator? Sign in” on the client's link) to listen and to approve on the artist's behalf, which shows as theirs. Tick “can add links” for someone who delivers files too, such as multitracks: they get a panel to add their own deliverables links, and are asked for them when the album is approved. Leave it off when the delivery spec doesn't include their files.</span></div>
      {#if collaborators.length}
        <ul class="card collabs">
          {#each collaborators as c (c.id)}
            <li>
              <span class="cwho">
                {#if namingCollab === c.id}
                  <!-- svelte-ignore a11y_autofocus -->
                  <input class="cname" bind:value={collabNameDraft} placeholder="Name shown to clients, e.g. Jane (mix)" maxlength="80" autofocus aria-label="Name"
                    onkeydown={(e) => { if (e.key === "Enter") { e.preventDefault(); void collabCall(admin.updateCollaborator(c.id, { name: collabNameDraft.trim() || null })).then(() => (namingCollab = null)); } else if (e.key === "Escape") namingCollab = null; }}
                    onblur={() => { if (namingCollab === c.id) void collabCall(admin.updateCollaborator(c.id, { name: collabNameDraft.trim() || null })).then(() => (namingCollab = null)); }} />
                {:else}
                  <button class="title" title="Name shown to clients beside their links" onclick={() => { namingCollab = c.id; collabNameDraft = c.name ?? ""; }}>{c.name ?? "add a name"}</button>
                {/if}
                <span class="cemail">{c.email}</span>
                <span class="muted cstate">{c.signed_in ? "has signed in" : "not signed in yet"}</span>
              </span>
              <label class="ccan" title="Can add their own deliverables links (multitracks, stems)"><input type="checkbox" checked={!!c.can_add_links}
                onchange={(e) => void collabCall(admin.updateCollaborator(c.id, { can_add_links: e.currentTarget.checked }), e.currentTarget.checked ? `${c.email} can add links now, and was emailed.` : `${c.email} can no longer add links. Links they added stay up.`)} /> can add links</label>
              <button class="small-link" onclick={() => reinvite(c)}>resend invite</button>
              <button class="small-link danger" onclick={() => collabCall(admin.removeCollaborator(c.id), `${c.email} removed. Their links are gone too.`)}>remove</button>
            </li>
          {/each}
        </ul>
      {/if}
      <form class="card deliv collabadd" onsubmit={(e) => { e.preventDefault(); void addCollaborator(); }}>
        <input id="album-collaborator" type="email" autocomplete="off" bind:value={collabEmail} placeholder="name@example.com" aria-label="Collaborator email" required />
        <input class="cname" bind:value={collabName} placeholder="Name (optional), e.g. Jane (mix)" maxlength="80" aria-label="Name" />
        <label class="ccan"><input type="checkbox" bind:checked={collabCanAdd} /> can add links</label>
        <button class="btn small" type="submit" disabled={!collabEmail.trim()}>Add</button>
      </form>
    </section>

    <section>
      <div class="sect" id="sharelinks"><span class="eyebrow">Share links</span></div>
      {#if created && !sharePanel}
        <div class="card createdbox">
          <div class="eyebrow">New link · shown once</div>
          <div class="linkrow"><code class="num">{created.url}</code><button class="btn small" onclick={() => copy(created!.url)}>Copy</button><a class="btn small" href={created.url} target="_blank" rel="noopener">Open</a></div>
          <p class="hint">The token isn't stored, so this is the only time the full link is displayed.</p>
          <button class="small-link" onclick={() => (created = null)}>done</button>
        </div>
      {/if}
      <form class="card shareform" onsubmit={(e) => { e.preventDefault(); void createShare(); }}>
        <div class="field"><label for="share-scope">Scope</label>
          <select id="share-scope" bind:value={newShare.scope}><option value="album">Whole album</option><option value="track">One track</option></select>
        </div>
        {#if newShare.scope === "track"}
          <div class="field"><label for="share-track">Track</label>
            <select id="share-track" bind:value={newShare.scope_id} required><option value="" disabled>Choose a track</option>{#each album.tracks as t (t.id)}<option value={t.id}>{t.position}. {t.title}</option>{/each}</select>
          </div>
        {/if}
        <div class="field"><label for="share-label">Label</label><input id="share-label" bind:value={newShare.label} placeholder="e.g. Client review, round 2" /></div>
        <div class="field"><label for="share-preview" title="What Messages, Slack and email show for the link">Preview title</label><input id="share-preview" bind:value={newShare.preview_title} maxlength="120" placeholder={defaultPreview(newShare.scope, newShare.scope_id)} /></div>
        <div class="field"><label for="share-expires">Expires</label><input id="share-expires" type="number" min="1" bind:value={newShare.expires_days} placeholder="days (blank = never)" /></div>
        <div class="field"><label for="share-password">Password</label><input id="share-password" type="text" bind:value={newShare.password} placeholder="optional" autocomplete="off" /></div>
        <label class="check"><input type="checkbox" bind:checked={newShare.allow_download} /> Allow downloads (WAV or FLAC, same samples as the bounce)</label>
        <button class="btn primary" type="submit" disabled={newShare.scope === "track" && !newShare.scope_id}>Create link</button>
      </form>
      {#if shares.length}
        <ul class="shares">
          {#each shares as s (s.id)}
            <li class:revoked={!!s.revoked_at}>
              <div class="sline">
                <span class="stags">
                <span class="slabel">{s.label ?? "Untitled link"}</span>
                <span class="tag">{scopeName(s)}</span>
                {#if s.preview_title}<span class="tag" title="Preview title: what Messages, Slack and email show">“{s.preview_title}”</span>{/if}
                {#if s.allow_download}<span class="tag"><Icon name="download" size={12} /> download</span>{/if}
                {#if s.has_password}<span class="tag">password</span>{/if}
                {#if s.expires_at}<span class="tag num">expires {when(s.expires_at)}</span>{/if}
                {#if s.revoked_at}<span class="tag bad">revoked</span>{/if}
                <span class="date num narrowdate">{when(s.created_at)}</span>
                </span>
                <!-- Actions in their own block, so they keep their place however long the label and tags are. -->
                <span class="sacts">
                <span class="date num widedate">{when(s.created_at)}</span>
                {#if !s.revoked_at && s.link_available}
                  <button class="btn small" onclick={() => copyLink(s)}>Copy link</button>
                  <button class="btn small" onclick={() => openLink(s)}>Open</button>
                  <button class="btn small" onclick={() => (scanFor = s)} title="Open this link on another screen by scanning the QR code it shows under “Open from my phone”">QR Scan</button>
                {:else if !s.revoked_at}
                  <span class="tag" title="Created before links became recoverable">link not recoverable</span>
                {/if}
                {#if !s.revoked_at}
                  <button class="btn small" onclick={() => (editing?.id === s.id ? (editing = null) : startEdit(s))}>{editing?.id === s.id ? "Cancel" : "Edit"}</button>
                  <span class="gap"></span>
                  {#if confirmRevoke === s.id}
                    <span class="confirm">Revoke? Anyone using it loses access now.</span>
                    <button class="btn small danger-btn" onclick={() => revoke(s)}>Revoke</button>
                    <button class="small-link" onclick={() => (confirmRevoke = null)}>keep</button>
                  {:else}
                    <button class="small-link danger" onclick={() => revoke(s)}>revoke</button>
                  {/if}
                {/if}
                </span>
              </div>
              {#if editing?.id === s.id}
                <form class="editform" onsubmit={(e) => { e.preventDefault(); void saveEdit(); }}>
                  <div class="field"><label for="edit-label-{s.id}">Label</label><input id="edit-label-{s.id}" bind:value={editing.label} placeholder="Untitled link" /></div>
                  <div class="field"><label for="edit-preview-{s.id}">Preview title</label><input id="edit-preview-{s.id}" bind:value={editing.preview_title} maxlength="120" placeholder={defaultPreview(s.scope, s.scope_id)} /></div>
                  <div class="field"><label for="edit-expires-{s.id}">Expires</label><input id="edit-expires-{s.id}" type="date" bind:value={editing.expires} /></div>
                  <div class="field"><label for="edit-pw-mode-{s.id}">Password</label>
                    <select id="edit-pw-mode-{s.id}" bind:value={editing.passwordMode}>
                      <option value="keep">{s.has_password ? "Keep current password" : "No password"}</option>
                      <option value="set">{s.has_password ? "Change password" : "Require a password"}</option>
                      {#if s.has_password}<option value="remove">Remove password</option>{/if}
                    </select>
                    {#if editing.passwordMode === "set"}<input type="text" bind:value={editing.password} placeholder="New password" autocomplete="off" />{/if}
                  </div>
                  <label class="check"><input type="checkbox" bind:checked={editing.allow_download} /> Allow downloads (WAV or FLAC, same samples as the bounce)</label>
                  <div class="editactions">
                    <button class="btn primary small" type="submit" disabled={editing.saving}>{editing.saving ? "Saving…" : "Save"}</button>
                    <button class="small-link" type="button" onclick={() => (editing = null)}>cancel</button>
                  </div>
                </form>
              {/if}
            </li>
          {/each}
        </ul>
      {:else}
        <p class="muted">No links yet.</p>
      {/if}
    </section>
    {/if}
  {/if}
</div>
{#if scanFor}<QrScanner onscan={onScan} onclose={() => (scanFor = null)} />{/if}
{#if album && Object.keys(player.tracks).length}
  <footer class="preview"><Transport {player} {comments} oncommentadd={view === "player" ? addComment : undefined} oncommentresolve={view === "player" ? resolveComment : undefined} oncommentdelete={view === "player" ? deleteComment : undefined} /></footer>
{/if}

{#snippet stackConfirm(s: { from: Track; onto: Track; busy: boolean })}
  {@const n = s.from.versions.length}
  {@const links = shares.filter((x) => x.scope === "track" && x.scope_id === s.from.id && !x.revoked_at).length}
  <span class="confirm neutral">Stack “{s.from.title}” onto “{s.onto.title}”? {n === 0 ? "It has no versions, so its row just goes." : n === 1 ? `It becomes ${stackedAs(s.from, s.onto)}, the newest version, and its own row goes.` : `Its ${n} versions become ${stackedAs(s.from, s.onto)}, the newest, and its own row goes.`}{links ? ` ${links === 1 ? "Its link opens" : `Its ${links} links open`} “${s.onto.title}” from now on.` : ""}</span>
  <span class="confirm-actions"><button class="btn primary small" disabled={s.busy} onclick={stack}>Stack</button><button class="small-link" onclick={() => (stacking = null)}>cancel</button></span>
{/snippet}

<style>
  .wrap { max-width: 1600px; margin: 0 auto; padding: 24px clamp(16px, 3vw, 48px) 48px; display: grid; gap: 22px; }
  /* Grid items default to min-width: auto; without this one long unbreakable line (a Dropbox link) widens the whole page on a phone. */
  .wrap > * { min-width: 0; }
  .topbar { display: flex; align-items: center; gap: 12px; min-height: 30px; }
  .albumactions { display: flex; align-items: center; gap: 10px; margin-left: auto; white-space: nowrap; }
  .back { flex: none; gap: 4px; padding-left: 8px; }
  .banner { flex: 1; min-width: 0; padding: 5px 12px; line-height: 1.4; border-radius: var(--radius-sm); font-size: 14px; display: flex; gap: 12px; justify-content: space-between; }
  .banner.bad { background: var(--bad-soft); color: var(--bad); } .banner.ok { background: var(--accent-soft); color: var(--accent); }
  header { display: flex; justify-content: space-between; align-items: flex-end; gap: 16px; }
  .headactions { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; }
  .viewswitch { display: inline-flex; gap: 4px; padding: 3px; background: var(--panel-2); border-radius: var(--radius-sm); }
  .viewswitch button { padding: 5px 12px; border-radius: 5px; font-size: 13px; font-weight: 500; color: var(--muted); transition: background .12s, color .12s; }
  .viewswitch button:hover { color: var(--ink); }
  .viewswitch button.on { background: var(--panel); color: var(--ink); box-shadow: 0 1px 2px rgba(0,0,0,.25); }
  /* Same columns as the share page, so the admin sees the client's layout. */
  .playerview { display: grid; grid-template-columns: minmax(0, 1.6fr) minmax(320px, 1fr); gap: 24px; align-items: start; }
  .playerview aside { display: grid; gap: 16px; align-content: start; }
  /* With no comments column above it, the first card lines up with the track list's first card, under its heading. */
  @media (min-width: 821px) { .playerview aside > :global(.saved:first-child) { margin-top: 44px; } }
  @media (max-width: 820px) { .playerview { grid-template-columns: 1fr; } }
  h1 { font-size: 28px; margin: 4px 0 0; font-weight: 600; letter-spacing: -.02em; }
  .artist { color: var(--muted); }
  .titleblock { display: flex; align-items: flex-end; gap: 16px; min-width: 0; }
  .arttile { position: relative; flex: none; width: 88px; height: 88px; }
  .artpick { width: 100%; height: 100%; padding: 0; overflow: hidden; border-radius: var(--radius-sm); border: 1px dashed var(--line-strong); background: var(--panel); color: var(--muted); font-size: 12.5px; display: grid; place-items: center; }
  .arttile.has .artpick { border-style: solid; border-color: var(--line); }
  .artpick:hover:not(:disabled), .arttile.dragover .artpick { border-color: var(--accent); color: var(--ink); }
  .artpick img { width: 100%; height: 100%; object-fit: cover; display: block; }
  .artremove { position: absolute; top: -7px; right: -7px; width: 22px; height: 22px; border-radius: 50%; background: var(--panel); border: 1px solid var(--line-strong); color: var(--muted); font-size: 14px; line-height: 1; display: none; place-items: center; }
  .arttile:hover .artremove, .artremove:focus-visible { display: grid; }
  .artremove:hover { color: var(--bad); border-color: var(--bad); }
  @media (hover: none) { .artremove { display: grid; } }
  @media (max-width: 700px) { .arttile { width: 64px; height: 64px; } }
  .deliv { display: flex; gap: 8px 12px; align-items: center; flex-wrap: wrap; padding: 10px 16px; }
  .deliv input { flex: 1 1 320px; min-width: 0; }
  .trackok { margin-left: 6px; vertical-align: middle; }
  .trackdeliv { display: inline-flex; align-items: center; gap: 6px 10px; flex-wrap: wrap; min-width: 0; max-width: 100%; }
  form.trackdeliv { flex: 1 1 100%; padding: 0; }
  .tracklinks { flex: 1 1 100%; display: flex; flex-direction: column; align-items: flex-start; gap: 6px; min-width: 0; }
  .tracklinks form.trackdeliv { align-self: stretch; }
  .tracklinks .linklabel { flex: 1 1 180px; }
  .trackdeliv .dlink { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 320px; }
  .requests { margin: 8px 0 0; }
  .collabs { list-style: none; margin: 0 0 8px; padding: 6px 16px; }
  .collabs li { display: flex; gap: 12px; align-items: center; padding: 4px 0; }
  .collabs li { flex-wrap: wrap; }
  .collabs .cwho { flex: 1 1 260px; min-width: 0; display: flex; gap: 4px 10px; align-items: baseline; flex-wrap: wrap; }
  .collabs .cemail { color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
  .collabs .cstate { font-size: 12px; }
  .collabs .title { font-weight: 600; }
  .collabs .dlink { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 100%; color: var(--muted); font-size: 12.5px; }
  .clinks { margin-top: 10px; }
  .linkform { margin-top: 10px; }
  .linkform .linklabel { flex: 1 1 180px; }
  .addlink { display: inline-block; margin-top: 8px; }
  .ccan { display: inline-flex; gap: 6px; align-items: center; font-size: 13px; white-space: nowrap; }
  .collabadd .cname { flex: 1 1 180px; min-width: 0; }
  .singlebox { display: inline-flex; gap: 6px; align-items: center; color: var(--muted); cursor: pointer; margin-left: auto; }
  .singlebox input { accent-color: var(--accent); margin: 0; }
  .singlebox .faint { color: var(--faint); font-size: 12px; }
  .approvalrow { display: flex; gap: 8px 12px; align-items: center; flex-wrap: wrap; margin-top: 10px; font-size: 13px; }
  .deliv .linklabel { flex: 1 1 180px; min-width: 0; }
  .deliv .dlink { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .edit { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
  .sect { display: flex; align-items: baseline; gap: 12px; margin-bottom: 10px; }
  .hint { color: var(--muted); font-size: 13px; }
  .hint.narrow { display: none; }
  .tablewrap { overflow-x: auto; border: 1px solid var(--line); border-radius: var(--radius); background: var(--panel); }
  table { border-collapse: collapse; width: 100%; font-size: 13.5px; table-layout: fixed; }
  th { text-align: left; font-size: 11.5px; font-weight: 500; letter-spacing: .04em; text-transform: uppercase; color: var(--muted); padding: 10px 10px; border-bottom: 1px solid var(--line); white-space: nowrap; }
  td { padding: 10px 10px; border-bottom: 1px solid var(--line); vertical-align: middle; white-space: nowrap; }
  tbody tr:last-child > td { border-bottom: 0; }
  th.r, td.r { text-align: right; }
  .c-grip { width: 28px; } .c-pos { width: 34px; } .c-exp { width: 30px; } .c-play { width: 34px; } .c-title { width: 22%; } .c-ver { width: 140px; } .c-fmt { width: 122px; } .c-len { width: 58px; } .c-lufs { width: 58px; } .c-tp { width: 58px; } .c-file { width: auto; } .c-act { width: 64px; }
  tr.track.before > td { box-shadow: inset 0 2px 0 var(--accent); }
  tr.track.after > td { box-shadow: inset 0 -2px 0 var(--accent); }
  tr.track.onto > td { background: var(--accent-soft); }
  tr.track.onto.blocked > td { background: var(--bad-soft); }
  tr.track.dragging { opacity: .5; }
  /* Laid over the row's end (the arrows), so the row keeps its height mid-drag. */
  .act { position: relative; }
  .droptag { position: absolute; right: 8px; top: 50%; transform: translateY(-50%); pointer-events: none; padding: 2px 8px; border-radius: 999px; font-size: 12px; font-weight: 500; background: var(--accent); color: var(--accent-ink); white-space: nowrap; }
  .droptag.bad { background: var(--bad); color: var(--bg); }
  .confirm-row > td { padding: 0; background: var(--panel-2); white-space: normal; }
  .confirmbar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 14px; padding: 10px 14px; }
  .confirm-actions { display: inline-flex; align-items: center; gap: 12px; }
  .confirm.neutral { color: var(--ink); font-size: 13px; }
  .trackfoot { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 14px; padding: 10px 10px 12px; font-size: 13px; white-space: normal; }
  .stackpick { display: inline-flex; align-items: center; gap: 8px; color: var(--muted); white-space: nowrap; min-width: 0; }
  .stackpick select { padding: 5px 28px 5px 8px; background-position: right 8px center; font-size: 13px; max-width: 320px; min-width: 0; }
  tr.track.open > td { border-bottom-color: transparent; }
  .grip { color: var(--faint); cursor: grab; letter-spacing: -2px; text-align: center; padding-left: 8px; }
  .pos { color: var(--muted); }
  .exp { width: 22px; height: 22px; border-radius: 5px; display: grid; place-items: center; color: var(--muted); }
  /* Only where hovering is real: on a touchscreen the tapped button kept the hover fill, a grey box beside the open row. */
  @media (hover: hover) { .exp:hover:not(:disabled) { background: var(--hover); color: var(--ink); } }
  .exp:focus-visible { background: var(--hover); color: var(--ink); }
  .chev { display: inline-block; font-size: 18px; line-height: 1; transition: transform .12s; transform: translateY(-1px); }
  .chev.down { transform: rotate(90deg); }
  .titlecell { white-space: normal; }
  .empty { color: var(--muted); text-align: center; padding: 22px; white-space: normal; }
  .rowplay { width: 26px; height: 26px; border-radius: 50%; display: inline-grid; place-items: center; background: var(--panel-2); color: var(--muted); vertical-align: middle; }
  .rowplay:hover { background: var(--hover); color: var(--ink); }
  .rowplay.on { background: var(--accent); color: var(--accent-ink); }
  .rowplay.small { width: 22px; height: 22px; margin-right: 8px; }
  .preview { position: fixed; left: 0; right: 0; bottom: 0; z-index: 2; }
  .wrap { padding-bottom: calc(var(--transport-h, 0px) + 24px); }
  .title { font-weight: 600; text-align: left; display: block; max-width: 100%; overflow-wrap: anywhere; word-break: break-word; white-space: normal; }
  .title:hover { color: var(--accent); }
  .vname { font-weight: 500; }
  .titleinput { width: 100%; min-width: 0; padding: 4px 8px; font-size: 14px; font-weight: 600; }
  /* Number, then the label (or its input, which takes the rest of the cell). */
  .vcell { display: flex; align-items: center; gap: 6px; min-width: 0; white-space: nowrap; }
  .vcell .vlabel { min-width: 0; }
  .vlabel { color: var(--muted); font-size: 12.5px; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; vertical-align: baseline; }
  .vlabel:hover { color: var(--accent); }
  .vlabel.unset { color: var(--faint); opacity: 0; }
  .vlabel.unset:focus-visible, .versions .vlabel.unset { opacity: 1; }
  /* Revealed on row hover only where hovering is real. On iPhone a tap that reveals something is
     taken as a hover, so the first tap on a row's chevron or title only showed "+ label" and the
     second did the job. Touchscreens add a label in the expanded row's versions table. */
  @media (hover: hover) { tr:hover .vlabel.unset { opacity: 1; } }
  /* …and the hidden "+ label" in the track's own row isn't left there as an invisible tap target. */
  @media (hover: none) { tr.track .vlabel.unset:not(:focus-visible) { display: none; } }
  .labelinput { flex: 1 1 auto; width: 100%; min-width: 0; padding: 3px 6px; font-size: 12.5px; }
  .vcount { color: var(--muted); margin-left: 4px; }
  /* Versions of a song are usually told apart by the end of the name (…BDMaster2.wav), so the ellipsis goes first. */
  .file { overflow: hidden; text-overflow: ellipsis; color: var(--muted); direction: rtl; text-align: left; }
  .act { text-align: right; }
  .act button { width: 26px; height: 26px; border-radius: 6px; color: var(--muted); }
  .act button:hover:not(:disabled) { background: var(--hover); color: var(--ink); }
  .vact { white-space: normal; }
  .vactions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 2px 12px; }
  .vmanage { display: inline-flex; gap: 12px; }
  .versions-row > td { padding: 0 0 0 44px; background: var(--panel-2); }
  table.versions { font-size: 12.5px; }
  table.versions th { padding: 8px 10px; font-size: 10.5px; }
  table.versions td { padding: 8px 10px; }
  table.versions tbody tr:last-child > td { border-bottom: 1px solid var(--line); }
  .v-ver { width: 122px; } .v-label { width: auto; } .v-date { width: 88px; } .v-act { width: 150px; }
  table.versions .c-fmt { width: 118px; } table.versions .c-file { width: 15%; }
  .label { overflow: hidden; text-overflow: ellipsis; }
  .newest { font-size: 10.5px; letter-spacing: .04em; text-transform: uppercase; color: var(--accent); margin-left: 6px; }
  @media (max-width: 760px) {
    .wrap { padding: 16px 12px calc(var(--transport-h, 0px) + 24px); gap: 18px; }
    .topbar { flex-wrap: wrap; }
    .banner { order: 1; flex-basis: 100%; }
    .sect { flex-direction: column; align-items: flex-start; gap: 2px; }
    .hint.wide { display: none; } .hint.narrow { display: inline; }
    header { align-items: flex-start; }
    .createdbox code { font-size: 12px; }
    h1 { font-size: 22px; }
    header { flex-wrap: wrap; }
    .col-grip, .col-pos, .col-fmt, .col-len, .col-file, .col-date, .col-tp, .c-grip, .c-pos, .c-fmt, .c-len, .c-file, .c-tp, .v-date { display: none; }
    .c-title { width: 40%; } .c-exp { width: 26px; } .c-play { width: 32px; } .c-ver { width: 60px; } .c-lufs { width: 52px; } .c-act { width: 56px; }
    .vcount { display: none; }
    .act button { width: 24px; height: 24px; }
    th, td { padding: 8px 5px; }
    .title { font-size: 15px; }
    .tablewrap, table { table-layout: fixed; }
    .versions-row > td { padding-left: 0; }
    .v-ver { width: 108px; } .v-act { width: 128px; }
    .shareform, .editform { grid-template-columns: 1fr; }
    .sline { font-size: 13px; }
  }
  .small-link { font-size: 12.5px; color: var(--muted); }
  .small-link:hover { color: var(--accent); }
  .small-link.danger:hover { color: var(--bad); }
  .confirm { font-size: 12.5px; color: var(--bad); }
  .danger-btn { border-color: var(--bad); color: var(--bad); }
  .albumdelete { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 14px; padding: 12px 14px; border-color: var(--bad); }
  .albumdelete .confirm { font-size: 13px; }
  .createdbox { padding: 14px 16px; display: grid; gap: 8px; margin-bottom: 12px; border-color: var(--accent); }
  .sharepanel { padding: 12px 14px; display: grid; gap: 10px; }
  .sharepanel code { overflow-wrap: anywhere; }
  .sharepanel > .small-link { justify-self: start; }
  .panellinks { list-style: none; margin: 0; padding: 0; display: grid; gap: 6px; }
  .panellinks li { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 8px; }
  .linkrow { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
  code { background: var(--panel-2); padding: 6px 10px; border-radius: 6px; font-size: 13px; word-break: break-all; }
  .shareform { padding: 14px 16px; display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 12px; align-items: end; margin-bottom: 12px; }
  /* minmax(0, 1fr) and min-width: 0: a select is as wide as its longest option (a long
     track title) and would otherwise push past its column into the next field. */
  .field { display: grid; grid-template-columns: minmax(0, 1fr); gap: 4px; font-size: 13px; min-width: 0; }
  .field > select, .field > input { width: 100%; min-width: 0; }
  .field label { color: var(--muted); }
  select { padding-top: 9px; padding-bottom: 9px; }
  .check { display: flex; gap: 8px; align-items: center; font-size: 14px; }
  .shares { list-style: none; margin: 0; padding: 0; display: grid; gap: 6px; }
  .shares li { padding: 10px 14px; background: var(--panel); border: 1px solid var(--line); border-radius: var(--radius); }
  .shares li.revoked { opacity: .55; }
  /* Buttons keep their own width instead of stretching to a grid column. */
  .shareform > .btn, .editform > .btn { justify-self: start; }
  .editform { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 12px; align-items: end; margin-top: 12px; padding-top: 12px; border-top: 1px solid var(--line); }
  .editactions { display: flex; gap: 12px; align-items: center; }
  .sline { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; font-size: 14px; }
  .slabel { font-weight: 500; }
  .stags { flex: 1 1 320px; min-width: 0; display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
  .sacts { flex: none; margin-left: auto; display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
  .narrowdate { display: none; }
  .spacer { flex: 1; }
  .gap { width: 16px; }
  .date { color: var(--muted); font-size: 12.5px; }
  .muted { color: var(--muted); }
  /* Touchscreens: the expand chevron was a 22px target right beside the play button. Give it a
     finger-sized one (a wider column, so it can't overlap play) and a bigger chevron. */
  @media (pointer: coarse) {
    .c-exp { width: 50px; }
    td.expcell { padding-left: 4px; padding-right: 6px; }
    .exp { width: 40px; height: 40px; border-radius: 8px; }
    .exp .chev { font-size: 24px; }
  }
  /* Between phone and desktop (a phone on its side, a small tablet) the fixed columns left the
     title a few letters wide: drop the format and file name columns and give the title the rest. */
  @media (min-width: 761px) and (max-width: 1100px) {
    .c-fmt, .col-fmt, .c-file, .col-file { display: none; }
    .c-title { width: auto; }
  }
  /* Phones: each track is a two-line card (title across, then version and loudness) instead of a
     table squeezed to six columns, where titles wrapped a few letters at a time. */
  @media (max-width: 760px) {
    table.tracks, table.tracks > tbody { display: block; }
    table.tracks > colgroup, table.tracks > thead { display: none; }
    table.tracks > tbody > tr { display: block; }
    table.tracks > tbody > tr.track { display: grid; grid-template-columns: auto 26px auto minmax(0, 1fr) auto; grid-template-areas: "exp play title title act" "exp play ver lufs act"; column-gap: 6px; row-gap: 2px; align-items: center; padding: 8px 6px 8px 2px; border-bottom: 1px solid var(--line); }
    table.tracks > tbody > tr.track:last-child { border-bottom: 0; }
    table.tracks > tbody > tr.track.open { border-bottom-color: transparent; }
    table.tracks > tbody > tr.track > td { display: block; padding: 0; border: 0; min-width: 0; }
    table.tracks > tbody > tr.track > :is(.col-grip, .col-pos, .col-fmt, .col-len, .col-tp, .col-file) { display: none; }
    table.tracks > tbody > tr > td[colspan] { display: block; }
    tr.track > .expcell { grid-area: exp; } tr.track > .playcell { grid-area: play; }
    tr.track > .titlecell { grid-area: title; }
    tr.track > .col-ver { grid-area: ver; font-size: 13px; color: var(--muted); }
    tr.track > .col-lufs { grid-area: lufs; text-align: left; font-size: 13px; color: var(--muted); }
    tr.track > .col-lufs::after { content: " LUFS"; }
    tr.track > .col-none { grid-column: 3 / 5; grid-row: 2; font-size: 13px; }
    tr.track > .act { grid-area: act; white-space: nowrap; }
    .trackok { margin: 4px 6px 0 0; }
    .hint.fold { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 1; line-clamp: 1; overflow: hidden; cursor: pointer; }
    .hint.fold:global(.unfolded) { -webkit-line-clamp: unset; line-clamp: none; }
  }
  /* Phones: label and tags (with the date) on top, then the buttons on a row of their own, always in
     the same place: Copy link, Open, Edit at the left, revoke at the right. */
  @media (max-width: 760px) {
    .sline { flex-direction: column; align-items: stretch; }
    .stags { flex: none; }
    .sacts { margin-left: 0; }
    .sacts .gap { flex: 1; }
    .narrowdate { display: inline; } .widedate { display: none; }
  }
</style>
