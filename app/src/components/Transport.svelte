<script lang="ts">
  import type { Player } from "../lib/player.svelte.ts";
  import type { Comment } from "../lib/api.ts";
  import Timeline from "./Timeline.svelte";
  import Icon from "./Icon.svelte";
  import VersionSwitch from "./VersionSwitch.svelte";
  import NowPlaying from "./NowPlaying.svelte";
  import Meter from "./Meter.svelte";
  import { samplesToClock, kHz, db } from "../lib/format.ts";

  let { player, comments, oncommentadd, oncommentresolve, oncommentdelete }: {
    player: Player; comments: Comment[];
    /** With these, the full-screen player shows the comments and lets you add one. */
    oncommentadd?: (body: { author_name: string; body: string; position_samples?: number; parent_id?: string }) => Promise<void>;
    oncommentresolve?: (id: string, resolved: boolean) => Promise<void>;
    oncommentdelete?: (id: string) => Promise<void>;
  } = $props();
  // The transport is pinned over the page; publish its height so pages can
  // pad their bottom and nothing hides behind it.
  let height = $state(0);
  $effect(() => {
    document.documentElement.style.setProperty("--transport-h", `${height}px`);
    return () => document.documentElement.style.removeProperty("--transport-h");
  });
  // Phones and the installed app: tapping the artwork or title opens the full-screen player.
  const expandQuery = typeof matchMedia === "function" ? matchMedia("(max-width: 700px), (display-mode: standalone)") : null;
  let canExpand = $state(expandQuery?.matches ?? false);
  $effect(() => {
    if (!expandQuery) return;
    const on = () => (canExpand = expandQuery.matches);
    expandQuery.addEventListener("change", on);
    return () => expandQuery.removeEventListener("change", on);
  });
  let expanded = $state(false);
  // Phones get the meter as two bare bars on their own row, above the title.
  const phoneQuery = typeof matchMedia === "function" ? matchMedia("(max-width: 700px)") : null;
  let phone = $state(phoneQuery?.matches ?? false);
  $effect(() => {
    if (!phoneQuery) return;
    const on = () => (phone = phoneQuery.matches);
    phoneQuery.addEventListener("change", on);
    return () => phoneQuery.removeEventListener("change", on);
  });
  const t = $derived(player.current);
  const versions = $derived((player.currentSlot?.ids ?? []).map((id) => player.tracks[id]).filter(Boolean));
  const atUnity = $derived(player.actualGain === 1);
  const rateMismatch = $derived(!!t?.info && player.contextRate !== null && t.info.sampleRate !== player.contextRate);
</script>

{#if expanded}<NowPlaying {player} {comments} {oncommentadd} {oncommentresolve} {oncommentdelete} onclose={() => (expanded = false)} />{/if}
<div class="transport" bind:clientHeight={height}>
  <Timeline frame={player.frame} duration={player.duration} rate={player.rate} buffered={player.bufferedFrames} {comments} onseek={(f) => player.seek(f)} peaks={player.current?.meta?.peaks ?? null} />
  <div class="row">
    <div class="buttons">
      <button class="icon" aria-label="Previous track" onclick={() => player.previous()}><Icon name="prev" size={20} /></button>
      <button class="icon play" aria-label={player.playing ? "Pause" : "Play"} onclick={() => player.toggle()}><Icon name={player.playing ? "pause" : "play"} size={22} /></button>
      <button class="icon" aria-label="Next track" onclick={() => player.next()}><Icon name="next" size={20} /></button>
      <button class="loop" class:on={player.loop !== "off"} aria-label="Loop: {player.loop}" title={player.loop === "off" ? "Loop off" : player.loop === "album" ? "Looping the album" : "Looping this track"} onclick={() => player.cycleLoop()}>
        <Icon name="loop" size={16} />
        {#if player.loop !== "off"}<span class="looplabel">{player.loop}</span>{/if}
      </button>
    </div>
    <div class="now" class:expandable={canExpand} role={canExpand ? "button" : undefined} tabindex={canExpand ? 0 : undefined} aria-label={canExpand ? "Open the full-screen player" : undefined}
      onclick={() => { if (canExpand && t) expanded = true; }}
      onkeydown={(e) => { if (canExpand && t && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); expanded = true; } }}>
      {#if player.artworkUrl}<img class="art" src={player.artworkUrl} alt="" />{/if}
      <div class="nowtext">
      <div class="title">{t?.meta?.title ?? t?.name ?? "–"}{#if player.versionTag}<span class="vtag" class:multi={(player.currentSlot?.ids.length ?? 1) > 1}>{player.versionTag}</span>{/if}</div>
      <div class="time num">{samplesToClock(player.frame, player.rate)} <span class="faint">/ {samplesToClock(player.duration, player.rate)}</span></div>
      </div>
    </div>
    <div class="meter"><Meter {player} compact={phone} /></div>
    {#if versions.length > 1}
      <div class="version">
        <span class="label">Version</span>
        <VersionSwitch {versions} activeId={player.currentId} compact onselect={(id) => player.switchTo(id)} />
      </div>
    {/if}
    <div class="format num">
      {#if t?.info}
        <span class="fmt">{kHz(t.info.sampleRate)} · {t.info.bitDepth}-bit</span>
        {#if rateMismatch}<span class="tag warn" title="The browser's output is running at {player.contextRate} Hz; the OS is resampling. Set your interface to {t.info.sampleRate} Hz for a bit-exact path.">resampled</span>
        {:else if t.md5Match === true}<span class="tag ok" title="Decoded audio matched the file's checksum"><Icon name="check" size={12} /> lossless</span>
        {:else if t.md5Match === false}<span class="tag bad">checksum mismatch</span>{/if}
        {#if player.underruns}<span class="tag bad" title="Audio dropouts">{player.underruns} dropouts</span>{/if}
      {/if}
    </div>
    <div class="gain">
      <button class="icon small" aria-label={player.muted ? "Unmute" : "Mute"} onclick={() => player.toggleMute()}><Icon name={player.muted ? "mute" : "volume"} size={18} /></button>
      <input id="gain" type="range" min="-60" max="0" step="0.5" value={player.gainDb} aria-label="Output gain in dB" oninput={(e) => player.setGain(Number((e.target as HTMLInputElement).value))} />
      <button class="tag num unity" class:ok={atUnity && !player.muted} class:warn={!atUnity || player.muted} title={atUnity ? "Output gain is exactly 1.0: bit-transparent" : "Click to return to unity"} onclick={() => player.setGain(0)}>
        {player.muted ? "muted" : atUnity ? "unity" : db(player.gainDb)}
      </button>
    </div>
  </div>
</div>

<style>
  .transport { padding: 4px calc(16px + env(safe-area-inset-right, 0px)) calc(12px + env(safe-area-inset-bottom, 0px)) calc(16px + env(safe-area-inset-left, 0px)); background: var(--panel); border-top: 1px solid var(--line); box-shadow: var(--shadow); }
  .row { display: grid; grid-template-columns: auto minmax(160px, max-content) minmax(0, 1fr) auto auto auto; gap: 22px; align-items: center; }
  .buttons { display: flex; gap: 6px; align-items: center; }
  .icon { width: 40px; height: 40px; border-radius: 50%; display: grid; place-items: center; color: var(--muted); transition: background .12s, color .12s; }
  .icon:hover { background: var(--hover); color: var(--ink); }
  .icon.small { width: 32px; height: 32px; }
  .loop { display: inline-flex; align-items: center; gap: 5px; height: 32px; padding: 0 10px; margin-left: 6px; border-radius: 999px; color: var(--muted); font-size: 12px; font-weight: 500; }
  .loop:hover { background: var(--hover); color: var(--ink); }
  .loop.on { background: var(--accent-soft); color: var(--accent); }
  .play { background: var(--accent); color: var(--accent-ink); width: 48px; height: 48px; }
  .play:hover { background: var(--accent); color: var(--accent-ink); filter: brightness(1.06); }
  .now { min-width: 0; display: flex; align-items: center; gap: 12px; }
  .nowtext { min-width: 0; }
  .now.expandable { cursor: pointer; -webkit-tap-highlight-color: transparent; }
  .art { width: 44px; height: 44px; flex: none; border-radius: 6px; object-fit: cover; border: 1px solid var(--line); }
  .title { font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  /* With several versions the bar's own version switch says it, except on phones where that switch is hidden. */
  @media (min-width: 701px) { .vtag.multi { display: none; } }
  .vtag { margin-left: 8px; font-size: 11.5px; font-weight: 500; color: var(--muted); background: var(--panel-2); border-radius: 999px; padding: 2px 8px; vertical-align: 2px; }
  .time { font-size: 13px; }
  .faint { color: var(--muted); }
  .meter { min-width: 0; }
  .version { display: flex; align-items: center; gap: 8px; }
  .label { font-size: 12px; color: var(--muted); font-weight: 500; }
  .format { display: flex; gap: 8px; align-items: center; font-size: 12.5px; color: var(--muted); }
  .gain { display: flex; align-items: center; gap: 8px; }
  .gain input { width: 110px; accent-color: var(--accent); }
  .unity { cursor: pointer; }
  @media (max-width: 1000px) and (min-width: 701px) {
    .row { grid-template-columns: auto 1fr; row-gap: 10px; }
    .meter { display: none; }
    .version, .format, .gain { grid-column: 1 / -1; }
  }
  /* Phones: waveform, the meter's two bars, then one row: title + time | prev play next | loop.
     The version switch and format line are already on the track's row in the
     list, so the bar doesn't repeat them; nor volume (hardware buttons). */
  @media (max-width: 700px) {
    .row { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 10px; }
    .now { order: -1; gap: 10px; }
    .art { width: 40px; height: 40px; }
    .nowtext { display: grid; gap: 1px; }
    .now .title { font-size: 14px; }
    .time { font-size: 12px; }
    .buttons { gap: 4px; }
    .buttons .loop { margin: 0 0 0 2px; padding: 0 8px; }
    .version, .format, .gain { display: none; }
    .meter { order: -2; grid-column: 1 / -1; margin-top: 2px; }
  }
  /* Phones on their side: little height, so one row (buttons, title + time,
     version) and no volume or format line; hardware buttons do volume. */
  @media (orientation: landscape) and (max-height: 500px) {
    .transport { padding-bottom: calc(6px + env(safe-area-inset-bottom, 0px)); }
    .row { display: grid; grid-template-columns: auto minmax(0, 1fr) auto; gap: 18px; row-gap: 0; }
    .version { grid-column: auto; }
    .meter, .format, .gain { display: none; }
  }
</style>
