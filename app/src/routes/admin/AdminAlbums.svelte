<script lang="ts">
  import Icon from "../../components/Icon.svelte";
  import { admin, deviceName, isCancel, passkeyAuth, type Album, type NotificationPrefs, type NotificationState, type Passkey, type Agent, type AgentCall } from "../../lib/admin-api.ts";
  let { onopen, onsignout }: { onopen: (id: string) => void; onsignout: () => void } = $props();
  let albums = $state<Album[] | null>(null);
  let error = $state<string | null>(null);
  let creating = $state(false);
  let title = $state(""), artist = $state("");
  let busy = $state(false);
  async function create() {
    if (!title.trim()) return;
    busy = true; error = null;
    try {
      const a = await admin.createAlbum({ title: title.trim(), artist: artist.trim() || undefined });
      onopen(a.id);
    } catch (e) { error = (e as Error).message; } finally { busy = false; }
  }
  admin.albums().then((a) => (albums = a)).catch((e) => (error = e.message));

  // ---- sorting the list; the choice is remembered on this device ----
  const SORTS = {
    upload: { label: "Latest upload", date: (a: Album) => a.last_upload ?? a.created_at, verb: "uploaded" },
    comment: { label: "Latest client comment", date: (a: Album) => a.last_comment, verb: "comment" },
    updated: { label: "Recently updated", date: (a: Album) => a.updated_at, verb: "updated" },
    created: { label: "Newest created", date: (a: Album) => a.created_at, verb: "created" },
    oldest: { label: "Oldest created", date: (a: Album) => a.created_at, verb: "created" },
    title: { label: "Title A–Z", date: (a: Album) => a.updated_at, verb: "updated" },
    artist: { label: "Artist A–Z", date: (a: Album) => a.updated_at, verb: "updated" },
  } as const;
  type SortKey = keyof typeof SORTS;
  const saved = localStorage.getItem("playerr.albums.sort");
  let sort = $state<SortKey>(saved && saved in SORTS ? (saved as SortKey) : "upload");
  $effect(() => { localStorage.setItem("playerr.albums.sort", sort); });
  const text = (x: string | null | undefined) => (x ?? "").toLocaleLowerCase();
  const sorted = $derived.by(() => {
    if (!albums) return null;
    const list = [...albums];
    const desc = (f: (a: Album) => string | null | undefined) => list.sort((a, b) => (f(b) ?? "").localeCompare(f(a) ?? ""));
    if (sort === "title") list.sort((a, b) => text(a.title).localeCompare(text(b.title)));
    else if (sort === "artist") list.sort((a, b) => (a.artist ? 0 : 1) - (b.artist ? 0 : 1) || text(a.artist).localeCompare(text(b.artist)) || text(a.title).localeCompare(text(b.title)));
    else if (sort === "oldest") list.sort((a, b) => a.created_at.localeCompare(b.created_at));
    else desc(SORTS[sort].date);
    return list;
  });

  // ---- passkeys: how this admin signs in (see worker/src/passkeys.ts) ----
  let who = $state<string | null>(null);
  let via = $state<string | null>(null);
  let keys = $state<Passkey[] | null>(null);
  let showKeys = $state(new URLSearchParams(location.search).has("passkey"));
  let keyName = $state(deviceName());
  let keyBusy = $state(false);
  let keyMsg = $state<string | null>(null);
  let confirmRemove = $state<string | null>(null);
  const viaPasskey = $derived(via === "passkey");
  const howSigned: Record<string, string> = { passkey: "with a passkey", email: "with an emailed code", access: "through Cloudflare Access", device: "approved from another device", token: "with the ingest token" };
  async function loadKeys() {
    try { const [w, k] = await Promise.all([admin.whoami(), passkeyAuth.list()]); who = w.admin; via = w.via; keys = k; }
    catch (e) { error = (e as Error).message; }
  }
  void loadKeys();
  // Arriving from the Access hand-off (?passkey=offer): open the panel, then tidy the URL.
  if (showKeys) history.replaceState(history.state, "", location.pathname);
  async function addKey() {
    keyBusy = true; keyMsg = null;
    try { await passkeyAuth.add(keyName.trim() || deviceName()); keyMsg = "Passkey added. This browser is now signed in with it."; await loadKeys(); }
    catch (e) { if (!isCancel(e)) keyMsg = (e as Error).message; }
    finally { keyBusy = false; }
  }
  let approveCode = $state("");
  async function approveDevice() {
    const code = approveCode.toUpperCase().replace(/[^A-Z0-9]/g, "");
    keyMsg = null;
    try { const i = await passkeyAuth.deviceInfo(code); await passkeyAuth.approveDevice(code); keyMsg = `Approved. “${i.device}” is signing in now.`; approveCode = ""; }
    catch (e) { keyMsg = (e as Error).message; }
  }
  async function removeKey(k: Passkey) {
    if (confirmRemove !== k.id) { confirmRemove = k.id; return; }
    confirmRemove = null;
    try { await passkeyAuth.remove(k.id); await loadKeys(); }
    catch (e) { keyMsg = (e as Error).message; }
  }
  // ---- email notifications for this admin's address (see worker/src/notify.ts) ----
  let showNotify = $state(new URLSearchParams(location.search).has("notifications"));
  if (showNotify) history.replaceState(history.state, "", location.pathname);
  let notify = $state<NotificationState | null>(null);
  let prefs = $state<NotificationPrefs | null>(null);
  let notifyBusy = $state(false);
  let notifyMsg = $state<string | null>(null);
  const browserTz = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  const zones: string[] = (() => { try { return (Intl as unknown as { supportedValuesOf(k: string): string[] }).supportedValuesOf("timeZone"); } catch { return []; } })();
  const hourLabel = (h: number) => new Date(2000, 0, 1, h).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  async function loadNotify() {
    try {
      notify = await admin.notifications();
      prefs = notify.prefs ? { ...notify.prefs, timezone: notify.configured ? notify.prefs.timezone : browserTz } : null;
    } catch (e) { notifyMsg = (e as Error).message; }
  }
  $effect(() => { if (showNotify && !notify) void loadNotify(); });
  async function saveNotify() {
    if (!prefs) return;
    notifyBusy = true; notifyMsg = null;
    try { notify = await admin.saveNotifications($state.snapshot(prefs)); notifyMsg = "Saved."; }
    catch (e) { notifyMsg = (e as Error).message; } finally { notifyBusy = false; }
  }
  async function testNotify() {
    notifyBusy = true; notifyMsg = null;
    try { await admin.testNotification(); notifyMsg = `Test email sent to ${notify?.email}.`; }
    catch (e) { notifyMsg = (e as Error).message; } finally { notifyBusy = false; }
  }
  // ---- AI agents connected through the MCP endpoint (see worker/src/oauth.ts, agents.ts) ----
  let showAgents = $state(new URLSearchParams(location.search).has("agents"));
  if (showAgents) history.replaceState(history.state, "", location.pathname);
  let agents = $state<Agent[] | null>(null);
  let agentLog = $state<AgentCall[] | null>(null);
  let agentMsg = $state<string | null>(null);
  let confirmDisconnect = $state<string | null>(null);
  const SCOPE_NAMES: Record<string, string> = { "playerr:read": "read", "playerr:comment": "comment", "playerr:manage": "manage links and albums" };
  async function loadAgents() {
    try { [agents, agentLog] = await Promise.all([admin.agents(), admin.agentLog(30)]); }
    catch (e) { agentMsg = (e as Error).message; }
  }
  $effect(() => { if (showAgents && !agents) void loadAgents(); });
  async function disconnect(a: Agent) {
    if (confirmDisconnect !== a.id) { confirmDisconnect = a.id; return; }
    confirmDisconnect = null;
    try { await admin.disconnectAgent(a.id); await loadAgents(); }
    catch (e) { agentMsg = (e as Error).message; }
  }
  const whenTime = (iso: string) => new Date(iso).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  const when = (iso: string) => new Date(iso).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
</script>

<div class="wrap">
  <header>
    <div class="titlebar">
      <div><div class="eyebrow">Playerr admin</div><h1>Albums</h1></div>
      <button class="btn primary" onclick={() => (creating = !creating)}>{creating ? "Cancel" : "New album"}</button>
    </div>
    <div class="toolbar">
      <div class="actions">
        <button class="small-link" onclick={() => (showNotify = !showNotify)}>Notifications</button>
        <button class="small-link" onclick={() => (showKeys = !showKeys)}>Passkeys</button>
        <button class="small-link" onclick={() => (showAgents = !showAgents)}>Agents</button>
        <button class="small-link" onclick={onsignout}>Sign out</button>
      </div>
      <select class="sort" bind:value={sort} aria-label="Sort albums by" title="Sort albums by">
        {#each Object.entries(SORTS) as [k, o]}<option value={k}>{o.label}</option>{/each}
      </select>
    </div>
  </header>
  {#if who && !viaPasskey && keys && !showKeys}
    <div class="card nudge">
      <span>{keys.length ? "This browser is signed in without a passkey." : "Add a passkey so you can sign in with Face ID or Touch ID, here and in the installed app."}</span>
      <button class="btn small" onclick={() => (showKeys = true)}>{keys.length ? "Use a passkey here" : "Add a passkey"}</button>
    </div>
  {/if}
  {#if showKeys}
    <section class="card keys">
      <div class="keyhead"><span class="eyebrow">Passkeys</span>{#if who}<span class="who">{via === "token" ? "signed in with the ingest token" : `${who.includes("@") ? who : "signed in"} · ${howSigned[via ?? ""] ?? "signed in"}`}</span>{/if}</div>
      {#if keys?.length}
        <ul class="keylist">
          {#each keys as k (k.id)}
            <li>
              <!-- Name over one line of details, so on a phone the dates don't wrap a word at a time. -->
              <span class="kwho"><span class="kname">{k.name}</span>
                <span class="kmeta">{k.email ? `${k.email} · ` : ""}added {when(k.created_at)}{k.last_used_at ? ` · last used ${when(k.last_used_at)}` : ""}</span></span>
              {#if confirmRemove === k.id}
                <span class="confirm">Remove? Browsers signed in with it are signed out.</span>
                <button class="btn small danger-btn" onclick={() => removeKey(k)}>Remove</button>
                <button class="small-link" onclick={() => (confirmRemove = null)}>keep</button>
              {:else}
                <button class="small-link danger" onclick={() => removeKey(k)}>remove</button>
              {/if}
            </li>
          {/each}
        </ul>
      {:else if keys}
        <p class="hint">No passkeys yet.</p>
      {/if}
      {#if passkeyAuth.supported()}
        <form class="addkey" onsubmit={(e) => { e.preventDefault(); void addKey(); }}>
          <input bind:value={keyName} placeholder="Name, e.g. iPhone" aria-label="Passkey name" maxlength="60" />
          <button class="btn small primary" type="submit" disabled={keyBusy}>{keyBusy ? "Waiting…" : "Add a passkey on this device"}</button>
        </form>
        <p class="hint">A passkey made in iCloud Keychain or Google Password Manager also works on your other devices signed in to it. On any device you can also choose “use a phone or tablet” and scan the QR code.</p>
      {/if}
      <form class="addkey" onsubmit={(e) => { e.preventDefault(); void approveDevice(); }}>
        <input bind:value={approveCode} placeholder="Code from another device, e.g. ABCD-EFGH" aria-label="Sign-in code from another device" autocomplete="off" autocapitalize="characters" />
        <button class="btn small" type="submit" disabled={approveCode.replace(/[^A-Za-z0-9]/g, "").length !== 8}>Sign in that device</button>
      </form>
      {#if keyMsg}<p class="hint">{keyMsg}</p>{/if}
    </section>
  {/if}
  {#if showNotify}
    <section class="card keys notify">
      <div class="keyhead"><span class="eyebrow">Email notifications</span>{#if notify?.email}<span class="who">to {notify.email}</span>{/if}</div>
      {#if !notify}
        <p class="hint">{notifyMsg ?? "Loading…"}</p>
      {:else if !notify.email || !prefs}
        <p class="hint">{via === "token" ? "You're signed in with the ingest token, which has no email address." : "This sign-in isn't tied to an email address."} Sign in with a passkey or an emailed code to set up notifications.</p>
      {:else}
        <form class="nform" onsubmit={(e) => { e.preventDefault(); void saveNotify(); }}>
          <label for="n-comments">New comments and track approvals</label>
          <div class="nrow">
            <select id="n-comments" bind:value={prefs.comments}>
              <option value="off">Off</option><option value="hourly">Hourly digest</option><option value="daily">Daily digest</option>
            </select>
          </div>
          <label for="n-downloads">Downloads</label>
          <div class="nrow">
            <select id="n-downloads" bind:value={prefs.downloads}>
              <option value="off">Off</option><option value="instant">As they happen</option><option value="daily">Daily digest</option>
            </select>
          </div>
          <label for="n-approvals">Approvals</label>
          <div class="nrow"><label class="check"><input id="n-approvals" type="checkbox" checked={!!prefs.approvals} onchange={(e) => (prefs!.approvals = e.currentTarget.checked ? 1 : 0)} /> Email me when a client approves an album</label></div>
          {#if prefs.comments === "daily" || prefs.downloads === "daily"}
            <label for="n-hour">Daily digest at</label>
            <div class="nrow">
              <select id="n-hour" bind:value={prefs.digest_hour}>
                {#each Array.from({ length: 24 }, (_, h) => h) as h}<option value={h}>{hourLabel(h)}</option>{/each}
              </select>
              <select aria-label="Time zone" bind:value={prefs.timezone}>
                {#if !zones.includes(prefs.timezone)}<option value={prefs.timezone}>{prefs.timezone}</option>{/if}
                {#each zones as z}<option value={z}>{z.replace(/_/g, " ")}</option>{/each}
              </select>
            </div>
          {/if}
          <div class="nbtns">
            <button class="btn small primary" type="submit" disabled={notifyBusy}>{notify.configured ? "Save" : "Turn on"}</button>
            {#if notify.configured}<button class="btn small" type="button" disabled={notifyBusy || !notify.email_ready} onclick={testNotify}>Send a test email</button>{/if}
          </div>
        </form>
        <p class="hint">Digests list client comments made through share links and are skipped when there's nothing new.{#if !notify.email_ready} Email sending isn't set up on this server yet, so nothing will be sent.{/if}</p>
        {#if notifyMsg}<p class="hint">{notifyMsg}</p>{/if}
      {/if}
    </section>
  {/if}
  {#if showAgents}
    <section class="card keys">
      <div class="keyhead"><span class="eyebrow">Connected agents</span></div>
      {#if agents?.length}
        <ul class="keylist">
          {#each agents as a (a.id)}
            <li>
              <span class="kwho"><span class="kname">{a.client}</span>
                <span class="kmeta">{a.scope.filter((s) => SCOPE_NAMES[s]).map((s) => SCOPE_NAMES[s]).join(", ")} · connected {when(a.connected_at)}{a.last_used_at ? ` · last used ${when(a.last_used_at)}` : ""}</span></span>
              {#if confirmDisconnect === a.id}
                <span class="confirm">Disconnect? It stops working within the hour.</span>
                <button class="btn small danger-btn" onclick={() => disconnect(a)}>Disconnect</button>
                <button class="small-link" onclick={() => (confirmDisconnect = null)}>keep</button>
              {:else}
                <button class="small-link danger" onclick={() => disconnect(a)}>disconnect</button>
              {/if}
            </li>
          {/each}
        </ul>
      {:else if agents}
        <p class="hint">No agents connected.</p>
      {:else}
        <p class="hint">{agentMsg ?? "Loading…"}</p>
      {/if}
      <p class="hint">An AI agent (Claude, or another app that speaks MCP) connects to <code>{location.origin}/mcp</code>. You approve it once on a page that asks what it may do; it acts as you, through the same checks as these pages, and can't delete anything or upload.</p>
      {#if agentLog?.length}
        <details class="agentlog">
          <summary>Recent agent actions</summary>
          <ul>
            {#each agentLog as l}
              <li><span class="kmeta">{whenTime(l.at)} · {l.client}</span> <code>{l.tool}</code>{#if l.error} <span class="danger">failed: {l.error}</span>{/if}</li>
            {/each}
          </ul>
        </details>
      {/if}
      {#if agentMsg && agents}<p class="hint">{agentMsg}</p>{/if}
    </section>
  {/if}
  {#if creating}
    <form class="card newalbum" onsubmit={(e) => { e.preventDefault(); void create(); }}>
      <div class="field"><label for="new-title">Title</label><input id="new-title" bind:value={title} placeholder="Album or project title" required /></div>
      <div class="field"><label for="new-artist">Artist</label><input id="new-artist" bind:value={artist} placeholder="optional" /></div>
      <button class="btn primary" type="submit" disabled={busy || !title.trim()}>Create and open</button>
      <p class="hint">Once it's open you can drop bounces onto it, or ingest with the CLI using the same title and artist.</p>
    </form>
  {/if}
  {#if error}<p class="err">{error}</p>
  {:else if !albums}<p class="muted">Loading…</p>
  {:else if albums.length === 0}<p class="muted">No albums yet.</p>
  {:else}
    <ul>
      {#each sorted ?? [] as a (a.id)}
        {@const d = SORTS[sort].date(a)}
        <li><button class="row" class:approved={!!a.approved_at} onclick={() => onopen(a.id)}
          title={a.approved_at ? `Approved ${when(a.approved_at)}${a.approved_by ? ` by ${a.approved_by}` : ""}` : undefined}>
          <span class="mark" aria-hidden={!a.approved_at}>{#if a.approved_at}<Icon name="check" size={14} />{/if}</span>
          <span class="thumb" aria-hidden="true">{#if a.artwork_key}<img src={admin.artworkUrl(a)} alt="" loading="lazy" />{/if}</span>
          <span class="main">
            <span class="t">{a.title}{#if a.approved_at}<span class="sr"> (approved)</span>{/if}</span>
            <span class="sub">{#if a.artist}<span>{a.artist}</span>{/if}<span class="num">{d ? `${SORTS[sort].verb} ${when(d)}` : "no client comments"}</span></span>
          </span>
          <span class="badges">
            {#if a.new_comments}<span class="pill new" title="Client comments since you last opened this album">{a.new_comments} new</span>{/if}
            {#if !a.approved_at && (a.track_count ?? 0) > 1 && a.tracks_approved}<span class="pill tracks" title="{a.tracks_approved} of {a.track_count} tracks approved; the album isn't yet">{a.tracks_approved} of {a.track_count} approved</span>{/if}
            {#if !a.approved_at && a.deliverables_url}<span class="pill wait" title="Deliverables are set; waiting for the client to approve">Awaiting approval</span>{/if}
          </span>
        </button></li>
      {/each}
    </ul>
  {/if}
</div>

<style>
  /* A list of one-line cards: narrower than the player pages so it doesn't stretch across a wide screen. */
  .wrap { max-width: 960px; margin: 0 auto; padding: 28px clamp(16px, 3vw, 48px); }
  header { display: grid; gap: 10px; margin-bottom: 14px; }
  .titlebar { display: flex; justify-content: space-between; align-items: flex-end; gap: 16px; }
  .toolbar { display: flex; justify-content: space-between; align-items: center; gap: 12px; }
  .actions { display: flex; gap: 14px; align-items: center; white-space: nowrap; }
  .sort { width: auto; font-size: 13px; padding: 5px 28px 5px 10px; }
  .small-link { font-size: 12.5px; color: var(--muted); }
  .small-link:hover { color: var(--accent); }
  h1 { font-size: 26px; margin: 4px 0 0; font-weight: 600; letter-spacing: -.02em; }
  .hint { color: var(--muted); font-size: 13px; margin: 0; }
  .newalbum { padding: 16px; display: grid; grid-template-columns: 1fr 1fr auto; gap: 12px; align-items: end; margin-bottom: 18px; }
  .newalbum .hint { grid-column: 1 / -1; }
  .field { display: grid; gap: 4px; font-size: 13px; }
  .field label { color: var(--muted); }
  @media (max-width: 640px) { .newalbum { grid-template-columns: 1fr; } .wrap { padding: 16px 12px; } .actions { gap: 12px; } .sort { min-width: 0; max-width: 150px; } }
  ul { list-style: none; margin: 0; padding: 0; display: grid; gap: 6px; }
  /* One compact card per album: approval mark, title over artist + date, badges at the right.
     Approved albums are tinted and outlined in the accent colour so they read at a glance. */
  .row { display: grid; grid-template-columns: 22px 44px minmax(0, 1fr) auto; gap: 12px; width: 100%; text-align: left; padding: 10px 14px; background: var(--panel); border: 1px solid var(--line); border-radius: var(--radius); align-items: center; }
  .row:hover { background: var(--hover); }
  .row.approved { background: color-mix(in srgb, var(--accent) 9%, var(--panel)); border-color: color-mix(in srgb, var(--accent) 55%, var(--line)); }
  .row.approved:hover { background: color-mix(in srgb, var(--accent) 14%, var(--panel)); }
  .mark { width: 22px; height: 22px; border-radius: 50%; display: grid; place-items: center; border: 1.5px solid var(--line); }
  .row.approved .mark { background: var(--accent); border-color: var(--accent); color: var(--accent-ink); }
  .thumb { width: 44px; height: 44px; border-radius: 6px; overflow: hidden; background: var(--hover); border: 1px solid var(--line); }
  .thumb img { width: 100%; height: 100%; object-fit: cover; display: block; }
  .main { display: grid; gap: 1px; min-width: 0; }
  .t { font-weight: 600; font-size: 15.5px; overflow-wrap: anywhere; }
  .sub { display: flex; flex-wrap: wrap; gap: 0 6px; color: var(--muted); font-size: 12.5px; }
  .sub > span + span::before { content: "·"; margin-right: 6px; }
  .badges { display: flex; gap: 6px; flex-wrap: wrap; justify-content: flex-end; }
  .badges:empty { display: none; }
  .pill { font-size: 12px; font-weight: 500; padding: 2px 9px; border-radius: 999px; white-space: nowrap; border: 1px solid var(--line); color: var(--muted); }
  .pill.new { background: var(--accent); border-color: var(--accent); color: var(--accent-ink); }
  .sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); }
  .muted { color: var(--muted); } .err { color: var(--bad); }
  .nudge { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px 16px; padding: 12px 16px; margin-bottom: 18px; font-size: 14px; border-color: var(--accent); }
  .keys { padding: 16px; display: grid; gap: 12px; margin-bottom: 18px; }
  .keyhead { display: flex; justify-content: space-between; align-items: baseline; gap: 12px; flex-wrap: wrap; }
  .who { font-size: 12.5px; color: var(--muted); }
  .keylist { gap: 0; }
  .keylist li { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 12px; padding: 8px 0; border-top: 1px solid var(--line); }
  .keylist li:first-child { border-top: 0; }
  .kname { font-weight: 500; }
  .kmeta { font-size: 12.5px; color: var(--muted); }
  .kwho { flex: 1 1 220px; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
  .kwho .kmeta { overflow-wrap: anywhere; }
  .confirm { font-size: 12.5px; color: var(--bad); }
  .small-link.danger:hover { color: var(--bad); }
  .danger-btn { border-color: var(--bad); color: var(--bad); }
  .agentlog { margin-top: 10px; font-size: 13px; }
  .agentlog summary { cursor: pointer; color: var(--muted); }
  .agentlog ul { margin: 6px 0 0; padding: 0; list-style: none; display: grid; gap: 4px; }
  .agentlog .danger { color: var(--bad); }
  .keys code { font-size: 12.5px; overflow-wrap: anywhere; }
  .addkey { display: flex; gap: 8px; flex-wrap: wrap; }
  .addkey input { flex: 1; min-width: 160px; }
  .nform { display: grid; grid-template-columns: max-content 1fr; gap: 10px 16px; align-items: center; font-size: 14px; }
  .nform > label { color: var(--muted); font-size: 13px; }
  .nrow { display: flex; flex-wrap: wrap; gap: 8px; min-width: 0; }
  .nrow select { max-width: 100%; }
  .check { display: flex; gap: 8px; align-items: center; }
  .nbtns { grid-column: 2; display: flex; gap: 8px; flex-wrap: wrap; }
  select { padding-top: 7px; padding-bottom: 7px; }
  @media (max-width: 640px) { .nform { grid-template-columns: 1fr; gap: 6px; } .nbtns { grid-column: 1; margin-top: 6px; } .actions { flex-wrap: wrap; } }
</style>
