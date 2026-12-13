<script lang="ts">
  // The album's Activity view: what clients did through its links (opens, plays, downloads,
  // deliverables clicks), by track, link, area and device. The worker sends the raw events
  // (GET /albums/:id/activity); everything is counted here, for the chosen time range.
  import { admin, type ActivityEvent, type AlbumActivity, type AlbumDetail } from "../../lib/admin-api.ts";
  import { versionTags } from "$engine/engine.ts";

  let { album }: { album: AlbumDetail } = $props();

  let data = $state<AlbumActivity | null>(null);
  let error = $state<string | null>(null);
  let loading = $state(false);
  async function load() {
    loading = true; error = null;
    try { data = await admin.activity(album.id); } catch (e) { error = (e as Error).message; } finally { loading = false; }
  }
  load();

  const RANGES = [["7", "7 days"], ["30", "30 days"], ["90", "90 days"], ["all", "All time"]] as const;
  let range = $state<(typeof RANGES)[number][0]>("all");
  const events = $derived.by(() => {
    const all = data?.events ?? [];
    if (range === "all") return all;
    const since = new Date(Date.now() - Number(range) * 864e5).toISOString();
    return all.filter((e) => e.at >= since);
  });

  /** Plays logged before the share page reported them (no `via`): one per audio request, several per listen. */
  const legacy = (e: ActivityEvent) => e.kind === "play" && !e.via;
  const legacyPlays = $derived((data?.events ?? []).filter(legacy).length);
  const people = (es: ActivityEvent[]) => new Set(es.map((e) => e.ip_hash).filter(Boolean)).size;
  const last = (es: ActivityEvent[]) => es.reduce<string | null>((m, e) => (!m || e.at > m ? e.at : m), null);
  const of = (kind: ActivityEvent["kind"], es = events) => es.filter((e) => e.kind === kind && !legacy(e));
  /** A listen of a track: its first version heard (a switch to another version is `via: "ab"`). */
  const listens = (es = events) => of("play", es).filter((e) => e.via !== "ab");

  // ---- names: versions, tracks, links ----
  const versionInfo = $derived(new Map(album.tracks.flatMap((t) => {
    const tags = versionTags(t.versions);
    return t.versions.map((v) => [v.id, { track: t, tag: tags.get(v.id) ?? `v${v.version_number}` }] as const);
  })));
  const trackTitle = (id: string | null) => album.tracks.find((t) => t.id === id)?.title ?? "a removed track";
  const shareById = $derived(new Map((data?.shares ?? []).map((s) => [s.id, s])));
  function shareName(id: string): string {
    const s = shareById.get(id);
    if (!s) return "a link";
    if (s.collaborator_id) return `${s.collaborator ?? "A collaborator"} (collaborator)`;
    return s.label ?? "Untitled link";
  }
  const shareScope = (id: string) => { const s = shareById.get(id); return !s || s.scope === "album" ? "whole album" : trackTitle(s.scope_id); };
  /** Which deliverables button a click was: a labeled link, a track's own, or the album's own. */
  function deliverableKey(e: ActivityEvent): { key: string; label: string; scope: string } {
    if (e.via?.startsWith("link:")) {
      const id = e.via.slice(5), l = data?.links.find((x) => x.id === id);
      return { key: e.via, label: l?.label ?? "A removed link", scope: l ? (l.track_id ? trackTitle(l.track_id) : "whole album") : "" };
    }
    if (e.version_id) {
      const t = versionInfo.get(e.version_id)?.track;
      return { key: `track:${t?.id ?? "?"}`, label: t?.deliverables_label || "Deliverables", scope: t?.title ?? "a track" };
    }
    return { key: "album", label: album.deliverables_label || "Deliverables", scope: "whole album" };
  }

  // ---- counts ----
  const totals = $derived({
    opens: of("open").length, plays: listens().length, switches: of("play").filter((e) => e.via === "ab").length, downloads: of("download").length,
    zipped: of("download").filter((e) => e.via === "zip").length, deliverables: of("deliverables").length,
    people: people(events), last: last(events),
  });
  const byTrack = $derived.by(() => {
    const rows = album.tracks.map((t) => {
      const ids = new Set(t.versions.map((v) => v.id));
      const es = events.filter((e) => e.version_id && ids.has(e.version_id));
      const plays = listens(es), heard = of("play", es);
      const tags = versionTags(t.versions);
      const perVersion = [...t.versions].sort((a, b) => b.version_number - a.version_number)
        .map((v) => ({ tag: tags.get(v.id) ?? `v${v.version_number}`, n: heard.filter((e) => e.version_id === v.id).length })).filter((x) => x.n);
      return { id: t.id, title: t.title, plays: plays.length, people: people(plays), downloads: of("download", es).length, perVersion };
    });
    // Plays of versions deleted since (the event keeps no version).
    const gone = events.filter((e) => (e.kind === "play" || e.kind === "download") && !legacy(e) && (!e.version_id || !versionInfo.has(e.version_id)));
    if (gone.length) rows.push({ id: "", title: "Deleted versions", plays: listens(gone).length, people: people(listens(gone)), downloads: of("download", gone).length, perVersion: [] });
    return rows;
  });
  const byDeliverable = $derived.by(() => {
    const m = new Map<string, { label: string; scope: string; es: ActivityEvent[] }>();
    for (const e of of("deliverables")) {
      const d = deliverableKey(e);
      (m.get(d.key) ?? m.set(d.key, { label: d.label, scope: d.scope, es: [] }).get(d.key)!).es.push(e);
    }
    return [...m.values()].map((d) => ({ ...d, clicks: d.es.length, people: people(d.es), last: last(d.es) })).sort((a, b) => b.clicks - a.clicks);
  });
  const byShare = $derived.by(() => {
    const m = new Map<string, ActivityEvent[]>();
    for (const e of events) (m.get(e.share_id) ?? m.set(e.share_id, []).get(e.share_id)!).push(e);
    return [...m].map(([id, es]) => ({ id, name: shareName(id), scope: shareScope(id), revoked: !!shareById.get(id)?.revoked_at,
      opens: of("open", es).length, plays: listens(es).length, downloads: of("download", es).length, deliverables: of("deliverables", es).length,
      people: people(es), last: last(es)! })).sort((a, b) => b.last.localeCompare(a.last));
  });
  let regionNames: Intl.DisplayNames | null = null;
  try { regionNames = new Intl.DisplayNames(undefined, { type: "region" }); } catch {}
  const countryName = (code: string) => { try { return regionNames?.of(code) ?? code; } catch { return code; } };
  function place(e: ActivityEvent): string | null {
    if (!e.country) return null;
    const country = e.country === "T1" ? "Tor network" : e.country === "XX" ? null : countryName(e.country);
    return [e.city, e.region !== e.city ? e.region : null, country].filter(Boolean).join(", ") || null;
  }
  function groupBy(keyOf: (e: ActivityEvent) => string | null) {
    const m = new Map<string, ActivityEvent[]>();
    for (const e of events) { const k = keyOf(e) ?? ""; (m.get(k) ?? m.set(k, []).get(k)!).push(e); }
    return [...m].map(([key, es]) => ({ key, events: es.length, plays: listens(es).length, people: people(es) }))
      .sort((a, b) => (a.key === "" ? 1 : b.key === "" ? -1 : b.people - a.people || b.events - a.events));
  }
  const byPlace = $derived(groupBy(place));
  const byCountry = $derived(groupBy((e) => (e.country && e.country !== "XX" ? countryName(e.country) : null)));
  let placeDetail = $state<"city" | "country">("city");
  const rows = $derived(placeDetail === "city" ? byPlace : byCountry);
  let allPlaces = $state(false);
  const byDevice = $derived(groupBy((e) => e.device));

  // ---- recent ----
  let recentCount = $state(40);
  const verb = (e: ActivityEvent) => e.kind === "play" ? (legacy(e) ? "Loaded" : e.via === "ab" ? "Switched to" : "Played")
    : ({ open: "Opened", download: "Downloaded", deliverables: "Opened deliverables" } as const)[e.kind];
  function what(e: ActivityEvent): string {
    if (e.kind === "open") return `the ${shareScope(e.share_id) === "whole album" ? "album" : "track"}`;
    if (e.kind === "deliverables") { const d = deliverableKey(e); return `“${d.label}”${d.scope ? ` (${d.scope})` : ""}`; }
    const v = e.version_id ? versionInfo.get(e.version_id) : null;
    return v ? `“${v.track.title}” ${v.tag}${e.via === "zip" ? " (in a zip)" : ""}` : "a deleted version";
  }
  /** A short stand-in for a hashed address, so one person's events can be told apart from another's. */
  const who = (e: ActivityEvent) => (e.ip_hash ? `#${e.ip_hash.slice(0, 4)}` : "");
  const when = (iso: string) => new Date(iso).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  function ago(iso: string | null): string {
    if (!iso) return "never";
    const m = (Date.now() - Date.parse(iso)) / 6e4;
    if (m < 2) return "just now";
    if (m < 60) return `${Math.round(m)} min ago`;
    if (m < 48 * 60) return `${Math.round(m / 60)} h ago`;
    if (m < 60 * 24 * 60) return `${Math.round(m / 1440)} days ago`;
    return new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
  }
  const noLocationYet = $derived(events.some((e) => !e.country && !e.device));
</script>

<div class="activity">
  <div class="sect">
    <span class="eyebrow">Activity</span>
    <span class="hint">What people did through this album's links. A play is a track started on the share page (from its start, or by moving to it); switching to another version of it counts for “plays by version” but not as another play. Plays offline aren't counted, and neither are your previews here. “People” are told apart by a hash of their network address, so one person on two networks counts twice.</span>
  </div>

  <div class="bar">
    <div class="viewswitch" role="radiogroup" aria-label="Time range">
      {#each RANGES as [v, name] (v)}<button role="radio" aria-checked={range === v} class:on={range === v} onclick={() => (range = v)}>{name}</button>{/each}
    </div>
    <button class="small-link" onclick={load} disabled={loading}>{loading ? "loading…" : "refresh"}</button>
  </div>

  {#if error}<p class="bad">{error}</p>
  {:else if !data}<p class="muted">Loading…</p>
  {:else if !events.length}<p class="muted">Nothing yet{range === "all" ? "" : " in this range"}. Activity shows here once someone opens one of the album's links.</p>
  {:else}
    {#if legacyPlays}<p class="hint">{legacyPlays.toLocaleString()} older plays aren't counted: they were logged per audio request, before the share page reported plays, so one listen counted several times. They show as “Loaded” under Recent.</p>{/if}
    {#if data.truncated}<p class="hint">Only the newest {data.events.length.toLocaleString()} events are counted.</p>{/if}
    <div class="tiles">
      <div class="card tile"><span class="n num">{totals.people}</span><span class="k">people</span></div>
      <div class="card tile"><span class="n num">{totals.opens}</span><span class="k">opens</span></div>
      <div class="card tile"><span class="n num">{totals.plays}</span><span class="k">plays{#if totals.switches}<span class="sub"> · {totals.switches} version switches</span>{/if}</span></div>
      <div class="card tile"><span class="n num">{totals.downloads}</span><span class="k">downloads{#if totals.zipped}<span class="sub"> · {totals.zipped} in zips</span>{/if}</span></div>
      <div class="card tile"><span class="n num">{totals.deliverables}</span><span class="k">deliverables clicks</span></div>
      <div class="card tile"><span class="n">{ago(totals.last)}</span><span class="k">last activity</span></div>
    </div>

    <section>
      <div class="sub-h">Tracks</div>
      <div class="tablewrap"><table>
        <thead><tr><th>Track</th><th class="r">Plays</th><th class="r">People</th><th class="r">Downloads</th><th class="wide" title="Each version heard in a listen, switches included">Plays by version</th></tr></thead>
        <tbody>
          {#each byTrack as t (t.id)}
            <tr class:quiet={!t.plays && !t.downloads}><td class="t">{t.title}</td><td class="r num">{t.plays}</td><td class="r num">{t.people}</td><td class="r num">{t.downloads}</td>
              <td class="wide muted">{t.perVersion.map((v) => `${v.tag} ${v.n}`).join(" · ")}</td></tr>
          {/each}
        </tbody>
      </table></div>
    </section>

    {#if byDeliverable.length}
      <section>
        <div class="sub-h">Deliverables</div>
        <div class="tablewrap"><table>
          <thead><tr><th>Button</th><th class="r">Clicks</th><th class="r">People</th><th class="r">Last</th></tr></thead>
          <tbody>
            {#each byDeliverable as d (d.label + d.scope)}
              <tr><td class="t">{d.label} <span class="muted">· {d.scope}</span></td><td class="r num">{d.clicks}</td><td class="r num">{d.people}</td><td class="r muted">{ago(d.last)}</td></tr>
            {/each}
          </tbody>
        </table></div>
      </section>
    {/if}

    <section>
      <div class="sub-h">Links</div>
      <div class="tablewrap"><table class="links">
        <thead><tr><th>Link</th><th class="r">Opens</th><th class="r">Plays</th><th class="r">Downloads</th><th class="r wide">Deliverables</th><th class="r">People</th><th class="r">Last</th></tr></thead>
        <tbody>
          {#each byShare as s (s.id)}
            <tr><td class="t">{s.name} <span class="muted">· {s.scope}</span>{#if s.revoked} <span class="tag">revoked</span>{/if}</td>
              <td class="r num" data-label="Opens">{s.opens}</td><td class="r num" data-label="Plays">{s.plays}</td><td class="r num" data-label="Downloads">{s.downloads}</td><td class="r num wide">{s.deliverables}</td><td class="r num" data-label="People">{s.people}</td><td class="r muted" data-label="Last">{ago(s.last)}</td></tr>
          {/each}
        </tbody>
      </table></div>
    </section>

    <div class="pair">
      <section>
        <div class="sub-h">Where
          <span class="viewswitch mini" role="radiogroup" aria-label="Detail">
            <button role="radio" aria-checked={placeDetail === "city"} class:on={placeDetail === "city"} onclick={() => (placeDetail = "city")}>City</button>
            <button role="radio" aria-checked={placeDetail === "country"} class:on={placeDetail === "country"} onclick={() => (placeDetail = "country")}>Country</button>
          </span>
        </div>
        <div class="tablewrap"><table>
          <thead><tr><th>Area</th><th class="r">People</th><th class="r">Plays</th><th class="r">Events</th></tr></thead>
          <tbody>
            {#each allPlaces ? rows : rows.slice(0, 10) as p (p.key)}
              <tr><td class="t" class:muted={!p.key}>{p.key || "Unknown"}</td><td class="r num">{p.people}</td><td class="r num">{p.plays}</td><td class="r num">{p.events}</td></tr>
            {/each}
          </tbody>
        </table></div>
        {#if rows.length > 10}<button class="small-link more" onclick={() => (allPlaces = !allPlaces)}>{allPlaces ? "fewer" : `all ${rows.length}`}</button>{/if}
      </section>
      <section>
        <div class="sub-h">Devices</div>
        <div class="tablewrap"><table>
          <thead><tr><th>Device</th><th class="r">People</th><th class="r">Plays</th><th class="r">Events</th></tr></thead>
          <tbody>
            {#each byDevice as d (d.key)}
              <tr><td class="t" class:muted={!d.key}>{d.key || "Unknown"}</td><td class="r num">{d.people}</td><td class="r num">{d.plays}</td><td class="r num">{d.events}</td></tr>
            {/each}
          </tbody>
        </table></div>
      </section>
    </div>
    {#if noLocationYet}<p class="hint">Area and device are recorded from now on; earlier events show as Unknown. The area is where the network places someone (roughly, by city), never an address.</p>{/if}

    <section>
      <div class="sub-h">Recent</div>
      <ul class="card recent">
        {#each events.slice(0, recentCount) as e, i (i)}
          <li>
            <span class="when num">{when(e.at)}</span>
            <span class="what"><strong>{verb(e)}</strong> {what(e)}</span>
            <span class="meta muted">{[shareName(e.share_id), place(e), e.device, who(e)].filter(Boolean).join(" · ")}</span>
          </li>
        {/each}
      </ul>
      {#if events.length > recentCount}<button class="small-link more" onclick={() => (recentCount += 100)}>more</button>{/if}
    </section>
  {/if}
</div>

<style>
  .activity { display: grid; gap: 18px; }
  .activity > * { min-width: 0; }
  .sect { display: flex; align-items: baseline; gap: 12px; }
  .hint { color: var(--muted); font-size: 13px; margin: 0; }
  .muted { color: var(--muted); }
  .bad { color: var(--bad); }
  .bar { display: flex; align-items: center; gap: 14px; flex-wrap: wrap; }
  .viewswitch { display: inline-flex; gap: 4px; padding: 3px; background: var(--panel-2); border-radius: var(--radius-sm); }
  .viewswitch button { padding: 5px 12px; border-radius: 5px; font-size: 13px; font-weight: 500; color: var(--muted); }
  .viewswitch button:hover { color: var(--ink); }
  .viewswitch button.on { background: var(--panel); color: var(--ink); box-shadow: 0 1px 2px rgba(0,0,0,.25); }
  .viewswitch.mini { padding: 2px; margin-left: 10px; vertical-align: middle; text-transform: none; letter-spacing: 0; }
  .viewswitch.mini button { padding: 2px 8px; font-size: 12px; }
  .small-link { font-size: 12.5px; color: var(--muted); }
  .small-link:hover { color: var(--accent); }
  .more { margin-top: 8px; }
  .tiles { display: grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); gap: 10px; }
  .tile { padding: 12px 14px; display: grid; gap: 2px; }
  .tile .n { font-size: 24px; font-weight: 600; letter-spacing: -.02em; }
  .tile .k { color: var(--muted); font-size: 12.5px; }
  .tile .sub { color: var(--faint); }
  .sub-h { font-size: 11.5px; font-weight: 500; letter-spacing: .04em; text-transform: uppercase; color: var(--muted); margin-bottom: 8px; display: flex; align-items: center; }
  .tablewrap { overflow-x: auto; border: 1px solid var(--line); border-radius: var(--radius); background: var(--panel); }
  table { border-collapse: collapse; width: 100%; font-size: 13.5px; }
  th { text-align: left; font-size: 11.5px; font-weight: 500; letter-spacing: .04em; text-transform: uppercase; color: var(--muted); padding: 9px 10px; border-bottom: 1px solid var(--line); white-space: nowrap; }
  td { padding: 8px 10px; border-bottom: 1px solid var(--line); white-space: nowrap; }
  tbody tr:last-child > td { border-bottom: 0; }
  th.r, td.r { text-align: right; }
  /* break-word, not anywhere: the column can't shrink below its longest word (a phone left one letter per line). */
  td.t { white-space: normal; overflow-wrap: break-word; width: 100%; }
  tr.quiet td { color: var(--faint); }
  .pair { display: grid; grid-template-columns: repeat(auto-fit, minmax(320px, 1fr)); gap: 18px; }
  .pair > * { min-width: 0; }
  .recent { list-style: none; margin: 0; padding: 4px 14px; font-size: 13px; }
  .recent li { display: grid; grid-template-columns: 130px minmax(0, 1fr); gap: 2px 12px; padding: 7px 0; border-bottom: 1px solid var(--line); }
  .recent li:last-child { border-bottom: 0; }
  .recent .when { color: var(--muted); grid-row: span 2; }
  .recent .what { overflow-wrap: anywhere; }
  .recent .meta { font-size: 12px; overflow-wrap: anywhere; }
  @media (max-width: 760px) {
    .sect { flex-direction: column; gap: 2px; }
    .wide { display: none; }
    th, td { padding: 8px 6px; }
    .recent li { grid-template-columns: 1fr; }
    .recent .when { grid-row: auto; font-size: 12px; }
    /* Phones: each link is a card, its name across the top and its counts labeled beneath; six columns left the name a few letters wide. */
    table.links, table.links tbody { display: block; }
    table.links thead { display: none; }
    table.links tr { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)) auto; gap: 4px 8px; padding: 10px 12px; border-bottom: 1px solid var(--line); }
    table.links tr:last-child { border-bottom: 0; }
    table.links td { display: block; padding: 0; border: 0; text-align: left; }
    table.links td.wide { display: none; }
    table.links td.t { grid-column: 1 / -1; font-weight: 500; }
    table.links td[data-label]::before { content: attr(data-label); display: block; font-size: 10.5px; font-weight: 500; letter-spacing: .04em; text-transform: uppercase; color: var(--muted); }
  }
</style>
