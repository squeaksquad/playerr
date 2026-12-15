<script lang="ts">
  import type { Player } from "../lib/player.svelte.ts";
  import type { SharedLink, TrackApproval } from "$engine/engine.ts";
  import { samplesToClock, db, kHz, versionName } from "../lib/format.ts";
  import Icon from "./Icon.svelte";
  import VersionSwitch from "./VersionSwitch.svelte";
  import Waveform from "./Waveform.svelte";

  // `unlock` is the password-share proof; a plain link can't send it as a header, so it goes in the query.
  // `shareUrl` (the share page passes it) enables the album zip.
  // `deliverablesUrl`: the admin player passes the album's own link (it has no share manifest),
  // and `trackDeliverables` each track's own link, by track id, and `sharedLinks` the collaborators' links;
  // `deliverablesLabel` / `trackDeliverableLabels` the buttons' names (else the manifest's, else "Deliverables").
  // `onapprove` (share page): approving the album unlocks the deliverables link.
  // Per-track approval: `approvals` by track id; `onapprovetrack`/`onunapprovetrack` given when
  // this viewer may change them (the share page until the album is approved; the admin always).
  let { player, unlock, shareUrl, deliverablesUrl, trackDeliverables, deliverablesLabel, trackDeliverableLabels, sharedLinks, onapprove, approvals = {}, onapprovetrack, onunapprovetrack, askName = true, onnotifydeliverables, onBehalf, albumApproval = null, onsetapproved }: {
    player: Player; unlock?: string; shareUrl?: string; deliverablesUrl?: string | null; trackDeliverables?: Record<string, string | null | undefined>;
    deliverablesLabel?: string | null; trackDeliverableLabels?: Record<string, string | null | undefined>;
    sharedLinks?: { album: SharedLink[]; tracks: Record<string, SharedLink[]> };
    onapprove?: (name: string) => Promise<void>;
    approvals?: Record<string, TrackApproval | null | undefined>;
    onapprovetrack?: (trackId: string, versionId: string, name: string) => Promise<void>;
    onunapprovetrack?: (trackId: string) => Promise<void>;
    /** The admin approves as "you" without being asked for a name. */
    askName?: boolean;
    /** Share page: "email me when the deliverables are ready" (the album's, or with a track id that track's). */
    onnotifydeliverables?: (email: string, trackId?: string) => Promise<void>;
    /** A signed-in collaborator: approvals are made on the artist's behalf, after a confirmation, credited to this name. */
    onBehalf?: string;
    /** Admin player: the album's approval (it has no share manifest), and marking or resetting it. */
    albumApproval?: { approved_at: string; approved_by: string | null } | null;
    onsetapproved?: (approved: boolean) => void;
  } = $props();
  const pending = $derived(!!onnotifydeliverables && !player.offline && !!album?.deliverables_pending);
  const notifyKey = $derived(album ? `playerr.deliverables.${album.id}` : "");
  let notifyEmail = $state(""), notifyOpen = $state(false), notifyBusy = $state(false), notifyError = $state<string | null>(null);
  let notifiedAs = $state<string | null>(null);
  $effect(() => { if (notifyKey) try { notifiedAs = localStorage.getItem(notifyKey); } catch { /* private mode */ } });
  async function submitNotify(e: SubmitEvent) {
    e.preventDefault();
    if (!onnotifydeliverables || !notifyEmail.trim()) return;
    notifyBusy = true; notifyError = null;
    try {
      await onnotifydeliverables(notifyEmail.trim());
      notifiedAs = notifyEmail.trim(); notifyOpen = false;
      try { localStorage.setItem(notifyKey, notifiedAs); } catch { /* private mode */ }
    } catch (err) { notifyError = (err as Error).message; }
    finally { notifyBusy = false; }
  }
  // ---- a track's own deliverables (a single from the album) ----
  const manifestTrack = (tid: string | null) => (tid ? player.manifest?.tracks.find((t) => t.id === tid) ?? null : null);
  function trackDelivUrl(tid: string | null): string | null {
    if (!tid || player.offline) return null;
    return trackDeliverables ? trackDeliverables[tid] ?? null : manifestTrack(tid)?.deliverables_url ?? null;
  }
  const trackDelivLabel = (tid: string) => (trackDeliverableLabels ? trackDeliverableLabels[tid] : manifestTrack(tid)?.deliverables_label) || "Deliverables";
  // On a share page the button goes through the Worker (logs the open, then redirects); the admin's preview links straight.
  const trackDelivHref = (tid: string, url: string) =>
    shareUrl && !trackDeliverables ? `${shareUrl}/deliverables?track=${encodeURIComponent(tid)}${unlock ? `&unlock=${encodeURIComponent(unlock)}` : ""}` : url;
  // Collaborators' links (multitracks from the mix engineer, say): the manifest's, or the admin preview's.
  const albumLinks = $derived(player.offline ? [] : sharedLinks ? sharedLinks.album : player.manifest?.album?.links ?? []);
  const trackLinks = (tid: string | null): SharedLink[] => (!tid || player.offline ? [] : sharedLinks ? sharedLinks.tracks[tid] ?? [] : manifestTrack(tid)?.links ?? []);
  const linkHref = (l: SharedLink) => (shareUrl && !sharedLinks ? `${shareUrl}/deliverables?link=${encodeURIComponent(l.id)}${unlock ? `&unlock=${encodeURIComponent(unlock)}` : ""}` : l.url);
  const linkTitle = (l: SharedLink) => `Opens ${l.label}${l.by ? ` from ${l.by}` : ""}${hostOf(l.url)} in a new tab`;
  const trackPending = (tid: string | null) => !!onnotifydeliverables && !player.offline && !!manifestTrack(tid)?.deliverables_pending;
  let trackNotifyFor = $state<string | null>(null), trackNotifyEmail = $state(""), trackNotifyBusy = $state(false), trackNotifyError = $state<string | null>(null);
  let trackNotified = $state<Record<string, string>>({});
  $effect(() => {
    if (!album) return;
    const out: Record<string, string> = {};
    for (const t of player.manifest?.tracks ?? []) try { const v = localStorage.getItem(`${notifyKey}.${t.id}`); if (v) out[t.id] = v; } catch { /* private mode */ }
    trackNotified = out;
  });
  function openTrackNotify(tid: string) {
    trackNotifyEmail = trackNotified[tid] ?? notifiedAs ?? ""; trackNotifyError = null; trackNotifyFor = tid;
  }
  async function submitTrackNotify(e: SubmitEvent, tid: string) {
    e.preventDefault();
    if (!onnotifydeliverables || !trackNotifyEmail.trim()) return;
    trackNotifyBusy = true; trackNotifyError = null;
    try {
      const email = trackNotifyEmail.trim();
      await onnotifydeliverables(email, tid);
      trackNotified = { ...trackNotified, [tid]: email }; trackNotifyFor = null;
      try { localStorage.setItem(`${notifyKey}.${tid}`, email); } catch { /* private mode */ }
    } catch (err) { trackNotifyError = (err as Error).message; }
    finally { trackNotifyBusy = false; }
  }
  const trackIds = $derived(player.slots.map((s) => s.ids.map((id) => player.tracks[id]?.meta?.trackId).find(Boolean) ?? null));
  const approvedCount = $derived(trackIds.filter((id) => id && approvals[id]).length);
  // A single the viewer can approve outright has one control: the strip's Approve.
  const canTrackApprove = $derived(!player.offline && !!onapprovetrack && !(album?.single && canApprove));
  let trackBusy = $state<string | null>(null), trackError = $state<{ id: string; msg: string } | null>(null);
  // The approver's name: the one used for comments, asked for in the row the first time.
  let namingFor = $state<{ trackId: string; versionId: string } | null>(null), trackName = $state("");
  const storedName = () => { try { return localStorage.getItem("playerr.author")?.trim() ?? ""; } catch { return ""; } };
  async function approveTrack(trackId: string, versionId: string, name = storedName()) {
    if (!onapprovetrack) return;
    // A collaborator confirms they're approving for the artist (the row below), then it goes through as onBehalf.
    if (onBehalf && name !== onBehalf) { namingFor = { trackId, versionId }; return; }
    if (!name && askName) { trackName = ""; namingFor = { trackId, versionId }; return; }
    name ||= "you";
    trackBusy = trackId; trackError = null;
    try {
      await onapprovetrack(trackId, versionId, name);
      if (askName && !onBehalf) try { localStorage.setItem("playerr.author", name); } catch { /* private mode */ }
      namingFor = null;
    } catch (err) { trackError = { id: trackId, msg: (err as Error).message }; }
    finally { trackBusy = null; }
  }
  async function unapproveTrack(trackId: string) {
    if (!onunapprovetrack) return;
    trackBusy = trackId; trackError = null;
    try { await onunapprovetrack(trackId); } catch (err) { trackError = { id: trackId, msg: (err as Error).message }; }
    finally { trackBusy = null; }
  }
  const album = $derived(player.manifest?.album ?? null);
  const canApprove = $derived(!!onapprove && !player.offline && !!album && (!!album.can_approve || (!!onBehalf && !approval)));
  const approval = $derived(album?.approval ?? albumApproval ?? null);
  let approving = $state(false), approveName = $state(""), approveBusy = $state(false), approveError = $state<string | null>(null);
  function startApprove() {
    try { approveName = onBehalf ?? localStorage.getItem("playerr.author") ?? ""; } catch { /* private mode */ }
    approveError = null; approving = true;
  }
  async function confirmApprove(e: SubmitEvent) {
    e.preventDefault();
    if (!onapprove || !approveName.trim()) return;
    approveBusy = true; approveError = null;
    try {
      await onapprove(approveName.trim());
      if (!onBehalf) try { localStorage.setItem("playerr.author", approveName.trim()); } catch { /* private mode */ }
      approving = false;
      // No deliverables yet: offer the email right away (unless they already asked). Not to a
      // collaborator approving for the artist: they're emailed as a collaborator anyway.
      if (album?.deliverables_pending && !notifiedAs && !onBehalf) notifyOpen = true;
    } catch (err) { approveError = (err as Error).message; }
    finally { approveBusy = false; }
  }
  const canDownload = $derived(!!player.manifest?.share.allow_download);
  // Downloads come as WAV (rebuilt from the FLAC, same samples as the bounce) or FLAC;
  // a link may offer one or both ("original" is the old name for WAV). The choice sticks on this device.
  const FORMAT_KEY = "playerr.download.format";
  const formats = $derived.by((): ("wav" | "flac")[] => {
    const f = player.manifest?.share.download_format;
    return f === "both" ? ["wav", "flac"] : f === "flac" ? ["flac"] : ["wav"];
  });
  let chosen = $state<"wav" | "flac">((() => { try { return localStorage.getItem(FORMAT_KEY) === "flac" ? "flac" : "wav"; } catch { return "wav"; } })());
  const format = $derived(formats.includes(chosen) ? chosen : formats[0]!);
  function pick(f: "wav" | "flac") { chosen = f; try { localStorage.setItem(FORMAT_KEY, f); } catch { /* private mode */ } }
  const formatName = $derived(format === "wav" ? "WAV" : "FLAC");
  // A click on another track's waveform: jump there, then seek once it is the
  // track in the player (the jump lands asynchronously in the worklet).
  let pendingSeek = $state<{ slot: number; fraction: number } | null>(null);
  $effect(() => {
    if (!pendingSeek || player.headSlot !== pendingSeek.slot || !player.duration) return;
    player.seek(pendingSeek.fraction * player.duration);
    pendingSeek = null;
  });
  const q = $derived(unlock ? `&unlock=${encodeURIComponent(unlock)}` : "");
  // One zip of every track's newest version; the Worker builds it from the same share.
  // Full deliverables (Dropbox etc.); the Worker only sends this on links that allow downloads.
  const deliverables = $derived(player.offline ? null : deliverablesUrl ?? player.manifest?.album?.deliverables_url ?? null);
  // On a share page the button goes through the Worker, which logs the open and redirects; the admin's preview links straight.
  const deliverablesHref = $derived(deliverables && shareUrl && !deliverablesUrl ? `${shareUrl}/deliverables${unlock ? `?unlock=${encodeURIComponent(unlock)}` : ""}` : deliverables);
  const hostOf = (url: string | null) => { try { return /(^|\.)dropbox\.com$/i.test(new URL(url ?? "").hostname) ? " on Dropbox" : ""; } catch { return ""; } };
  const deliverablesHost = $derived(hostOf(deliverables));
  // File-name titles (Song_Mix3_Master2) wrap at the underscores, not mid-word.
  const breakable = (t: string) => t.replace(/_/g, "_\u200B");
  const allUrl = $derived(canDownload && shareUrl && player.slots.length > 1 && !player.offline ? `${shareUrl}/download-all` : null);
</script>

<section class="tracks">
  <div class="heading">
    <span class="eyebrow">Tracks</span>
    {#if (canDownload && formats.length > 1 && !player.offline) || allUrl}<span class="downloads">
      {#if canDownload && formats.length > 1 && !player.offline}
        <!-- Says what the switch is for: it changes the files the download buttons give, not playback (always lossless). -->
        <span class="fmtlabel" aria-hidden="true">Download as</span>
        <span class="fmt" role="radiogroup" aria-label="Download format" title="File format for downloads">
          {#each formats as f}<button role="radio" aria-checked={format === f} class:on={format === f} onclick={() => pick(f)}>{f === "wav" ? "WAV" : "FLAC"}</button>{/each}
        </span>
      {/if}
      {#if allUrl}<a class="btn small" href="{allUrl}?format={format}{q}" download title="Download the newest version of every track as {formatName}, in one zip"><Icon name="download" size={15} /> Download all</a>{/if}
    </span>{/if}
  </div>
  <!-- One status strip: where the album stands, and the one thing to do next. -->
  {#if canApprove || approval || deliverables || onsetapproved}
    <div class="status" class:done={!!approval}>
      <span class="stext">
        {#if approval}
          {@const ap2 = approval}
          {@const by = `${ap2?.approved_by && ap2.approved_by !== "you" ? ` by ${ap2.approved_by}` : ""}${ap2?.approved_at ? ` on ${new Date(ap2.approved_at).toLocaleDateString(undefined, { month: "short", day: "numeric" })}` : ""}`}
          <Icon name="check" size={14} /> <span title="Approved{by}">Approved<span class="by">{by}</span></span>{#if !deliverables && pending}<span class="soft"> · deliverables coming</span>{/if}
        {:else if trackIds.length > 1}
          {approvedCount} of {trackIds.length} tracks approved
        {:else if canApprove}
          Happy with it?
        {:else if onsetapproved}
          Waiting for approval
        {/if}
        {#if onsetapproved}<button class="small-link" onclick={() => onsetapproved(!approval)}>{approval ? "reset" : "mark approved"}</button>{/if}
      </span>
      {#if deliverables}<a class="btn small primary" href={deliverablesHref} target="_blank" rel="noopener noreferrer" title="Opens the full deliverables in a new tab"><Icon name="download" size={15} /> {(deliverablesUrl ? deliverablesLabel : player.manifest?.album?.deliverables_label) || "Deliverables"}{deliverablesHost}</a>
      {:else if canApprove && !approving}<button class="btn small primary" onclick={startApprove} title="Approve the whole album: tells your engineer it's final and unlocks the deliverables"><Icon name="check" size={15} /> {album?.single ? "Approve" : "Approve album"}</button>
      {:else if pending && !approving && !notifyOpen && !notifiedAs}<button class="btn small mailbtn" onclick={() => { notifyOpen = true; notifyError = null; }}><Icon name="mail" size={15} /> Email me</button>
      {/if}
    </div>
  {/if}
  {#if albumLinks.length}
    <div class="xlinks">
      {#each albumLinks as l (l.id)}<a class="btn small" href={linkHref(l)} target="_blank" rel="noopener noreferrer" title={linkTitle(l)}><Icon name="download" size={15} /> {l.label}{#if l.by}<span class="by"> · {l.by}</span>{/if}</a>{/each}
    </div>
  {/if}
  {#if approving}
    <form class="card approve" onsubmit={confirmApprove}>
      {#if onBehalf}
      <p><strong>Approve “{album?.title}” on behalf of the artist?</strong> Only do this if the artist has told you it's final. {trackIds.length > 1 ? "It approves every track not yet approved, at its newest version, and" : "It"} tells the engineer {album?.single ? "it's" : "the album is"} final{album?.deliverables_pending ? "" : ", which unlocks the deliverables"}. It shows as approved by <strong>{onBehalf}, for the artist</strong>.</p>
      <div class="row">
        <button class="btn primary" type="submit" disabled={approveBusy}>{approveBusy ? "Approving…" : "Approve for the artist"}</button>
        <button class="btn" type="button" onclick={() => (approving = false)}>Cancel</button>
      </div>
      {:else}
      <p><strong>Approve “{album?.title}”?</strong> {trackIds.length > 1 ? `This approves every track${approvedCount < trackIds.length ? ` (the ${trackIds.length - approvedCount} not yet approved at their newest version)` : ""} and tells` : "This tells"} your engineer {album?.single ? "it's" : "the album is"} final{album?.deliverables_pending ? ". The deliverables aren't up yet; you can get an email when they are" : ", which unlocks the full deliverables"}. If anything needs to change after this, contact them directly.</p>
      <div class="row">
        <input bind:value={approveName} placeholder="Your name" aria-label="Your name" maxlength="80" required />
        <button class="btn primary" type="submit" disabled={approveBusy || !approveName.trim()}>{approveBusy ? "Approving…" : "Approve"}</button>
        <button class="btn" type="button" onclick={() => (approving = false)}>Cancel</button>
      </div>
      {/if}
      {#if approveError}<p class="err">{approveError}</p>{/if}
    </form>
  {/if}
  {#if pending && (notifyOpen || notifiedAs)}
    <div class="notify">
      {#if notifyOpen}
        <form class="notifyform" onsubmit={submitNotify}>
          <input type="email" bind:value={notifyEmail} placeholder="you@example.com" aria-label="Your email" autocomplete="email" maxlength="254" required />
          <button class="btn small primary" type="submit" disabled={notifyBusy || !notifyEmail.trim()}>{notifyBusy ? "Saving…" : "Notify me"}</button>
          <button class="btn small" type="button" onclick={() => (notifyOpen = false)}>Not now</button>
        </form>
        <span class="hint">One email with this link when the deliverables are ready. Nothing else.</span>
      {:else}
        <span class="muted">We'll email {notifiedAs} when they're ready. <button class="small-link underline" onclick={() => { notifyEmail = notifiedAs ?? ""; notifyOpen = true; }}>change</button></span>
      {/if}
      {#if notifyError}<p class="err">{notifyError}</p>{/if}
    </div>
  {/if}
  <ol>
    {#each player.slots as slot, i (i)}
      {@const versions = slot.ids.map((id) => player.tracks[id]).filter(Boolean)}
      {@const primary = versions[0]}
      {@const isHead = i === player.headSlot}
      {@const shown = versions.find((v) => v.id === player.currentId) ?? primary}
      {@const tid = trackIds[i]}
      {@const ap = tid ? approvals[tid] ?? null : null}
      {@const apShown = !!ap && !!shown?.meta && ap.version_id === shown.meta.versionId}
      {@const apVersion = ap ? versions.find((v) => v.meta?.versionId === ap.version_id)?.meta : null}
      <!-- The card selects the track (current in the player, comments follow it); the number plays it. -->
      <li class:head={isHead} class:selected={isHead} class:okd={!!ap} role="button" tabindex="0" aria-label="Select {primary?.meta?.title ?? primary?.name}"
        onclick={(e) => { if ((e.target as HTMLElement).closest("button, a, input, form, .tdeliv, [role=radiogroup]")) return; if (!isHead) void player.jumpTo(i); }}
        onkeydown={(e) => { if (e.target !== e.currentTarget) return; if (e.key === "Enter" || e.key === " ") { e.preventDefault(); if (!isHead) void player.jumpTo(i); } }}>
        <button class="play" class:on={isHead && player.playing} aria-label={isHead && player.playing ? "Pause" : `Play ${primary?.meta?.title ?? primary?.name}`} title={isHead && player.playing ? "Pause" : "Play"}
          onclick={(e) => { e.stopPropagation(); if (isHead) player.toggle(); else void player.jumpTo(i).then(() => player.play()); }}>
          {#if isHead && player.playing}<Icon name="pause" size={16} />
          {:else}<span class="n num">{i + 1}</span><span class="hover"><Icon name="play" size={16} /></span>{/if}
        </button>
        <div class="body">
          <div class="top">
            <button class="title" title={isHead && player.playing ? "Pause" : "Play"} onclick={(e) => { e.stopPropagation(); if (isHead) player.toggle(); else void player.jumpTo(i).then(() => player.play()); }}>{breakable(primary?.meta?.title ?? primary?.name ?? "")}</button>
            <!-- One version: the switch is hidden, so a name that says more than "v1" (Rough, a label) shows here. -->
            {#if versions.length === 1 && shown?.meta && versionName(shown.meta) !== "v1"}<span class="vtag">{versionName(shown.meta)}</span>{/if}
            <span class="dur num">{shown?.info ? samplesToClock(shown.info.totalSamples, shown.info.sampleRate, false) : ""}</span>
            {#if tid && shown?.meta && (ap || canTrackApprove)}
              {@const apTitle = ap ? `${apShown || versions.length < 2 ? "Approved" : `${apVersion ? versionName(apVersion) : "Another version"} approved`}${ap.approved_by && ap.approved_by !== "you" ? ` by ${ap.approved_by}` : ""} on ${new Date(ap.approved_at).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" })}` : ""}
              <!-- One toggle per track: approve the version shown; tap again to take it back (until the album is approved). -->
              <button class="btn small apv" class:on={apShown} class:other={!!ap && !apShown} disabled={!canTrackApprove || trackBusy === tid}
                aria-pressed={apShown}
                title={apShown ? `${apTitle}${onunapprovetrack && canTrackApprove ? ". Tap to undo" : ""}` : ap ? `${apTitle}. Tap to approve ${versionName(shown.meta)} instead` : "Approve this track: tells your engineer it's good to go. The album's deliverables unlock once the whole album is approved."}
                onclick={(e) => { e.stopPropagation(); if (apShown) void unapproveTrack(tid); else void approveTrack(tid, shown.meta!.versionId); }}>
                <Icon name="check" size={15} /><span class="apvtext">{apShown ? "Approved" : ap ? `Approve ${versionName(shown.meta)}` : "Approve"}</span><span class="apvshort">{apShown ? "Approved" : "Approve"}</span>
              </button>
            {/if}
            {#if canDownload && shown?.meta?.downloadUrl}
              <a class="btn small dl" href="{shown.meta.downloadUrl}?format={format}{q}" download title="Download {shown.meta ? versionName(shown.meta) : ''} as {formatName}, the same samples as the bounce"><Icon name="download" size={15} /><span class="dltext"> Download</span></a>
            {/if}
          </div>
          {#if shown?.meta?.peaks}
            <Waveform peaks={shown.meta.peaks}
              progress={isHead && shown.info ? player.frame / shown.info.totalSamples : null}
              onseek={(f) => {
                if (isHead) { const total = shown.info?.totalSamples ?? 0; if (total) player.seek(f * total); }
                else { pendingSeek = { slot: i, fraction: f }; void player.jumpTo(i).then(() => player.play()); }
              }} />
          {/if}
          <div class="versions" class:one={versions.length < 2}>
            {#if versions.length > 1}
              <span class="label">Version</span>
              <VersionSwitch {versions} activeId={isHead ? player.currentId : (shown?.id ?? null)} compact onselect={(id) => void player.selectVersion(id).then(() => player.play())} />
            {:else}
              <span class="label single">1 version</span>
            {/if}
          </div>
          {#if tid && ap}
            {@const tUrl = trackDelivUrl(tid)}
            {@const tLinks = trackLinks(tid)}
            {#if tUrl || tLinks.length}
              <div class="tdeliv">
                {#if tUrl}<a class="btn small primary" href={trackDelivHref(tid, tUrl)} target="_blank" rel="noopener noreferrer" title="Opens this track's deliverables in a new tab"><Icon name="download" size={15} /> {trackDelivLabel(tid)}{hostOf(tUrl)}</a>{/if}
                {#each tLinks as l (l.id)}<a class="btn small" href={linkHref(l)} target="_blank" rel="noopener noreferrer" title={linkTitle(l)}><Icon name="download" size={15} /> {l.label}{#if l.by}<span class="by"> · {l.by}</span>{/if}</a>{/each}
              </div>
            {/if}
            {#if !tUrl && trackPending(tid)}
              <div class="tdeliv">
                {#if trackNotifyFor === tid}
                  <form class="notifyform" onsubmit={(e) => submitTrackNotify(e, tid)}>
                    <input type="email" bind:value={trackNotifyEmail} placeholder="you@example.com" aria-label="Your email" autocomplete="email" maxlength="254" required />
                    <button class="btn small primary" type="submit" disabled={trackNotifyBusy || !trackNotifyEmail.trim()}>{trackNotifyBusy ? "Saving…" : "Notify me"}</button>
                    <button class="btn small" type="button" onclick={() => (trackNotifyFor = null)}>Not now</button>
                  </form>
                  {#if trackNotifyError}<p class="err">{trackNotifyError}</p>{/if}
                {:else if trackNotified[tid]}
                  <span class="muted">This track's deliverables are coming. We'll email {trackNotified[tid]}. <button class="small-link underline" onclick={() => openTrackNotify(tid)}>change</button></span>
                {:else}
                  <span class="muted">This track's deliverables aren't up yet.</span>
                  <button class="btn small mailbtn" onclick={() => openTrackNotify(tid)}><Icon name="mail" size={15} /> Email me</button>
                {/if}
              </div>
            {/if}
          {/if}
          {#if namingFor && namingFor.trackId === tid && onBehalf}
            {@const nv = versions.find((v) => v.meta?.versionId === namingFor?.versionId)?.meta}
            <form class="namerow behalf" onsubmit={(e) => { e.preventDefault(); if (namingFor) void approveTrack(namingFor.trackId, namingFor.versionId, onBehalf); }} onclick={(e) => e.stopPropagation()}>
              <span>Approve {nv ? versionName(nv) : "this version"} on behalf of the artist? It shows as approved by {onBehalf}, for the artist.</span>
              <button class="btn small primary" type="submit" disabled={trackBusy === tid}>Approve for the artist</button>
              <button class="btn small" type="button" onclick={() => (namingFor = null)}>Cancel</button>
            </form>
          {:else if namingFor && namingFor.trackId === tid}
            <form class="namerow" onsubmit={(e) => { e.preventDefault(); if (trackName.trim() && namingFor) void approveTrack(namingFor.trackId, namingFor.versionId, trackName.trim()); }} onclick={(e) => e.stopPropagation()}>
              <input bind:value={trackName} placeholder="Your name" aria-label="Your name" maxlength="80" required />
              <button class="btn small primary" type="submit" disabled={!trackName.trim() || trackBusy === tid}>Approve</button>
              <button class="btn small" type="button" onclick={() => (namingFor = null)}>Cancel</button>
            </form>
          {/if}
          {#if trackError && trackError.id === tid}<p class="err">{trackError.msg}</p>{/if}
          <!-- Every card keeps this line's room so cards don't change height as playback moves;
               only the current track fills it in. -->
          <div class="meta num" class:idle={!isHead} aria-hidden={!isHead}>
            {#if isHead && shown?.info && shown.meta}
              <span>{kHz(shown.info.sampleRate)} · {shown.info.bitDepth}-bit{shown.info.channels === 1 ? " · mono" : shown.info.channels > 2 ? ` · ${shown.info.channels} ch` : ""}</span>
              <span title="Integrated loudness">{db(shown.meta.integratedLufs, "LUFS")}</span>
              <span title="True peak">{db(shown.meta.truePeakDbtp, "dBTP")}</span>
              {#if shown.md5Match === false}<span class="bad" title="The decoded audio doesn't match the file's MD5 checksum">checksum mismatch</span>{/if}
              {#if player.contextRate && player.contextRate !== shown.info.sampleRate}<span class="warn" title="This device's audio output runs at {kHz(player.contextRate)}, so the system resamples">output {kHz(player.contextRate)}, resampled</span>{/if}
            {/if}
          </div>
          {#if shown?.error}<div class="err">{shown.error}</div>{/if}
        </div>
      </li>
    {/each}
  </ol>
</section>

<style>
  .xlinks { display: flex; gap: 8px; flex-wrap: wrap; justify-content: flex-end; margin: -2px 0 12px; }
  .xlinks .by, .tdeliv .by { color: var(--muted); font-weight: 400; }
  .tdeliv { display: flex; align-items: center; gap: 8px 10px; flex-wrap: wrap; margin: 8px 0 0; font-size: 13px; }
  .tdeliv .notifyform { flex: 1 1 100%; }
  .approve { padding: 14px 16px; margin: 0 0 12px; display: grid; gap: 10px; }
  .approve p { margin: 0; font-size: 14px; line-height: 1.5; }
  .approve .row { display: flex; gap: 8px; flex-wrap: wrap; }
  .approve input { flex: 1 1 180px; min-width: 0; }
  /* One line of album status, with at most one action. */
  .status { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; margin: 0 0 10px; padding: 8px 8px 8px 14px; border-radius: var(--radius); background: var(--panel); border: 1px solid var(--line); font-size: 13.5px; color: var(--muted); min-height: 46px; }
  .status.done { color: var(--ink); background: color-mix(in srgb, var(--accent) 10%, var(--panel)); border-color: color-mix(in srgb, var(--accent) 35%, var(--line)); }
  .status .stext { display: inline-flex; align-items: center; gap: 6px; flex-wrap: wrap; min-width: 0; }
  .status.done .stext :global(svg) { color: var(--accent); }
  .status .soft { color: var(--muted); }
  .fmtlabel { font-size: 12.5px; color: var(--muted); white-space: nowrap; }
  .fmt { display: inline-flex; gap: 2px; padding: 3px; background: var(--panel-2); border-radius: var(--radius-sm); align-self: center; }
  .fmt button { padding: 3px 9px; border-radius: 5px; font-size: 12px; font-weight: 500; color: var(--muted); }
  .fmt button:hover { color: var(--ink); }
  .fmt button.on { background: var(--panel); color: var(--ink); box-shadow: 0 1px 2px rgba(0,0,0,.25); }
  .downloads { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; justify-content: flex-end; }
  .heading { margin: 0 0 12px; display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 12px; min-height: 32px; }
  ol { list-style: none; margin: 0; padding: 0; display: grid; grid-template-columns: minmax(0, 1fr); gap: 6px; }
  li { min-width: 0; display: grid; grid-template-columns: 44px minmax(0, 1fr); gap: 12px; padding: 12px 14px 12px 10px; border-radius: var(--radius); border: 1px solid transparent; transition: background .12s; cursor: pointer; }
  li:hover { background: var(--panel); }
  li:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  li.head { background: var(--panel); border-color: var(--line); cursor: default; }
  .play { position: relative; width: 40px; height: 40px; border-radius: 50%; display: grid; place-items: center; background: var(--panel-2); color: var(--muted); margin-top: 2px; transition: background .12s, color .12s; }
  .play .hover { display: none; }
  .play:hover, .play:focus-visible { background: var(--accent); color: var(--accent-ink); }
  .play:hover .n, .play:focus-visible .n { display: none; }
  .play:hover .hover, .play:focus-visible .hover { display: grid; }
  li.head .play { background: var(--accent-soft); color: var(--accent); }
  li.head .play.on { background: var(--accent); color: var(--accent-ink); }
  .n { font-size: 13px; font-weight: 500; }
  .body { min-width: 0; display: grid; gap: 8px; }
  .top { display: flex; align-items: center; gap: 12px; }
  .title { font-size: 16px; font-weight: 600; text-align: left; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0; flex: 0 1 auto; }
  .title:hover { color: var(--accent); }
  .dur { color: var(--muted); font-size: 13px; margin-left: auto; }
  .vtag { flex: none; max-width: 40%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 11.5px; font-weight: 500; color: var(--muted); background: var(--panel-2); border-radius: 999px; padding: 2px 8px; }
  .dl { flex: none; }
  .versions { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
  .label { font-size: 12px; color: var(--muted); font-weight: 500; }
  .versions.one { display: none; }
  .meta { display: flex; flex-wrap: wrap; gap: 4px 14px; font-size: 12.5px; color: var(--muted); min-height: 1lh; }
  .meta .bad { color: var(--bad); } .meta .warn { color: var(--warn); }
  .err { color: var(--bad); font-size: 13px; margin: 0; }
  .notify { display: grid; gap: 6px; margin: -2px 0 12px 4px; font-size: 13px; }
  .notify .muted { color: var(--muted); }
  .notify .hint { font-size: 12px; color: var(--faint); }
  .notifyform { display: flex; gap: 8px; flex-wrap: wrap; }
  .notifyform input { flex: 1 1 200px; min-width: 0; }
  /* Approve toggle beside Download: outline until approved, filled accent once approved. */
  .apv { flex: none; color: var(--accent); }
  .apv.on { background: var(--accent); border-color: var(--accent); color: var(--accent-ink); }
  .apv.other { border-color: color-mix(in srgb, var(--accent) 55%, var(--line-strong)); }
  .apv:disabled { opacity: 1; cursor: default; }
  .apv:disabled:not(.on) { opacity: .6; }
  .mailbtn { color: var(--accent); }
  .small-link.underline { text-decoration: underline; text-underline-offset: 2px; }
  .small-link { font-size: 12px; color: var(--muted); }
  .small-link:hover { color: var(--accent); }
  .namerow { display: flex; gap: 8px; flex-wrap: wrap; }
  .namerow input { flex: 1 1 160px; min-width: 0; }
  /* Phones, upright or on their side (short and wide), get the compact rows. */
  @media (max-width: 600px), (orientation: landscape) and (max-height: 500px) {
    /* The title gets the whole first line (beside the length and buttons it wrapped a few letters at
       a time, worst in the narrow track column of a phone on its side); length, version tag, Approve
       and Download go on the line under it, the buttons at the right. */
    .title { white-space: normal; overflow-wrap: anywhere; flex: 1 1 100%; }
    .top { flex-wrap: wrap; row-gap: 2px; }
    .dur { margin-left: 0; margin-right: auto; }
    /* The number, length, Approve and Download centre on the title, however many lines it
       wraps to. The body's rows join the card's grid so the number can sit beside the title
       row alone, not centred on the whole card (version switch, waveform, details). */
    .top { align-items: center; }
    .body { display: contents; }
    li > .play { grid-row: 1; grid-column: 1; align-self: center; margin: 0; }
    li > .body > * { grid-column: 2; }
    /* A slimmer number column; no "1 version" or "Version" labels. Only the
       selected track shows its version switch and file details; the others are one line. */
    li { grid-template-columns: 36px minmax(0, 1fr); gap: 6px 10px; padding: 10px 10px 10px 6px; }
    .play { width: 36px; height: 36px; }
    .top { column-gap: 8px; }

    .versions .label { display: none; }
    .meta { gap: 2px 10px; font-size: 12px; }
    li:not(.head) .versions, .meta.idle { display: none; }
    /* The player bar already shows the current track's waveform, so the rows don't repeat it. */
    li :global(.wave) { display: none; }
    li:not(.head) { padding-block: 6px; align-items: start; }
    li:not(.head) > .play { width: 32px; height: 32px; margin: 0 2px; }
    /* Row actions are quiet icons; an approved track's check is filled. */
    .apv, .dl { background: transparent; border-color: transparent; }
    .apv:not(.on) { color: var(--faint); }
    .apv.other { color: var(--accent); border-color: transparent; }
    .apv.on { background: var(--accent-soft); color: var(--accent); }
    .dl { color: var(--muted); }
    .status { font-size: 13px; padding-left: 12px; }
    /* Who and when move to the tooltip when there's an action beside them. */
    .status:has(.btn) .by { display: none; }
  }
  .apvshort { display: none; }
  /* Upright phones: Download becomes an icon button so the title keeps its room. Approve keeps a
     short word ("Approve" / "Approved") in a small outlined pill: a bare check didn't read as a button. */
  @media (max-width: 600px) {
    .dltext, .apvtext { display: none; }
    .dl { padding: 7px 10px; }
    .apvshort { display: inline; }
    .apv { gap: 4px; padding: 4px 10px 4px 8px; font-size: 12.5px; font-weight: 500; border-radius: 999px; }
    .apv:not(.on) { color: var(--accent); border-color: color-mix(in srgb, var(--accent) 45%, var(--line-strong)); }
    .apv.on { border-color: transparent; }
  }
</style>
